use anyhow::{Context, Result, ensure};
use ps_sync_byos::MAX_SEGMENT;
use ps_sync_byos::{
    Cloud, CloudBackend, CloudObjectMissing, ConnectionTestError, GoogleDrive, Journal,
    NetworkConfig, Operation, ProxyMode, Segment, SyncCancelled, SyncControl, apply_network_config,
    current_active_control, default_network_config, object_limit, proxy_failure,
    read_cloud_response, safe_cloud_path, send_cloud_request, send_cloud_request_controlled,
    set_default_network_config, sleep_cancellable, system_proxy, with_active_control,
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
const HOLD_UNAUTHORIZED: u16 = 1;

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
        let mut pending = None;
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
            // Force both requests to use the same generation before either 401.
            if status == HOLD_UNAUTHORIZED {
                pending = Some(stream);
                continue;
            }
            if let Some(mut first) = pending.take() {
                first.write_all(
                    b"HTTP/1.1 401 Mock\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )?;
            }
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
        let error = drive
            .test_connection()
            .unwrap_err()
            .downcast::<gdrive::DriveHttpError>()?;
        assert_eq!(error.code, "auth_expired");
        assert_eq!(error.status, 401);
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
        (200, vec![1]),
        (200, vec![1]),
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
    for (req, id) in requests[5..7].iter().zip(["old", "second"]) {
        assert_eq!(req.method, "DELETE");
        assert_eq!(req.url.path(), format!("/drive/v3/files/{id}"));
    }
    assert_eq!(requests[7].url.path(), "/drive/v3/files");
    Ok(())
}

#[test]
fn marked_root_wins_and_a_stale_id_is_searched_again_on_read() -> Result<()> {
    let replies = vec![
        ok(json!({"user":{"emailAddress":"<REDACTED>"}})),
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
        assert!(drive.test_connection()?.email.as_deref() == Some("<REDACTED>"));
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
            "root_ambiguous"
        );
        Ok(())
    })?;
    assert!(requests.iter().all(|r| r.method == "GET"));
    Ok(())
}

#[test]
fn refresh_preserves_omitted_token_then_persists_rotation_with_skew() -> Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let start = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let saved = Arc::new(std::sync::Mutex::new(String::from("<REDACTED>")));
    let load = saved.clone();
    let store = saved.clone();
    let n = AtomicUsize::new(0);
    let refresh = gdrive::credential_refresher(
        move || Ok(load.lock().unwrap().clone()),
        move |previous| {
            let index = n.fetch_add(1, Ordering::SeqCst);
            assert!(previous == if index < 2 { "<REDACTED>" } else { "<ROTATED>" });
            Ok(gdrive::DriveRefresh {
                access_token: "<NEW>".into(),
                refresh_token: (index == 1).then(|| "<ROTATED>".into()),
                expires_in: 3600,
            })
        },
        move |credential| {
            let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
            assert!((start + 3540..=now + 3540).contains(&credential.expires_at));
            assert!(credential.access_token == "<NEW>");
            *store.lock().unwrap() = credential.refresh_token.clone();
            Ok(())
        },
    );
    for _ in 0..3 {
        assert!(refresh()? == "<NEW>");
    }
    assert!(*saved.lock().unwrap() == "<ROTATED>");
    Ok(())
}

#[test]
fn invalid_refresh_and_failed_persistence_never_authorize_a_replay() -> Result<()> {
    for (access, replacement, ttl) in [
        ("", None, 3600),
        ("  ", None, 3600),
        ("<NEW>", Some(""), 3600),
        ("<NEW>", Some(" "), 3600),
        ("<NEW>", None, 0),
    ] {
        let refresh = gdrive::credential_refresher(
            || Ok("<REDACTED>".into()),
            move |_| {
                Ok(gdrive::DriveRefresh {
                    access_token: access.into(),
                    refresh_token: replacement.map(String::from),
                    expires_in: ttl,
                })
            },
            |_| panic!("invalid credential reached storage"),
        );
        assert!(refresh().is_err());
    }
    let refresh = gdrive::credential_refresher(
        || Ok("<REDACTED>".into()),
        |_| {
            Ok(gdrive::DriveRefresh {
                access_token: "<NEW>".into(),
                refresh_token: None,
                expires_in: 3600,
            })
        },
        |_| anyhow::bail!("store unavailable"),
    );
    exchange(vec![(401, vec![])], |port| {
        let drive = GoogleDriveRemote::loopback(port, "<OLD>".into(), Some(refresh))?;
        assert_eq!(
            drive.test_connection().unwrap_err().to_string(),
            "store unavailable"
        );
        Ok(())
    })?;
    Ok(())
}

