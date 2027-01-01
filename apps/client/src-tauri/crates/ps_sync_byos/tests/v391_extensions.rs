//! Use the owned sources directly so this suite can run before the parent
//! integrates the crate-root module declarations.
#[allow(dead_code)]
#[path = "../src/error.rs"]
mod error;
#[allow(dead_code)]
#[path = "../src/extensions/mod.rs"]
mod extensions;

use anyhow::Result;
use extensions::{
    ExtensionBundle, ExtensionPolicy, apply_extensions, assets::*, dictionaries::*,
    encrypted_keys::*, export_extensions, fonts::*, habits::*, journal::*, translation::*,
};
use rusqlite::Connection;
use serde_json::json;
use std::collections::BTreeSet;

fn habits() -> PortableReadingHabitsV1 {
    PortableReadingHabitsV1 {
        idle_pause_minutes: Some(10),
        default_highlight_style: "underline".into(),
        preferred_dictionary_ids: vec!["dict".into()],
        preferred_translation_profile: None,
        show_annotations_by_default: true,
    }
}

fn operation(n: usize) -> ExtensionOperation {
    ExtensionOperation {
        schema_version: 1,
        operation_id: format!("op-{n}"),
        entity_kind: ExtensionEntityKind::ReadingHabits,
        entity_id: "default".into(),
        writer: "writer".into(),
        generation: n as u64 + 1,
        parents: vec![],
        operation: ExtensionOpKind::Upsert,
        payload: json!(habits()),
    }
}

fn profile() -> PortableTranslationProfileV1 {
    PortableTranslationProfileV1 {
        id: "demo".into(),
        name: "Example".into(),
        protocol: "openai".into(),
        preset_id: None,
        base_url: "https://example.invalid/v1".into(),
        model: "model".into(),
        system_prompt: String::new(),
        temperature: 0.3,
        concurrency: 2,
        target_language: "zh".into(),
        enabled: true,
        allow_local: false,
        proxy: PortableProxyPreference::System,
    }
}

#[test]
fn segments_bound_both_count_and_escaped_utf8_bytes() -> Result<()> {
    let ops: Vec<_> = (0..201).map(operation).collect();
    let packed = pack_segments(ExtensionStream::Habits, "writer", 9, &ops)?;
    assert_eq!(
        packed
            .iter()
            .map(|s| s.operations.len())
            .collect::<Vec<_>>(),
        [100, 100, 1]
    );
    assert_eq!(packed[2].sequence, 11);
    let mut large = profile();
    large.system_prompt = "书\"\n".repeat(11_000);
    let mut changes = Vec::new();
    for n in 0..10 {
        let mut op = operation(n);
        op.entity_kind = ExtensionEntityKind::TranslationProfile;
        op.entity_id = large.id.clone();
        op.payload = json!(large);
        changes.push(op);
    }
    let segments = pack_segments(ExtensionStream::Translation, "writer", 1, &changes)?;
    assert!(segments.len() > 1);
    for segment in segments {
        let data = segment.bytes()?;
        assert!(data.len() <= 256 * 1024 && segment.operations.len() <= 100);
        assert_eq!(ExtensionSegment::decode(&segment.path()?, &data)?, segment);
        assert!(ExtensionSegment::decode("vault/extensions/v1/habits", &data).is_err());
    }
    let mut oversized = changes.remove(0);
    oversized.payload["systemPrompt"] = json!("\0".repeat(60_000));
    assert!(pack_segments(ExtensionStream::Translation, "writer", 1, &[oversized]).is_err());
    Ok(())
}

