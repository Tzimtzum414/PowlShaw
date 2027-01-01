//! Exercise the same bridge used by both snapshots and single-entity replay.
use anyhow::Result;
use ps_sync_byos::extensions::{
    self, ExtensionPolicy,
    habits::{self, apply_habits, export_habits},
    journal::{
        ExtensionEntityKind, ExtensionOpKind, ExtensionOperation, ExtensionStream, acknowledge,
        capture_snapshot, outgoing, pack_segments, replay_segment,
    },
    translation::{PortableProxyPreference, RuntimeProxy},
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

fn database() -> Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
         CREATE TABLE preferences(scope_key TEXT,target_kind TEXT,target_id TEXT,key TEXT,
           value_json TEXT,revision INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY(scope_key,target_kind,target_id,key));
         CREATE TABLE translation_profiles(id TEXT PRIMARY KEY,config TEXT,active INTEGER);
         CREATE TABLE translation_book_settings(book_id TEXT PRIMARY KEY,mode TEXT,target_lang TEXT);
         CREATE TABLE local_books(id TEXT PRIMARY KEY,availability TEXT,status TEXT);
         CREATE TABLE dictionaries(id TEXT PRIMARY KEY,name TEXT,format TEXT,relative_path TEXT,
           enabled INTEGER,sort_order INTEGER,word_count INTEGER,created_at INTEGER);
         CREATE TABLE dictionary_catalog_v1(id TEXT PRIMARY KEY,display_name TEXT,source_name TEXT,
           format TEXT,byte_size INTEGER,content_digest TEXT,enabled INTEGER,sort_order INTEGER);",
    )?;
    Ok(db)
}

fn profile() -> Value {
    json!({"id":"demo","protocol":"openai-compatible","name":"Demo","model":"sample",
        "baseUrl":"https://service.invalid/v1","targetLanguage":"zh-CN"})
}

fn save(db: &Connection, p: &Value) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO translation_profiles VALUES('demo',?1,1)",
        [p.to_string()],
    )?;
    Ok(())
}

fn setting(db: &Connection, key: &str, data: Value) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO client_settings VALUES(?1,?2)",
        params![key, data.to_string()],
    )?;
    Ok(())
}

fn transfer(a: &Connection, b: &Connection, stream: ExtensionStream) -> Result<Vec<u8>> {
    let policy = ExtensionPolicy::default();
    let segment = outgoing(a, "device", stream, "writer")?.unwrap();
    let bytes = segment.bytes()?;
    let path = segment.path()?;
    assert!(replay_segment(b, "device", &path, &bytes, policy)? > 0);
    assert_eq!(replay_segment(b, "device", &path, &bytes, policy)?, 0);
    Ok(bytes)
}

fn replay_delete(db: &Connection, kind: ExtensionEntityKind, id: &str) -> Result<()> {
    let writer = format!("eraser-{kind:?}");
    let op = ExtensionOperation {
        schema_version: 1,
        operation_id: format!("delete-{kind:?}-{id}"),
        entity_kind: kind,
        entity_id: id.into(),
        writer: writer.clone(),
        generation: 2,
        parents: vec![],
        operation: ExtensionOpKind::Delete,
        payload: Value::Null,
    };
    let segment = pack_segments(kind.stream(), &writer, 1, &[op])?.remove(0);
    let path = segment.path()?;
    let bytes = segment.bytes()?;
    for expected in [1, 0] {
        assert_eq!(
            replay_segment(db, "device", &path, &bytes, ExtensionPolicy::default())?,
            expected
        );
    }
    Ok(())
}

