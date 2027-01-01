//! Content-addressed blobs. A remote filename is never a local filesystem path.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const MAX_CHUNK: u32 = 4 * 1024 * 1024;
const MAX_CHUNKS: u32 = 65_536;
const MAX_BATCH: usize = 16;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Dictionary,
    Font,
}

impl AssetKind {
    fn namespace(self) -> &'static str {
        match self {
            Self::Dictionary => "dictionaries",
            Self::Font => "fonts",
        }
    }
}

pub fn validate_digest(digest: &str) -> Result<()> {
    ensure!(
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "invalid asset digest"
    );
    Ok(())
}

pub fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssetReferenceV1 {
    pub kind: AssetKind,
    pub content_digest: String,
    pub byte_size: u64,
}

impl AssetReferenceV1 {
    pub fn validate(&self) -> Result<()> {
        validate_digest(&self.content_digest)?;
        ensure!(
            self.byte_size > 0 && self.byte_size <= u64::from(MAX_CHUNK) * u64::from(MAX_CHUNKS),
            "invalid asset size"
        );
        Ok(())
    }

    pub fn paths(&self) -> Result<AssetPaths> {
        self.validate()?;
        Ok(AssetPaths(format!(
            "vault/assets/v1/{}/{}",
            self.kind.namespace(),
            self.content_digest
        )))
    }
}

#[derive(Clone, Debug)]
pub struct AssetPaths(String);

impl AssetPaths {
    pub fn manifest(&self) -> String {
        format!("{}/manifest.json", self.0)
    }

    pub fn chunk(&self, index: u32) -> Result<String> {
        ensure!(index < MAX_CHUNKS, "invalid asset chunk");
        Ok(format!("{}/{index}", self.0))
    }

    pub fn complete(&self) -> String {
        format!("{}/complete", self.0)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssetFileEntry {
    pub name: String,
    pub byte_size: u64,
    pub content_digest: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssetManifestV1 {
    pub version: u16,
    pub kind: AssetKind,
    pub content_digest: String,
    pub byte_size: u64,
    pub chunk_size: u32,
    pub chunk_count: u32,
    pub files: Vec<AssetFileEntry>,
}

impl AssetManifestV1 {
    pub fn reference(&self) -> AssetReferenceV1 {
        AssetReferenceV1 {
            kind: self.kind,
            content_digest: self.content_digest.clone(),
            byte_size: self.byte_size,
        }
    }

    pub fn validate(&self) -> Result<()> {
        self.reference().validate()?;
        ensure!(
            self.version == 1 && (1..=MAX_CHUNK).contains(&self.chunk_size),
            "invalid asset manifest"
        );
        ensure!(
            self.chunk_count <= MAX_CHUNKS
                && (self.byte_size - 1) / u64::from(self.chunk_size) + 1
                    == u64::from(self.chunk_count),
            "invalid asset chunk count"
        );
        ensure!(
            (1..=1024).contains(&self.files.len()),
            "invalid asset file count"
        );
        let mut names = BTreeSet::new();
        let mut remaining = self.byte_size;
        for entry in &self.files {
            let name = entry.name.to_ascii_lowercase();
            let stem = name.split('.').next().unwrap_or_default();
            ensure!(
                !stem.is_empty()
                    && name.len() <= 128
                    && !name.ends_with('.')
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    && !matches!(stem, "con" | "prn" | "aux" | "nul")
                    && !(stem.len() == 4
                        && (stem.starts_with("com") || stem.starts_with("lpt"))
                        && stem.as_bytes()[3].is_ascii_digit())
                    && names.insert(name),
                "invalid asset filename"
            );
            validate_digest(&entry.content_digest)?;
            ensure!(
                entry.byte_size > 0 && entry.byte_size <= remaining,
                "invalid asset file size"
            );
            remaining -= entry.byte_size;
        }
        ensure!(remaining == 0, "incomplete asset manifest");
        Ok(())
    }

    /// Only pass indices for chunks already verified against this manifest.
    /// Publish the complete marker separately, after checking the assembled digest.
    pub fn plan(&self, verified: &BTreeSet<u32>, limit: usize) -> Result<TransferPlan> {
        self.validate()?;
        ensure!(
            (1..=MAX_BATCH).contains(&limit) && verified.iter().all(|i| *i < self.chunk_count),
            "invalid asset resume state"
        );
        let paths = self.reference().paths()?;
        let mut chunks = Vec::new();
        for index in (0..self.chunk_count)
            .filter(|i| !verified.contains(i))
            .take(limit)
        {
            let offset = u64::from(index) * u64::from(self.chunk_size);
            chunks.push(ChunkTransfer {
                index,
                path: paths.chunk(index)?,
                offset,
                length: (self.byte_size - offset).min(u64::from(self.chunk_size)) as u32,
            });
        }
        Ok(TransferPlan {
            chunks,
            remaining: self.chunk_count - verified.len() as u32,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct ChunkTransfer {
    pub index: u32,
    pub path: String,
    pub offset: u64,
    pub length: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct TransferPlan {
    pub chunks: Vec<ChunkTransfer>,
    /// Includes the returned batch until its chunks have been verified.
    pub remaining: u32,
}

/// Deletion requires a canonical, book-specific prefix, never a digest substring.
pub fn is_book_cleanup_candidate(path: &str, book_id: &str) -> bool {
    if validate_digest(book_id).is_err() {
        return false;
    }
    let Some(leaf) = path.strip_prefix(&format!("vault/books/{book_id}/")) else {
        return false;
    };
    matches!(leaf, "manifest.json" | "complete")
        || leaf
            .parse::<u32>()
            .is_ok_and(|index| index.to_string() == leaf)
}