#[test]
fn rejects_invalid_payloads_at_operation_decode() {
    let mut op = operation(1);
    op.entity_kind = ExtensionEntityKind::TranslationProfile;
    op.entity_id = "demo".into();
    op.payload = json!(profile());
    for url in [
        "https://user@example.invalid/v1",
        "https://example.invalid/?token=<REDACTED>",
        "https://example.invalid/%3Fapi_key%3D",
        "file:///local",
    ] {
        let mut invalid = op.clone();
        invalid.payload["baseUrl"] = json!(url);
        assert!(serde_json::from_value::<ExtensionOperation>(json!(invalid)).is_err());
    }
    for (key, value) in [
        ("apiKey", json!("<REDACTED>")),
        ("api_key", json!("<REDACTED>")),
        ("concurrency", json!(0)),
        ("concurrency", json!(5)),
        ("id", json!("different")),
    ] {
        let mut invalid = op.clone();
        invalid.payload[key] = value;
        assert!(serde_json::from_value::<ExtensionOperation>(json!(invalid)).is_err());
    }
    op.operation = ExtensionOpKind::Delete;
    assert!(serde_json::from_value::<ExtensionOperation>(json!(op)).is_err());
    op.payload = serde_json::Value::Null;
    assert!(serde_json::from_value::<ExtensionOperation>(json!(op)).is_ok());
}

#[test]
fn profile_export_and_import_never_transfer_or_activate_credentials() -> Result<()> {
    struct Local(bool);
    impl KeyStore for Local {
        fn has_local_key(&self, id: &str) -> bool {
            self.0 && id.starts_with("translation-demo-")
        }
    }
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE translation_profiles(id TEXT PRIMARY KEY,config TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0) STRICT;
         CREATE TABLE translation_book_settings(book_id TEXT PRIMARY KEY,mode TEXT NOT NULL,target_lang TEXT NOT NULL) STRICT;
         INSERT INTO translation_book_settings VALUES('book','off','zh');",
    )?;
    let mut config = json!(profile());
    let object = config.as_object_mut().unwrap();
    object.remove("proxy");
    object.remove("enabled");
    object.insert("hasApiKey".into(), json!(true));
    db.execute(
        "INSERT INTO translation_profiles VALUES('demo',?1,1)",
        [config.to_string()],
    )?;
    let native = export_extensions(&db, ExtensionPolicy::default())?;
    assert_eq!(native.books[0].mode, "off");
    assert_eq!(
        native.selection.unwrap().profile_id.as_deref(),
        Some("demo")
    );
    let mut exported = export_portable_profiles(&db)?;
    assert_eq!(exported, [profile()]);
    let text = serde_json::to_string(&exported)?;
    assert!(!text.contains("REDACTED") && !text.to_lowercase().contains("apikey"));
    let mut keys = Local(true);
    exported[0].base_url = "https://other.invalid/v1".into();
    assert_eq!(
        apply_portable_profile(&db, &exported[0], &mut keys)?,
        ProfileState::LocalKeyPreserved
    );
    assert!(keys.0);
    let active: String = db.query_row(
        "SELECT config FROM translation_profiles WHERE active=1",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(active, config.to_string());
    let remote = Connection::open_in_memory()?;
    let bundle = ExtensionBundle {
        profiles: exported.clone(),
        selection: Some(PortableTranslationSelectionV1 {
            profile_id: Some("demo".into()),
        }),
        books: vec![PortableBookTranslationV1 {
            book_id: "book".into(),
            mode: "bilingual".into(),
            profile_id: Some("demo".into()),
            target_language: Some("zh".into()),
        }],
        ..Default::default()
    };
    let policy = ExtensionPolicy::default();
    let report = apply_extensions(&remote, bundle.clone(), policy)?;
    assert_eq!(report.translation_preferences, 2);
    let round_trip = export_extensions(&remote, policy)?;
    assert_eq!(round_trip.profiles, exported);
    assert_eq!(round_trip.selection, bundle.selection);
    assert_eq!(round_trip.books, bundle.books);
    Ok(())
}