#[test]
fn overlapping_unauthorized_requests_share_one_refresh_even_for_equal_values() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let about = ok(json!({"user":{}}));
    let requests = exchange(
        vec![
            (HOLD_UNAUTHORIZED, vec![]),
            (401, vec![]),
            about.clone(),
            about,
        ],
        |port| {
            let drive = GoogleDriveRemote::loopback(
                port,
                "<REDACTED>".into(),
                Some(Box::new(move || {
                    count.fetch_add(1, Ordering::SeqCst);
                    Ok("<REDACTED>".into())
                })),
            )?;
            thread::scope(|scope| -> Result<()> {
                let a = scope.spawn(|| drive.test_connection());
                let b = scope.spawn(|| drive.test_connection());
                a.join().unwrap()?;
                b.join().unwrap()?;
                Ok(())
            })
        },
    )?;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(requests.len(), 4);
    Ok(())
}

#[test]
fn overlapping_unauthorized_requests_share_a_failed_refresh() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    exchange(vec![(HOLD_UNAUTHORIZED, vec![]), (401, vec![])], |port| {
        let drive = GoogleDriveRemote::loopback(
            port,
            "<REDACTED>".into(),
            Some(Box::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                anyhow::bail!("store unavailable")
            })),
        )?;
        thread::scope(|scope| {
            let a = scope.spawn(|| drive.test_connection());
            let b = scope.spawn(|| drive.test_connection());
            assert!(a.join().unwrap().is_err());
            assert!(b.join().unwrap().is_err());
        });
        Ok(())
    })?;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    Ok(())
}

#[test]
fn probe_never_initializes_or_verifies_the_vault() -> Result<()> {
    let requests = exchange(vec![ok(json!({"user":{}}))], |port| {
        let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?
            .with_cached_root("cached".into())?;
        drive.test_connection()?;
        Ok(())
    })?;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[0].url.path(), "/drive/v3/about");
    Ok(())
}

#[test]
fn throttled_root_creation_checks_for_a_committed_folder_before_retrying() -> Result<()> {
    let replies = vec![ok(json!({"files":[]})), (503, vec![]), root()];
    let requests = exchange_observed(
        replies,
        || Some(0),
        |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            assert_eq!(drive.ensure_root_folder()?, "folder_1");
            Ok(())
        },
    )?;
    assert_eq!(requests[1].method, "POST");
    assert_eq!(requests[0].url, requests[2].url);
    Ok(())
}

#[test]
fn competing_roots_across_pages_stop_before_mutation() -> Result<()> {
    for props in [json!({"powlshawRoot":"v3"}), json!({})] {
        let first = ok(
            json!({"files":[{"name":"PowlShaw","id":"one","appProperties":props}],"nextPageToken":"more"}),
        );
        let second = ok(json!({"files":[{"name":"PowlShaw","id":"two","appProperties":props}]}));
        let requests = exchange(vec![first, second], |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            assert_eq!(
                drive.put_new("x", b"x").unwrap_err().to_string(),
                "root_ambiguous"
            );
            Ok(())
        })?;
        assert!(requests.iter().all(|r| r.method == "GET"));
    }
    Ok(())
}

fn root_metadata() -> Value {
    json!({"id":"folder_1","name":"PowlShaw","mimeType":"application/vnd.google-apps.folder",
        "trashed":false,"appProperties":{"powlshawRoot":"v3"}})
}

#[test]
fn cached_root_requires_identity_folder_type_marker_and_live_state() -> Result<()> {
    for (field, value) in [
        ("id", json!("other")),
        ("name", json!("other")),
        ("mimeType", json!("text/plain")),
        ("trashed", json!(true)),
        ("appProperties", json!({})),
        ("appProperties", json!({"powlshawRoot":"v2"})),
    ] {
        let mut invalid = root_metadata();
        invalid[field] = value;
        let requests = exchange(vec![ok(invalid), root()], |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?
                .with_cached_root("folder_1".into())?;
            assert!(drive.ensure_root_folder().is_err());
            Ok(())
        })?;
        assert_eq!(requests[0].url.path(), "/drive/v3/files/folder_1");
        assert!(requests.iter().all(|r| r.method == "GET"));
    }
    Ok(())
}