#[test]
fn native_proxy_round_trips_without_addresses_or_activation() -> Result<()> {
    use PortableProxyPreference::*;
    for (input, expected) in [
        (None, System),
        (Some(json!({"mode":"system"})), System),
        (
            Some(json!({"proxyMode":"direct","weakNetworkMode":true})),
            Direct,
        ),
        (Some(json!("followApp")), FollowApp),
        (Some(json!("follow_app")), FollowApp),
        (Some(json!({"inheritFromUpdater":true})), FollowApp),
        (Some(json!({"mode":"inherit"})), FollowApp),
        (
            Some(json!({"mode":"custom","url":"http://synthetic-proxy.invalid:8888"})),
            FollowApp,
        ),
    ] {
        let (a, b) = (database()?, database()?);
        let mut p = profile();
        if let Some(proxy) = input {
            p["proxy"] = proxy;
        }
        save(&a, &p)?;
        capture_snapshot(&a, "device", "writer", ExtensionPolicy::default())?;
        let bytes = transfer(&a, &b, ExtensionStream::Translation)?;
        let wire = std::str::from_utf8(&bytes)?;
        assert!(!wire.contains("synthetic-proxy") && !wire.contains("weakNetworkMode"));
        let raw: String = b.query_row(
            "SELECT config FROM translation_profiles WHERE active=0",
            [],
            |r| r.get(0),
        )?;
        let config: Value = serde_json::from_str(&raw)?;
        assert!(config["proxy"].is_object());
        RuntimeProxy::parse(&config["proxy"])?;
        assert_eq!(config["proxy"], expected.runtime());
        assert_eq!(
            extensions::translation::export_portable_profiles(&b)?[0].proxy,
            expected
        );
    }
    Ok(())
}

