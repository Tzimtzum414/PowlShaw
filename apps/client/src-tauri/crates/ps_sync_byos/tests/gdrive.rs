use anyhow::{Context, Result, ensure};
use ps_sync_byos::MAX_SEGMENT;
use ps_sync_byos::{
    Cloud, CloudBackend, CloudObjectMissing, ConnectionTestError, GoogleDrive, Journal,
    NetworkConfig, Operation, ProxyMode, Segment, SyncCancelled, SyncControl, apply_network_config,
    chunk_timeout, current_active_control, default_network_config, object_limit, proxy_failure,
    quota_timeout, read_cloud_response, safe_cloud_path, send_cloud_request,
    send_cloud_request_controlled, set_default_network_config, with_active_control,
};
use reqwest::{Method, Url, blocking::Client};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

// Cargo builds the library without cfg(test) for integration tests. Compile
// the same transport here against its public Cloud traits so only this test
// target can select a loopback endpoint. No HTTP escape hatch in the library.
#[path = "../src/gdrive.rs"]
mod gdrive;
use gdrive::GoogleDriveRemote;

type Reply = (u16, Vec<u8>);
const DROP_CONNECTION: u16 = 0;

fn ok(value: Value) -> Reply {
    (200, value.to_string().into_bytes())
}

fn root() -> Reply {
    ok(json!({"files":[{"id":"folder_1","name":"PowlShaw","appProperties":{"powlshawRoot":"v3"}}]}))
}

#[test]
fn a_failed_or_incomplete_second_page_never_certifies_continuity() {
    for failure in ["429", "403", "timeout", "partial", "cycle"] {
        let mut visits = 0;
        let result = gdrive::visit_pages(
            |token| {
                let page = match token {
                    None => json!({"files":[{"id":"first","name":"vault/journals/legacy.ndjson"}],
                    "nextPageToken":"next"}),
                    Some("next") if failure == "partial" => {
                        json!({"files":[],"incompleteSearch":true})
                    }
                    Some("next") if failure == "cycle" => {
                        json!({"files":[],"nextPageToken":"next"})
                    }
                    Some("next") => anyhow::bail!("{failure}"),
                    _ => panic!("unexpected page"),
                };
                Ok(serde_json::from_value(page)?)
            },
            |_| {
                visits += 1;
                Ok(())
            },
        );
        assert_eq!(visits, 1);
        assert!(result.is_err());
    }
}

#[test]
fn empty_intermediate_page_is_not_the_end_of_a_legacy_listing() -> Result<()> {
    let mut visits = 0;
    gdrive::visit_pages(
        |token| {
            let page = if token.is_none() {
                json!({"files":[],"nextPageToken":"continue"})
            } else {
                json!({"files":[{"id":"legacy","name":"vault/journals/old/1-1-a.ndjson"}]})
            };
            Ok(serde_json::from_value(page)?)
        },
        |_| {
            visits += 1;
            Ok(())
        },
    )?;
    assert_eq!(visits, 1);
    Ok(())
}

struct Request {
    method: String,
    url: Url,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Request {
    fn read(stream: &TcpStream) -> Result<Self> {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line)?;
        let mut start = line.split_whitespace();
        let method = start.next().context("missing method")?.to_owned();
        let path = start.next().context("missing target")?;
        // HTTP proxy requests use an absolute target, direct requests use a path.
        let url = Url::parse("http://127.0.0.1/")?.join(path)?;
        let mut headers = HashMap::new();
        loop {
            line.clear();
            ensure!(reader.read_line(&mut line)? > 0, "truncated request");
            if line == "\r\n" {
                break;
            }
            let (key, value) = line.split_once(':').context("invalid header")?;
            ensure!(
                headers
                    .insert(key.to_ascii_lowercase(), value.trim().to_owned())
                    .is_none()
            );
        }
        let size = headers
            .get("content-length")
            .map_or(Ok(0), |s| s.parse::<usize>())?;
        ensure!(size <= MAX_SEGMENT + 4096);
        let mut body = vec![0; size];
        reader.read_exact(&mut body)?;
        Ok(Self {
            method,
            url,
            headers,
            body,
        })
    }

    fn query(&self, key: &str) -> String {
        self.url
            .query_pairs()
            .find(|(k, _)| k == key)
            .unwrap()
            .1
            .into_owned()
    }

