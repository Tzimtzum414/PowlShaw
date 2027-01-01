//! Opt-in data streams independent of the core operation log.
pub mod assets;
pub mod dictionaries;
pub mod encrypted_keys;
pub mod fonts;
pub mod habits;
pub mod journal;
pub mod schema;
pub mod translation;

use anyhow::{Result, ensure};
use dictionaries::{InstallationState, PortableDictionaryV1};
use fonts::PortableFontsV1;
use habits::PortableReadingHabitsV1;
use rusqlite::Connection;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::HashSet;
use translation::{
    PortableBookTranslationV1, PortableTranslationProfileV1, PortableTranslationSelectionV1,
};

pub use schema::ensure_schema;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtensionPolicy {
    #[serde(rename = "syncTranslationProfiles", alias = "translationProfiles")]
    pub translation_profiles: bool,
    #[serde(
        rename = "syncTranslationBookSettings",
        alias = "translationPreferences"
    )]
    pub translation_preferences: bool,
    #[serde(rename = "syncDictionaryCatalog", alias = "dictionaryCatalog")]
    pub dictionary_catalog: bool,
    #[serde(rename = "syncDictionaryFiles", alias = "dictionaryFiles")]
    pub dictionary_files: bool,
    #[serde(rename = "syncFontPreferences", alias = "fontPreferences")]
    pub font_preferences: bool,
    #[serde(rename = "syncFontFiles", alias = "fontFiles")]
    pub font_files: bool,
    #[serde(rename = "syncReadingHabits", alias = "readingHabits")]
    pub reading_habits: bool,
    pub encrypted_translation_keys: bool,
}

impl Default for ExtensionPolicy {
    fn default() -> Self {
        Self {
            translation_profiles: true,
            translation_preferences: true,
            dictionary_catalog: true,
            dictionary_files: false,
            font_preferences: true,
            font_files: false,
            reading_habits: true,
            encrypted_translation_keys: false,
        }
    }
}