#[test]
fn sensitive_text_fails_closed_and_local_endpoints_never_enter_segments() -> Result<()> {
    let db = database()?;
    let policy = ExtensionPolicy::default();
    for (field, marked) in [
        ("systemPrompt", "Authorization%3A%20<REDACTED>"),
        ("model", "api_key=<REDACTED>"),
        ("name", "token: <REDACTED>"),
        ("systemPrompt", "file:///scratch/<REDACTED>"),
        ("baseUrl", "https://service.invalid/v1?token=<REDACTED>"),
        (
            "baseUrl",
            "https://service.invalid/api%5Fkey%3D%3CREDACTED%3E",
        ),
        ("baseUrl", "https://127.0.0.1/<REDACTED>"),
        ("baseUrl", "https://device.local/<REDACTED>"),
    ] {
        let mut value = profile();
        value[field] = json!(marked);
        save(&db, &value)?;
        match capture_snapshot(&db, "device", "writer", policy) {
            Err(error) => assert!(!format!("{error:#}").contains("REDACTED")),
            Ok(_) => {
                if let Some(segment) =
                    outgoing(&db, "device", ExtensionStream::Translation, "writer")?
                {
                    let bytes = segment.bytes()?;
                    let wire = std::str::from_utf8(&bytes)?;
                    assert!(!wire.contains("REDACTED") && !wire.contains("baseUrl"));
                }
            }
        }
    }
    let count: i64 = db.query_row(
        "SELECT count(*) FROM ext_ops WHERE operation_json LIKE '%REDACTED%'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(count, 0);
    Ok(())
}

#[test]
fn replay_updates_native_queries_without_overwriting_layout_files_or_endpoint() -> Result<()> {
    let (a, b) = (database()?, database()?);
    let policy = ExtensionPolicy::default();
    assert_eq!(capture_snapshot(&b, "device", "empty", policy)?, 0);
    setting(&b, "font_favorites_v1", json!([]))?;
    assert_eq!(capture_snapshot(&b, "device", "empty", policy)?, 0);
    save(&a, &profile())?;
    let mut local = profile();
    local["baseUrl"] = json!("https://local-choice.invalid/v1");
    save(&b, &local)?;
    a.execute_batch(
        "INSERT INTO translation_book_settings VALUES('keep','bilingual','en'),
            ('blocked','off','fr'),('removed','translation_only','zh');
         INSERT INTO local_books VALUES('blocked','quarantine','ok'),('removed','ready','taken_down');
         INSERT INTO dictionary_catalog_v1 VALUES('pending','Words','Words','tsv',0,'',1,3),
            ('installed','Renamed','Words','tsv',0,'',0,2);",
    )?;
    b.execute_batch(
        "INSERT INTO dictionaries VALUES('installed','Old','tsv','device-only',1,0,100,1);",
    )?;
    setting(&a, "font_favorites_v1", json!(["wenkai", "sans"]))?;
    setting(
        &a,
        "font_recents_v1",
        json!([{"fontKey":"rounded","usedAt":7}]),
    )?;
    setting(
        &a,
        "font_groups_v1",
        json!([{"id":"one","name":"Group","members":["sans"]}]),
    )?;
    setting(
        &a,
        "reading_habits_v1",
        json!({"idlePauseMinutes":8,"defaultHighlightStyle":"wave",
        "preferredDictionaryIds":["pending"],"showAnnotationsByDefault":false,"localPath":"device-only"}),
    )?;
    setting(&b, "reading_habits_v1", json!({"localOnly":7}))?;
    setting(
        &b,
        "typography",
        json!({"fontKey":"sans","fontSizePx":20,
        "marginLevel":3,"spreadColumns":2,"pageTurnMode":"scroll"}),
    )?;
    let source = json!({"version":2,"font":{"family":"wenkai","weight":550,"publisherMode":"body",
        "size":38},"layout":{"columns":"double"}});
    let target = json!({"version":2,"font":{"family":"sans","size":21},
        "layout":{"columns":"single","margins":{"top":8}},"navigation":{"turnMode":"scroll"}});
    for (db, data) in [(&a, source), (&b, target.clone())] {
        db.execute(
            "INSERT INTO preferences(scope_key,target_kind,target_id,key,value_json)
             VALUES('device','global','reader','typography.v2',?1)",
            [data.to_string()],
        )?;
    }
    assert!(capture_snapshot(&a, "device", "writer", policy)? > 0);
    assert_eq!(capture_snapshot(&a, "device", "writer", policy)?, 0);
    for stream in [
        ExtensionStream::Translation,
        ExtensionStream::Dictionaries,
        ExtensionStream::Fonts,
        ExtensionStream::Habits,
    ] {
        let bytes = transfer(&a, &b, stream)?;
        let wire = std::str::from_utf8(&bytes)?;
        for marker in [
            "device-only",
            "blocked",
            "removed",
            "columns",
            "turnMode",
            "margins",
            "localPath",
        ] {
            assert!(!wire.contains(marker));
        }
    }
    let raw: String = b.query_row(
        "SELECT config FROM translation_profiles WHERE active=1",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&raw)?, local);
    assert_eq!(
        extensions::export_extensions(&b, policy)?.profiles[0].base_url,
        "https://service.invalid/v1"
    );
    assert_eq!(
        extensions::translation::export_portable_profiles(&b)?[0].base_url,
        "https://local-choice.invalid/v1"
    );
    for query in [
        "SELECT count(*) FROM translation_book_settings WHERE book_id='keep' AND mode='bilingual' AND target_lang='en'",
        "SELECT count(*) FROM dictionary_catalog_v1 WHERE id='pending' AND sort_order=3 AND enabled=1",
        "SELECT count(*) FROM dictionaries WHERE id='installed' AND enabled=0 AND relative_path='device-only'",
        "SELECT count(*) FROM dictionaries",
    ] {
        assert_eq!(b.query_row(query, [], |r| r.get::<_, i64>(0))?, 1);
    }
    let get = |key| extensions::client_setting(&b, key).map(Option::unwrap);
    assert_eq!(get("font_favorites_v1")?, json!(["wenkai", "sans"]));
    assert_eq!(get("font_recents_v1")?, json!(["rounded"]));
    assert_eq!(get("font_groups_v1")?[0]["name"], "Group");
    let habits = get("reading_habits_v1")?;
    assert_eq!(
        get("typography")?,
        json!({"fontKey":"wenkai","fontSizePx":20,
        "marginLevel":3,"spreadColumns":2,"pageTurnMode":"scroll","defaultHighlightStyle":"wave"})
    );
    assert_eq!(habits["localOnly"], 7);
    assert_eq!(habits["idlePauseMinutes"], 8);
    let raw: String = b.query_row("SELECT value_json FROM preferences", [], |r| r.get(0))?;
    let applied: Value = serde_json::from_str(&raw)?;
    assert_eq!(applied["font"]["family"], "wenkai");
    assert_eq!(applied["font"]["publisherMode"], "smart");
    assert_eq!(applied["font"]["size"], 21);
    assert_eq!(applied["layout"], target["layout"]);
    assert_eq!(applied["navigation"], target["navigation"]);
    local["id"] = json!("mismatch");
    save(&b, &local)?;
    assert!(extensions::export_extensions(&b, policy).is_err());
    Ok(())
}

