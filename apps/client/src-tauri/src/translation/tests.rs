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
    assert!(p.endpoint().is_err());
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