#[test]
fn opt_in_envelopes_bind_context_and_rewrap_without_reusing_randomness() -> Result<()> {
    let context = CredentialContext {
        vault_id: "vault",
        profile_id: "demo",
        endpoint_origin: "https://example.invalid",
    };
    let first = b"<REDACTED>";
    let second = b"<REDACTED-2>";
    let material = b"<REDACTED-3>";
    let mut policy = ExtensionPolicy::default();
    assert!(
        policy
            .seal_translation_key(context, first, material)
            .is_err()
    );
    policy.encrypted_translation_keys = true;
    let envelope = policy.seal_translation_key(context, first, material)?;
    assert!(envelope.m_cost >= 19_456 && envelope.t_cost >= 2 && envelope.p_cost >= 1);
    assert!(!serde_json::to_string(&envelope)?.contains("REDACTED"));
    assert!(open_credential(context, first, &envelope)?.as_slice() == material);
    assert!(matches!(
        open_credential(context, second, &envelope),
        Err(CredentialError::AuthenticationFailed)
    ));
    assert!(rewrap_credential(context, second, first, &envelope).is_err());
    for other in [
        CredentialContext {
            vault_id: "other",
            ..context
        },
        CredentialContext {
            profile_id: "other",
            ..context
        },
        CredentialContext {
            endpoint_origin: "https://other.invalid",
            ..context
        },
    ] {
        assert!(open_credential(other, first, &envelope).is_err());
    }
    let rotated = rewrap_credential(context, first, second, &envelope)?;
    assert!(rotated.salt != envelope.salt && rotated.nonce != envelope.nonce);
    assert!(open_credential(context, second, &rotated)?.as_slice() == material);
    assert!(open_credential(context, first, &rotated).is_err());
    let mut tampered = rotated.clone();
    tampered.ciphertext[0] ^= 1;
    assert!(open_credential(context, second, &tampered).is_err());
    tampered.m_cost = u32::MAX;
    assert!(matches!(
        open_credential(context, second, &tampered),
        Err(CredentialError::InvalidEnvelope)
    ));
    Ok(())
}

#[test]
fn dictionaries_keep_paths_local_and_require_matching_installations() -> Result<()> {
    let source = Connection::open_in_memory()?;
    source.execute_batch(
        "CREATE TABLE dictionaries(id TEXT PRIMARY KEY,display_name TEXT,source_name TEXT,
            format TEXT,enabled INTEGER,sort_order INTEGER,relative_path TEXT);
         INSERT INTO dictionaries VALUES('dict','Example','private/sample.tsv','tsv',1,4,'local-only');",
    )?;
    record_installation(&source, "dict", "local-only", &b"abc"[..])?;
    let mut item = export_catalog(&source)?.remove(0);
    let wire = serde_json::to_string(&item)?;
    assert!(!wire.contains("private") && !wire.contains("local-only"));
    assert_eq!(item.content_digest, sha256(b"abc"));
    assert_eq!(item.byte_size, 3);
    let target = Connection::open_in_memory()?;
    assert_eq!(apply_dictionary(&target, &item)?, InstallationState::Needed);
    item.asset = Some(AssetReferenceV1 {
        kind: AssetKind::Dictionary,
        content_digest: item.content_digest.clone(),
        byte_size: 3,
    });
    assert_eq!(
        apply_dictionary(&target, &item)?,
        InstallationState::Downloadable
    );
    record_installation(&target, "dict", "target-only", &b"xyz"[..])?;
    assert_eq!(
        apply_dictionary(&target, &item)?,
        InstallationState::Downloadable
    );
    record_installation(&target, "dict", "target-only", &b"abc"[..])?;
    assert_eq!(
        apply_dictionary(&target, &item)?,
        InstallationState::Installed
    );
    let path: String =
        target.query_row("SELECT local_path FROM dictionary_installations", [], |r| {
            r.get(0)
        })?;
    assert_eq!(path, "target-only");
    assert!(
        export_extensions(&target, ExtensionPolicy::default())?.dictionaries[0]
            .asset
            .is_none()
    );
    Ok(())
}

