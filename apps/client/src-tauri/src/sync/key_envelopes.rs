//! Only local, authenticated revisions are uploadable. Remote objects stay
//! quarantined until the foreground command authenticates every profile.
use super::{Cloud, ExtensionPolicy, SyncCancelled, SyncControl};
use crate::commands::{
    load_extension_policy,
    translation_keys::{self, MAX_BODY, Revision, State},
};
use anyhow::{Result, ensure};
use ps_sync_byos::extensions::{
    assets::{sha256, validate_digest},
    encrypted_keys::{EncryptedCredentialEnvelopeV1, NAMESPACE, read_legacy_envelope},
    translation::{PortableTranslationProfileV1, export_portable_profiles},
};

const INVALID: &str = "invalid_translation_key_envelope";

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Version {
    revision: u64,
    digest: String,
}

impl Version {
    fn of(record: &Revision) -> Result<Self> {
        Ok(Self {
            revision: record.revision,
            digest: record.digest()?,
        })
    }

    fn path(&self, prefix: &str) -> String {
        format!("{prefix}{:020}-{}.json", self.revision, self.digest)
    }

    fn parse(prefix: &str, path: &str) -> Result<Self> {
        let invalid = || anyhow::anyhow!(INVALID);
        let (serial, digest) = path
            .strip_prefix(prefix)
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|s| s.split_once('-'))
            .ok_or_else(invalid)?;
        validate_digest(digest).map_err(|_| invalid())?;
        let revision: u64 = serial.parse().map_err(|_| invalid())?;
        let version = Self {
            revision,
            digest: digest.to_owned(),
        };
        ensure!(revision > 0 && version.path(prefix) == path, INVALID);
        Ok(version)
    }
}

fn legacy_paths(profile: &PortableTranslationProfileV1) -> Vec<String> {
    let endpoint = sha256(profile.base_url.as_bytes());
    let id = &profile.id;
    let slot = format!("byos_translation_key_envelope:{id}:{endpoint}");
    vec![
        // Original v3.9.1 writer used the raw base URL digest first.
        format!("{NAMESPACE}/{endpoint}-{id}.json"),
        format!("{NAMESPACE}/{id}-{endpoint}.json"),
        format!("{NAMESPACE}/{id}.{endpoint}.json"),
        format!("{NAMESPACE}/{}.json", sha256(slot.as_bytes())),
        format!(
            "{NAMESPACE}/{}.json",
            sha256(format!("{id}:{endpoint}").as_bytes())
        ),
    ]
}

fn download(remote: &impl Cloud, path: &str, revision: u64) -> Result<Revision> {
    let bytes = remote.get(path)?;
    ensure!(bytes.len() <= MAX_BODY, INVALID);
    let envelope: EncryptedCredentialEnvelopeV1 =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!(INVALID))?;
    envelope.validate().map_err(|_| anyhow::anyhow!(INVALID))?;
    // A serde struct can also decode from a JSON sequence. The content
    // address for new objects must cover the exact bytes received.
    ensure!(
        bytes == serde_json::to_vec(&envelope).map_err(|_| anyhow::anyhow!(INVALID))?,
        INVALID
    );
    Ok(Revision { revision, envelope })
}

fn authorized(p: &ps_db::Partition, destination: &str) -> Result<bool> {
    Ok(load_extension_policy(p)?.encrypted_translation_keys
        && translation_keys::granted(p, destination)?
        && translation_keys::destination(p)? == destination)
}

pub(super) fn sync_extension_envelopes(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    policy: ExtensionPolicy,
    control: &SyncControl,
) -> Result<()> {
    if !policy.encrypted_translation_keys {
        return Ok(());
    }
    let result = exchange(p, remote, destination, control);
    control.check_cancelled()?;
    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            if error.is::<SyncCancelled>() || error.is::<crate::privacy::Locked>() {
                return Err(error);
            }
            if let Some(kind) = super::management::transport_failure(&error) {
                return Err(super::management::classified_error(kind, &error));
            }
            // Parser and validation failures are deliberately collapsed to a
            // fixed code so untrusted paths or payloads never surface.
            Err(anyhow::anyhow!(INVALID))
        }
    }
}

