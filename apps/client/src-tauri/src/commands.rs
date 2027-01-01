use crate::{library_ops, native, reader, remote, sync};
use anyhow::{Context, Result, ensure};
use ps_db::Partition;
use ps_keystore::KeyStore;
use ps_reader_host::ReaderHost;
use ps_sync_byos::extensions::{self, ExtensionPolicy, encrypted_keys};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tauri::{AppHandle, Manager};

#[path = "book_tools.rs"]
mod book_tools;
#[path = "export_cover.rs"]
mod export_cover;
use book_tools::typography_v2;

// Only window, cover and chapter tokens belong to a client. The font
// coordinator is shared by personal workers and survives account changes.
#[derive(Default)]
pub struct Sessions {
    pub fonts: Arc<crate::media::DeviceFonts>,
    pub resources: HashMap<String, String>,
}
impl std::ops::Deref for Sessions {
    type Target = HashMap<String, String>;
    fn deref(&self) -> &Self::Target {
        &self.resources
    }
}
impl std::ops::DerefMut for Sessions {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.resources
    }
}
pub struct Client {
    pub personal: Partition,
    pub account: Option<Partition>,
    pub vault: native::Vault,
    pub root: PathBuf,
    pub host: Arc<ReaderHost>,
    pub sessions: Sessions,
    pub reconciler: remote::SharedAccess,
    pub epoch: Arc<std::sync::atomic::AtomicU64>,
    pub verified: bool,
}
pub fn text<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v[k].as_str().context("field")
}
pub(crate) fn share_keys(args: &V) -> Result<(Option<&str>, Option<&str>)> {
    let key = |field: &str| {
        args.get(field)
            .filter(|v| !v.is_null())
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.trim().is_empty())
                    .context("invalid share key")
            })
            .transpose()
    };
    Ok((key("bookKey")?, key("scopeKey")?))
}

pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap()
}
pub fn get(p: &Partition, k: &str, default: V) -> Result<V> {
    let data =
        p.db.query_row("SELECT value FROM client_settings WHERE key=?", [k], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    Ok(match data {
        Some(s) => serde_json::from_str(&s)?,
        None => default,
    })
}
pub fn set(p: &Partition, k: &str, v: &V) -> Result<()> {
    p.db.execute(
        "INSERT OR REPLACE INTO client_settings VALUES(?,?)",
        params![k, v.to_string()],
    )?;
    Ok(())
}
pub fn prepare(p: &Partition) -> Result<()> {
    p.db.execute_batch("CREATE TABLE IF NOT EXISTS client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT")?;
    Ok(())
}

const EXTENSION_POLICY_KEY: &str = "byos_extension_policy_v1";

// Do not propagate serde diagnostics containing values from the IPC payload.
fn extension_input<'a, T: serde::Deserialize<'a>>(value: &'a V) -> Result<T> {
    ensure!(value.is_object(), "invalid_extension_input");
    T::deserialize(value).map_err(|_| anyhow::anyhow!("invalid_extension_input"))
}

pub(crate) fn load_extension_policy(p: &Partition) -> Result<ExtensionPolicy> {
    let default = serde_json::to_value(ExtensionPolicy::default())?;
    let stored = get(p, EXTENSION_POLICY_KEY, default)?;
    let mut policy: ExtensionPolicy = extension_input(&stored)?;
    policy.normalize_unsupported();
    if policy.encrypted_translation_keys {
        let target = get(p, "byos_history_destination", V::Null)?;
        policy.encrypted_translation_keys =
            translation_keys::granted(p, target.as_str().unwrap_or_default())?;
    }
    Ok(policy)
}

fn get_extension_policy(p: &Partition) -> Result<V> {
    let policy = load_extension_policy(p)?;
    let mut view = serde_json::to_value(policy)?;
    if policy.encrypted_translation_keys {
        view["translationKeysUnlocked"] = json!(translation_keys::unlocked(p)?);
    }
    Ok(view)
}

fn merge_extension_policy(current: ExtensionPolicy, patch: &V) -> Result<ExtensionPolicy> {
    let patch = patch
        .as_object()
        .filter(|map| !map.is_empty())
        .context("invalid_extension_input")?;
    let mut merged = serde_json::to_value(current)?;
    let object = merged.as_object_mut().context("invalid_extension_input")?;
    for (key, value) in patch {
        ensure!(
            object.contains_key(key.as_str()) && value.is_boolean(),
            "invalid_extension_input"
        );
        // Full DTO round trips may repeat the flag. Only the dedicated
        // command may change it, in either direction.
        if key == "encryptedTranslationKeys" {
            ensure!(object.get(key) == Some(value), "invalid_extension_input");
        }
        object.insert(key.clone(), value.clone());
    }
    let policy: ExtensionPolicy =
        serde_json::from_value(merged).map_err(|_| anyhow::anyhow!("invalid_extension_input"))?;
    policy.validate()?;
    Ok(policy)
}

fn update_extension_policy(p: &Partition, value: &V) -> Result<V> {
    let tx = p.db.unchecked_transaction()?;
    let current = load_extension_policy(p)?;
    let policy = merge_extension_policy(current, value)?;
    // Persist only the policy DTO, never arbitrary fields supplied by the caller.
    let normalized = serde_json::to_value(policy)?;
    set(p, EXTENSION_POLICY_KEY, &normalized)?;
    tx.commit()?;
    Ok(normalized)
}

fn normalized_translation_origin(base_url: &str) -> Result<String> {
    let url = reqwest::Url::parse(base_url)?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "invalid_translation_key_input"
    );
    Ok(url.origin().ascii_serialization())
}

fn translation_key_envelope_key(profile_id: &str, base_url: &str) -> String {
    format!(
        "byos_translation_key_envelope:{}:{}",
        profile_id,
        extensions::assets::sha256(base_url.as_bytes())
    )
}

// The local database is the trust boundary. Downloads can only populate
// incoming. Only a successful foreground operation creates an upload.
pub(crate) mod translation_keys {
    use super::*;
    use encrypted_keys::{CredentialContext, EncryptedCredentialEnvelopeV1 as Envelope};
    use extensions::{assets::sha256, translation::PortableTranslationProfileV1 as Profile};
    use serde::{Deserialize, Serialize};

    const GRANT: &str = "byos_translation_key_grant_v2";
    const INVALID: &str = "invalid_translation_key_input";
    const ROTATE: &str = "\u{001e}byos-rotate-v1:";
    pub(crate) const MAX_BODY: usize = 72 * 1024;