#[test]
fn quarantine_also_filters_previously_materialized_rows() -> Result<()> {
    let db = database()?;
    let policy = ExtensionPolicy::default();
    let bundle = extensions::ExtensionBundle {
        books: vec![extensions::translation::PortableBookTranslationV1 {
            book_id: "blocked".into(),
            mode: "off".into(),
            profile_id: None,
            target_language: Some("en".into()),
        }],
        ..Default::default()
    };
    extensions::apply_extensions(&db, bundle, policy)?;
    db.execute_batch("INSERT INTO local_books VALUES('blocked','quarantine','ok')")?;
    assert_eq!(capture_snapshot(&db, "device", "writer", policy)?, 0);
    Ok(())
}

#[test]
fn reading_habits_migrate_once_and_replay_zero_with_the_latest_style() -> Result<()> {
    let a = database()?;
    let b = database()?;
    setting(
        &a,
        habits::SETTINGS_KEY,
        json!({
            "preferredDictionaryIds":["local"],"showAnnotationsByDefault":false,
            "preferredTranslationProfile":"demo","localOnly":7,"defaultHighlightStyle":"wave"
        }),
    )?;
    assert_eq!(habits::save_idle_minutes(&a, 3, true)?, 3);
    assert_eq!(habits::save_idle_minutes(&a, 0, false)?, 0);
    assert_eq!(habits::save_idle_minutes(&a, 10, true)?, 0);
    assert!(extensions::client_setting(&a, "typography")?.is_none());
    setting(
        &a,
        "typography",
        json!({"defaultHighlightStyle":"line","fontSizePx":19}),
    )?;
    assert_eq!(export_habits(&a)?.unwrap().default_highlight_style, "line");
    habits::sync_highlight_style(&a)?;
    let local = extensions::client_setting(&a, habits::SETTINGS_KEY)?.unwrap();
    assert_eq!(local["defaultHighlightStyle"], "line");
    assert_eq!(local["localOnly"], 7);
    let raw: String = a.query_row("SELECT habits_json FROM reading_habits_ext", [], |r| {
        r.get(0)
    })?;
    assert_eq!(
        serde_json::from_str::<Value>(&raw)?,
        json!(export_habits(&a)?)
    );
    let policy = ExtensionPolicy::default();
    assert!(capture_snapshot(&a, "device", "writer", policy)? > 0);
    transfer(&a, &b, ExtensionStream::Habits)?;
    let mut incoming = export_habits(&b)?.unwrap();
    assert_eq!(incoming.idle_pause_minutes, Some(0));
    assert_eq!(incoming.preferred_dictionary_ids, ["local"]);
    assert_eq!(
        incoming.preferred_translation_profile.as_deref(),
        Some("demo")
    );
    assert!(!incoming.show_annotations_by_default);
    assert_eq!(
        extensions::client_setting(&b, "typography")?.unwrap()["defaultHighlightStyle"],
        "line"
    );
    incoming.idle_pause_minutes = None;
    apply_habits(&b, &incoming)?;
    assert_eq!(export_habits(&b)?.unwrap().idle_pause_minutes, None);
    Ok(())
}