fn exchange(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    control: &SyncControl,
) -> Result<()> {
    if !authorized(p, destination)? {
        return Ok(());
    }
    control.check_cancelled()?;
    let profiles = export_portable_profiles(&p.db)?;
    if profiles.is_empty() {
        return Ok(());
    }
    let directory = format!("{NAMESPACE}/");
    for parent in [
        "vault/",
        "vault/encrypted/",
        "vault/encrypted/v1/",
        &directory,
    ] {
        control.check_cancelled()?;
        remote.collection(parent)?;
    }
    let paths = remote.list(&directory)?;
    // Plan the entire receive batch before making any change. Never hold a
    // database transaction over a network operation.
    let mut updates = Vec::new();
    let mut uploads = Vec::new();
    for profile in profiles {
        control.check_cancelled()?;
        let scope = translation_keys::binding(destination, &profile);
        let prefix = format!("{directory}{scope}-");
        let mut state = State::load(p, &scope)?;
        let snapshot = serde_json::to_vec(&state)?;
        let mut latest: Option<Version> = None;
        for path in paths.iter().filter(|path| path.starts_with(&prefix)) {
            let version = Version::parse(&prefix, path)?;
            latest = latest.max(Some(version));
        }
        let known = state
            .incoming
            .as_ref()
            .or(state.current.as_ref())
            .map(Version::of)
            .transpose()?;
        // Before this device's first publication, an existing cloud key
        // takes precedence over an unrelated key already in its keychain.
        let first_upload = state.upload && known.as_ref().is_some_and(|v| v.revision == 1);
        // A cloud rollback can leave only an older revision. Never let it
        // replace the authenticated local one, even on a fresh peer.
        let current_not_listed = latest.as_ref() < known.as_ref();
        if let Some(version) = latest {
            // Revision is authenticated in the AAD. Break concurrent ties by
            // canonical ciphertext digest, independent of provider list order.
            if known
                .as_ref()
                .is_none_or(|v| version > *v || (first_upload && version != *v))
            {
                let record = download(remote, &version.path(&prefix), version.revision)?;
                ensure!(version.digest == record.digest()?, INVALID);
                state.incoming = Some(record);
                state.upload = false;
            } else if known.as_ref() == Some(&version) {
                // A listing alone cannot acknowledge a write whose response was lost.
                if state.upload {
                    let record = download(remote, &version.path(&prefix), version.revision)?;
                    ensure!(version.digest == record.digest()?, INVALID);
                    state.upload = false;
                }
            }
        } else if (known.is_none() || (first_upload && !state.migrated))
            && let Some(path) = legacy_paths(&profile)
                .iter()
                .find(|path| paths.contains(path))
        {
            let raw = remote.get(path)?;
            let legacy = Revision {
                revision: 0,
                envelope: read_legacy_envelope(&raw, &profile)
                    .map_err(|_| anyhow::anyhow!(INVALID))?,
            };
            state.incoming = Some(legacy);
            state.upload = false;
        }
        // Confirm absence by exact name. Do not publish quarantined material.
        if current_not_listed
            && !state.upload
            && state.incoming.is_none()
            && state.current.is_some()
        {
            let version = known.as_ref().ok_or_else(|| anyhow::anyhow!(INVALID))?;
            let path = version.path(&prefix);
            match super::object_if_present(remote.get(&path))? {
                None => state.upload = true,
                Some(bytes) => {
                    let current = state
                        .current
                        .as_ref()
                        .ok_or_else(|| anyhow::anyhow!(INVALID))?;
                    ensure!(bytes == serde_json::to_vec(&current.envelope)?, INVALID);
                }
            }
        }
        if state.upload && state.incoming.is_none() {
            let current = state
                .current
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!(INVALID))?;
            let body = serde_json::to_vec(&current.envelope)?;
            ensure!(body.len() <= MAX_BODY, INVALID);
            uploads.push((Version::of(current)?.path(&prefix), body));
            state.upload = false;
        }
        if snapshot != serde_json::to_vec(&state)? {
            updates.push((scope, snapshot, state));
        }
    }

    for (path, body) in uploads {
        control.check_cancelled()?;
        ensure!(authorized(p, destination)?, INVALID);
        remote.put_new(&path, &body)?;
    }
    if !updates.is_empty() {
        control.check_cancelled()?;
        let tx = p.db.unchecked_transaction()?;
        ensure!(authorized(p, destination)?, INVALID);
        for (scope, snapshot, state) in updates {
            ensure!(
                snapshot == serde_json::to_vec(&State::load(p, &scope)?)?,
                INVALID
            );
            state.save(p, &scope)?;
        }
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{get, prepare, set, set_translation_key_sync};
    use ps_db::Partition;
    use ps_keystore::KeyStore;
    use ps_sync_byos::extensions::encrypted_keys::{self, translation_slot};
    use serde_json::{Value, json};
    use std::{
        cell::{Cell, RefCell},
        collections::BTreeMap,
    };

    const TARGET: &str = "test-destination";
    const URL: &str = "https://example.invalid/v1/";
    const PHRASE: &str = "<REDACTED>";
    const NEXT: &str = "<REDACTED-2>";
    const MATERIAL: &str = "<REDACTED-3>";

    #[derive(Default)]
    struct Store {
        values: BTreeMap<String, String>,
        reads: Cell<usize>,
        fail: Option<String>,
    }

    impl KeyStore for Store {
        fn get(&self, slot: &str) -> Result<Option<String>> {
            self.reads.set(self.reads.get() + 1);
            Ok(self.values.get(slot).cloned())
        }
        fn set(&mut self, slot: &str, value: &str) -> Result<()> {
            ensure!(self.fail.as_deref() != Some(slot), "synthetic failure");
            self.values.insert(slot.to_owned(), value.to_owned());
            Ok(())
        }
        fn remove(&mut self, slot: &str) -> Result<()> {
            self.values.remove(slot);
            Ok(())
        }
    }

    #[derive(Default)]
    struct Remote {
        objects: RefCell<BTreeMap<String, Vec<u8>>>,
        parents: RefCell<Vec<String>>,
        puts: Cell<usize>,
        offline: Cell<bool>,
        fail_put: Cell<Option<usize>>,
        reverse: Cell<bool>,
        hide_latest: Cell<bool>,
        probe_failure: Cell<bool>,
    }

    impl Cloud for Remote {
        fn collection(&self, path: &str) -> Result<()> {
            self.parents.borrow_mut().push(path.to_owned());
            Ok(())
        }
        fn list(&self, prefix: &str) -> Result<Vec<String>> {
            let mut keys = self
                .objects
                .borrow()
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect::<Vec<_>>();
            if self.hide_latest.get() {
                keys.pop();
            }
            if self.reverse.get() {
                keys.reverse();
            }
            Ok(keys)
        }
        fn get(&self, key: &str) -> Result<Vec<u8>> {
            ensure!(!self.probe_failure.get(), "HTTP 429 Retry-After: 120");
            self.objects
                .borrow()
                .get(key)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(ps_sync_byos::CloudObjectMissing))
        }
        fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
            self.puts.set(self.puts.get() + 1);
            ensure!(
                !self.offline.get() && self.fail_put.get() != Some(self.puts.get()),
                "<REDACTED>"
            );
            ensure!(
                self.objects
                    .borrow_mut()
                    .insert(key.to_owned(), body.to_vec())
                    .is_none()
            );
            Ok(())
        }
    }

    fn device(ids: &[&str]) -> Result<(tempfile::TempDir, Partition)> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(&root.path().join("partition"), "device")?;
        prepare(&p)?;
        set(&p, "byos_history_destination", &json!(TARGET))?;
        for id in ids {
            let profile: PortableTranslationProfileV1 = serde_json::from_value(json!({
                "id": id, "protocol": "openai-compatible", "baseUrl": URL,
                "model": "sample", "targetLanguage": "zh-CN"
            }))?;
            ps_sync_byos::extensions::translation::apply_portable_profile(
                &p.db,
                &profile,
                &mut |_: &str| false,
            )?;
        }
        Ok((root, p))
    }

    fn enable(p: &Partition, vault: &mut Store, phrase: &str) -> Result<()> {
        set_translation_key_sync(p, vault, &json!({"enabled":true, "passphrase":phrase}))
    }

    fn sync(p: &Partition, cloud: &Remote) -> Result<()> {
        sync_extension_envelopes(
            p,
            cloud,
            TARGET,
            load_extension_policy(p)?,
            &SyncControl::default(),
        )
    }

    #[test]
    fn default_disabled_and_cross_destination_do_no_io() -> Result<()> {
        let (_root, p) = device(&["demo"])?;
        let cloud = Remote::default();
        let mut store = Store::default();
        sync(&p, &cloud)?;
        assert_eq!(store.reads.get(), 0);
        assert!(cloud.parents.borrow().is_empty());
        store.set(&translation_slot("demo", URL), MATERIAL)?;
        enable(&p, &mut store, PHRASE)?;
        let stale = load_extension_policy(&p)?;
        sync_extension_envelopes(&p, &cloud, "other", stale, &SyncControl::default())?;
        // A previously authorized policy cannot follow a newly selected account.
        set(&p, "byos_history_destination", &json!("other"))?;
        assert!(!load_extension_policy(&p)?.encrypted_translation_keys);
        sync_extension_envelopes(&p, &cloud, "other", stale, &SyncControl::default())?;
        sync_extension_envelopes(&p, &cloud, TARGET, stale, &SyncControl::default())?;
        set(&p, "byos_history_destination", &json!(TARGET))?;
        assert!(load_extension_policy(&p)?.encrypted_translation_keys);
        store.reads.set(0);
        set_translation_key_sync(&p, &mut store, &json!({"enabled":false}))?;
        sync_extension_envelopes(&p, &cloud, TARGET, stale, &SyncControl::default())?;
        assert!(!load_extension_policy(&p)?.encrypted_translation_keys);
        assert_eq!(store.reads.get(), 0);
        assert!(cloud.parents.borrow().is_empty());
        assert_eq!(cloud.puts.get(), 0);
        Ok(())
    }

    #[test]
    fn download_is_locked_and_late_store_failure_rolls_back() -> Result<()> {
        let (_a, a) = device(&["one", "two"])?;
        let (_b, b) = device(&["one", "two"])?;
        let cloud = Remote::default();
        let mut sender = Store::default();
        let mut receiver = Store::default();
        let first = translation_slot("one", URL);
        let second = translation_slot("two", URL);
        sender.set(&first, MATERIAL)?;
        sender.set(&second, MATERIAL)?;
        enable(&a, &mut sender, PHRASE)?;
        sync(&a, &cloud)?;
        assert!(cloud.parents.borrow().iter().map(String::as_str).eq([
            "vault/",
            "vault/encrypted/",
            "vault/encrypted/v1/",
            "vault/encrypted/v1/translation-keys/"
        ]));
        receiver.set(&first, NEXT)?;
        enable(&b, &mut receiver, PHRASE)?;
        sync(&b, &cloud)?;
        assert!(!translation_keys::unlocked(&b)?);
        assert!(
            get(&b, "byos_extension_policy_v1", Value::Null)?["encryptedTranslationKeys"] == true
        );
        let before = receiver.values.clone();
        assert!(enable(&b, &mut receiver, NEXT).is_err());
        assert!(before == receiver.values);
        receiver.fail = Some(second.clone());
        assert!(enable(&b, &mut receiver, PHRASE).is_err());
        assert!(before == receiver.values);
        receiver.fail = None;
        enable(&b, &mut receiver, PHRASE)?;
        assert!(
            receiver
                .get(&format!("translation-one-{}", sha256(URL.as_bytes())))?
                .as_deref()
                == Some(MATERIAL)
        );
        assert!(receiver.get(&second)?.as_deref() == Some(MATERIAL));
        assert!(translation_keys::unlocked(&b)?);
        sync(&b, &cloud)?;
        assert_eq!(cloud.puts.get(), 2);
        Ok(())
    }

    #[test]
    fn retry_repeat_rotate_and_stale_listing_never_resurrect() -> Result<()> {
        let (_a, a) = device(&["demo"])?;
        let (_b, b) = device(&["demo"])?;
        let cloud = Remote::default();
        let mut sender = Store::default();
        let mut receiver = Store::default();
        sender.set(&translation_slot("demo", URL), MATERIAL)?;
        enable(&a, &mut sender, PHRASE)?;
        cloud.offline.set(true);
        assert!(sync(&a, &cloud).unwrap_err().to_string() == INVALID);
        cloud.offline.set(false);
        sync(&a, &cloud)?;
        let original = cloud.objects.borrow().clone();
        enable(&a, &mut sender, PHRASE)?;
        sync(&a, &cloud)?;
        assert_eq!(cloud.puts.get(), 2);
        assert!(enable(&a, &mut sender, NEXT).is_err());
        let rotation = format!("\u{001e}byos-rotate-v1:{}", json!([PHRASE, NEXT]));
        enable(&a, &mut sender, &rotation)?;
        sync(&a, &cloud)?;
        assert_eq!(cloud.objects.borrow().len(), 2);
        let keys = cloud.list(NAMESPACE)?;
        let old: EncryptedCredentialEnvelopeV1 = serde_json::from_slice(&cloud.get(&keys[0])?)?;
        let new: EncryptedCredentialEnvelopeV1 = serde_json::from_slice(&cloud.get(&keys[1])?)?;
        assert!(old.nonce != new.nonce && old.salt != new.salt);
        cloud.reverse.set(true);
        enable(&b, &mut receiver, NEXT)?;
        sync(&b, &cloud)?;
        assert!(enable(&b, &mut receiver, PHRASE).is_err());
        enable(&b, &mut receiver, NEXT)?;
        cloud.hide_latest.set(true);
        cloud.probe_failure.set(true);
        let err = sync(&b, &cloud).unwrap_err();
        let failure = super::super::management::classify_failure(&err, "", "s3", "metadata");
        assert_eq!(failure["code"], "rate_limited");
        assert_eq!(failure["retryAfterSeconds"], 120);
        cloud.probe_failure.set(false);
        sync(&b, &cloud)?;
        assert_eq!(cloud.puts.get(), 3);
        cloud.hide_latest.set(false);
        let expected = cloud.objects.borrow().clone();
        *cloud.objects.borrow_mut() = original;
        sync(&b, &cloud)?;
        enable(&b, &mut receiver, NEXT)?;
        assert_eq!(cloud.puts.get(), 4);
        assert!(*cloud.objects.borrow() == expected);
        Ok(())
    }

    #[test]
    fn wipe_republishes_authenticated_revision_but_root_change_revokes_grant() -> Result<()> {
        let (_root, p) = device(&["demo"])?;
        let mut store = Store::default();
        store.set(&translation_slot("demo", URL), MATERIAL)?;
        let cloud = Remote::default();
        enable(&p, &mut store, PHRASE)?;
        sync(&p, &cloud)?;
        let saved = cloud.objects.borrow().clone();
        assert_eq!(saved.len(), 1);
        cloud.objects.borrow_mut().clear();
        sync(&p, &cloud)?;
        assert!(*cloud.objects.borrow() == saved);
        for root in ["old", "replacement"] {
            let id = super::super::management::begin_attempt_early(&p, TARGET, "gdrive", "manual")?;
            super::super::attempts::bind_account(&p, &id, TARGET)?;
            super::super::management::bind_attempt_root(&p, &id, TARGET, root)?;
            assert_eq!(translation_keys::granted(&p, TARGET)?, root == "old");
        }
        cloud.objects.borrow_mut().clear();
        sync(&p, &cloud)?;
        assert!(cloud.objects.borrow().is_empty());
        Ok(())
    }

    #[test]
    fn invalid_bodies_and_rebound_ciphertext_are_never_forwarded() -> Result<()> {
        let (_root, p) = device(&["demo"])?;
        let mut store = Store::default();
        let cloud = Remote::default();
        enable(&p, &mut store, PHRASE)?;
        let profile = export_portable_profiles(&p.db)?.remove(0);
        let scope = translation_keys::binding(TARGET, &profile);
        let item = Revision {
            revision: 1,
            envelope: encrypted_keys::seal_credential(
                encrypted_keys::CredentialContext {
                    vault_id: "other",
                    profile_id: "demo",
                    endpoint_origin: "https://example.invalid",
                },
                PHRASE.as_bytes(),
                MATERIAL.as_bytes(),
            )?,
        };
        let key = Version::of(&item)?.path(&format!("{NAMESPACE}/{scope}-"));
        for bytes in [
            br#"{"unexpected":"<REDACTED>"}"#.to_vec(),
            vec![0; MAX_BODY + 1],
        ] {
            cloud.objects.borrow_mut().insert(key.clone(), bytes);
            assert!(format!("{:#}", sync(&p, &cloud).unwrap_err()) == INVALID);
            assert!(State::load(&p, &scope)?.incoming.is_none());
        }
        cloud
            .objects
            .borrow_mut()
            .insert(key, serde_json::to_vec(&item.envelope)?);
        sync(&p, &cloud)?;
        assert!(enable(&p, &mut store, PHRASE).is_err());
        cloud.objects.borrow_mut().clear();
        sync(&p, &cloud)?;
        assert!(store.values.is_empty());
        assert_eq!(cloud.puts.get(), 0);
        Ok(())
    }

    #[test]
    fn legacy_contract_decode_is_bounded_and_checks_binding() -> Result<()> {
        let (_root, p) = device(&["demo"])?;
        let profile = export_portable_profiles(&p.db)?.remove(0);
        let mut legacy = json!({
            "version": 1, "alg": "argon2id-xchacha20-poly1305",
            "kdf": { "salt": "AAAAAAAAAAAAAAAAAAAAAA==", "memoryKiB": 19456,
                     "iterations": 2, "parallelism": 1 },
            "nonce": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "ciphertext": "AAAAAAAAAAAAAAAAAAAAAAA=",
            "binding": { "partitionId": "personal", "profileId": "demo",
                         "providerKind": "openai_compatible", "baseUrlDigest": sha256(URL.as_bytes()) }
        });
        let envelope = read_legacy_envelope(&serde_json::to_vec(&legacy)?, &profile)?;
        assert_eq!(envelope.ciphertext.len(), 17);
        legacy["binding"]["profileId"] = json!("other");
        assert!(read_legacy_envelope(&serde_json::to_vec(&legacy)?, &profile).is_err());
        legacy["binding"]["profileId"] = json!("demo");
        legacy["kdf"]["salt"] = json!("invalid");
        assert!(read_legacy_envelope(&serde_json::to_vec(&legacy)?, &profile).is_err());
        Ok(())
    }

    #[test]
    fn legacy_is_resealed_only_after_authentication() -> Result<()> {
        let (_root, p) = device(&["demo"])?;
        let cloud = Remote::default();
        let mut store = Store::default();
        enable(&p, &mut store, PHRASE)?;
        let profile = export_portable_profiles(&p.db)?.remove(0);
        let envelope = encrypted_keys::seal_credential(
            encrypted_keys::CredentialContext {
                vault_id: "personal",
                profile_id: "demo",
                endpoint_origin: "https://example.invalid",
            },
            PHRASE.as_bytes(),
            MATERIAL.as_bytes(),
        )?;
        // Construct this independently of legacy_paths, using the original writer's layout.
        let legacy = format!(
            "vault/encrypted/v1/translation-keys/{}-demo.json",
            sha256(URL.as_bytes())
        );
        let scope = translation_keys::binding(TARGET, &profile);
        cloud
            .objects
            .borrow_mut()
            .insert(legacy.clone(), serde_json::to_vec(&envelope)?);
        sync(&p, &cloud)?;
        sync(&p, &cloud)?;
        assert_eq!(cloud.puts.get(), 0);
        assert!(State::load(&p, &scope)?.incoming.is_some());
        assert!(!translation_keys::unlocked(&p)?);
        assert!(enable(&p, &mut store, NEXT).is_err());
        assert!(store.values.is_empty());
        sync(&p, &cloud)?;
        assert_eq!(cloud.puts.get(), 0);
        enable(&p, &mut store, PHRASE)?;
        assert!(store.get(&translation_slot("demo", URL))?.as_deref() == Some(MATERIAL));
        assert!(translation_keys::unlocked(&p)?);
        sync(&p, &cloud)?;
        assert_eq!(cloud.puts.get(), 1);
        assert!(cloud.get(&legacy)? == serde_json::to_vec(&envelope)?);
        let state = State::load(&p, &scope)?;
        let current = state.current.as_ref().unwrap();
        assert!(state.migrated && !state.upload && state.incoming.is_none());
        assert!(current.envelope.salt != envelope.salt && current.envelope.nonce != envelope.nonce);
        let path = Version::of(current)?.path(&format!("{NAMESPACE}/{scope}-"));
        assert!(cloud.get(&path)? == serde_json::to_vec(&current.envelope)?);
        sync(&p, &cloud)?;
        assert_eq!(cloud.puts.get(), 1);
        Ok(())
    }

    #[test]
    fn local_legacy_rows_roll_back_on_second_auth_failure_then_migrate_once() -> Result<()> {
        let (_root, p) = device(&["one", "two"])?;
        let cloud = Remote::default();
        let mut store = Store::default();
        let row = |id: &str| {
            format!(
                "byos_translation_key_envelope:{id}:{}",
                sha256(URL.as_bytes())
            )
        };
        let legacy = |id: &str, phrase: &str| -> Result<Value> {
            Ok(serde_json::to_value(encrypted_keys::seal_credential(
                encrypted_keys::CredentialContext {
                    vault_id: "personal",
                    profile_id: id,
                    endpoint_origin: "https://example.invalid",
                },
                phrase.as_bytes(),
                MATERIAL.as_bytes(),
            )?)?)
        };
        let first = legacy("one", PHRASE)?;
        let second = legacy("two", NEXT)?;
        set(&p, &row("one"), &first)?;
        set(&p, &row("two"), &second)?;
        store.set(&translation_slot("one", URL), NEXT)?;
        let before = store.values.clone();
        assert!(enable(&p, &mut store, PHRASE).is_err());
        assert!(store.values == before);
        assert!(!load_extension_policy(&p)?.encrypted_translation_keys);
        assert!(get(&p, &row("one"), Value::Null)? == first);
        assert!(get(&p, &row("two"), Value::Null)? == second);
        let profiles = export_portable_profiles(&p.db)?;
        for profile in &profiles {
            let state = State::load(&p, &translation_keys::binding(TARGET, profile))?;
            assert!(state.current.is_none() && state.incoming.is_none() && !state.upload);
        }
        sync(&p, &cloud)?;
        assert!(cloud.parents.borrow().is_empty());

        set(&p, &row("two"), &legacy("two", PHRASE)?)?;
        enable(&p, &mut store, PHRASE)?;
        for profile in &profiles {
            assert!(get(&p, &row(&profile.id), Value::Null)?.is_null());
            let slot = translation_slot(&profile.id, URL);
            assert!(store.get(&slot)?.as_deref() == Some(MATERIAL));
            let state = State::load(&p, &translation_keys::binding(TARGET, profile))?;
            assert!(state.migrated && state.upload && state.incoming.is_none());
        }
        sync(&p, &cloud)?;
        enable(&p, &mut store, PHRASE)?;
        sync(&p, &cloud)?;
        assert_eq!(cloud.puts.get(), 2);
        assert_eq!(cloud.objects.borrow().len(), 2);
        Ok(())
    }

    #[test]
    fn partial_upload_retry_verifies_existing_revision_and_sends_only_missing_profile() -> Result<()>
    {
        let (_root, p) = device(&["one", "two"])?;
        let cloud = Remote::default();
        let mut store = Store::default();
        for id in ["one", "two"] {
            store.set(&translation_slot(id, URL), MATERIAL)?;
        }
        enable(&p, &mut store, PHRASE)?;
        cloud.fail_put.set(Some(2));
        assert!(sync(&p, &cloud).unwrap_err().to_string() == INVALID);
        assert_eq!(cloud.objects.borrow().len(), 1);
        let (path, original) = cloud
            .objects
            .borrow()
            .first_key_value()
            .map(|(key, value)| (key.clone(), value.clone()))
            .unwrap();
        cloud.fail_put.set(None);
        // A listed name without matching ciphertext cannot acknowledge the first upload.
        cloud
            .objects
            .borrow_mut()
            .insert(path.clone(), b"{}".to_vec());
        assert!(sync(&p, &cloud).is_err());
        assert_eq!(cloud.puts.get(), 2);
        cloud
            .objects
            .borrow_mut()
            .insert(path.clone(), original.clone());
        sync(&p, &cloud)?;
        sync(&p, &cloud)?;
        assert!(cloud.get(&path)? == original);
        assert_eq!(cloud.objects.borrow().len(), 2);
        assert_eq!(cloud.puts.get(), 3);
        Ok(())
    }
}