#[test]
fn portable_fonts_leave_layout_unchanged_and_bound_recents() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE device_layout(size INTEGER,columns INTEGER,turn_mode TEXT);
        INSERT INTO device_layout VALUES (21,2,'scroll');",
    )?;
    let family = PortableFontRef::Imported {
        content_digest: sha256(b"font"),
        face_index: 2,
    };
    let preference = PortableFontPreferenceV1 {
        family: family.clone(),
        weight: 550,
        visual_scale: 1.15,
        publisher_mode: "body".into(),
    };
    for field in [
        "size",
        "margins",
        "columns",
        "maxLineWidth",
        "turnMode",
        "motionSpeed",
        "statusBar",
        "localPath",
    ] {
        let mut invalid = json!(preference);
        invalid[field] = json!(1);
        assert!(serde_json::from_value::<PortableFontPreferenceV1>(invalid).is_err());
    }
    let mut fonts = PortableFontsV1 {
        preference: Some(preference),
        favorites: vec![family.clone()],
        recents: (0..30)
            .map(|i| PortableFontRef::Builtin {
                key: format!("family-{i}"),
            })
            .collect(),
        family_rules: vec![FontFamilyRuleV1 {
            family_name: "Group".into(),
            faces: vec![family.clone()],
        }],
        ..Default::default()
    };
    let policy = ExtensionPolicy::default();
    let bundle = ExtensionBundle {
        fonts: Some(fonts.clone()),
        ..Default::default()
    };
    apply_extensions(&db, bundle, policy)?;
    fonts.preference.as_mut().unwrap().publisher_mode = "smart".into();
    assert_eq!(export_fonts(&db)?, fonts);
    let unchanged: bool = db.query_row(
        "SELECT size=21 AND columns=2 AND turn_mode='scroll' FROM device_layout",
        [],
        |r| r.get(0),
    )?;
    assert!(unchanged);
    fonts.recents.push(family);
    assert!(fonts.validate().is_err());
    let mut p = fonts.preference.unwrap();
    p.weight = 701;
    assert!(apply_font_preference(&db, &p).is_err());
    p.weight = 300;
    p.visual_scale = f32::NAN;
    assert!(apply_font_preference(&db, &p).is_err());
    Ok(())
}

#[test]
fn assets_have_canonical_paths_and_bounded_resume_plans() -> Result<()> {
    let digest = sha256(b"abcde");
    let mut manifest = AssetManifestV1 {
        version: 1,
        kind: AssetKind::Font,
        content_digest: digest.clone(),
        byte_size: 5,
        chunk_size: 2,
        chunk_count: 3,
        files: vec![AssetFileEntry {
            name: "face.ttf".into(),
            byte_size: 5,
            content_digest: digest.clone(),
        }],
    };
    let paths = manifest.reference().paths()?;
    assert_eq!(
        paths.manifest(),
        format!("vault/assets/v1/fonts/{digest}/manifest.json")
    );
    let resume = manifest.plan(&BTreeSet::from([0, 1]), 1)?;
    assert_eq!(resume.chunks[0].offset, 4);
    assert_eq!(resume.chunks[0].length, 1);
    assert_eq!(resume.chunks[0].path, paths.chunk(2)?);
    assert!(manifest.plan(&BTreeSet::from([3]), 1).is_err());
    assert!(manifest.plan(&BTreeSet::new(), 17).is_err());
    for kind in [AssetKind::Dictionary, AssetKind::Font] {
        manifest.kind = kind;
        let p = manifest.reference().paths()?;
        for path in [p.chunk(0)?, p.manifest(), p.complete()] {
            assert!(!is_book_cleanup_candidate(&path, &digest));
        }
    }
    assert!(!is_book_cleanup_candidate(
        &format!("vault/books/{digest}/../assets/v1"),
        &digest
    ));
    assert!(!is_book_cleanup_candidate(
        &format!("vault/books/{digest}/%2e%2e"),
        &digest
    ));
    assert!(is_book_cleanup_candidate(
        &format!("vault/books/{digest}/manifest.json"),
        &digest
    ));
    for bad in ["../x", "C:\\x", "NUL.ttf", "a/b", "x."] {
        manifest.files[0].name = bad.into();
        assert!(manifest.validate().is_err());
    }
    for bad in [
        "../x".to_owned(),
        "G".repeat(64),
        "0".repeat(63),
        "A".repeat(64),
    ] {
        manifest.content_digest = bad;
        assert!(manifest.reference().paths().is_err());
    }
    Ok(())
}