#[test]
fn highlight_style_uses_native_fallback_and_clears_on_delete() -> Result<()> {
    let db = database()?;
    let layout =
        json!({"fontSizePx":19,"typographyV2":{"version":2,"layout":{"columns":"single"}}});
    let mut native = layout.clone();
    native["defaultHighlightStyle"] = json!("unknown");
    setting(&db, "typography", native.clone())?;
    assert!(export_habits(&db)?.is_none());
    native["defaultHighlightStyle"] = json!("line");
    setting(&db, "typography", native.clone())?;
    assert_eq!(export_habits(&db)?.unwrap().default_highlight_style, "line");
    setting(&db, habits::SETTINGS_KEY, json!({"idlePauseMinutes":9}))?;
    let mut prefs = export_habits(&db)?.unwrap();
    assert_eq!(prefs.idle_pause_minutes, Some(9));
    assert_eq!(prefs.default_highlight_style, "line");
    prefs.default_highlight_style = "wave".into();
    apply_habits(&db, &prefs)?;
    native["defaultHighlightStyle"] = json!("wave");
    assert_eq!(
        extensions::client_setting(&db, "typography")?,
        Some(native.clone())
    );

    for style in ["", "unknown", "underline"] {
        let mut invalid = prefs.clone();
        invalid.default_highlight_style = style.into();
        assert!(apply_habits(&db, &invalid).is_err());
    }
    assert_eq!(
        extensions::client_setting(&db, "typography")?,
        Some(native.clone())
    );
    native["defaultHighlightStyle"] = json!("fill");
    setting(&db, "typography", native)?;
    prefs.default_highlight_style = "fill".into();
    assert_eq!(export_habits(&db)?, Some(prefs));

    replay_delete(&db, ExtensionEntityKind::ReadingHabits, "default")?;
    assert_eq!(extensions::client_setting(&db, "typography")?, Some(layout));
    assert!(extensions::client_setting(&db, habits::SETTINGS_KEY)?.is_none());
    assert!(export_habits(&db)?.is_none());
    assert!(
        extensions::export_extensions(&db, ExtensionPolicy::default())?
            .habits
            .is_none()
    );
    Ok(())
}

#[test]
fn typography_failure_rolls_back_habits_and_tombstone() -> Result<()> {
    let db = database()?;
    setting(
        &db,
        habits::SETTINGS_KEY,
        json!({"defaultHighlightStyle":"fill"}),
    )?;
    let prefs = export_habits(&db)?.unwrap();
    apply_habits(&db, &prefs)?;
    db.execute_batch(
        "CREATE TRIGGER reject_style BEFORE UPDATE ON client_settings
         WHEN NEW.key='typography' BEGIN SELECT RAISE(ABORT,'blocked'); END;",
    )?;
    let mut changed = prefs.clone();
    changed.default_highlight_style = "line".into();
    assert!(apply_habits(&db, &changed).is_err());
    assert_eq!(export_habits(&db)?, Some(prefs.clone()));
    assert!(replay_delete(&db, ExtensionEntityKind::ReadingHabits, "default").is_err());
    assert_eq!(
        extensions::client_setting(&db, habits::SETTINGS_KEY)?,
        Some(json!(prefs))
    );
    let raw: String = db.query_row("SELECT habits_json FROM reading_habits_ext", [], |r| {
        r.get(0)
    })?;
    assert_eq!(serde_json::from_str::<Value>(&raw)?, json!(prefs));
    db.execute_batch("DROP TRIGGER reject_style")?;
    replay_delete(&db, ExtensionEntityKind::ReadingHabits, "default")?;
    assert!(export_habits(&db)?.is_none());
    Ok(())
}