    fn check_upload(&self, key: &str, properties: Value, mime: &str, bytes: &[u8]) -> Result<()> {
        assert_eq!(self.method, "POST");
        assert_eq!(self.url.path(), "/upload/drive/v3/files");
        assert_eq!(self.query("uploadType"), "multipart");
        assert_eq!(self.query("fields"), "id,name");
        let boundary = self.headers["content-type"]
            .strip_prefix("multipart/related; boundary=")
            .context("missing boundary")?;
        assert!((1..=70).contains(&boundary.len()));
        let start =
            format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n");
        let payload = self
            .body
            .strip_prefix(start.as_bytes())
            .context("invalid first part")?;
        let split = payload
            .iter()
            .position(|&b| b == b'\r')
            .context("missing CRLF")?;
        assert_eq!(
            serde_json::from_slice::<Value>(&payload[..split])?,
            json!({"name":key, "parents":["folder_1"], "mimeType":mime, "appProperties":properties})
        );
        let part = format!("\r\n--{boundary}\r\nContent-Type: {mime}\r\n\r\n");
        let end = format!("\r\n--{boundary}--\r\n");
        let raw = payload[split..]
            .strip_prefix(part.as_bytes())
            .and_then(|s| s.strip_suffix(end.as_bytes()))
            .context("invalid media part")?;
        assert_eq!(raw, bytes);
        Ok(())
    }
}

fn exchange(replies: Vec<Reply>, run: impl FnOnce(u16) -> Result<()>) -> Result<Vec<Request>> {
    exchange_observed(replies, || None, run)
}

fn exchange_observed(
    replies: Vec<Reply>,
    mut retry_after: impl FnMut() -> Option<u64> + Send + 'static,
    run: impl FnOnce(u16) -> Result<()>,
) -> Result<Vec<Request>> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let server = thread::spawn(move || -> Result<Vec<Request>> {
        let mut requests = Vec::new();
        for (status, body) in replies {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {
                        ensure!(
                            Instant::now() < deadline,
                            "missing request {}",
                            requests.len()
                        );
                        thread::sleep(Duration::from_millis(1));
                    }
                    Err(e) => return Err(e.into()),
                }
            };
            stream.set_nonblocking(false)?;
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            stream.set_write_timeout(Some(Duration::from_secs(5)))?;
            requests.push(Request::read(&stream)?);
            if status == DROP_CONNECTION {
                continue;
            }
            let header = retry_after()
                .map(|seconds| format!("Retry-After: {seconds}\r\n"))
                .unwrap_or_default();
            write!(
                stream,
                "HTTP/1.1 {status} Mock\r\nConnection: close\r\n{header}Content-Length: {}\r\n\r\n",
                body.len()
            )?;
            stream.write_all(&body)?;
        }
        Ok(requests)
    });
    let result = run(port);
    let requests = server.join().unwrap();
    result?;
    requests
}

#[test]
fn idempotent_requests_replay_the_same_bytes_after_transient_failures() -> Result<()> {
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()?;
    for (method, status) in [
        (Method::GET, 503),
        (Method::PUT, DROP_CONNECTION),
        (Method::DELETE, 429),
    ] {
        let requests = exchange(vec![(status, vec![]), (200, vec![])], |port| {
            let mut request =
                client.request(method.clone(), format!("http://127.0.0.1:{port}/object"));
            if method == Method::PUT {
                request = request.header("If-None-Match", "*").body("immutable");
            }
            let response = send_cloud_request_controlled(request, true, None)?;
            assert_eq!(response.status(), 200);
            Ok(())
        })?;
        assert_eq!(requests.len(), 2);
        for request in requests {
            assert_eq!(request.method, method.as_str());
            assert_eq!(request.url.path(), "/object");
            if method == Method::PUT {
                assert_eq!(request.headers["if-none-match"], "*");
                assert_eq!(request.body, b"immutable");
            }
        }
    }
    Ok(())
}

#[test]
fn ambiguous_posts_are_not_replayed() -> Result<()> {
    let client = Client::builder().no_proxy().build()?;
    for status in [503, 429, DROP_CONNECTION] {
        let requests = exchange(vec![(status, vec![])], |port| {
            let request = client.post(format!("http://127.0.0.1:{port}/create"));
            let result = send_cloud_request(request, false);
            if status == DROP_CONNECTION {
                assert!(result.is_err());
            } else {
                assert_eq!(result?.status(), status);
            }
            Ok(())
        })?;
        assert_eq!(requests.len(), 1);
    }
    Ok(())
}