#[test]
fn delivery_is_frozen_idempotent_and_destination_scoped() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let stream = ExtensionStream::Habits;
    let policy = ExtensionPolicy::default();
    let op = operation(1);
    enqueue(&db, "a", &op)?;
    enqueue(&db, "b", &op)?;
    let first = outgoing(&db, "a", stream, "writer")?.unwrap();
    enqueue(&db, "a", &operation(2))?;
    assert_eq!(outgoing(&db, "a", stream, "writer")?, Some(first.clone()));
    assert!(acknowledge(&db, "b", &first).is_err());
    acknowledge(&db, "a", &first)?;
    acknowledge(&db, "a", &first)?;
    enqueue(&db, "a", &op)?;
    let second = outgoing(&db, "a", stream, "writer")?.unwrap();
    assert_eq!(second.operations.len(), 1);
    assert_eq!(second.sequence, 2);
    assert_eq!(outgoing(&db, "b", stream, "writer")?, Some(first.clone()));
    let target = Connection::open_in_memory()?;
    let replay = |s: &ExtensionSegment, destination: &str| -> Result<usize> {
        replay_segment(&target, destination, &s.path()?, &s.bytes()?, policy)
    };
    assert!(replay(&second, "a").is_err());
    assert_eq!(replay(&first, "a")?, 1);
    assert_eq!(replay(&first, "a")?, 0);
    assert_eq!(replay(&first, "b")?, 0);
    let mut replacement = first.clone();
    replacement.operations[0].generation += 1;
    assert!(replay(&replacement, "a").is_err());
    assert_eq!(replay(&second, "a")?, 1);
    assert_eq!(
        checkpoint(&target, "b", stream, "writer", Direction::Incoming)?,
        1
    );
    assert_eq!(
        checkpoint(&target, "a", stream, "writer", Direction::Incoming)?,
        2
    );
    Ok(())
}

#[test]
fn replay_rolls_back_earlier_writes_on_operation_id_collision() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let stream = ExtensionStream::Habits;
    enqueue(&db, "other", &operation(2))?;
    let mut collision = operation(2);
    collision.generation += 1;
    let s = pack_segments(stream, "writer", 1, &[operation(1), collision])?.remove(0);
    assert!(
        replay_segment(
            &db,
            "dest",
            &s.path()?,
            &s.bytes()?,
            ExtensionPolicy::default()
        )
        .is_err()
    );
    assert_eq!(
        checkpoint(&db, "dest", stream, "writer", Direction::Incoming)?,
        0
    );
    assert!(export_habits(&db)?.is_none());
    assert!(!habits().show_annotations(Some(true)));
    assert!(habits().show_annotations(Some(false)));
    assert!(habits().show_annotations(None));
    Ok(())
}

#[test]
fn later_arrival_of_old_writer_cannot_resurrect_tombstone() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let mut deleted = operation(3);
    deleted.operation = ExtensionOpKind::Delete;
    deleted.payload = serde_json::Value::Null;
    let mut old = operation(1);
    old.writer = "older".into();
    for op in [deleted, old] {
        let segments = pack_segments(
            ExtensionStream::Habits,
            &op.writer,
            1,
            std::slice::from_ref(&op),
        )?;
        let s = &segments[0];
        replay_segment(
            &db,
            "a",
            &s.path()?,
            &s.bytes()?,
            ExtensionPolicy::default(),
        )?;
    }
    assert!(export_habits(&db)?.is_none());
    Ok(())
}

#[test]
fn partition_guard_precedes_extension_schema_changes() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE partition_identity(scope TEXT);
        INSERT INTO partition_identity VALUES ('group');",
    )?;
    assert!(extensions::ensure_schema(&db).is_err());
    assert!(!db.table_exists(None, "ext_ops")?);
    Ok(())
}