    pub(crate) fn destination(p: &Partition) -> Result<String> {
        let value = get(p, "byos_history_destination", V::Null)?;
        Ok(value
            .as_str()
            .filter(|s| !s.is_empty() && *s != "unconfigured")
            .context(INVALID)?
            .to_owned())
    }

    pub(crate) fn granted(p: &Partition, destination: &str) -> Result<bool> {
        Ok(!destination.is_empty()
            && destination != "unconfigured"
            && get(p, GRANT, V::Null)? == sha256(destination.as_bytes()))
    }

    // Keep the account-bound envelope format readable. A newly discovered
    // replacement root needs fresh consent before any envelope I/O.
    pub(crate) fn revoke_root(p: &Partition, account: &str) -> Result<()> {
        if granted(p, account)? {
            set(p, GRANT, &V::Null)?;
        }
        Ok(())
    }

    pub(crate) fn binding(destination: &str, profile: &Profile) -> String {
        let mut hash = Sha256::new();
        for field in ["personal", destination, &profile.id, &profile.base_url] {
            hash.update((field.len() as u64).to_be_bytes());
            hash.update(field.as_bytes());
        }
        format!("{:x}", hash.finalize())
    }

    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub(crate) struct Revision {
        pub(crate) revision: u64,
        pub(crate) envelope: Envelope,
    }

    impl Revision {
        pub(crate) fn digest(&self) -> Result<String> {
            Ok(sha256(&serde_json::to_vec(&self.envelope)?))
        }
    }

    #[derive(Default, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub(crate) struct State {
        pub(crate) current: Option<Revision>,
        pub(crate) incoming: Option<Revision>,
        pub(crate) upload: bool,
        #[serde(default)]
        pub(crate) migrated: bool,
    }

    impl State {
        pub(crate) fn load(p: &Partition, scope: &str) -> Result<Self> {
            let key = format!("byos_translation_key_v2:{scope}");
            let Some(raw) =
                p.db.query_row(
                    "SELECT value FROM client_settings WHERE key=?",
                    [key],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            else {
                return Ok(Self::default());
            };
            ensure!(raw.len() <= MAX_BODY * 2, INVALID);
            let value: Self = serde_json::from_str(&raw).map_err(|_| anyhow::anyhow!(INVALID))?;
            for item in value.current.iter().chain(&value.incoming) {
                item.envelope.validate()?;
            }
            ensure!(
                !value.upload || value.current.as_ref().is_some_and(|v| v.revision > 0),
                INVALID
            );
            Ok(value)
        }

        pub(crate) fn save(&self, p: &Partition, scope: &str) -> Result<()> {
            set(
                p,
                &format!("byos_translation_key_v2:{scope}"),
                &serde_json::to_value(self)?,
            )
        }
    }

    pub(crate) fn unlocked(p: &Partition) -> Result<bool> {
        let target = destination(p)?;
        let mut found = false;
        for profile in extensions::translation::export_portable_profiles(&p.db)? {
            let state = State::load(p, &binding(&target, &profile))?;
            if state.incoming.is_some() {
                return Ok(false);
            }
            found |= state.current.is_some();
        }
        Ok(found)
    }

    fn vault_binding(scope: &str, revision: u64) -> String {
        // Revision zero is read-only v1. Never use that AAD for a new upload.
        if revision == 0 {
            "personal".to_owned()
        } else {
            format!("personal_{scope}_{revision}")
        }
    }

    fn context<'a>(profile: &'a Profile, origin: &'a str, vault: &'a str) -> CredentialContext<'a> {
        CredentialContext {
            vault_id: vault,
            profile_id: &profile.id,
            endpoint_origin: origin,
        }
    }

    struct Clear(Vec<u8>);

    impl Clear {
        fn value(&self) -> Result<&str> {
            std::str::from_utf8(&self.0)
                .ok()
                .filter(|s| !s.trim().is_empty())
                .context(INVALID)
        }
    }

    impl Drop for Clear {
        fn drop(&mut self) {
            self.0.fill(0);
        }
    }

    struct Change {
        slot: String,
        before: Option<Clear>,
        after: Clear,
    }

    fn commit(
        vault: &mut impl KeyStore,
        changes: &[Change],
        tx: rusqlite::Transaction<'_>,
    ) -> Result<()> {
        let mut written = 0;
        let result = (|| {
            for change in changes {
                vault
                    .set(&change.slot, change.after.value()?)
                    .map_err(|_| anyhow::anyhow!("vault_error"))?;
                written += 1;
            }
            tx.commit()?;
            Ok(())
        })();
        if result.is_err() {
            let mut restored = true;
            for change in changes[..written].iter().rev() {
                restored &= match &change.before {
                    Some(old) => vault.set(&change.slot, std::str::from_utf8(&old.0)?),
                    None => vault.remove(&change.slot),
                }
                .is_ok();
            }
            ensure!(restored, "vault_rollback_failed");
        }
        result
    }

    pub(super) fn configure(p: &Partition, vault: &mut impl KeyStore, args: &V) -> Result<()> {
        let enabled = args["enabled"].as_bool().context(INVALID)?;
        let tx = p.db.unchecked_transaction()?;
        let mut policy = load_extension_policy(p)?;
        let previously_enabled = policy.encrypted_translation_keys;
        policy.encrypted_translation_keys = enabled;
        set(p, EXTENSION_POLICY_KEY, &serde_json::to_value(policy)?)?;
        if !enabled {
            set(p, GRANT, &V::Null)?;
            return Ok(tx.commit()?);
        }

        let target = destination(p)?;
        let input = key_field(args, "passphrase")?;
        ensure!(input.len() <= 128 * 1024, INVALID);
        let rotation = input
            .strip_prefix(ROTATE)
            .map(serde_json::from_str::<[String; 2]>)
            .transpose()
            .map_err(|_| anyhow::anyhow!(INVALID))?;
        let (current, next) = match rotation.as_ref() {
            Some([old, new]) => {
                ensure!(previously_enabled && unlocked(p)? && old != new, INVALID);
                (old.as_str(), new.as_str())
            }
            None => (input, input),
        };
        for phrase in [current, next] {
            ensure!(
                !phrase.trim().is_empty()
                    && phrase.len() <= 16 * 1024
                    && !phrase.starts_with(ROTATE),
                INVALID
            );
        }
        set(p, GRANT, &json!(sha256(target.as_bytes())))?;
        let mut changes = Vec::new();
        let profiles = extensions::translation::export_portable_profiles(&p.db)?;
        for profile in profiles {
            let scope = binding(&target, &profile);
            let slot = encrypted_keys::translation_slot(&profile.id, &profile.base_url);
            let origin = normalized_translation_origin(&profile.base_url)?;
            let mut state = State::load(p, &scope)?;
            // A legacy local envelope is consumed once, only on explicit unlock.
            if state.incoming.is_none() && state.current.is_none() {
                let old = translation_key_envelope_key(&profile.id, &profile.base_url);
                let raw = get(p, &old, V::Null)?;
                if !raw.is_null() {
                    state.incoming = Some(Revision {
                        revision: 0,
                        envelope: encrypted_keys::read_legacy_envelope(
                            &serde_json::to_vec(&raw)?,
                            &profile,
                        )?,
                    });
                    p.db.execute("DELETE FROM client_settings WHERE key=?", [old])?;
                }
            }
            let incoming = state.incoming.is_some();
            let previous = state.incoming.take().or(state.current.take());
            let revision = previous.as_ref().map_or(0, |v| v.revision);
            let opened = previous
                .as_ref()
                .map(|item| {
                    let vault_id = vault_binding(&scope, revision);
                    encrypted_keys::open_credential(
                        context(&profile, &origin, &vault_id),
                        current.as_bytes(),
                        &item.envelope,
                    )
                    .map(Clear)
                    .map_err(|_| anyhow::anyhow!(INVALID))
                })
                .transpose()?;
            if let Some(clear) = &opened {
                clear.value()?;
            }
            let local = vault
                .get(&slot)
                .map_err(|_| anyhow::anyhow!("vault_error"))?
                .map(|s| Clear(s.into_bytes()));
            let local_key = local.as_ref().filter(|key| !key.0.is_empty());
            // A received update wins only after authentication. Otherwise an
            // explicit repeat operation can publish an edited local key.
            let install = incoming || local_key.is_none();
            let Some(key) = (if install { opened.as_ref() } else { local_key }) else {
                continue;
            };
            key.value()?;
            let changed = opened.as_ref().is_none_or(|old| old.0 != key.0);
            if revision == 0 || changed || rotation.is_some() {
                let revision = revision.checked_add(1).context(INVALID)?;
                let vault_id = vault_binding(&scope, revision);
                let envelope = encrypted_keys::seal_credential(
                    context(&profile, &origin, &vault_id),
                    next.as_bytes(),
                    &key.0,
                )?;
                state.migrated = incoming && revision == 1;
                state.current = Some(Revision { revision, envelope });
                state.upload = true;
            } else {
                state.current = previous;
                if incoming {
                    state.upload = false;
                }
            }
            state.save(p, &scope)?;
            if install && local_key.is_none_or(|old| old.0 != key.0) {
                changes.push(Change {
                    slot,
                    before: local,
                    after: opened.context(INVALID)?,
                });
            }
        }
        commit(vault, &changes, tx)
    }
}