#[test]
fn weak_network_waits_for_short_retry_after_and_returns_long_throttles() -> Result<()> {
    struct Restore(NetworkConfig);
    impl Drop for Restore {
        fn drop(&mut self) {
            set_default_network_config(self.0.clone()).unwrap();
        }
    }
    let _restore = Restore(default_network_config());
    let config = NetworkConfig {
        proxy_mode: ProxyMode::Direct,
        weak_network_mode: true,
        ..NetworkConfig::default()
    };
    let client = apply_network_config(Client::builder(), &config)?.build()?;
    set_default_network_config(config)?;
    let mut delays = [1, 120].into_iter();
    let requests = exchange_observed(
        vec![(429, vec![]), (503, vec![])],
        move || delays.next(),
        |port| {
            let request = client.get(format!("http://127.0.0.1:{port}/object"));
            let control = SyncControl::default();
            // Bound the test itself if the 120-second delay ever slips through.
            let cancel = control.cancel.clone();
            let (done, wait) = std::sync::mpsc::channel::<()>();
            let watchdog = thread::spawn(move || {
                if wait.recv_timeout(Duration::from_secs(4)).is_err() {
                    cancel.store(true, Ordering::Release);
                }
            });
            let started = Instant::now();
            let response = send_cloud_request_controlled(request, true, Some(&control));
            let elapsed = started.elapsed();
            let _ = done.send(());
            watchdog.join().unwrap();
            assert_eq!(response?.status(), 503);
            assert!(elapsed >= Duration::from_secs(1) && elapsed < Duration::from_secs(4));
            Ok(())
        },
    )?;
    assert_eq!(requests.len(), 2);
    Ok(())
}

#[test]
fn dropped_proxy_connection_omits_proxy_target_and_authorization_from_errors() -> Result<()> {
    let requests = exchange(vec![(DROP_CONNECTION, vec![])], |port| {
        let proxy_url = format!("http://127.0.0.1:{port}");
        let config = NetworkConfig {
            proxy_mode: ProxyMode::Custom,
            proxy_url: Some(proxy_url.clone()),
            weak_network_mode: true,
        };
        let client = apply_network_config(Client::builder(), &config)?.build()?;
        let request = client
            .post("http://127.0.0.1:1/private-target")
            .bearer_auth("<REDACTED>");
        let error = send_cloud_request_controlled(request, false, None).unwrap_err();
        let transport = error
            .downcast_ref::<reqwest::Error>()
            .context("missing transport error")?;
        assert!(transport.url().is_none());
        let diagnostic = format!("{error:#} {error:?}");
        assert!(!diagnostic.contains(&proxy_url));
        assert!(!diagnostic.contains("private-target"));
        assert!(!diagnostic.contains("<REDACTED>"));
        Ok(())
    })?;
    assert_eq!(requests[0].url.path(), "/private-target");
    assert!(requests[0].headers.contains_key("authorization"));
    Ok(())
}

#[test]
fn explicit_control_overrides_the_scope_and_stops_before_retry() -> Result<()> {
    let active = SyncControl::default();
    active.cancel.store(true, Ordering::Release);
    let explicit = SyncControl::default();
    let cancel = explicit.cancel.clone();
    let requests = exchange_observed(
        vec![(503, vec![])],
        move || {
            cancel.store(true, Ordering::Release);
            Some(1)
        },
        |port| {
            with_active_control(&active, || {
                let client = Client::builder().no_proxy().build()?;
                let request = client.get(format!("http://127.0.0.1:{port}/object"));
                let error =
                    send_cloud_request_controlled(request, true, Some(&explicit)).unwrap_err();
                assert!(error.is::<SyncCancelled>());
                Ok(())
            })
        },
    )?;
    assert_eq!(requests.len(), 1);
    Ok(())
}