#[test]
fn translation_and_dictionary_tombstones_remove_only_target_rows() -> Result<()> {
    use ExtensionEntityKind::{DictionaryCatalog, TranslationBook, TranslationProfile};
    let (a, b) = (database()?, database()?);
    let policy = ExtensionPolicy::default();
    save(&a, &profile())?;
    a.execute_batch(
        "INSERT INTO translation_book_settings VALUES('remove','bilingual','en'),('keep','off','fr');
         INSERT INTO dictionary_catalog_v1 VALUES('remove','First','First','tsv',0,'',1,1),
             ('keep','Second','Second','tsv',0,'',1,2);",
    )?;
    b.execute_batch(
        "INSERT INTO dictionaries VALUES('remove','First','tsv','local-a',1,1,10,1),
             ('keep','Second','tsv','local-b',1,2,20,1);",
    )?;
    extensions::apply_extensions(&b, extensions::export_extensions(&a, policy)?, policy)?;
    let before = extensions::export_extensions(&b, policy)?;
    assert_eq!(before.profiles.len(), 1);
    assert_eq!(
        before.selection.unwrap().profile_id.as_deref(),
        Some("demo")
    );
    assert_eq!(before.books.len(), 2);
    assert_eq!(before.dictionaries.len(), 2);

    replay_delete(&b, TranslationProfile, "demo")?;
    replay_delete(&b, TranslationBook, "remove")?;
    replay_delete(&b, DictionaryCatalog, "remove")?;
    for query in [
        "SELECT count(*) FROM translation_profiles",
        "SELECT count(*) FROM translation_book_settings WHERE book_id='remove'",
        "SELECT count(*) FROM translation_extension_profiles WHERE entity_id<>'keep'",
        "SELECT count(*) FROM dictionaries WHERE id='remove'",
        "SELECT count(*) FROM dictionary_catalog_v1 WHERE id='remove'",
        "SELECT count(*) FROM dictionary_catalog WHERE dictionary_id='remove'",
    ] {
        assert_eq!(
            b.query_row(query, [], |r| r.get::<_, i64>(0))?,
            0,
            "{query}"
        );
    }
    let path: String = b.query_row(
        "SELECT relative_path FROM dictionaries WHERE id='keep'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(path, "local-b");
    let after = extensions::export_extensions(&b, policy)?;
    assert!(after.profiles.is_empty() && after.selection.is_none());
    assert_eq!(after.books.len(), 1);
    assert_eq!(after.books[0].book_id, "keep");
    assert_eq!(after.dictionaries.len(), 1);
    assert_eq!(after.dictionaries[0].dictionary_id, "keep");
    Ok(())
}

#[test]
fn font_tombstones_preserve_layout_highlight_and_recents() -> Result<()> {
    let (a, b) = (database()?, database()?);
    let policy = ExtensionPolicy::default();
    setting(&a, "typography", json!({"fontKey":"wenkai"}))?;
    setting(&a, "font_favorites_v1", json!(["sans"]))?;
    setting(&a, "font_recents_v1", json!(["rounded"]))?;
    let layout = json!({"version":2,"font":{"size":21},"layout":{"columns":"single"}});
    let mut nested = layout.clone();
    nested["font"]["family"] = json!("sans");
    setting(&b, "typography.v2", nested.clone())?;
    setting(
        &b,
        "typography",
        json!({
            "fontKey":"sans","fontSizePx":21,"typographyV2":nested,"defaultHighlightStyle":"line"
        }),
    )?;
    extensions::apply_extensions(&b, extensions::export_extensions(&a, policy)?, policy)?;
    let before = extensions::export_extensions(&b, policy)?.fonts.unwrap();
    assert!(before.preference.is_some());
    assert_eq!(before.favorites.len(), 1);
    assert_eq!(before.recents.len(), 1);

    replay_delete(&b, ExtensionEntityKind::FontPreference, "default")?;
    assert_eq!(
        extensions::client_setting(&b, "typography.v2")?,
        Some(layout.clone())
    );
    assert_eq!(
        extensions::client_setting(&b, "typography")?,
        Some(json!({"fontSizePx":21,"typographyV2":layout,"defaultHighlightStyle":"line"}))
    );
    let raw: String = b.query_row("SELECT value_json FROM preferences", [], |r| r.get(0))?;
    assert_eq!(serde_json::from_str::<Value>(&raw)?, layout);
    assert_eq!(
        extensions::client_setting(&b, "font_favorites_v1")?,
        Some(json!(["sans"]))
    );
    replay_delete(&b, ExtensionEntityKind::FontFavorites, "default")?;
    assert!(extensions::client_setting(&b, "font_favorites_v1")?.is_none());
    let after = extensions::export_extensions(&b, policy)?.fonts.unwrap();
    assert!(after.preference.is_none() && after.favorites.is_empty());
    assert_eq!(after.recents, before.recents);
    Ok(())
}

#[test]
fn tombstones_are_safe_without_native_tables() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let prefs: habits::PortableReadingHabitsV1 = serde_json::from_value(json!({
        "defaultHighlightStyle":"underline","preferredDictionaryIds":[],"showAnnotationsByDefault":true
    }))?;
    assert_eq!(prefs.default_highlight_style, "line");
    apply_habits(&db, &prefs)?;
    assert_eq!(export_habits(&db)?, Some(prefs));
    replay_delete(&db, ExtensionEntityKind::ReadingHabits, "default")?;
    replay_delete(&db, ExtensionEntityKind::DictionaryCatalog, "absent")?;
    assert_eq!(
        extensions::export_extensions(&db, ExtensionPolicy::default())?,
        extensions::ExtensionBundle::default()
    );
    Ok(())
}