pub(crate) fn set_translation_key_sync(
    p: &Partition,
    vault: &mut impl KeyStore,
    a: &V,
) -> Result<()> {
    translation_keys::configure(p, vault, a)
}

fn translation_tool_endpoint(p: &Partition, a: &V) -> Result<String> {
    ensure!(
        load_extension_policy(p)?.encrypted_translation_keys
            && translation_keys::unlocked(p)?
            && key_field(a, "vaultId")? == "personal",
        "invalid_translation_key_input"
    );
    let id = key_field(a, "profileId")?;
    let endpoint = key_field(a, "endpointOrigin")?;
    let profile = extensions::translation::export_portable_profiles(&p.db)?
        .into_iter()
        .find(|profile| profile.id == id)
        .context("invalid_translation_key_input")?;
    ensure!(
        endpoint == profile.base_url
            || endpoint == normalized_translation_origin(&profile.base_url)?,
        "invalid_translation_key_input"
    );
    Ok(profile.base_url)
}

fn key_field<'a>(args: &'a V, field: &str) -> Result<&'a str> {
    args[field]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("invalid_translation_key_input")
}

fn optional_origin(args: &V) -> Result<Option<&str>> {
    match &args["origin"] {
        V::Null => Ok(None),
        V::String(value) => Ok((!value.is_empty()).then_some(value.as_str())),
        _ => Err(remote::ApiError("invalid_base_url".into()).into()),
    }
}

fn api_origin_info(origin: &str) -> V {
    json!({
        "origin": origin,
        "defaultOrigin": ps_api_client::DEFAULT_BASE_URL,
        "isCustom": origin != ps_api_client::DEFAULT_BASE_URL,
    })
}