#[test]
fn drive_retries_media_and_delete_and_honors_scoped_cancellation() -> Result<()> {
    let key = "vault/books/hash/complete";
    let listing = ok(json!({"files":[{"name":key,"id":"obj"}]}));
    let requests = exchange(
        vec![
            root(),
            listing.clone(),
            (503, vec![]),
            (200, b"book".to_vec()),
            listing,
            (429, vec![]),
            (204, vec![]),
        ],
        |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            let control = SyncControl::default();
            control.cancel.store(true, Ordering::Release);
            with_active_control(&control, || {
                assert!(drive.get(key).unwrap_err().is::<SyncCancelled>());
                assert!(drive.delete(key).unwrap_err().is::<SyncCancelled>());
            });
            assert_eq!(drive.get(key)?, b"book");
            drive.delete(key)
        },
    )?;
    for (start, method) in [(2, "GET"), (5, "DELETE")] {
        for request in &requests[start..start + 2] {
            assert_eq!(request.method, method);
            assert_eq!(request.url.path(), "/drive/v3/files/obj");
        }
    }
    Ok(())
}

#[test]
fn drive_reports_proxy_failures_without_echoing_the_response() -> Result<()> {
    exchange(vec![(407, b"private diagnostic".to_vec())], |port| {
        let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
        let error = drive
            .test_connection()
            .unwrap_err()
            .downcast::<ConnectionTestError>()?;
        assert_eq!(error.error_code, "proxy_error");
        assert_eq!(error.detail, "代理连接失败，请检查代理地址和端口");
        assert_eq!(error.status, Some(407));
        Ok(())
    })?;
    Ok(())
}

#[test]
fn escapes_literals_and_rejects_invalid_paths_before_io() -> Result<()> {
    assert_eq!(gdrive::literal(r"a'b\c"), r"'a\'b\\c'");
    assert!(GoogleDriveRemote::new(String::new(), None).is_err());
    let remote = GoogleDriveRemote::loopback(0, "test-token".into(), None)?;
    for key in [
        "", "/", "/x", "a/.", "../x", "x/../a", "x//y", "a/", "a'b", r"a\b", "a%2Fb", "a?q", "a#b",
        "文",
    ] {
        assert_eq!(
            remote.get(key).unwrap_err().to_string(),
            "invalid Drive key"
        );
        assert_eq!(
            remote.put_new(key, b"x").unwrap_err().to_string(),
            "invalid Drive key"
        );
    }
    assert!(remote.list("../").is_err());
    assert!(remote.collection("vault").is_err());
    assert!(remote.collection("vault/../").is_err());
    assert_eq!(
        remote
            .put_new("vault/books/h/0", &vec![0; MAX_SEGMENT + 1])
            .unwrap_err()
            .to_string(),
        "Drive segment too large"
    );
    let backend = CloudBackend::GoogleDrive(ps_sync_byos::GoogleDriveRemote::new(
        "test-token".into(),
        None,
    )?);
    assert!(backend.get("../").is_err());
    assert!(backend.collection("/").is_err());
    Ok(())
}