#[test]
fn pinned_attempt_rejects_a_replacement_on_lookup_and_upload_recovery() -> Result<()> {
    for upload in [false, true] {
        let replacement = || {
            ok(
                json!({"files":[{"id":"other","name":"PowlShaw","appProperties":{"powlshawRoot":"v3"}}]}),
            )
        };
        let mut replies = vec![root()];
        if upload {
            replies.push(ok(json!({"files":[]})));
        }
        replies.extend([(404, vec![]), (404, vec![]), replacement()]);
        // A subsequent worker must not adopt the rejected folder either.
        replies.extend([(404, vec![]), replacement()]);
        let requests = exchange(replies, |port| {
            let mut drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
            assert_eq!(drive.pin_root_folder()?, "folder_1");
            let error = if upload {
                drive.put_new("x", b"data").unwrap_err()
            } else {
                drive.list("").unwrap_err()
            };
            assert_eq!(error.to_string(), "root_missing");
            assert_eq!(drive.delete("x").unwrap_err().to_string(), "root_missing");
            Ok(())
        })?;
        assert_eq!(
            requests.iter().filter(|r| r.method == "POST").count(),
            usize::from(upload)
        );
        assert!(requests.iter().all(|r| r.method != "DELETE"));
    }
    Ok(())
}

#[test]
fn pinned_attempt_can_retry_a_transient_lookup_in_the_same_root() -> Result<()> {
    let requests = exchange(
        vec![
            root(),
            (404, vec![]),
            ok(root_metadata()),
            root(),
            ok(json!({"files":[]})),
        ],
        |port| {
            let mut drive = GoogleDriveRemote::loopback(port, "test".into(), None)?;
            drive.pin_root_folder()?;
            assert!(drive.list("")?.is_empty());
            Ok(())
        },
    )?;
    assert_eq!(requests[1].url, requests[4].url);
    Ok(())
}

#[test]
fn stale_cached_root_and_parent_404_rediscover_without_reusing_old_media() -> Result<()> {
    let replies = vec![
        (404, vec![]),
        root(),
        ok(json!({"files":[{"id":"old","name":"x"}]})),
        (404, vec![]),
        (404, vec![]),
        ok(
            json!({"files":[{"id":"newroot","name":"PowlShaw","appProperties":{"powlshawRoot":"v3"}}]}),
        ),
        ok(json!({"files":[]})),
        ok(json!({"files":[]})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?
            .with_cached_root("stale".into())?;
        assert_eq!(drive.list("")?, ["x"]);
        assert!(drive.list("vault/books/")?.is_empty());
        assert!(drive.get("x").unwrap_err().is::<CloudObjectMissing>());
        Ok(())
    })?;
    assert_eq!(requests[0].url.path(), "/drive/v3/files/stale");
    assert_eq!(requests[4].url.path(), "/drive/v3/files/folder_1");
    for request in &requests[6..] {
        assert!(request.query("q").starts_with("'newroot' in parents"));
    }
    assert!(requests.iter().all(|r| r.method == "GET"));
    Ok(())
}