fn defaults(k: &str) -> V {
    match k {
        "appearance" => {
            json!({"themePreference":"system","interfacePaper":"washi","paperMist":true,"largeText":false})
        }
        "typography" => ps_sync_byos::typography_defaults(),
        _ => {
            json!({"enabled":false,"hasPin":false,"biometricEnabled":false,"biometricSupported":false,"idleLockSeconds":300,"privacyMaskOnBackground":false,"hideTitleInShortcuts":false})
        }
    }
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadingTimerPatch {
    idle_pause_minutes: u16,
    #[serde(default)]
    migrate: bool,
}

fn settings(k: &str, input: &V) -> V {
    let mut result = defaults(k);
    for (name, v) in result.as_object_mut().unwrap() {
        if std::mem::discriminant(v) == std::mem::discriminant(&input[name]) {
            *v = input[name].clone()
        }
    }
    result
}
fn lock_config(input: &V) -> V {
    let mut config = settings("lock", input);
    config["biometricSupported"] = json!(false);
    config["biometricEnabled"] = json!(false);
    config
}

impl Client {
    pub(crate) fn open_personal(app: &AppHandle, host: Arc<ReaderHost>) -> Result<Self> {
        let (root, vault) = native::init(app)?;
        let personal = Partition::open_personal_for_startup(&root.join("personal"))?;
        prepare(&personal)?;
        let _ = sync::attempts::recover_interrupted_attempts(&personal);
        sync::management::load_and_apply_network_prefs(&personal);
        Ok(Self {
            personal,
            account: None,
            vault,
            root,
            host,
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Arc::default(),
            verified: false,
        })
    }

    pub fn open(app: &AppHandle, host: Arc<ReaderHost>) -> Result<Self> {
        Self::open_personal(app, host)?.restore_account(app)
    }

    pub(crate) fn restore_account(self, app: &AppHandle) -> Result<Self> {
        let mut c = self;
        crate::media::prune_abandoned_drops(&c.personal.dir);
        native::refresh_mobile_network_snapshot(app);
        // Only the last active legacy account may resume. An explicit V3 logout
        // persists null, overriding the old value even if the old key still exists.
        let legacy=c.personal.db.query_row("SELECT json_extract(value_json,'$.accountScope') FROM golden_kv WHERE key='state_v1' AND json_valid(value_json)",[],|r|r.get::<_,Option<String>>(0)).optional()?.flatten();
        if let Some(scope) = get(&c.personal, "scope", json!(legacy))?.as_str()
            && ps_db::safe_key(scope)
        {
            native::migrate_account(app, &c.root, &mut c.vault, scope)?;
            if c.vault
                .get(&format!("device_token_{scope}"))
                .context("vault_error")?
                .is_some_and(|token| !token.is_empty())
            {
                c.activate(scope)?;
            }
        }
        Ok(c)
    }
    pub(crate) fn app_lock_config(&self) -> Result<V> {
        Ok(lock_config(&get(&self.personal, "lock", defaults("lock"))?))
    }

    pub fn parts(&self) -> impl Iterator<Item = &Partition> {
        std::iter::once(&self.personal).chain(self.account.as_ref())
    }
    fn readable_book_ref(p: &Partition, id: &str) -> Result<Option<String>> {
        Ok(p.db.query_row(
            "SELECT coalesce(remote_ref,id) FROM local_books
             WHERE id=? AND status!='taken_down' AND availability!='quarantine'
               AND NOT EXISTS(SELECT 1 FROM removed_from_shelf WHERE book_id=local_books.id)
               AND (source_kind IN ('local','personal_cloud') OR (source_kind='reading_book' AND enrolled=1))",
            [id],
            |r| r.get(0),
        ).optional()?)
    }
    pub(crate) fn book_reference(p: &Partition, id: &str) -> Result<Option<String>> {
        Ok(p.db
            .query_row(
                "SELECT coalesce(remote_ref,id) FROM local_books WHERE id=?",
                [id],
                |r| r.get(0),
            )
            .optional()?)
    }
    pub fn part(&self, id: &str) -> Result<&Partition> {
        for p in self.parts() {
            if let Some(reference) = Self::readable_book_ref(p, id)? {
                self.ensure_readable(p, id)?;
                if p.scope != "device" {
                    let _gate = remote::lock_readable(&self.reconciler, id, &reference)?;
                }
                return Ok(p);
            }
        }
        anyhow::bail!("book unavailable")
    }
    pub(super) fn reload_txt(
        &mut self,
        args: &V,
        open_link: impl FnOnce(&str) -> Result<std::fs::File>,
    ) -> Result<V> {
        let book = text(args, "bookId")?;
        let result = ps_importer::reload_txt_encoding(
            &self.personal,
            book,
            text(args, "encoding")?,
            open_link,
            || {
                // Plain TXT has no image resources. Return the same paragraph DTO
                // as reader_load_chapters without publishing a session pre-commit.
                let mut st = self.personal.db.prepare(
                    "SELECT ordinal,coalesce(stable_chapter_key,href),title,html,paragraphs_json,title_meta_json,content_version
                     FROM spine_items WHERE book_id=? ORDER BY ordinal",
                )?;
                let mut rows = st.query([book])?;
                let mut chapters = Vec::new();
                while let Some(row) = rows.next()? {
                    let lines: Vec<String> = serde_json::from_str(row.get_ref(4)?.as_str()?)?;
                    chapters.push(reader::chapter_dto(row, row.get(3)?, lines)?);
                }
                let mut view = json!({});
                view["chapters"] = V::Array(chapters);
                view["marks"] = reader::execute(self, "reader_list_marks", args)?;
                view["bookmarks"] = reader::execute(self, "reader_list_bookmarks", args)?;
                Ok(view)
            },
        )?;
        reader::reset_repair(&self.personal, book);
        if let Some(old) = self.sessions.remove(&format!("chapters:{book}")) {
            self.host.close(&old);
        }
        Ok(result)
    }

    // The remote cleanup tests exercise the synchronous delete path directly.
    // Library IPC always stages removals on its own worker.
    #[cfg(all(test, desktop))]
    pub(super) fn remove_library_book(&mut self, b: &str) -> Result<()> {
        let personal = self.part(b)?.scope == "device";
        self.close_book(b);
        let p = if personal {
            &mut self.personal
        } else {
            self.account.as_mut().context("session")?
        };
        match p.delete_book(b) {
            Err(error) if !personal && error.is::<ps_db::WalCheckpointBusy>() => {
                // The account deletion committed. Retry only the cleanup.
                remote::queue_cleanup_sweep(&self.reconciler);
                Ok(())
            }
            result => result,
        }
    }

    pub(crate) fn prepare_png(&self, args: &V, filename: &str, generation: u64) -> Result<V> {
        let (book, scope) = share_keys(args)?;
        if book.is_some() || scope.is_some() {
            let account = self.account.as_ref().context("account unavailable")?;
            let key = book.context("missing book key")?;
            ensure!(
                account.scope.strip_prefix("acct:") == Some(scope.context("missing scope")?),
                "session changed"
            );
            let id = account.db.query_row(
                "SELECT id FROM local_books WHERE coalesce(remote_ref,id)=? AND source_kind='reading_book'",
                [key], |row| row.get::<_,String>(0))?;
            ensure!(
                Self::readable_book_ref(account, &id)?.as_deref() == Some(key),
                "book unavailable"
            );
            self.ensure_readable(account, &id)?;
            let _gate = remote::lock_readable(&self.reconciler, &id, key)?;
        }
        let mut payload = native::png_payload(filename, text(args, "base64Png")?, book, scope);
        payload["generation"] = json!(generation);
        Ok(payload)
    }

    pub(crate) fn imported_books(&mut self, ids: &[String], failures: Vec<V>) -> Result<V> {
        let books = if ids.is_empty() {
            json!([])
        } else {
            self.shelf(Some(ids))?
        };
        if failures.is_empty() {
            Ok(books)
        } else {
            Ok(json!({"books":books,"failures":failures}))
        }
    }

    pub fn execute(&mut self, name: &str, a: &V, app: &AppHandle) -> Result<V> {
        let p = &self.personal;
        let book = a["bookId"].as_str().unwrap_or("");
        if !book.is_empty()
            && matches!(
                name,
                "reader_load_window" | "reader_load_chapters" | "reader_search_fts"
            )
            && let Some(target) = self
                .parts()
                .find(|part| part.is_book_fts_pending(book).unwrap_or(false))
        {
            let _ = target.prioritize_fts_book(book);
            library_ops::wake_fts_worker(app);
        }
        let ids = || -> Result<Vec<&str>> {
            a["bookIds"]
                .as_array()
                .context("ids")?
                .iter()
                .map(|v| v.as_str().context("id"))
                .collect()
        };
        let null = V::Null;
        match name {
            "app_get_update_prefs"
            | "app_save_update_prefs"
            | "app_download_update"
            | "app_install_update" => crate::updater::execute(self, name, a, app),
            "app_set_foreground_state" => {
                let active = a["active"].as_bool().context("active")?;
                if self.account.is_some() {
                    remote::set_foreground(app, &self.reconciler, active);
                    if !active {
                        crate::reading_sync::flush_pending(self, None);
                    }
                }
                Ok(json!({ "active": active }))
            }
            "export_notes_snapshot" => native::export_notes_snapshot(app, self, a),
            "notes_export_markdown" => {
                let name = format!("powlshaw-notes-{}.md", &now()[..10]);
                let markdown = text(a, "markdown")?;
                let book_id = a.get("bookId").and_then(|value| value.as_str());
                let scope_key = a.get("scopeKey").and_then(|value| value.as_str());
                let saved = if book_id.is_none() && scope_key.is_none() {
                    native::save_notes(app, &name, markdown)
                } else {
                    native::save_notes_with_context(
                        app,
                        &name,
                        markdown,
                        Some(self),
                        book_id,
                        scope_key,
                    )
                };
                match saved {
                    Ok(V::Null) => Ok(json!({ "cancelled": true })),
                    result => result,
                }
            }
            "media_save_png" => {
                let filename = text(a, "filename")?;
                let base64_png = text(a, "base64Png")?;
                let generation = app.state::<crate::State>().share_fence().current();
                let check = || {
                    app.state::<crate::State>()
                        .recheck_png(a, filename, generation)
                };
                check()?;
                native::save_png_scoped(app, filename, base64_png, check)
            }
            "fonts_import_picker" => {
                crate::media::picker_report(native::fonts_import_picker(app, self)?)
            }
            "fonts_list_custom"
            | "fonts_import_custom"
            | "fonts_remove_custom"
            | "fonts_remove_custom_batch"
            | "fonts_import_from_path"
            | "fonts_import_chunk" => crate::media::fonts(self, name, a),
            "library_import_bytes" => {
                let batch = crate::media::import_files(&mut self.personal, &a["files"])?;
                if !batch.ids.is_empty() {
                    library_ops::wake_fts_worker(app);
                }
                self.imported_books(&batch.ids, batch.failures)
            }
            "prefs_get_appearance" | "prefs_get_typography" => {
                let key = &name[10..];
                let mut fallback = defaults(key);
                if key == "typography" {
                    fallback["typographyV2"] = json!({"version":2,"layout":{"columns":"auto"}});
                }
                let mut prefs = get(p, key, fallback)?;
                if key == "typography" {
                    // Replay may have created a partial row containing only the highlight style.
                    if let Some(fields) = prefs.as_object_mut() {
                        for (name, value) in defaults(key).as_object().unwrap() {
                            fields.entry(name).or_insert_with(|| value.clone());
                        }
                    }
                    // Distinguish an unreadable database from an older shell
                    // (missing field) and an unset timer (null minutes).
                    prefs["readingHabits"] = match extensions::habits::export_habits(&p.db) {
                        Ok(habits) => json!({
                            "idlePauseMinutes": habits.and_then(|h| h.idle_pause_minutes)
                        }),
                        Err(_) => V::Null,
                    };
                    let extra = typography_v2(p, "global", "reader", None)?;
                    if ps_sync_byos::valid_typography_v2(&extra) {
                        prefs["typographyV2"] = extra;
                    }
                }
                Ok(prefs)
            }
            // Dedicated patch on the registered preferences IPC. Never replace
            // typography or translation profiles when changing only the timer.
            "prefs_save_typography" if a["prefs"].get("readingHabits").is_some() => {
                let patch = &a["prefs"]["readingHabits"];
                let minutes = extension_input::<ReadingTimerPatch>(patch)?;
                let saved = extensions::habits::save_idle_minutes(
                    &p.db,
                    minutes.idle_pause_minutes,
                    minutes.migrate,
                )?;
                Ok(json!({"idlePauseMinutes": saved}))
            }
            "prefs_save_appearance" | "prefs_save_typography" => {
                let key = &name[11..];
                let tx = p.db.unchecked_transaction()?;
                if key == "typography"
                    && let Some(extra) = a["prefs"].get("typographyV2")
                {
                    typography_v2(p, "global", "reader", Some(extra))?;
                }
                set(p, key, &settings(key, &a["prefs"]))?;
                if key == "typography" {
                    extensions::habits::sync_highlight_style(&p.db)?;
                }
                tx.commit()?;
                Ok(null)
            }
            "prefs_get_book_typography" => self.book_typography(book, None),
            "prefs_patch_book_typography" => {
                self.book_typography(book, Some(a.get("patch").context("patch")?))
            }
            "library_get_book_journey" => self.book_journey(book, &a["cursor"]),
            "library_get_export_cover" => {
                Ok(self.export_cover(book, &a["purpose"]).unwrap_or(V::Null))
            }
            "wishlist_list" => self.wishlist(None),
            "wishlist_set" => self.wishlist(Some(&a["input"])),
            "auth_get_cached_session" => self.cached_session(),
            "library_list_shelf" => self.shelf(None),
            "library_list_groups" => Ok(json!(p.groups()?)),
            "library_create_group" => {
                let key = id();
                let order = p.groups()?.len() as i64;
                let label = text(a, "name")?.trim();
                p.save_group(&key, label, order)?;
                Ok(json!({"id":key,"name":label,"sortOrder":order,"bookCount":0}))
            }
            "library_delete_group" => {
                p.delete_group(text(a, "groupId")?)?;
                Ok(null)
            }
            "library_assign_group" => {
                let tx = p.db.unchecked_transaction()?;
                for b in ids()? {
                    if let Some(group) = a["groupId"].as_str() {
                        p.membership(group, b, true)?
                    } else {
                        p.db.execute(
                            "UPDATE shelf_books SET deleted_at=unixepoch()*1000 WHERE book_id=?",
                            [b],
                        )?;
                    }
                }
                tx.commit()?;
                Ok(null)
            }
            "library_update_metadata" | "library_set_hide_annotations" => {
                let p = self.part(book)?;
                let patch = &a["patch"];
                if let Some(h) = a["hide"].as_bool() {
                    set(p, &format!("hide:{book}"), &json!(h))?;
                    return Ok(null);
                }
                let patch = patch.as_object().context("metadata patch")?;
                let title = patch
                    .get("title")
                    .map(|value| value.as_str().context("title"))
                    .transpose()?;
                let author = patch
                    .get("author")
                    .map(|value| value.as_str().context("author"))
                    .transpose()?;
                let description = patch
                    .get("description")
                    .map(|value| value.as_str().context("description"))
                    .transpose()?;
                let memo = patch
                    .get("bookMemo")
                    .map(|value| value.as_str().context("book memo"))
                    .transpose()?;
                let cover = match patch.get("coverUrl") {
                    None => None,
                    Some(value) if value.is_null() => Some(None),
                    Some(value) => {
                        let cover = value.as_str().context("cover")?;
                        ensure!(cover.starts_with("data:image/") || cover.starts_with("https://"));
                        Some(Some(cover))
                    }
                };
                // All patch values, including a supplied cover, are validated before
                // any memo or title write can occur.
                p.override_metadata(book, title, author, description, None)?;
                if let Some(memo) = memo {
                    set(p, &format!("memo:{book}"), &json!(memo))?;
                }
                if let Some(cover) = cover {
                    set(
                        p,
                        &format!("cover:{book}"),
                        &json!(cover.map(str::to_owned)),
                    )?;
                }
                Ok(self.shelf(Some(&[book.into()]))?[0].clone())
            }
            "library_mark_finished" => {
                for b in ids()? {
                    let p = self.part(b)?;
                    let done = a["finished"].as_bool().context("finished")?;
                    p.mark_finished(b, done)?;
                }
                Ok(null)
            }
            "library_reset_progress" => {
                let p = self.part(book)?;
                p.clear_progress(book)?;
                Ok(null)
            }
            "library_scan_folder_preview" => library_ops::scan_folder_preview(self, app),
            "library_commit_folder_scan" => library_ops::commit_folder_scan(self, app, a),
            "library_import_paths" => library_ops::import_paths(self, app, a),
            "library_fts_status" => library_ops::fts_status(p, self.account.as_ref()),
            "library_import_picker" => library_ops::import_picker(self, app, a),
            "reading_submit_pick_file" => native::pick_coreading_source(app, &self.personal.dir),
            "library_import_folder" | "library_add_watch_root" | "library_relink_file" => {
                let folder = matches!(name, "library_import_folder" | "library_add_watch_root");
                let relink = name == "library_relink_file";
                let native::Picked {
                    ids,
                    root,
                    failures,
                    ..
                } = native::pick(
                    app,
                    &mut self.personal,
                    folder,
                    folder || relink || a["mode"] == "link",
                    relink.then_some(book),
                )?;
                if name == "library_add_watch_root"
                    && let Some(root) = root
                {
                    self.personal.db.execute(
                        "INSERT OR REPLACE INTO watch_roots VALUES(?,?,unixepoch()*1000)",
                        params![root, ids.len().to_string()],
                    )?;
                    let mut item = reader::root_item(&self.personal, &root)?;
                    if !failures.is_empty() {
                        item["failedCount"] = json!(failures.len());
                    }
                    return Ok(item);
                }
                if name == "library_add_watch_root" {
                    return Ok(null);
                }
                if relink && !ids.is_empty() {
                    reader::reset_repair(&self.personal, book);
                }
                let books = self.imported_books(&ids, failures)?;
                if relink {
                    return Ok(books[0].clone());
                }
                Ok(books)
            }
            "library_list_watch_roots" | "library_remove_watch_root" => reader::roots(p, a),
            "reader_save_progress" => {
                reader::execute(self, name, a)?;
                let saved = text(&a["params"], "bookId")?;
                // The write is committed. A failed shelf projection must not prompt a
                // second write of the same reading interval.
                Ok(self
                    .shelf(Some(&[saved.to_owned()]))
                    .ok()
                    .and_then(|mut v| v.as_array_mut()?.pop())
                    .unwrap_or(V::Null))
            }
            "reader_release_window" => {
                let had_session = !self.sessions.is_empty();
                self.release_window(book, text(a, "windowId")?);
                // Replacing one window while another is open is not a book close.
                if had_session && self.sessions.is_empty() {
                    crate::reading_sync::flush_pending(self, Some(book));
                }
                Ok(V::Null)
            }
            "reader_load_window" | "reader_load_chapters" => {
                if self.part(book)?.scope != "device" {
                    remote::refresh_later(app, &self.reconciler, false);
                }
                if name == "reader_load_window" {
                    return self.load_window(
                        book,
                        #[cfg(target_os = "android")]
                        app,
                        &a["request"],
                    );
                }
                let index: Option<u64> = serde_json::from_value(a["chapterIndex"].clone())?;
                self.chapters(
                    book,
                    #[cfg(target_os = "android")]
                    app,
                    index,
                )
            }
            "reader_reload_txt_encoding" => {
                #[cfg(target_os = "ios")]
                let mut access = native::ScopedAccess::new(app);
                self.reload_txt(a, |uri| {
                    #[cfg(target_os = "android")]
                    if uri.starts_with("content://") {
                        return native::descriptor(app, uri, "r");
                    }
                    #[cfg(target_os = "ios")]
                    if uri.starts_with("file://") {
                        let mut opts = tauri_plugin_fs::OpenOptions::new();
                        opts.read(true);
                        return access.open(tauri_plugin_fs::FilePath::Url(uri.parse()?), opts);
                    }
                    let path = std::path::Path::new(uri);
                    ensure!(path.is_absolute() && path.is_file() && !path.is_symlink());
                    Ok(std::fs::File::open(path)?)
                })
            }
            "reader_system_lookup" => {
                let term = text(a, "term")?.trim();
                ensure!(!term.is_empty() && term.len() < 512);
                #[cfg(mobile)]
                return Ok(
                    native::call(app, "lookup", json!({"op":"lookup","key":term}))?["opened"]
                        .clone(),
                );
                #[cfg(target_os = "macos")]
                {
                    let term = percent_encoding::utf8_percent_encode(
                        term,
                        percent_encoding::NON_ALPHANUMERIC,
                    );
                    let launched = std::process::Command::new("/usr/bin/open")
                        .args([
                            "-b",
                            "com.apple.Dictionary",
                            &format!("x-dictionary:d:{term}"),
                        ])
                        .status()
                        .is_ok_and(|s| s.success());
                    Ok(json!(launched))
                }
                #[cfg(all(desktop, not(target_os = "macos")))]
                Ok(json!(false))
            }
            #[cfg(target_os = "android")]
            "storage_get_usage" | "storage_clear_cache" => {
                #[cfg(target_os = "android")]
                let cache = {
                    use tauri::Manager;
                    Some(app.path().cache_dir()?)
                };
                #[cfg(not(target_os = "android"))]
                let cache: Option<std::path::PathBuf> = None;
                reader::storage::usage(self, name == "storage_clear_cache", a, cache.as_deref())
            }
            "storage_get_locations" => crate::v38_commands::storage_get_locations(self, app),
            "storage_pick_location" => {
                crate::v38_commands::storage_pick_location(app, text(a, "kind")?)
            }
            "storage_open_location" => {
                crate::v38_commands::storage_open_location(self, app, text(a, "locationId")?)
            }
            "storage_compact" => crate::v38_commands::storage_compact(
                self,
                a["scope"].as_str().unwrap_or("all"),
                app,
            ),
            "storage_get_book_usage" => {
                crate::v38_commands::storage_get_book_usage(self, text(a, "bookId")?)
            }
            "storage_release_book_cache" => {
                let cats: Vec<String> = serde_json::from_value(a["categories"].clone())?;
                crate::v38_commands::storage_release_book_cache(
                    self,
                    text(a, "bookId")?,
                    &cats,
                    app,
                )
            }
            "library_export_book" => crate::v38_commands::library_export_book(
                self,
                app,
                text(a, "bookId")?,
                text(a, "format")?,
                text(a, "destination")?,
            ),
            "reader_get_images" => crate::v38_commands::reader_get_images(self, text(a, "bookId")?),
            "reader_save_image" => crate::v38_commands::reader_save_image(
                self,
                app,
                text(a, "bookId")?,
                text(a, "imageId")?,
            ),
            "reader_upgrade_epub" => {
                crate::v38_commands::reader_upgrade_epub(self, text(a, "bookId")?)
            }
            "translation_get_settings" => crate::v38_commands::translation_get_settings(self),
            "translation_save_settings" => crate::v38_commands::translation_save_settings(self, a),
            "translation_test" => crate::v38_commands::translation_test(self, a),
            "translation_list_models" => crate::v38_commands::translation_list_models(self, a),
            "translation_delete_profile" => {
                crate::v38_commands::translation_delete_profile(self, text(a, "providerId")?)
            }
            "translation_start" => crate::v38_commands::translation_start(self, app, &a["request"]),
            "translation_clear_cache" => crate::v38_commands::translation_clear_cache(self, a),
            "dictionary_list" => crate::v38_commands::dictionary_list(self),
            "dictionary_import" => crate::v38_commands::dictionary_import(self, app, &a["source"]),
            "dictionary_configure" => crate::v38_commands::dictionary_configure(self, &a["items"]),
            "dictionary_remove" => {
                crate::v38_commands::dictionary_remove(self, text(a, "dictionaryId")?)
            }
            "dictionary_lookup" => crate::v38_commands::dictionary_lookup(self, a),
            "dictionary_export_catalog" => crate::v38_commands::dictionary_export_catalog(self),
            "dictionary_apply_catalog" => {
                crate::v38_commands::dictionary_apply_catalog(self, &a["catalog"])
            }
            "translation_export_portable" => crate::v38_commands::translation_export_portable(self),
            "translation_apply_portable" => {
                crate::v38_commands::translation_apply_portable(self, &a["profiles"])
            }
            "font_export_portable" => crate::v38_commands::font_export_portable(self),
            "font_apply_portable" => crate::v38_commands::font_apply_portable(self, &a["bundle"]),
            n if n.starts_with("reader_")
                || n.starts_with("stats_")
                || n.starts_with("storage_") =>
            {
                reader::execute(self, n, a)
            }
            "applock_get_config" => self.app_lock_config(),
            "applock_save_config" => {
                let mut config = lock_config(&a["config"]);
                let old = self.vault.get("lock_pin")?;
                let changing_pin = a["newPin"].is_string();
                if old.is_some()
                    && get(p, "lock", defaults("lock"))?["enabled"] == true
                    && (changing_pin || config["enabled"] != true)
                {
                    ensure!(self.verified, "verify current PIN");
                }
                if let Some(pin) = a["newPin"].as_str() {
                    self.vault.set("lock_pin", &ps_keystore::hash_pin(pin)?)?;
                    // The vault update survives a later settings write failure.
                    self.verified = false;
                }
                config["hasPin"] = json!(old.is_some() || a["newPin"].is_string());
                ensure!(config["enabled"] != true || config["hasPin"] == true);
                set(p, "lock", &config)?;
                self.verified = false;
                Ok(config)
            }
            "applock_verify_pin" => {
                self.verified = false;
                self.verified = self
                    .vault
                    .get("lock_pin")?
                    .is_some_and(|h| ps_keystore::verify_pin(a["pin"].as_str().unwrap_or(""), &h));
                Ok(json!(self.verified))
            }
            "api_origin_get" => Ok(api_origin_info(&remote::get_api_origin(self)?)),
            "api_origin_set" => {
                let origin = remote::set_api_origin(self, optional_origin(a)?)?;
                Ok(api_origin_info(&origin))
            }
            "api_origin_probe" => remote::probe_api_origin(self, optional_origin(a)?),
            "byos_network_changed" => {
                if a.get("source").is_none() {
                    native::refresh_mobile_network_snapshot(app);
                }
                sync::management::network_changed(p, a)
            }
            "byos_get_network_prefs" => sync::management::get_network_prefs(p),
            "byos_save_network_prefs" => sync::management::save_network_prefs(p, &a["prefs"]),
            "byos_list_attempts" => sync::management::list_attempts(p),
            "byos_get_extension_policy" => get_extension_policy(p),
            "byos_update_extension_policy" => {
                update_extension_policy(p, &a["policy"])?;
                sync::refresh_status(p, &self.vault)
            }
            "byos_set_translation_key_sync" => {
                set_translation_key_sync(p, &mut self.vault, a)?;
                // Return the authoritative local view with this mutation. It is
                // never persisted in the portable sync policy.
                let mut status = sync::refresh_status(p, &self.vault)?;
                status["translationKeyPolicy"] = get_extension_policy(p)?;
                Ok(status)
            }
            "byos_export_extensions" => {
                let policy: ExtensionPolicy = extension_input(&a["policy"])?;
                policy.validate()?;
                let bundle = extensions::export_extensions(&p.db, policy)?;
                Ok(serde_json::to_value(bundle)?)
            }
            "byos_apply_extensions" => {
                let bundle = extension_input(&a["bundle"])?;
                let policy = load_extension_policy(p)?;
                let result = extensions::apply_extensions(&p.db, bundle, policy)?;
                Ok(serde_json::to_value(result)?)
            }
            "byos_seal_translation_key" => {
                let endpoint = translation_tool_endpoint(p, a)?;
                let envelope = encrypted_keys::seal_translation_key(
                    &mut self.vault,
                    key_field(a, "passphrase")?,
                    key_field(a, "profileId")?,
                    key_field(a, "apiKey")?,
                    key_field(a, "vaultId")?,
                    &endpoint,
                )?;
                Ok(serde_json::to_value(envelope)?)
            }
            "byos_open_translation_key" => {
                let endpoint = translation_tool_endpoint(p, a)?;
                // The key is installed in the OS key store. Never return it over IPC.
                encrypted_keys::open_translation_key(
                    &mut self.vault,
                    key_field(a, "passphrase")?,
                    &extension_input(&a["envelope"])?,
                    key_field(a, "vaultId")?,
                    key_field(a, "profileId")?,
                    &endpoint,
                )?;
                Ok(V::Null)
            }
            "byos_rewrap_translation_key" => {
                let endpoint = translation_tool_endpoint(p, a)?;
                let envelope = encrypted_keys::rewrap_translation_key(
                    &mut self.vault,
                    key_field(a, "oldPassphrase")?,
                    key_field(a, "newPassphrase")?,
                    &extension_input(&a["envelope"])?,
                    key_field(a, "vaultId")?,
                    key_field(a, "profileId")?,
                    &endpoint,
                )?;
                Ok(serde_json::to_value(envelope)?)
            }
            n if n.starts_with("byos_")
                || matches!(n, "backup_export_local" | "backup_import_local") =>
            {
                sync::execute(self, n, a, app)
            }
            _ => remote::execute(self, name, a, app),
        }
    }
}

#[cfg(test)]
mod extension_tests {
    use super::*;

    fn device() -> Result<(tempfile::TempDir, Partition)> {
        let root = tempfile::tempdir()?;
        let partition = Partition::open(&root.path().join("partition"), "device")?;
        prepare(&partition)?;
        Ok((root, partition))
    }

    #[test]
    fn patch_cannot_change_authorization_or_unlock_status() -> Result<()> {
        let (_root, p) = device()?;
        for patch in [
            json!({"encryptedTranslationKeys":true}),
            json!({"syncReadingHabits":false, "encryptedTranslationKeys":true}),
            json!({"translationKeysUnlocked":true}),
            json!({"encrypted_translation_keys":true}),
        ] {
            assert!(update_extension_policy(&p, &patch).is_err());
        }
        let active = ExtensionPolicy {
            encrypted_translation_keys: true,
            ..Default::default()
        };
        assert!(
            merge_extension_policy(active, &json!({"encryptedTranslationKeys":false})).is_err()
        );
        assert_eq!(get(&p, EXTENSION_POLICY_KEY, V::Null)?, V::Null);
        Ok(())
    }

    #[test]
    fn missing_policy_uses_native_defaults_without_writing_settings() -> Result<()> {
        let (_root, p) = device()?;
        let default = serde_json::to_value(ExtensionPolicy::default())?;
        assert_eq!(get_extension_policy(&p)?, default);
        assert_eq!(get(&p, EXTENSION_POLICY_KEY, V::Null)?, V::Null);
        Ok(())
    }

    #[test]
    fn invalid_update_preserves_saved_policy_and_unrelated_settings() -> Result<()> {
        let (_root, p) = device()?;
        set(&p, "unrelated", &json!(true))?;
        let policy = serde_json::to_value(ExtensionPolicy::default())?;
        assert_eq!(update_extension_policy(&p, &policy)?, policy);
        for invalid in [V::Null, json!([]), json!(false), json!("{}")] {
            assert!(update_extension_policy(&p, &invalid).is_err());
        }
        assert_eq!(get(&p, "byos_extension_policy_v1", V::Null)?, policy);
        assert_eq!(get_extension_policy(&p)?, policy);
        assert_eq!(get(&p, "unrelated", V::Null)?, true);
        Ok(())
    }

    #[test]
    fn corrupt_policy_is_not_silently_replaced() -> Result<()> {
        let (_root, p) = device()?;
        set(&p, EXTENSION_POLICY_KEY, &json!([]))?;
        assert!(get_extension_policy(&p).is_err());
        assert_eq!(get(&p, EXTENSION_POLICY_KEY, V::Null)?, json!([]));
        Ok(())
    }

    #[test]
    fn unsupported_binary_flags_are_normalized_on_read_and_rejected_on_write() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(root.path(), "device")?;
        prepare(&p)?;
        for field in ["syncDictionaryFiles", "syncFontFiles"] {
            let mut legacy = json!(ExtensionPolicy::default());
            legacy[field] = json!(true);
            set(&p, EXTENSION_POLICY_KEY, &legacy)?;
            assert_eq!(get_extension_policy(&p)?[field], false);
            assert!(update_extension_policy(&p, &legacy).is_err());
            assert_eq!(
                update_extension_policy(&p, &json!({"syncReadingHabits":false}))?[field],
                false
            );
        }
        Ok(())
    }
    #[test]
    fn malformed_extension_fields_do_not_echo_input_in_errors() {
        let input = json!({ "version": "<REDACTED>" });
        let error = extension_input::<HashMap<String, u32>>(&input).unwrap_err();
        assert_eq!(format!("{error:#}"), "invalid_extension_input");
    }

    #[test]
    fn key_fields_reject_missing_or_blank_values_without_trimming_valid_input() -> Result<()> {
        for invalid in [json!({}), json!({"field": 0}), json!({"field": "  "})] {
            assert!(key_field(&invalid, "field").is_err());
        }
        let input = json!({"field": " <REDACTED> "});
        assert_eq!(key_field(&input, "field")?, " <REDACTED> ");
        Ok(())
    }
}