#[test]
fn active_mirror_updates_same_endpoint_without_ping_pong() -> Result<()> {
    let (a, b) = (database()?, database()?);
    let policy = ExtensionPolicy::default();
    let m1 = profile();
    extensions::ensure_schema(&a)?;
    extensions::ensure_schema(&b)?;
    save(&a, &m1)?;
    extensions::translation::remember_local_profile(&a, &m1)?;
    save(&b, &m1)?;
    extensions::translation::remember_local_profile(&b, &m1)?;
    capture_snapshot(&a, "device", "writer", policy)?;
    let initial = outgoing(&a, "device", ExtensionStream::Translation, "writer")?.unwrap();
    acknowledge(&a, "device", &initial)?;
    replay_segment(&b, "device", &initial.path()?, &initial.bytes()?, policy)?;
    let mut m2 = m1.clone();
    m2["model"] = json!("sample-v2");
    save(&a, &m2)?;
    extensions::translation::remember_local_profile(&a, &m2)?;
    assert_eq!(capture_snapshot(&a, "device", "writer", policy)?, 1);
    let segment = outgoing(&a, "device", ExtensionStream::Translation, "writer")?.unwrap();
    replay_segment(&b, "device", &segment.path()?, &segment.bytes()?, policy)?;
    let raw: String = b.query_row(
        "SELECT config FROM translation_profiles WHERE id='demo' AND active=1",
        [],
        |r| r.get(0),
    )?;
    let native: Value = serde_json::from_str(&raw)?;
    assert_eq!(native["model"], "sample-v2");
    assert_eq!(native["baseUrl"], "https://service.invalid/v1");
    assert_eq!(
        extensions::export_extensions(&b, policy)?.profiles[0].model,
        "sample-v2"
    );
    assert_eq!(capture_snapshot(&b, "device", "writer", policy)?, 0);

    // A pending local edit (not yet captured into local_heads) is not overwritten.
    let (a, b) = (database()?, database()?);
    extensions::ensure_schema(&a)?;
    extensions::ensure_schema(&b)?;
    save(&a, &m1)?;
    extensions::translation::remember_local_profile(&a, &m1)?;
    capture_snapshot(&a, "device", "writer", policy)?;
    let initial = outgoing(&a, "device", ExtensionStream::Translation, "writer")?.unwrap();
    acknowledge(&a, "device", &initial)?;
    replay_segment(&b, "device", &initial.path()?, &initial.bytes()?, policy)?;
    let mut local_edit = m1.clone();
    local_edit["model"] = json!("local-edit");
    save(&b, &local_edit)?;
    extensions::translation::remember_local_profile(&b, &local_edit)?;
    save(&a, &m2)?;
    extensions::translation::remember_local_profile(&a, &m2)?;
    assert_eq!(capture_snapshot(&a, "device", "writer", policy)?, 1);
    let remote = outgoing(&a, "device", ExtensionStream::Translation, "writer")?.unwrap();
    replay_segment(&b, "device", &remote.path()?, &remote.bytes()?, policy)?;
    let raw: String = b.query_row(
        "SELECT config FROM translation_profiles WHERE id='demo' AND active=1",
        [],
        |r| r.get(0),
    )?;
    let native: Value = serde_json::from_str(&raw)?;
    assert_eq!(native["model"], "local-edit");
    assert_eq!(
        extensions::export_extensions(&b, policy)?.profiles[0].model,
        "local-edit"
    );
    Ok(())
}