#[test]
fn forbidden_reasons_are_distinct_and_never_echo_provider_diagnostics() -> Result<()> {
    for (reason, code) in [
        ("insufficientPermissions", "insufficient_scope"),
        ("ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficient_scope"),
        ("insufficientFilePermissions", "file_permission"),
        ("userRateLimitExceeded", "rate_limited"),
        ("storageQuotaExceeded", "storage_quota"),
    ] {
        let details = if reason.contains('_') {
            "details"
        } else {
            "errors"
        };
        let body = json!({"error":{(details):[{"reason":reason}],"message":"do not echo"}});
        exchange(vec![(403, body.to_string().into_bytes())], |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            let error = drive.test_connection().unwrap_err();
            assert_eq!(
                error.downcast_ref::<gdrive::DriveHttpError>().unwrap().code,
                code
            );
            assert!(!format!("{error:?}").contains("do not echo"));
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn excessive_retry_after_is_reported_instead_of_blocking() -> Result<()> {
    for status in [429, 503] {
        exchange_observed(
            vec![(status, vec![])],
            || Some(120),
            |port| {
                let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
                let error = drive
                    .test_connection()
                    .unwrap_err()
                    .downcast::<gdrive::DriveHttpError>()?;
                assert_eq!(error.retry_after, Some(120));
                assert_eq!(error.status, status);
                assert!(error.to_string().contains("retry_after=120"));
                Ok(())
            },
        )?;
    }
    Ok(())
}

#[test]
fn expired_pagination_restarts_cleanly_and_sorts_numeric_journal_positions() -> Result<()> {
    let prefix = "vault/journals/device/";
    let keys = ["1-2-a", "1-2-b", "1-10-a", "2-1-a", "10-1-a"]
        .map(|suffix| format!("{prefix}{suffix}.ndjson"));
    let files: Vec<_> = keys
        .iter()
        .enumerate()
        .rev()
        .map(|(index, key)| json!({"id":index.to_string(),"name":key}))
        .collect();
    let replies = vec![
        root(),
        ok(
            json!({"files":[{"id":"obsolete","name":format!("{prefix}1-1-x.ndjson")}],"nextPageToken":"more"}),
        ),
        (410, vec![]),
        ok(json!({"files":files})),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
        assert_eq!(drive.list(prefix)?, keys);
        Ok(())
    })?;
    assert_eq!(requests[1].url, requests[3].url);
    Ok(())
}

#[test]
fn stale_media_retries_by_exact_name_and_replaces_the_cached_id() -> Result<()> {
    for status in [404, 410] {
        let replies = vec![
            root(),
            ok(json!({"files":[{"id":"stale","name":"x"}]})),
            (status, vec![]),
            ok(json!({"files":[{"id":"current","name":"x"}]})),
            (200, vec![4]),
            (200, vec![4]),
        ];
        let requests = exchange(replies, |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            assert_eq!(drive.list("")?, ["x"]);
            assert_eq!(drive.get("x")?, [4]);
            assert_eq!(drive.get("x")?, [4]);
            Ok(())
        })?;
        assert_eq!(
            requests[3].query("q"),
            "'folder_1' in parents and name='x' and trashed=false"
        );
        assert_eq!(requests[4].url.path(), "/drive/v3/files/current");
        assert_eq!(requests[5].url, requests[4].url);
    }
    Ok(())
}

#[test]
fn duplicate_delete_preserves_both_objects_on_conflict() -> Result<()> {
    let replies = vec![
        root(),
        ok(json!({"files":[{"name":"x","id":"a"},{"name":"x","id":"b"}]})),
        (200, vec![1]),
        (200, vec![2]),
    ];
    let requests = exchange(replies, |port| {
        let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
        assert_eq!(drive.delete("x").unwrap_err().to_string(), "cloud conflict");
        Ok(())
    })?;
    assert!(requests.iter().all(|r| r.method == "GET"));
    Ok(())
}

#[test]
fn ambiguous_multipart_checks_actual_bytes_before_another_create() -> Result<()> {
    for (status, bytes) in [(DROP_CONNECTION, 1), (503, 2), (200, 1)] {
        let replies = vec![
            root(),
            ok(json!({"files":[]})),
            (status, vec![]),
            ok(json!({"files":[{"id":"committed","name":"x"}]})),
            (200, vec![bytes]),
        ];
        let requests = exchange(replies, |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            let result = drive.put_new("x", &[1]);
            if bytes == 1 {
                result?;
            } else {
                assert_eq!(result.unwrap_err().to_string(), "cloud conflict");
            }
            Ok(())
        })?;
        assert_eq!(requests.iter().filter(|r| r.method == "POST").count(), 1);
        assert_eq!(requests[1].query("q"), requests[3].query("q"));
        assert_eq!(requests[4].url.path(), "/drive/v3/files/committed");
    }
    Ok(())
}

#[test]
fn multipart_retries_once_only_after_confirmed_absence() -> Result<()> {
    let empty = ok(json!({"files":[]}));
    let replies = vec![
        root(),
        empty.clone(),
        (429, vec![]),
        empty.clone(),
        (503, vec![]),
        empty,
    ];
    let requests = exchange_observed(
        replies,
        || Some(0),
        |port| {
            let drive = GoogleDriveRemote::loopback(port, "<REDACTED>".into(), None)?;
            let error = drive
                .put_new("x", &[1])
                .unwrap_err()
                .downcast::<gdrive::DriveHttpError>()?;
            assert_eq!(error.status, 503);
            assert_eq!(error.retry_after, Some(0));
            Ok(())
        },
    )?;
    assert_eq!(requests[2].body, requests[4].body);
    assert_eq!(requests[1].url, requests[3].url);
    assert_eq!(requests[1].url, requests[5].url);
    Ok(())
}
