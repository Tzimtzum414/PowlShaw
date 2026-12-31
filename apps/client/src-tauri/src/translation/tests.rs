use super::*;

#[test]
fn streaming_fragments_are_never_cached_before_completion() -> Result<()> {
    struct Streaming;
    impl Transport for Streaming {
        fn post(&self, _: Value) -> Result<(u16, Value)> {
            unreachable!()
        }
        fn stream(
            &self,
            _: Value,
            delta: &mut dyn FnMut(&str) -> Result<()>,
        ) -> Result<(u16, Value)> {
            let stream = concat!(
                ": heartbeat\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\n",
                "data: [DONE]\n\n"
            );
            let full = provider::read_stream(stream.as_bytes(), delta)?;
            Ok((200, json!({"choices":[{"message":{"content":full}}]})))
        }
    }
    let (db, mut r) = fixture()?;
    r.paragraphs.truncate(1);
    let job = start(None, "stream", &r)?;
    let mut events = Vec::new();
    scheduler::dispatch(
        &db,
        &profile(),
        &r,
        &job,
        || Ok(Streaming),
        |v| {
            if v["done"] == false {
                assert_eq!(
                    db.query_row("SELECT count(*) FROM translation_cache", [], |r| r
                        .get::<_, usize>(0))
                        .unwrap(),
                    0
                );
            }
            events.push(v);
        },
    )?;
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["text"], "你");
    assert_eq!(events[1]["text"], "好");
    assert_eq!(events[2]["text"], "你好");
    assert_eq!(events[2]["done"], true);
    assert_eq!(clear_cache(&db, None, None)?, 1);
    assert!(provider::read_stream(&b"data: {}\n"[..], &mut |_| Ok(())).is_err());
    Ok(())
}

#[test]
fn profile_switch_and_endpoint_change_do_not_reuse_secrets() -> Result<()> {
    let (db, _) = fixture()?;
    let mut store = ps_keystore::MemoryStore::default();
    let mut a = profile();
    let mut b = profile();
    b.id = "alternate".into();
    save_profile(&db, &mut store, &a, Some("first-key"))?;
    save_profile(&db, &mut store, &b, Some("second-key"))?;
    select_profile(&db, &b.id)?;
    let selected = profiles(&db, &store)?;
    assert_eq!(selected.iter().filter(|v| v["active"] == true).count(), 1);
    assert_eq!(
        selected.iter().find(|v| v["active"] == true).unwrap()["id"],
        b.id
    );
    assert!(select_profile(&db, "unknown").is_err());
    let slot = a.slot();
    a.base_url = "https://another.example.org/v1".into();
    save_profile(&db, &mut store, &a, None)?;
    assert_eq!(store.get(&slot)?, None);
    assert_eq!(store.get(&a.slot())?, None);
    assert_eq!(store.get(&b.slot())?.as_deref(), Some("second-key"));
    assert_eq!(profiles(&db, &store)?[0]["active"], true);
    Ok(())
}