#[test]
fn journal_round_trip_refreshes_upload_once_and_preserves_immutable_bytes() -> Result<()> {
    let op = Operation {
        operation_id: "one".into(),
        vault_id: "personal-backup".into(),
        scope_key: "device".into(),
        table: "marks".into(),
        generation: 1,
        base_revision: 0,
        op: "put".into(),
        row: json!({"id":"note", "note":"test"}),
        writer: "device".into(),
        parents: vec![],
    };
    let stream = format!("s{}", "a".repeat(64));
    let segment = Segment::new(&stream, 1, 1, None, &[op])?;
    let key = &segment.path;
    let tags = json!({"psKey":&key[..119], "psKey2":&key[119..]});
    let media = (200, segment.bytes.clone());
    let existing = ok(json!({"files":[{"id":"journal-1","name":key,"appProperties":tags}]}));
    let replies = vec![
        ok(json!({"user":{"displayName":"Reader"}})),
        ok(json!({"files":[]})),
        ok(json!({"id":"folder_1","name":"PowlShaw"})),
        ok(json!({"files":[]})),
        (401, vec![]),
        ok(json!({"id":"journal-1","name":key})),
        existing.clone(),
        media.clone(),
        existing,
        media.clone(),
        ok(json!({"nextPageToken":"a+b/= ?", "files":[
            {"id":"a","name":"vault/books/hash/0"},
            {"id":"b","name":"vault/journals/../escape"},
            {"id":"c","name":"vault/journals/x?"},
            {"id":"d","name":"vault/journals/dir/"}
        ]})),
        ok(json!({"files":[{"id":"listed-id","name":key,"appProperties":tags}]})),
        media,
    ];
    let refreshes = Arc::new(AtomicUsize::new(0));
    let requests = exchange(replies, |port| {
        let calls = Arc::clone(&refreshes);
        let drive = GoogleDriveRemote::loopback(
            port,
            "expired".into(),
            Some(Box::new(move || {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok("fresh".into())
            })),
        )?;
        assert_eq!(drive.drive_file_root(), "PowlShaw");
        let account = drive.test_connection()?;
        assert_eq!(account.display_name.as_deref(), Some("Reader"));
        assert_eq!(account.email, None);
        drive.collection("vault/")?;
        drive.collection("vault/journals/")?;
        drive.collection(&format!("vault/journals/{stream}/"))?;
        segment.upload(&drive)?;
        segment.upload(&drive)?;
        assert_eq!(
            drive.put_new(key, b"changed").unwrap_err().to_string(),
            "cloud conflict"
        );
        assert_eq!(drive.list("vault/journals/")?, std::slice::from_ref(key));
        let db = rusqlite::Connection::open_in_memory()?;
        let journal = Journal::open(&db)?;
        assert!(journal.download(&drive, key)?.is_empty());
        assert_eq!(journal.versions()?[0].row["note"], "test");
        Ok(())
    })?;
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    for (i, request) in requests.iter().enumerate() {
        let auth = if i < 5 {
            "Bearer expired"
        } else {
            "Bearer fresh"
        };
        assert_eq!(request.headers["authorization"], auth);
        assert_eq!(
            request.method,
            if matches!(i, 2 | 4 | 5) {
                "POST"
            } else {
                "GET"
            }
        );
    }
    assert_eq!(requests[0].url.path(), "/drive/v3/about");
    assert_eq!(
        requests[0].query("fields"),
        "user(emailAddress,displayName)"
    );
    assert_eq!(
        requests[1].query("q"),
        "name='PowlShaw' and mimeType='application/vnd.google-apps.folder' and trashed=false"
    );
    assert_eq!(requests[2].url.path(), "/drive/v3/files");
    assert_eq!(
        serde_json::from_slice::<Value>(&requests[2].body)?,
        json!({
            "name":"PowlShaw", "mimeType":"application/vnd.google-apps.folder",
            "appProperties":{"powlshawRoot":"v3"}
        })
    );
    assert_eq!(
        requests[3].query("q"),
        format!("'folder_1' in parents and name='{key}' and trashed=false")
    );
    requests[4].check_upload(key, tags, "application/x-ndjson", &segment.bytes)?;
    assert_eq!(requests[4].body, requests[5].body);
    assert_eq!(requests[4].url, requests[5].url);
    for index in [6, 8] {
        assert_eq!(requests[index].query("q"), requests[3].query("q"));
        let media = &requests[index + 1];
        assert_eq!(media.url.path(), "/drive/v3/files/journal-1");
        assert_eq!(media.query("alt"), "media");
    }
    assert_eq!(
        requests[10].query("q"),
        "'folder_1' in parents and trashed=false and name contains 'vault/journals/'"
    );
    assert_eq!(requests[10].query("spaces"), "drive");
    assert_eq!(requests[10].query("pageSize"), "1000");
    assert_eq!(requests[11].query("pageToken"), "a+b/= ?");
    assert_eq!(requests[12].url.path(), "/drive/v3/files/listed-id");
    Ok(())
}

#[test]
fn binary_book_chunk_round_trips_across_clients_and_enforces_size_limits() -> Result<()> {
    let key = format!("vault/books/{}/0", "0".repeat(64));
    let mut bytes = vec![0xff; MAX_SEGMENT];
    bytes[..4].copy_from_slice(b"\0\r\n-");
    let file = json!({"name":key,"id":"chunk","appProperties":{"psKey":key}});
    let replies = vec![
        root(),
        ok(json!({"files":[]})),
        ok(file.clone()),
        root(),
        ok(json!({"files":[file]})),
        (200, bytes.clone()),
        (200, vec![0; (2 << 20) + 1]),
        (200, vec![b' '; (4 << 20) + 1]),
    ];
    let requests = exchange(replies, |port| {
        let writer = GoogleDriveRemote::loopback(port, "writer".into(), None)?;
        writer.put_new(&key, &bytes)?;
        let peer = GoogleDriveRemote::loopback(port, "peer".into(), None)?;
        assert_eq!(peer.get(&key)?, bytes);
        assert_eq!(
            peer.get(&key).unwrap_err().to_string(),
            "cloud response too large"
        );
        assert_eq!(
            peer.list("").unwrap_err().to_string(),
            "cloud response too large"
        );
        Ok(())
    })?;
    requests[2].check_upload(
        &key,
        json!({"psKey":key}),
        "application/octet-stream",
        &bytes,
    )?;
    assert_eq!(
        requests[4].query("q"),
        format!("'folder_1' in parents and name='{key}' and trashed=false")
    );
    assert_eq!(requests[5].url.path(), "/drive/v3/files/chunk");
    assert_eq!(requests[6].query("alt"), "media");
    Ok(())
}

