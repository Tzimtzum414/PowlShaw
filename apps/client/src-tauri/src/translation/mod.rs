//! Synchronous worker entry points. Dispatch off the UI thread.
#![allow(dead_code, unused_imports)] // IPC is installed separately.
mod cache;
mod provider;
mod scheduler;
mod settings;
use anyhow::{Context, Result, anyhow, bail, ensure};
pub use cache::clear_cache;
pub use provider::{Profile, list_models, presets, test_provider, test_provider_sample};
use ps_keystore::KeyStore;
use rusqlite::{Connection, OptionalExtension, params};
pub use scheduler::{Paragraph, Request, run, run_guarded, start};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
pub use settings::{book, delete_profile, profiles, save_profile, select_profile, set_book};
use sha2::{Digest, Sha256};

pub fn ensure_schema(db: &Connection) -> Result<()> {
    cache::schema(db)?;
    settings::schema(db)
}

fn valid_language(s: &str) -> bool {
    (2..=20).contains(&s.len())
        && s.split('-')
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphabetic()))
}

#[cfg(test)]
mod tests;