#[test]
fn stale_generation_and_taken_down_never_send_or_publish() -> Result<()> {
    let (db, mut r) = fixture()?;
    let first = start(None, "reader", &r)?;
    r.generation += 1;
    let next = start(None, "reader", &r)?;
    let blocked = |job: &crate::jobs::Job| {
        scheduler::dispatch(
            &db,
            &profile(),
            &r,
            job,
            || -> Result<Mock> { panic!("unexpected provider connection") },
            |_| panic!("unexpected delta"),
        )
        .unwrap_err()
        .to_string()
    };
    assert_eq!(blocked(&first), "cancelled");
    db.execute("UPDATE local_books SET status='taken_down'", [])?;
    assert_eq!(blocked(&next), "book_taken_down");
    Ok(())
}
use provider::Transport;
use std::sync::{
    Barrier,
    atomic::{AtomicUsize, Ordering},
};
fn profile() -> Profile {
    serde_json::from_value(json!({"id":"test","protocol":"openai","model":"mock","baseUrl":"https://api.example.org/v1","targetLanguage":"zh-TW","concurrency":2})).unwrap()
}
fn fixture() -> Result<(Connection, Request)> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE local_books(id TEXT PRIMARY KEY,source_kind TEXT,status TEXT,enrolled INTEGER);
        INSERT INTO local_books VALUES('b','reading_book','concluded',1);
        CREATE TABLE denied_local_books(id TEXT);")?;
    ensure_schema(&db)?;
    ensure_schema(&db)?;
    let request = serde_json::from_value(
        json!({"generation":1,"bookId":"b","chapterKey":"c","mode":"visible","targetLanguage":"zh-TW","paragraphs":[
        {"paragraphIndex":0,"text":"hi"},{"paragraphIndex":1,"text":"bye"},{"paragraphIndex":2,"text":"more"}]}),
    )?;
    Ok((db, request))
}
struct Mock(u16);
impl Transport for Mock {
    fn post(&self, body: Value) -> Result<(u16, Value)> {
        let res = if body["model"] == "mock" {
            assert_eq!(body["messages"][1]["role"], "user");
            json!({"choices":[{"message":{"content":"translated"}}]})
        } else {
            assert_eq!(body["target_lang"], "ZH-HANT");
            assert_eq!(body["text"][0], "hi");
            json!({"translations":[{"text":"translated"}]})
        };
        Ok((self.0, res))
    }
}
#[test]
fn protocols_and_errors() -> Result<()> {
    let mut p = profile();
    for (http, code) in [
        (401, "authentication_failed"),
        (404, "model_not_found"),
        (429, "rate_limited"),
        (504, "timeout"),
        (407, "network_or_proxy_error"),
    ] {
        assert_eq!(
            provider::translate(&Mock(http), &p, "hi", "zh-TW")
                .unwrap_err()
                .to_string(),
            code
        );
    }
    p.protocol = "deepl".into();
    assert_eq!(
        provider::translate(&Mock(200), &p, "hi", "zh-TW")?,
        "translated"
    );
    p.base_url = "http://127.0.0.1:5000".into();
    p.endpoint()?;
    p.allow_local = true;
    p.endpoint()?;
    for bad in [
        "https://169.254.169.254",
        "http://metadata.google.internal",
        "https://[::ffff:169.254.169.254]",
        "https://user:pass@api.example.org",
    ] {
        p.base_url = bad.into();
        assert!(p.endpoint().is_err());
    }
    Ok(())
}
#[test]
fn private_settings_and_revocation_before_cache() -> Result<()> {
    let (db, r) = fixture()?;
    let mut store = ps_keystore::MemoryStore::default();
    let p = profile();
    save_profile(&db, &mut store, &p, Some("my-secret"))?;
    let list = profiles(&db, &store)?;
    assert_eq!(list[0]["hasApiKey"], true);
    assert!(!json!(list).to_string().contains("my-secret"));
    set_book(&db, "b", "translation_only", "ja")?;
    assert_eq!(book(&db, "b")?.unwrap().1, "ja");
    let job = start(None, "settings", &r)?;
    let mut events = vec![];
    scheduler::dispatch(&db, &p, &r, &job, || Ok(Mock(200)), |v| events.push(v))?;
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["text"], "translated");
    let cached = || {
        scheduler::dispatch(
            &db,
            &p,
            &r,
            &job,
            || -> Result<Mock> { panic!("unexpected HTTP") },
            |_| {},
        )
    };
    cached()?;
    db.execute("INSERT INTO denied_local_books VALUES('b')", [])?;
    assert_eq!(cached().unwrap_err().to_string(), "book_taken_down");
    assert_eq!(clear_cache(&db, Some("b"), Some("test"))?, 3);
    Ok(())
}
#[test]
fn bounded_wave_drops_cancelled_results() -> Result<()> {
    struct Slow<'a>(&'a Barrier, &'a AtomicUsize, &'a str);
    impl Transport for Slow<'_> {
        fn post(&self, body: Value) -> Result<(u16, Value)> {
            self.1.fetch_add(1, Ordering::SeqCst);
            self.0.wait();
            crate::jobs::JOBS.job_cancel(self.2);
            Mock(200).post(body)
        }
    }
    let (db, r) = fixture()?;
    let job = start(None, "cancel", &r)?;
    let barrier = Barrier::new(2);
    let count = AtomicUsize::new(0);
    let result = scheduler::dispatch(
        &db,
        &profile(),
        &r,
        &job,
        || Ok(Slow(&barrier, &count, &job.id)),
        |_| panic!("cancelled delta"),
    );
    assert!(result.is_err());
    assert_eq!(count.load(Ordering::SeqCst), 2);
    assert_eq!(clear_cache(&db, None, None)?, 0);
    Ok(())
}