impl ExtensionPolicy {
    /// Binary dictionary/font transfer is not implemented yet. Reject enabling
    /// those flags instead of advertising a capability that cannot complete.
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.dictionary_files && !self.font_files,
            "binary extension asset sync is not supported"
        );
        Ok(())
    }

    /// Normalize legacy persisted configurations that enabled unsupported flags.
    pub fn normalize_unsupported(&mut self) {
        self.dictionary_files = false;
        self.font_files = false;
    }

    /// Key material has a separate namespace and an explicit user interaction.
    /// Ordinary export never asks a key store for credentials.
    pub fn seal_translation_key(
        &self,
        context: encrypted_keys::CredentialContext<'_>,
        passphrase: &[u8],
        credential: &[u8],
    ) -> Result<encrypted_keys::EncryptedCredentialEnvelopeV1> {
        ensure!(
            self.encrypted_translation_keys,
            "encrypted key sync disabled"
        );
        Ok(encrypted_keys::seal_credential(
            context, passphrase, credential,
        )?)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtensionBundle {
    pub profiles: Vec<PortableTranslationProfileV1>,
    pub selection: Option<PortableTranslationSelectionV1>,
    pub books: Vec<PortableBookTranslationV1>,
    pub dictionaries: Vec<PortableDictionaryV1>,
    /// Absence does not clear the receiving device's lists.
    pub fonts: Option<PortableFontsV1>,
    pub habits: Option<PortableReadingHabitsV1>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionApplyReport {
    pub profiles: usize,
    pub translation_preferences: usize,
    pub dictionaries: usize,
    pub dictionaries_needed: usize,
    pub dictionaries_downloadable: usize,
    pub fonts: bool,
    pub habits: bool,
}

pub fn client_setting(db: &Connection, key: &str) -> Result<Option<serde_json::Value>> {
    use rusqlite::OptionalExtension;
    if !db.table_exists(None, "client_settings")? {
        return Ok(None);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM client_settings WHERE key=?1",
            [key],
            |r| r.get(0),
        )
        .optional()?;
    raw.map(|s| decode(&s)).transpose()
}

fn set_client_setting(db: &Connection, key: &str, value: &serde_json::Value) -> Result<()> {
    if db.table_exists(None, "client_settings")? {
        db.execute(
            "INSERT INTO client_settings(key,value) VALUES(?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value",
            rusqlite::params![key, value.to_string()],
        )?;
    }
    Ok(())
}

pub fn excluded_books(db: &Connection) -> Result<HashSet<String>> {
    if !db.table_exists(None, "local_books")? {
        return Ok(HashSet::new());
    }
    let mut query = db.prepare(
        "SELECT id FROM local_books WHERE availability='quarantine' OR status='taken_down'",
    )?;
    Ok(query
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && translation::portable_text(s)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn valid_label(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 512
        && !s.contains(['/', '\\', ':', '@', '%'])
        && translation::portable_text(s)
        && !s.chars().any(char::is_control)
        && !matches!(s, "." | "..")
}

fn columns(db: &Connection, table: &str) -> Result<HashSet<String>> {
    let mut q = db.prepare("SELECT name FROM pragma_table_info(?1)")?;
    let rows = q.query_map([table], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn decode<T: DeserializeOwned>(data: &str) -> Result<T> {
    serde_json::from_str(data).map_err(|_| anyhow::anyhow!("invalid extension data"))
}

fn json_rows<T: DeserializeOwned>(db: &Connection, sql: &str) -> Result<Vec<T>> {
    let mut query = db.prepare(sql)?;
    let rows = query.query_map([], |row| row.get::<_, String>(0))?;
    rows.map(|row| decode(&row?)).collect()
}

/// Can be nested inside the caller's transaction. Even validation failures on
/// the last entity roll back the entire import.
fn atomic<T>(db: &Connection, apply: impl FnOnce() -> Result<T>) -> Result<T> {
    db.execute_batch("SAVEPOINT byos_extension_apply")?;
    let result = apply().and_then(|value| {
        db.execute_batch("RELEASE byos_extension_apply")?;
        Ok(value)
    });
    if result.is_err() {
        db.execute_batch("ROLLBACK TO byos_extension_apply; RELEASE byos_extension_apply")?;
    }
    result
}

impl ExtensionBundle {
    fn restrict(&mut self, policy: ExtensionPolicy) {
        if !policy.translation_profiles {
            self.profiles.clear();
        }
        if !policy.translation_preferences {
            self.selection = None;
            self.books.clear();
        }
        if !policy.dictionary_catalog {
            self.dictionaries.clear();
        }
        if !policy.dictionary_files {
            for item in &mut self.dictionaries {
                item.asset = None;
            }
        }
        if !policy.font_preferences {
            self.fonts = None;
        }
        if !policy.font_files
            && let Some(fonts) = &mut self.fonts
        {
            for face in &mut fonts.faces {
                face.asset = None;
            }
        }
        if !policy.reading_habits {
            self.habits = None;
        }
    }

    fn validate(&self) -> Result<()> {
        let mut profiles = HashSet::new();
        let mut books = HashSet::new();
        let mut dictionaries = HashSet::new();
        for profile in &self.profiles {
            profile.validate()?;
            ensure!(profiles.insert(&profile.id), "duplicate profile");
        }
        if let Some(selection) = &self.selection {
            selection.validate()?;
        }
        for book in &self.books {
            book.validate()?;
            ensure!(books.insert(&book.book_id), "duplicate book translation");
        }
        for item in &self.dictionaries {
            item.validate()?;
            ensure!(
                dictionaries.insert(&item.dictionary_id),
                "duplicate dictionary"
            );
        }
        if let Some(fonts) = &self.fonts {
            fonts.validate()?;
        }
        if let Some(habits) = &self.habits {
            habits.validate()?;
        }
        Ok(())
    }
}

fn delete_setting(db: &Connection, key: &str) -> Result<()> {
    if db.table_exists(None, "client_settings")? {
        db.execute("DELETE FROM client_settings WHERE key=?1", [key])?;
    }
    Ok(())
}

/// Called by the journal only after the tombstone wins its generation check.
/// Keep the mirror and the settings read by the app in the same transaction.
pub(crate) fn remove_extension_entity(
    db: &rusqlite::Connection,
    kind: crate::extensions::journal::ExtensionEntityKind,
    entity_id: &str,
) -> anyhow::Result<()> {
    use journal::ExtensionEntityKind::*;
    ensure_schema(db)?;
    atomic(db, || {
        match kind {
            TranslationProfile | TranslationSelection | TranslationBook => {
                let tag = match kind {
                    TranslationProfile => "translation.profile.v1",
                    TranslationSelection => "translation.selection.v1",
                    _ => "translation.book.v1",
                };
                if kind == TranslationProfile {
                    translation::remove_synced_profile(db, entity_id)?;
                    translation::forget_selection(db, entity_id)?;
                } else if kind == TranslationSelection {
                    translation::clear_synced_selection(db)?;
                } else {
                    translation::remove_synced_book(db, entity_id)?;
                }
                db.execute(
                    "DELETE FROM translation_extension_profiles WHERE entity_kind=?1 AND entity_id=?2",
                    rusqlite::params![tag, entity_id],
                )?;
                if kind == TranslationProfile {
                    db.execute(
                        "DELETE FROM ext_staged_profiles WHERE entity_id=?1",
                        [entity_id],
                    )?;
                }
            }
            DictionaryCatalog => {
                db.execute(
                    "DELETE FROM dictionary_catalog WHERE dictionary_id=?1",
                    [entity_id],
                )?;
                if db.table_exists(None, "dictionary_catalog_v1")? {
                    db.execute("DELETE FROM dictionary_catalog_v1 WHERE id=?1", [entity_id])?;
                }
                let fields = columns(db, "dictionaries")?;
                if fields.contains("dictionary_id") {
                    db.execute(
                        "DELETE FROM dictionaries WHERE dictionary_id=?1",
                        [entity_id],
                    )?;
                } else if fields.contains("id") {
                    db.execute("DELETE FROM dictionaries WHERE id=?1", [entity_id])?;
                }
            }
            FontFace => {
                db.execute(
                    "DELETE FROM font_catalog WHERE content_digest || '-' || face_index=?1",
                    [entity_id],
                )?;
            }
            FontPreference => fonts::remove_preference(db)?,
            FontFavorites | FontRecents | FontFamilyRules => {
                fonts::remove_synced_list(db, kind)?;
            }
            ReadingHabits => habits::remove_habits(db)?,
        }
        Ok(())
    })
}

pub fn export_extensions(db: &Connection, policy: ExtensionPolicy) -> Result<ExtensionBundle> {
    ensure_schema(db)?;
    atomic(db, || {
        let mut bundle = ExtensionBundle::default();
        if policy.translation_profiles {
            bundle.profiles = translation::snapshot_profiles(db)?;
        }
        if policy.translation_preferences {
            (bundle.selection, bundle.books) = translation::preferences(db)?;
        }
        if policy.dictionary_catalog {
            bundle.dictionaries = dictionaries::export_catalog(db)?;
        }
        if policy.font_preferences {
            let state = fonts::export_fonts(db)?;
            if state != PortableFontsV1::default() || fonts::has_explicit_lists(db)? {
                bundle.fonts = Some(state);
            }
        }
        if policy.reading_habits {
            bundle.habits = habits::export_habits(db)?;
        }
        bundle.restrict(policy);
        bundle.validate()?;
        Ok(bundle)
    })
}

pub fn apply_extensions(
    db: &Connection,
    mut bundle: ExtensionBundle,
    policy: ExtensionPolicy,
) -> Result<ExtensionApplyReport> {
    bundle.restrict(policy);
    bundle.validate()?;
    ensure_schema(db)?;
    atomic(db, || {
        let mut report = ExtensionApplyReport::default();
        for profile in &bundle.profiles {
            translation::stage_profile(db, profile)?;
            report.profiles += 1;
        }
        if let Some(selection) = &bundle.selection {
            translation::store(db, "translation.selection.v1", "default", selection)?;
            report.translation_preferences += 1;
        }
        for book in &bundle.books {
            translation::apply_book(db, book)?;
            report.translation_preferences += 1;
        }
        for item in &bundle.dictionaries {
            match dictionaries::apply_dictionary(db, item)? {
                InstallationState::Needed => report.dictionaries_needed += 1,
                InstallationState::Downloadable => report.dictionaries_downloadable += 1,
                InstallationState::Installed => {}
            }
            report.dictionaries += 1;
        }
        if let Some(fonts) = &bundle.fonts {
            fonts::apply(db, fonts)?;
            report.fonts = true;
        }
        if let Some(habits) = &bundle.habits {
            habits::apply_habits(db, habits)?;
            report.habits = true;
        }
        Ok(report)
    })
}