#[test]
fn tombstones_preserve_conflicting_local_settings_and_custom_fonts() -> Result<()> {
    use ExtensionEntityKind::{
        FontFamilyRules, FontFavorites, FontRecents, ReadingHabits, TranslationBook,
        TranslationProfile, TranslationSelection,
    };
    let policy = ExtensionPolicy::default();

    // A conflicting active endpoint survives a profile tombstone.
    let (a, b) = (database()?, database()?);
    save(&a, &profile())?;
    let mut local = profile();
    local["baseUrl"] = json!("https://local-choice.invalid/v1");
    save(&b, &local)?;
    extensions::apply_extensions(&b, extensions::export_extensions(&a, policy)?, policy)?;
    replay_delete(&b, TranslationProfile, "demo")?;
    let raw: String = b.query_row(
        "SELECT config FROM translation_profiles WHERE id='demo' AND active=1",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(
        serde_json::from_str::<Value>(&raw)?["baseUrl"],
        "https://local-choice.invalid/v1"
    );
    let staged: i64 = b.query_row(
        "SELECT count(*) FROM translation_extension_profiles WHERE entity_id='demo'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(staged, 0);

    // A selection tombstone clears only synced active profiles.
    let db = database()?;
    extensions::ensure_schema(&db)?;
    let mut owned = profile();
    owned["id"] = json!("owned");
    let mut local_only = profile();
    local_only["id"] = json!("local-only");
    local_only["baseUrl"] = json!("https://local-only.invalid/v1");
    db.execute(
        "INSERT INTO translation_profiles VALUES('owned',?,1)",
        [owned.to_string()],
    )?;
    db.execute(
        "INSERT INTO translation_profiles VALUES('local-only',?,1)",
        [local_only.to_string()],
    )?;
    extensions::translation::remember_local_profile(&db, &owned)?;
    replay_delete(&db, TranslationSelection, "default")?;
    let active: Vec<String> = {
        let mut q = db.prepare("SELECT id FROM translation_profiles WHERE active=1 ORDER BY id")?;
        q.query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    assert_eq!(active, vec!["local-only".to_owned()]);

    // A locally edited book setting is not deleted by a remote tombstone.
    let db = database()?;
    extensions::apply_extensions(
        &db,
        extensions::ExtensionBundle {
            books: vec![extensions::translation::PortableBookTranslationV1 {
                book_id: "edited".into(),
                mode: "bilingual".into(),
                profile_id: None,
                target_language: Some("en".into()),
            }],
            ..Default::default()
        },
        policy,
    )?;
    db.execute(
        "UPDATE translation_book_settings SET mode='off' WHERE book_id='edited'",
        [],
    )?;
    replay_delete(&db, TranslationBook, "edited")?;
    let row: (String, String) = db.query_row(
        "SELECT mode,target_lang FROM translation_book_settings WHERE book_id='edited'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(row, ("off".into(), "en".into()));

    // A habits tombstone removes portable fields without losing local keys.
    let db = database()?;
    setting(
        &db,
        "reading_habits_v1",
        json!({"idlePauseMinutes":8,"defaultHighlightStyle":"wave","localOnly":7}),
    )?;
    replay_delete(&db, ReadingHabits, "default")?;
    assert_eq!(
        extensions::client_setting(&db, habits::SETTINGS_KEY)?,
        Some(json!({"localOnly": 7}))
    );

    // Font list tombstones preserve local custom entries and members.
    let db = database()?;
    let custom = "0123456789abcdef0123456789abcdef";
    setting(&db, "font_favorites_v1", json!(["sans", custom]))?;
    setting(
        &db,
        "font_recents_v1",
        json!([{"fontKey":"rounded","usedAt":7}, custom]),
    )?;
    setting(
        &db,
        "font_groups_v1",
        json!([
            {"id":"one","name":"Mixed","members":["sans", custom]},
            {"id":"two","name":"Synced","members":["wenkai"]},
            {"id":"three","name":"Local","members":[custom]}
        ]),
    )?;
    replay_delete(&db, FontFavorites, "default")?;
    replay_delete(&db, FontRecents, "default")?;
    replay_delete(&db, FontFamilyRules, "default")?;
    assert_eq!(
        extensions::client_setting(&db, "font_favorites_v1")?,
        Some(json!([custom]))
    );
    assert_eq!(
        extensions::client_setting(&db, "font_recents_v1")?,
        Some(json!([custom]))
    );
    assert_eq!(
        extensions::client_setting(&db, "font_groups_v1")?,
        Some(json!([
            {"id":"one","name":"Mixed","members":[custom]},
            {"id":"three","name":"Local","members":[custom]}
        ]))
    );
    Ok(())
}