#[test]
fn endpoints_and_models() -> Result<()> {
    let mut p = profile();
    for (kind, base, expected, models) in [
        (
            "openai-compatible",
            "",
            "/v1/chat/completions",
            "/v1/models",
        ),
        (
            "openai-compatible",
            "/v1/",
            "/v1/chat/completions",
            "/v1/models",
        ),
        (
            "openai-compatible",
            "/chat/completions",
            "/chat/completions",
            "/models",
        ),
        (
            "openai-compatible",
            "/v1/chat/completions",
            "/v1/chat/completions",
            "/v1/models",
        ),
        (
            "openai-compatible",
            "/v1beta/openai",
            "/v1beta/openai/chat/completions",
            "/v1beta/openai/models",
        ),
        ("anthropic", "", "/v1/messages", "/v1/models"),
        ("anthropic", "/v1/messages", "/v1/messages", "/v1/models"),
        (
            "gemini",
            "/v1beta/models",
            "/v1beta/models/mock:generateContent",
            "/v1beta/models",
        ),
        ("deepl", "/v2", "/v2/translate", "/v2/models"),
    ] {
        p.protocol = kind.into();
        p.base_url = format!("https://example.org{base}");
        assert_eq!(p.endpoint()?.path(), expected);
        assert_eq!(p.models_url()?.path(), models);
    }
    assert_eq!(
        list_models(&p, &ps_keystore::MemoryStore::default())?,
        ["deepl-free", "deepl-pro"]
    );
    for kind in ["openai-compatible", "anthropic"] {
        assert_eq!(
            provider::model_ids(kind, &json!({"data":[{"id":"b"},{"id":"a"},{"id":"b"}]})),
            ["a", "b"]
        );
    }
    assert_eq!(
        provider::model_ids(
            "gemini",
            &json!({"models":[{"name":"models/flash","supportedGenerationMethods":["generateContent"]},{"name":"models/embed","supportedGenerationMethods":["embedContent"]}]})
        ),
        ["flash"]
    );
    Ok(())
}
#[test]
fn stream_and_plain_responses() -> Result<()> {
    for wire in [
        "data: {\"choices\":[{\"delta\":{\"content\":\"<thi\"}}]}\ndata: {\"choices\":[{\"delta\":{\"content\":\"nk>secret</think>你好\"},\"finish_reason\":\"STOP\"}]}\ndata: {\"choices\":[]}\ndata: [DONE]",
        "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"},\"finish_reason\":null}]}",
        "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"},\"finish_reason\":\"length\"}]}",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"你好\"}}\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"}}",
        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"private\"},{\"text\":\"你好\"}]},\"finishReason\":\"STOP\"}]}",
        r#"{"choices":[{"message":{"content":"你好"}}]}"#,
        r#"{"content":[{"type":"text","text":"你好"}]}"#,
        r#"{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}"#,
        r#"{"translations":[{"text":"你好"}]}"#,
    ] {
        let mut rendered = String::new();
        assert_eq!(
            provider::read_stream(wire.as_bytes(), &mut |s| {
                rendered.push_str(s);
                Ok(())
            })?,
            "你好"
        );
        assert_eq!(rendered, "你好");
    }
    assert!(
        provider::read_stream(
            b"data: {\"choices\":[]}\ndata: [DONE]".as_slice(),
            &mut |_| Ok(())
        )
        .is_err()
    );
    Ok(())
}
#[test]
fn live_routes_and_key_migration() -> Result<()> {
    let mut cfg = crate::sync::management::updater_config();
    cfg.proxy_mode = ps_sync_byos::ProxyMode::Direct;
    assert!(provider::pin_dns(&cfg, false));
    assert!(!provider::pin_dns(&cfg, true));
    cfg.proxy_mode = ps_sync_byos::ProxyMode::Custom;
    cfg.weak_network_mode = true;
    cfg.proxy_url = Some("socks5h://127.0.0.1:7890".into());
    assert!(!provider::pin_dns(&cfg, false));
    let (db, r) = fixture()?;
    let first = start(None, "parallel", &r)?;
    let second = start(None, "parallel", &r)?;
    assert!(!first.cancelled() && !second.cancelled());
    first.finish(Ok(Value::Null));
    second.finish(Ok(Value::Null));
    let mut store = ps_keystore::MemoryStore::default();
    let mut p = profile();
    save_profile(&db, &mut store, &p, Some("secret"))?;
    let old = p.slot();
    p.base_url.push('/');
    save_profile(&db, &mut store, &p, None)?;
    assert_eq!(store.get(&p.slot())?.as_deref(), Some("secret"));
    assert_eq!(store.get(&old)?, None);
    delete_profile(&db, &mut store, &p.id)?;
    assert!(profiles(&db, &store)?.is_empty());
    assert_eq!(store.get(&p.slot())?, None);
    Ok(())
}
#[test]
fn retries_are_bounded_and_cancellable() {
    struct Busy(AtomicUsize);
    impl Transport for Busy {
        fn post(&self, _: Value) -> Result<(u16, Value)> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok((502, Value::Null))
        }
    }
    let busy = Busy(AtomicUsize::new(0));
    let res = provider::translate_checked(&busy, &profile(), "hello", "en", None, || {
        ensure!(busy.0.load(Ordering::SeqCst) == 0, "cancelled");
        Ok(())
    });
    assert_eq!(res.unwrap_err().to_string(), "cancelled");
    assert_eq!(busy.0.load(Ordering::SeqCst), 1);
    assert!(provider::translate(&busy, &profile(), "hello", "en").is_err());
    assert_eq!(busy.0.load(Ordering::SeqCst), 4);
}