#[test]
fn failed_listing_never_publishes_partial_ids_or_creates_on_incomplete_search() -> Result<()> {
    let replies = vec![
        root(),
        ok(json!({"files":[{"id":"partial","name":"x"}],"nextPageToken":"A"})),
        ok(json!({"files":[],"nextPageToken":"B"})),
        ok(json!({"files":[],"nextPageToken":"A"})),
        ok(json!({"files":[],"incompleteSearch":true})),
        ok(json!({"files":[],"nextPageToken":" "})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
        assert_eq!(
            drive.list("").unwrap_err().to_string(),
            "repeated Drive page token"
        );
        assert_eq!(
            drive.put_new("x", b"a").unwrap_err().to_string(),
            "incomplete Drive search"
        );
        assert_eq!(
            drive.list("").unwrap_err().to_string(),
            "empty Drive page token"
        );
        Ok(())
    })?;
    assert_eq!(
        requests[4].query("q"),
        "'folder_1' in parents and name='x' and trashed=false"
    );
    Ok(())
}

#[test]
fn page_limit_counts_filtered_and_empty_pages() -> Result<()> {
    let mut replies = vec![root()];
    replies.extend((0..100).map(|i| ok(json!({"files":[],"nextPageToken":i.to_string()}))));
    exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
        assert_eq!(
            drive.list("vault/").unwrap_err().to_string(),
            "incomplete listing: Drive page limit exceeded"
        );
        Ok(())
    })?;
    Ok(())
}

#[test]
fn second_unauthorized_and_forbidden_are_terminal() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let replies = vec![(401, vec![]), (401, vec![]), (403, vec![]), (401, vec![])];
    let requests = exchange(replies, |port| {
        let count = Arc::clone(&calls);
        let drive = GoogleDriveRemote::loopback(
            port,
            "first".into(),
            Some(Box::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                Ok("second".into())
            })),
        )?;
        assert!(
            drive
                .test_connection()
                .unwrap_err()
                .to_string()
                .contains("401")
        );
        assert!(
            drive
                .test_connection()
                .unwrap_err()
                .to_string()
                .contains("403")
        );
        let fixed = GoogleDriveRemote::loopback(port, "fixed".into(), None)?;
        assert!(
            fixed
                .test_connection()
                .unwrap_err()
                .to_string()
                .contains("401")
        );
        Ok(())
    })?;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(requests[1].headers["authorization"], "Bearer second");
    assert_eq!(requests[3].headers["authorization"], "Bearer fixed");
    Ok(())
}

#[test]
fn duplicate_names_require_identical_content() -> Result<()> {
    let listing = ok(json!({"files":[{"id":"a","name":"x"},{"id":"b","name":"x"}]}));
    let replies = vec![
        root(),
        listing.clone(),
        (200, vec![1]),
        (200, vec![1]),
        listing,
        (200, vec![1]),
        (200, vec![2]),
    ];
    exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
        assert_eq!(drive.list("")?, ["x"]);
        assert_eq!(drive.list("").unwrap_err().to_string(), "cloud conflict");
        Ok(())
    })?;
    Ok(())
}

#[test]
fn deletion_removes_duplicate_names_and_forgets_cached_ids() -> Result<()> {
    let key = "vault/books/hash/complete";
    let replies = vec![
        root(),
        ok(json!({"files":[{"name":key,"id":"old"}]})),
        ok(json!({"files":[{"name":key,"id":"old"},{"name":key,"id":"second"}]})),
        (204, vec![]),
        (404, vec![]),
        ok(json!({"files":[]})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
        assert_eq!(drive.list("vault/books/hash/")?, [key]);
        drive.delete(key)?;
        assert!(drive.get(key).unwrap_err().is::<CloudObjectMissing>());
        Ok(())
    })?;
    let query = requests[2]
        .url
        .query_pairs()
        .find(|(k, _)| k == "q")
        .unwrap()
        .1;
    assert_eq!(
        query,
        format!("'folder_1' in parents and name='{key}' and trashed=false")
    );
    for (req, id) in requests[3..5].iter().zip(["old", "second"]) {
        assert_eq!(req.method, "DELETE");
        assert_eq!(req.url.path(), format!("/drive/v3/files/{id}"));
    }
    assert_eq!(requests[5].url.path(), "/drive/v3/files");
    Ok(())
}