#[test]
fn selection_utf16_preserves_exact_boundaries() {
    use crate::v38_commands::slice_utf16;
    assert_eq!(slice_utf16("前𝄞后", 1, 3).as_deref(), Some("𝄞"));
    assert_eq!(slice_utf16("前𝄞后", 3, 4).as_deref(), Some("后"));
    assert!(slice_utf16("前𝄞后", 2, 3).is_none());
    assert!(slice_utf16("前𝄞后", 0, 2).is_none());
}

// One-shot loopback fixture. No service keys, network access or global proxy mutations.
fn serve(response: String) -> Result<(String, std::thread::JoinHandle<Result<String>>)> {
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        time::Duration,
    };
    let socket = TcpListener::bind("127.0.0.1:0")?;
    let url = format!("http://{}", socket.local_addr()?);
    let server = std::thread::spawn(move || {
        socket.set_nonblocking(true)?;
        let started = std::time::Instant::now();
        let mut stream = loop {
            match socket.accept() {
                Ok((stream, _)) => break stream,
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        && started.elapsed() < Duration::from_secs(8) =>
                {
                    std::thread::sleep(Duration::from_millis(10))
                }
                Err(e) => return Err(e.into()),
            }
        };
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(Duration::from_secs(4)))?;
        let mut reader = BufReader::new(&stream);
        let mut request = String::new();
        while !request.ends_with("\r\n\r\n") {
            ensure!(reader.read_line(&mut request)? > 0, "incomplete_headers");
        }
        let length = request
            .lines()
            .find_map(|l| {
                l.to_ascii_lowercase()
                    .strip_prefix("content-length:")?
                    .trim()
                    .parse::<usize>()
                    .ok()
            })
            .unwrap_or(0);
        let mut body = vec![0; length];
        reader.read_exact(&mut body)?;
        request.push_str(&String::from_utf8(body)?);
        let content_type = if response.starts_with("data:") {
            "text/event-stream"
        } else {
            "application/json"
        };
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
            response.len()
        )?;
        Ok(request)
    });
    Ok((url, server))
}
#[test]
fn native_protocols_send_expected_headers_and_bodies() -> Result<()> {
    for (kind, path, header, reply) in [
        (
            "openai-compatible",
            "/v1/chat/completions",
            "authorization: Bearer dummy",
            r#"{"choices":[{"message":{"content":"ok"}}]}"#,
        ),
        (
            "anthropic",
            "/v1/messages",
            "x-api-key: dummy",
            r#"data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}"#,
        ),
        (
            "gemini",
            "/v1beta/models/mock:streamGenerateContent?alt=sse",
            "x-goog-api-key: dummy",
            r#"data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}"#,
        ),
        (
            "deepl",
            "/v2/translate",
            "authorization: DeepL-Auth-Key dummy",
            r#"{"translations":[{"text":"ok"}]}"#,
        ),
    ] {
        let (url, server) = serve(reply.into())?;
        let mut p = profile();
        p.protocol = kind.into();
        p.base_url = url;
        let mut store = ps_keystore::MemoryStore::default();
        store.set(&p.slot(), "dummy")?;
        let http = provider::connect(&p, &store)?;
        let translated = provider::translate_checked(
            &http,
            &p,
            "hello",
            "en",
            Some(&mut |_| Ok(())),
            || Ok(()),
        )?;
        assert_eq!(translated, "ok");
        let wire = server.join().unwrap()?;
        assert!(wire.starts_with(&format!("POST {path} HTTP/1.1")));
        assert!(wire.contains(header));
        let body: Value = serde_json::from_str(wire.split_once("\r\n\r\n").unwrap().1)?;
        match kind {
            "anthropic" => {
                assert!(wire.contains("anthropic-version: 2023-06-01"));
                assert_eq!(body["messages"][0]["content"], "hello");
            }
            "gemini" => {
                assert_eq!(body["contents"][0]["parts"][0]["text"], "hello");
                assert!(body.get("stream").is_none());
            }
            "deepl" => assert_eq!(body["target_lang"], "EN"),
            _ => assert_eq!(body["stream"], true),
        }
    }
    Ok(())
}
#[test]
fn custom_proxy_receives_hostname_without_local_resolution() -> Result<()> {
    let (url, server) = serve(r#"{"choices":[{"message":{"content":"ok"}}]}"#.into())?;
    let mut p = profile();
    p.base_url = "https://translation.invalid".into();
    let mut store = ps_keystore::MemoryStore::default();
    store.set(&p.slot(), "dummy")?;
    let cfg = ps_sync_byos::NetworkConfig {
        proxy_mode: ps_sync_byos::ProxyMode::Custom,
        proxy_url: Some(url),
        weak_network_mode: true,
    };
    let client = provider::Http::with_config(&p, &store, p.endpoint()?, cfg)?;
    // Fake CONNECT proxy closes before TLS. Verify the host reached the proxy first.
    assert!(client.post(json!({})).is_err());
    let wire = server.join().unwrap()?;
    assert!(wire.starts_with("CONNECT translation.invalid:443 "));
    assert!(!wire.contains("dummy"));
    Ok(())
}

#[test]
fn listing_does_not_require_an_existing_model_or_leak_keys_in_urls() -> Result<()> {
    for (kind, path, header, reply) in [
        (
            "openai-compatible",
            "/v1/models",
            "authorization: Bearer dummy",
            r#"{"data":[{"id":"mock"}]}"#,
        ),
        (
            "anthropic",
            "/v1/models",
            "x-api-key: dummy",
            r#"{"data":[{"id":"mock"}]}"#,
        ),
        (
            "gemini",
            "/v1beta/models",
            "x-goog-api-key: dummy",
            r#"{"models":[{"name":"models/mock","supportedGenerationMethods":["generateContent"]}]}"#,
        ),
    ] {
        let (url, server) = serve(reply.into())?;
        let mut p = profile();
        p.protocol = kind.into();
        p.model.clear();
        p.base_url = url;
        let mut store = ps_keystore::MemoryStore::default();
        store.set(&p.slot(), "dummy")?;
        assert_eq!(list_models(&p, &store)?, ["mock"]);
        let wire = server.join().unwrap()?;
        assert!(wire.starts_with(&format!("GET {path} HTTP/1.1")));
        assert!(wire.contains(header));
    }
    Ok(())
}