#[test]
fn marked_root_wins_and_a_stale_id_is_searched_again_on_read() -> Result<()> {
    let replies = vec![
        ok(json!({"user":{"emailAddress":"reader@example.test"}})),
        ok(json!({"files":[
            {"id":"other","name":"PowlShaw"},
            {"id":"vault","name":"PowlShaw","appProperties":{"powlshawRoot":"v3"}}
        ]})),
        ok(json!({"files":[{"id":"gone","name":"x"}]})),
        (404, vec![]),
        ok(json!({"files":[{"id":"restored","name":"x"}]})),
        (200, vec![7]),
        (200, vec![7]),
        ok(json!({"files":[{"id":"../elsewhere","name":"bad"}]})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
        assert_eq!(
            drive.test_connection()?.email.as_deref(),
            Some("reader@example.test")
        );
        assert_eq!(drive.list("")?, ["x"]);
        assert_eq!(drive.get("x")?, [7]);
        assert_eq!(drive.get("x")?, [7]);
        assert_eq!(
            drive.get("bad").unwrap_err().to_string(),
            "invalid Drive id"
        );
        Ok(())
    })?;
    assert!(requests.iter().all(|r| r.method == "GET"));
    assert_eq!(
        requests[2].query("q"),
        "'vault' in parents and trashed=false"
    );
    assert_eq!(requests[3].url.path(), "/drive/v3/files/gone");
    assert_eq!(
        requests[4].query("q"),
        "'vault' in parents and name='x' and trashed=false"
    );
    assert_eq!(requests[6].url.path(), "/drive/v3/files/restored");
    Ok(())
}

#[test]
fn writes_recheck_membership_and_reject_partial_or_mistagged_objects() -> Result<()> {
    let replies = vec![
        root(),
        ok(json!({"files":[{"id":"old","name":"x"}]})),
        ok(json!({"files":[]})),
        ok(json!({"id":"new","name":"x"})),
        (200, vec![7]),
        ok(json!({"files":[{"id":"new","name":"x"}]})),
        (206, vec![7]),
        ok(json!({"files":[{"id":"new","name":"x","appProperties":{"psKey":"y"}}]})),
        ok(json!({"files":[{"id":"new","name":"x","appProperties":{"psKey2":"x"}}]})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
        assert_eq!(drive.list("")?, ["x"]);
        drive.put_new("x", &[7])?;
        assert_eq!(drive.get("x")?, [7]);
        assert!(
            drive
                .put_new("x", &[7])
                .unwrap_err()
                .to_string()
                .contains("206")
        );
        assert_eq!(drive.list("").unwrap_err().to_string(), "cloud conflict");
        assert_eq!(
            drive.put_new("x", &[7]).unwrap_err().to_string(),
            "cloud conflict"
        );
        Ok(())
    })?;
    assert_eq!(
        requests[2].query("q"),
        "'folder_1' in parents and name='x' and trashed=false"
    );
    assert_eq!(requests[3].method, "POST");
    assert_eq!(requests[4].url.path(), "/drive/v3/files/new");
    Ok(())
}

#[test]
fn refresh_errors_and_ambiguous_roots_stop_before_creating_anything() -> Result<()> {
    let replies = vec![
        (401, vec![]),
        ok(json!({"files":[
            {"id":"one","name":"PowlShaw","appProperties":{"powlshawRoot":"v3"}},
            {"id":"two","name":"PowlShaw","appProperties":{"powlshawRoot":"v3"}}
        ]})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(
            port,
            "test".into(),
            Some(Box::new(|| anyhow::bail!("refresh failed"))),
        )?;
        assert_eq!(
            drive.collection("vault/").unwrap_err().to_string(),
            "refresh failed"
        );
        assert_eq!(
            drive.collection("vault/").unwrap_err().to_string(),
            "multiple PowlShaw v3 folders"
        );
        Ok(())
    })?;
    assert!(requests.iter().all(|r| r.method == "GET"));
    Ok(())
}
