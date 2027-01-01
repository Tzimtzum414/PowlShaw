//! Independent, immutable writer streams. Each destination has its own upload
//! cursor. Download receipts are per destination, application is global per op.
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::collections::HashSet;

use super::{
    ExtensionBundle, ExtensionPolicy,
    assets::sha256,
    atomic,
    dictionaries::PortableDictionaryV1,
    ensure_schema,
    fonts::{
        self, FontFamilyRuleV1, PortableFontFaceV1, PortableFontPreferenceV1, PortableFontRef,
    },
    habits::PortableReadingHabitsV1,
    translation::{
        PortableBookTranslationV1, PortableTranslationProfileV1, PortableTranslationSelectionV1,
    },
    valid_id,
};

pub const MAX_SEGMENT_BYTES: usize = 256 * 1024;
pub const MAX_SEGMENT_OPS: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionStream {
    Translation,
    Dictionaries,
    Fonts,
    Habits,
}

impl ExtensionStream {
    pub fn namespace(self) -> &'static str {
        match self {
            Self::Translation => "vault/extensions/v1/translation",
            Self::Dictionaries => "vault/extensions/v1/dictionaries",
            Self::Fonts => "vault/extensions/v1/fonts",
            Self::Habits => "vault/extensions/v1/habits",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ExtensionEntityKind {
    #[serde(rename = "translation.profile.v1")]
    TranslationProfile,
    #[serde(rename = "translation.selection.v1")]
    TranslationSelection,
    #[serde(rename = "translation.book.v1")]
    TranslationBook,
    #[serde(rename = "dictionary.catalog.v1")]
    DictionaryCatalog,
    #[serde(rename = "font.face.v1")]
    FontFace,
    #[serde(rename = "font.preference.v1")]
    FontPreference,
    #[serde(rename = "font.favorites.v1")]
    FontFavorites,
    #[serde(rename = "font.recents.v1")]
    FontRecents,
    #[serde(rename = "font.family_rules.v1")]
    FontFamilyRules,
    #[serde(rename = "reading.habits.v1")]
    ReadingHabits,
}

impl ExtensionEntityKind {
    pub fn stream(self) -> ExtensionStream {
        use ExtensionEntityKind::*;
        match self {
            TranslationProfile | TranslationSelection | TranslationBook => {
                ExtensionStream::Translation
            }
            DictionaryCatalog => ExtensionStream::Dictionaries,
            FontFace | FontPreference | FontFavorites | FontRecents | FontFamilyRules => {
                ExtensionStream::Fonts
            }
            ReadingHabits => ExtensionStream::Habits,
        }
    }

    fn enabled(self, policy: ExtensionPolicy) -> bool {
        use ExtensionEntityKind::*;
        match self {
            TranslationProfile => policy.translation_profiles,
            TranslationSelection | TranslationBook => policy.translation_preferences,
            DictionaryCatalog => policy.dictionary_catalog,
            FontFace | FontPreference | FontFavorites | FontRecents | FontFamilyRules => {
                policy.font_preferences
            }
            ReadingHabits => policy.reading_habits,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionOpKind {
    Upsert,
    Delete,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", try_from = "WireOperation")]
pub struct ExtensionOperation {
    pub schema_version: u16,
    pub operation_id: String,
    pub entity_kind: ExtensionEntityKind,
    pub entity_id: String,
    pub writer: String,
    pub generation: u64,
    pub parents: Vec<String>,
    pub operation: ExtensionOpKind,
    pub payload: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireOperation {
    schema_version: u16,
    operation_id: String,
    entity_kind: ExtensionEntityKind,
    entity_id: String,
    writer: String,
    generation: u64,
    parents: Vec<String>,
    operation: ExtensionOpKind,
    payload: Value,
}

impl TryFrom<WireOperation> for ExtensionOperation {
    type Error = anyhow::Error;

    fn try_from(w: WireOperation) -> Result<Self> {
        let op = Self {
            schema_version: w.schema_version,
            operation_id: w.operation_id,
            entity_kind: w.entity_kind,
            entity_id: w.entity_id,
            writer: w.writer,
            generation: w.generation,
            parents: w.parents,
            operation: w.operation,
            payload: w.payload,
        };
        op.validate()?;
        Ok(op)
    }
}

enum Payload {
    Profile(PortableTranslationProfileV1),
    Selection(PortableTranslationSelectionV1),
    Book(PortableBookTranslationV1),
    Dictionary(PortableDictionaryV1),
    Face(PortableFontFaceV1),
    Preference(PortableFontPreferenceV1),
    Favorites(Vec<PortableFontRef>),
    Recents(Vec<PortableFontRef>),
    Rules(Vec<FontFamilyRuleV1>),
    Habits(PortableReadingHabitsV1),
    Delete,
}

impl ExtensionOperation {
    pub fn validate(&self) -> Result<()> {
        self.typed().map(|_| ())
    }

    fn parse<T: DeserializeOwned>(&self) -> Result<T> {
        serde_json::from_value(self.payload.clone())
            .map_err(|_| anyhow::anyhow!("invalid extension payload"))
    }

    fn typed(&self) -> Result<Payload> {
        use ExtensionEntityKind::*;
        ensure!(self.schema_version == 1, "unsupported_entity_version");
        let mut seen = HashSet::new();
        ensure!(
            valid_id(&self.operation_id)
                && valid_id(&self.entity_id)
                && valid_id(&self.writer)
                && (1..=i64::MAX as u64).contains(&self.generation)
                && self.parents.len() <= 100
                && self
                    .parents
                    .iter()
                    .all(|p| valid_id(p) && p != &self.operation_id && seen.insert(p)),
            "invalid extension operation"
        );
        if !matches!(
            self.entity_kind,
            TranslationProfile | TranslationBook | DictionaryCatalog | FontFace
        ) {
            ensure!(self.entity_id == "default", "invalid singleton id");
        }
        if self.operation == ExtensionOpKind::Delete {
            ensure!(self.payload.is_null(), "invalid deletion payload");
            return Ok(Payload::Delete);
        }
        Ok(match self.entity_kind {
            TranslationProfile => {
                let p: PortableTranslationProfileV1 = self.parse()?;
                p.validate()?;
                ensure!(self.entity_id == p.id, "profile id mismatch");
                Payload::Profile(p)
            }
            TranslationSelection => {
                let p: PortableTranslationSelectionV1 = self.parse()?;
                p.validate()?;
                Payload::Selection(p)
            }
            TranslationBook => {
                let p: PortableBookTranslationV1 = self.parse()?;
                p.validate()?;
                ensure!(self.entity_id == p.book_id, "book id mismatch");
                Payload::Book(p)
            }
            DictionaryCatalog => {
                let d: PortableDictionaryV1 = self.parse()?;
                d.validate()?;
                ensure!(self.entity_id == d.dictionary_id, "dictionary id mismatch");
                Payload::Dictionary(d)
            }
            FontFace => {
                let face: PortableFontFaceV1 = self.parse()?;
                face.validate()?;
                ensure!(
                    self.entity_id == format!("{}-{}", face.content_digest, face.face_index),
                    "font face id mismatch"
                );
                Payload::Face(face)
            }
            FontPreference => {
                let p: PortableFontPreferenceV1 = self.parse()?;
                p.validate()?;
                Payload::Preference(p)
            }
            FontFavorites => {
                let refs: Vec<PortableFontRef> = self.parse()?;
                fonts::validate_list(&refs, 1024)?;
                Payload::Favorites(refs)
            }
            FontRecents => {
                let refs: Vec<PortableFontRef> = self.parse()?;
                fonts::validate_list(&refs, fonts::MAX_RECENTS)?;
                Payload::Recents(refs)
            }
            FontFamilyRules => {
                let rules: Vec<FontFamilyRuleV1> = self.parse()?;
                let mut names = HashSet::new();
                for rule in &rules {
                    rule.validate()?;
                    ensure!(
                        names.insert(&rule.family_name),
                        "duplicate font family rule"
                    );
                }
                Payload::Rules(rules)
            }
            ReadingHabits => {
                let habits: PortableReadingHabitsV1 = self.parse()?;
                habits.validate()?;
                Payload::Habits(habits)
            }
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtensionSegment {
    pub schema_version: u16,
    pub stream: ExtensionStream,
    pub writer: String,
    pub sequence: u64,
    pub operations: Vec<ExtensionOperation>,
}

impl ExtensionSegment {
    fn validate(&self) -> Result<()> {
        ensure!(self.schema_version == 1, "unsupported_entity_version");
        ensure!(
            valid_id(&self.writer)
                && (1..=i64::MAX as u64).contains(&self.sequence)
                && (1..=MAX_SEGMENT_OPS).contains(&self.operations.len()),
            "segment_invalid"
        );
        let mut seen = HashSet::new();
        for op in &self.operations {
            op.validate()?;
            ensure!(
                self.stream == op.entity_kind.stream()
                    && self.writer == op.writer
                    && seen.insert(&op.operation_id),
                "segment_invalid"
            );
        }
        Ok(())
    }

    pub fn bytes(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let bytes = serde_json::to_vec(self)?;
        ensure!(bytes.len() <= MAX_SEGMENT_BYTES, "operation_too_large");
        Ok(bytes)
    }

    pub fn digest(&self) -> Result<String> {
        Ok(sha256(&self.bytes()?))
    }

    fn path_for(&self, digest: &str) -> String {
        format!(
            "{}/{}/{:020}-{digest}.json",
            self.stream.namespace(),
            self.writer,
            self.sequence
        )
    }

    pub fn path(&self) -> Result<String> {
        Ok(self.path_for(&self.digest()?))
    }

    pub fn decode(path: &str, bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() <= MAX_SEGMENT_BYTES, "segment_invalid");
        let segment: Self =
            serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("segment_invalid"))?;
        segment.validate()?;
        ensure!(path == segment.path_for(&sha256(bytes)), "segment_invalid");
        Ok(segment)
    }
}

/// Count the exact UTF-8 wire bytes including JSON escaping, commas and header.
/// Input must already be scoped to one writer and stream.
pub fn pack_segments(
    stream: ExtensionStream,
    writer: &str,
    first_sequence: u64,
    ops: &[ExtensionOperation],
) -> Result<Vec<ExtensionSegment>> {
    let mut segments = Vec::new();
    let mut rest = ops;
    while !rest.is_empty() {
        let sequence = first_sequence
            .checked_add(segments.len() as u64)
            .ok_or_else(|| anyhow::anyhow!("invalid segment sequence"))?;
        let mut segment = ExtensionSegment {
            schema_version: 1,
            stream,
            writer: writer.into(),
            sequence,
            operations: Vec::new(),
        };
        let mut size = serde_json::to_vec(&segment)?.len();
        for op in rest.iter().take(MAX_SEGMENT_OPS) {
            let bytes = serde_json::to_vec(op)?.len() + usize::from(!segment.operations.is_empty());
            if size + bytes > MAX_SEGMENT_BYTES {
                break;
            }
            segment.operations.push(op.clone());
            size += bytes;
        }
        ensure!(!segment.operations.is_empty(), "operation_too_large");
        segment.validate()?;
        rest = &rest[segment.operations.len()..];
        segments.push(segment);
    }
    Ok(segments)
}

fn remember(db: &Connection, op: &ExtensionOperation) -> Result<()> {
    let stream = op.entity_kind.stream().namespace();
    let json = serde_json::to_string(op)?;
    let changed = db.execute(
        "INSERT INTO ext_ops(stream,operation_id,writer,operation_json)
         VALUES (?1,?2,?3,?4) ON CONFLICT(stream,operation_id) DO NOTHING",
        params![stream, op.operation_id, op.writer, json],
    )?;
    if changed == 0 {
        let same: bool = db.query_row(
            "SELECT operation_json=?3 FROM ext_ops WHERE stream=?1 AND operation_id=?2",
            params![stream, op.operation_id, json],
            |r| r.get(0),
        )?;
        ensure!(same, "journal_collision");
    }
    Ok(())
}

fn scope(destination: &str, writer: &str) -> Result<()> {
    ensure!(
        !destination.is_empty() && destination.len() <= 256 && valid_id(writer),
        "invalid extension stream scope"
    );
    Ok(())
}

pub fn enqueue(db: &Connection, destination: &str, op: &ExtensionOperation) -> Result<()> {
    queue(db, destination, op).map(|_| ())
}

fn queue(db: &Connection, destination: &str, op: &ExtensionOperation) -> Result<bool> {
    scope(destination, &op.writer)?;
    op.validate()?;
    let stream = op.entity_kind.stream();
    // Reject a poisoned head of queue before it can block future uploads.
    pack_segments(
        stream,
        &op.writer,
        i64::MAX as u64,
        std::slice::from_ref(op),
    )?;
    ensure_schema(db)?;
    atomic(db, || {
        remember(db, op)?;
        let added = db.execute(
            "INSERT OR IGNORE INTO ext_outbox(destination,stream,writer,operation_id)
             SELECT ?1,?2,?3,?4 WHERE NOT EXISTS (
                SELECT 1 FROM ext_sent WHERE destination=?1 AND stream=?2 AND operation_id=?4)",
            params![destination, stream.namespace(), op.writer, op.operation_id],
        )?;
        Ok(added == 1)
    })
}

#[derive(Clone, Copy, Debug)]
pub enum Direction {
    Incoming,
    Outgoing,
}

impl Direction {
    fn name(self) -> &'static str {
        match self {
            Self::Incoming => "incoming",
            Self::Outgoing => "outgoing",
        }
    }
}

pub fn checkpoint(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
    direction: Direction,
) -> Result<u64> {
    if matches!(direction, Direction::Outgoing) {
        return received_checkpoint_inner(db, destination, stream, writer, direction);
    }
    let through = received_checkpoint(db, destination, stream, writer)?;
    // The public application watermark must not skip a disabled entity.
    let first: Option<u64> = db.query_row(
        "SELECT min(sequence) FROM ext_pending_apply
         WHERE destination=?1 AND stream=?2 AND writer=?3",
        params![destination, stream.namespace(), writer],
        |r| r.get(0),
    )?;
    Ok(first.map_or(through, |n| through.min(n - 1)))
}

/// List remote objects after this cursor. Pending entities already have
/// durable local bytes. Legacy policy-blind receipts need one verified reread.
pub fn received_checkpoint(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
) -> Result<u64> {
    let through = received_checkpoint_inner(db, destination, stream, writer, Direction::Incoming)?;
    let first: Option<u64> = db.query_row(
        "SELECT min(sequence) FROM ext_legacy_receipts
         WHERE destination=?1 AND stream=?2 AND writer=?3",
        params![destination, stream.namespace(), writer],
        |r| r.get(0),
    )?;
    Ok(first.map_or(through, |n| through.min(n - 1)))
}

fn received_checkpoint_inner(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
    direction: Direction,
) -> Result<u64> {
    scope(destination, writer)?;
    ensure_schema(db)?;
    let sequence: Option<u64> = db
        .query_row(
            "SELECT sequence FROM ext_stream_checkpoint
         WHERE destination=?1 AND stream=?2 AND writer=?3 AND direction=?4",
            params![destination, stream.namespace(), writer, direction.name()],
            |r| r.get(0),
        )
        .optional()?;
    Ok(sequence.unwrap_or(0))
}

fn advance(
    db: &Connection,
    destination: &str,
    segment: &ExtensionSegment,
    direction: Direction,
    digest: &str,
) -> Result<()> {
    let changed = db.execute(
        "INSERT INTO ext_stream_checkpoint(destination,stream,writer,direction,sequence,digest)
         VALUES (?1,?2,?3,?4,?5,?6)
         ON CONFLICT(destination,stream,writer,direction) DO UPDATE SET
         sequence=excluded.sequence,digest=excluded.digest
         WHERE ext_stream_checkpoint.sequence+1=excluded.sequence",
        params![
            destination,
            segment.stream.namespace(),
            segment.writer,
            direction.name(),
            segment.sequence,
            digest
        ],
    )?;
    ensure!(changed == 1, "journal_gap");
    Ok(())
}

/// Compatibility for callers that explicitly enable every portable category.
pub fn outgoing(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
) -> Result<Option<ExtensionSegment>> {
    outgoing_for_policy(
        db,
        destination,
        stream,
        writer,
        ExtensionPolicy {
            dictionary_files: true,
            font_files: true,
            ..ExtensionPolicy::default()
        },
    )
}

fn allowed(op: &ExtensionOperation, policy: ExtensionPolicy) -> bool {
    // Binary dictionary/font files are not synced yet. Never publish an asset
    // reference whose bytes cannot be fetched by another device.
    op.entity_kind.enabled(policy) && op.payload["asset"].is_null()
}

fn excluded_op(op: &ExtensionOperation, excluded: &HashSet<String>) -> bool {
    op.entity_kind == ExtensionEntityKind::TranslationBook && excluded.contains(&op.entity_id)
}

/// Inspection only. Never PUT this value directly. On retry probe its exact
/// immutable path, even if a policy change now forbids the original upload.
pub fn frozen_upload(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
) -> Result<Option<ExtensionSegment>> {
    scope(destination, writer)?;
    ensure_schema(db)?;
    let frozen: Option<String> = db
        .query_row(
            "SELECT segment_json FROM ext_uploads WHERE destination=?1 AND stream=?2 AND writer=?3",
            params![destination, stream.namespace(), writer],
            |r| r.get(0),
        )
        .optional()?;
    let Some(json) = frozen else { return Ok(None) };
    let segment: ExtensionSegment = super::decode(&json)?;
    ensure!(
        segment.stream == stream && segment.writer == writer && segment.bytes()? == json.as_bytes(),
        "segment_invalid"
    );
    Ok(Some(segment))
}

/// Some means bytes read from the original path. None means authoritative
/// absence only. On timeout, ambiguous listing or GET failure leave it frozen.
/// Serialize this probe with writes to the same destination/writer.
pub fn reconcile_frozen(
    db: &Connection,
    destination: &str,
    segment: &ExtensionSegment,
    remote: Option<&[u8]>,
    policy: ExtensionPolicy,
) -> Result<()> {
    if let Some(bytes) = remote {
        ensure!(segment.bytes()? == bytes, "journal_collision");
        return acknowledge(db, destination, segment);
    }
    scope(destination, &segment.writer)?;
    ensure_schema(db)?;
    let excluded = super::excluded_books(db)?;
    if !segment
        .operations
        .iter()
        .all(|op| allowed(op, policy) && !excluded_op(op, &excluded))
    {
        // Only thaw the exact inspected package. All its operations stay queued.
        let changed = db.execute(
            "DELETE FROM ext_uploads WHERE destination=?1 AND stream=?2 AND writer=?3 AND segment_json=?4",
            params![destination, segment.stream.namespace(), segment.writer, serde_json::to_string(segment)?],
        )?;
        ensure!(changed == 1, "journal_collision");
    }
    Ok(())
}

/// The only source of PUT candidates. A blocked freeze stays immutable until
/// reconcile_frozen confirms its presence or absence.
pub fn outgoing_for_policy(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
    policy: ExtensionPolicy,
) -> Result<Option<ExtensionSegment>> {
    scope(destination, writer)?;
    ensure_schema(db)?;
    let excluded = super::excluded_books(db)?;
    atomic(db, || {
        if let Some(segment) = frozen_upload(db, destination, stream, writer)? {
            return Ok(segment
                .operations
                .iter()
                .all(|op| allowed(op, policy) && !excluded_op(op, &excluded))
                .then_some(segment));
        }
        let sequence = checkpoint(db, destination, stream, writer, Direction::Outgoing)? + 1;
        let mut q = db.prepare(
            "SELECT o.operation_json FROM ext_outbox b JOIN ext_ops o
             ON b.stream=o.stream AND b.operation_id=o.operation_id
             WHERE b.destination=?1 AND b.stream=?2 AND b.writer=?3 ORDER BY b.rowid",
        )?;
        let rows = q.query_map(params![destination, stream.namespace(), writer], |r| {
            r.get::<_, String>(0)
        })?;
        let mut ops = Vec::new();
        let mut skipped = Vec::new();
        let mut bytes = 0;
        for row in rows {
            let json = row?;
            let op = super::decode(&json)?;
            if excluded_op(&op, &excluded) {
                skipped.push(op.operation_id);
                continue;
            }
            if !allowed(&op, policy) {
                continue;
            }
            bytes += json.len();
            if bytes > MAX_SEGMENT_BYTES && !ops.is_empty() {
                break;
            }
            ops.push(op);
            if ops.len() == MAX_SEGMENT_OPS {
                break;
            }
        }
        drop(q);
        for operation_id in skipped {
            db.execute(
                "DELETE FROM ext_outbox WHERE destination=?1 AND stream=?2 AND operation_id=?3",
                params![destination, stream.namespace(), operation_id],
            )?;
        }
        let segment = pack_segments(stream, writer, sequence, &ops)?
            .into_iter()
            .next();
        if let Some(ref segment) = segment {
            db.execute(
                "INSERT INTO ext_uploads(destination,stream,writer,segment_json) VALUES (?1,?2,?3,?4)",
                params![destination, stream.namespace(), writer, serde_json::to_string(segment)?],
            )?;
        }
        Ok(segment)
    })
}

/// Drop this destination's extension delivery state after its root is proven
/// empty/new. Global entity heads and local snapshots stay intact so every
/// enabled stream is captured and uploaded again under the repaired writer.
pub fn reset_delivery(db: &Connection, destination: &str) -> Result<()> {
    ensure!(
        !destination.is_empty() && destination.len() <= 256,
        "invalid extension stream scope"
    );
    ensure_schema(db)?;
    atomic(db, || {
        for table in [
            "ext_confirmed_heads",
            "ext_sent",
            "ext_uploads",
            "ext_upload_receipts",
            "ext_outbox",
        ] {
            db.execute(
                &format!("DELETE FROM {table} WHERE destination=?1"),
                [destination],
            )?;
        }
        db.execute(
            "DELETE FROM ext_stream_checkpoint WHERE destination=?1 AND direction='outgoing'",
            [destination],
        )?;
        Ok(())
    })
}

/// Reset delivery only for one known stream while keeping incoming receipts and
/// other streams untouched. Local snapshots are re-enqueued on the next capture.
pub fn reset_stream_delivery(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
) -> Result<()> {
    ensure!(
        !destination.is_empty() && destination.len() <= 256,
        "invalid extension stream scope"
    );
    ensure_schema(db)?;
    let namespace = stream.namespace();
    atomic(db, || {
        invalidate_confirmations(db, destination, stream)?;
        reset_writer(db, destination, namespace)
    })
}

/// A different device lost its delivery head. Preserve our own reservations,
/// receipts and writer sequence. Capture only the currently permitted values.
pub fn invalidate_confirmations(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
) -> Result<()> {
    let kinds: Vec<String> = match stream {
        ExtensionStream::Translation => vec![
            ExtensionEntityKind::TranslationProfile,
            ExtensionEntityKind::TranslationSelection,
            ExtensionEntityKind::TranslationBook,
        ],
        ExtensionStream::Dictionaries => vec![ExtensionEntityKind::DictionaryCatalog],
        ExtensionStream::Fonts => vec![
            ExtensionEntityKind::FontFace,
            ExtensionEntityKind::FontPreference,
            ExtensionEntityKind::FontFavorites,
            ExtensionEntityKind::FontRecents,
            ExtensionEntityKind::FontFamilyRules,
        ],
        ExtensionStream::Habits => vec![ExtensionEntityKind::ReadingHabits],
    }
    .into_iter()
    .map(|kind| serde_json::to_string(&kind))
    .collect::<std::result::Result<Vec<_>, _>>()?;
    for kind in kinds {
        db.execute(
            "DELETE FROM ext_confirmed_heads WHERE destination=?1 AND entity_kind=?2",
            params![destination, kind],
        )?;
    }
    Ok(())
}

fn reset_writer(db: &Connection, destination: &str, namespace: &str) -> Result<()> {
    for table in [
        "ext_sent",
        "ext_uploads",
        "ext_upload_receipts",
        "ext_outbox",
    ] {
        db.execute(
            &format!("DELETE FROM {table} WHERE destination=?1 AND stream=?2"),
            params![destination, namespace],
        )?;
    }

    db.execute(
        "DELETE FROM ext_stream_checkpoint
             WHERE destination=?1 AND stream=?2 AND direction='outgoing'",
        params![destination, namespace],
    )?;
    Ok(())
}

/// Count unsent extension operations eligible under the active policy without
/// initializing schema on read-only management paths.
pub fn pending_count(db: &Connection, destination: &str, policy: ExtensionPolicy) -> Result<usize> {
    if !db.table_exists(None, "ext_outbox")? || !db.table_exists(None, "ext_ops")? {
        return Ok(0);
    }
    let excluded = super::excluded_books(db)?;
    let mut stmt = db.prepare(
        "SELECT o.operation_json FROM ext_outbox b JOIN ext_ops o
         ON b.stream=o.stream AND b.operation_id=o.operation_id
         WHERE b.destination=?1",
    )?;
    let rows = stmt.query_map([destination], |r| r.get::<_, String>(0))?;
    let mut count = 0;
    for row in rows {
        let json = row?;
        let op: ExtensionOperation = super::decode(&json)?;
        if allowed(&op, policy) && !excluded_op(&op, &excluded) {
            count += 1;
        }
    }
    Ok(count)
}

/// Last acknowledged outgoing segment for one writer/stream, if any.
pub fn outgoing_checkpoint_head(
    db: &Connection,
    destination: &str,
    stream: ExtensionStream,
    writer: &str,
) -> Result<Option<(u64, String)>> {
    if !db.table_exists(None, "ext_stream_checkpoint")? {
        return Ok(None);
    }
    Ok(db
        .query_row(
            "SELECT sequence,digest FROM ext_stream_checkpoint
             WHERE destination=?1 AND stream=?2 AND writer=?3
               AND direction='outgoing' AND sequence>0",
            params![destination, stream.namespace(), writer],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?)
}

/// Call only after the destination confirms this exact immutable object.
pub fn acknowledge(db: &Connection, destination: &str, segment: &ExtensionSegment) -> Result<()> {
    scope(destination, &segment.writer)?;
    let digest = segment.digest()?;
    ensure_schema(db)?;
    atomic(db, || {
        let stream = segment.stream.namespace();
        let current = checkpoint(
            db,
            destination,
            segment.stream,
            &segment.writer,
            Direction::Outgoing,
        )?;
        if segment.sequence < current {
            let same: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ext_upload_receipts
                 WHERE destination=?1 AND stream=?2 AND writer=?3 AND sequence=?4 AND digest=?5)",
                params![
                    destination,
                    stream,
                    segment.writer,
                    segment.sequence,
                    digest
                ],
                |r| r.get(0),
            )?;
            ensure!(same, "journal_collision");
            return Ok(());
        }
        if current == segment.sequence {
            let same: bool = db.query_row(
                "SELECT digest=?4 FROM ext_stream_checkpoint
                 WHERE destination=?1 AND stream=?2 AND writer=?3 AND direction='outgoing'",
                params![destination, stream, segment.writer, digest],
                |r| r.get(0),
            )?;
            ensure!(same, "journal_collision");
            return Ok(());
        }
        ensure!(segment.sequence == current + 1, "journal_gap");
        let removed = db.execute(
            "DELETE FROM ext_uploads WHERE destination=?1 AND stream=?2 AND writer=?3 AND segment_json=?4",
            params![destination, stream, segment.writer, serde_json::to_string(segment)?],
        )?;
        ensure!(removed == 1, "journal_collision");
        for op in &segment.operations {
            let removed = db.execute(
                "DELETE FROM ext_outbox WHERE destination=?1 AND stream=?2 AND operation_id=?3",
                params![destination, stream, op.operation_id],
            )?;
            ensure!(removed == 1, "journal_collision");
            db.execute(
                "INSERT INTO ext_sent(destination,stream,operation_id) VALUES (?1,?2,?3)",
                params![destination, stream, op.operation_id],
            )?;
            confirm_head(db, destination, op)?;
        }
        db.execute(
            "INSERT INTO ext_upload_receipts(destination,stream,writer,sequence,digest)
             VALUES (?1,?2,?3,?4,?5)",
            params![
                destination,
                stream,
                segment.writer,
                segment.sequence,
                digest
            ],
        )?;
        advance(db, destination, segment, Direction::Outgoing, &digest)
    })
}

fn remove(db: &Connection, op: &ExtensionOperation) -> Result<()> {
    // The bridge clears the native source and its portable mirror in the same
    // savepoint as the receipt, applied marker and tombstone head.
    super::remove_extension_entity(db, op.entity_kind, &op.entity_id)
}

fn materialize(db: &Connection, op: &ExtensionOperation, policy: ExtensionPolicy) -> Result<()> {
    let mut bundle = ExtensionBundle::default();
    match op.typed()? {
        Payload::Delete => return remove(db, op),
        Payload::Profile(p) => bundle.profiles.push(p),
        Payload::Selection(p) => bundle.selection = Some(p),
        Payload::Book(b) => bundle.books.push(b),
        Payload::Dictionary(d) => bundle.dictionaries.push(d),
        Payload::Habits(h) => bundle.habits = Some(h),
        Payload::Preference(p) => return fonts::apply_font_preference(db, &p),
        payload => {
            let mut state = fonts::export_fonts(db)?;
            match payload {
                Payload::Face(face) => {
                    state.faces.retain(|f| {
                        f.content_digest != face.content_digest || f.face_index != face.face_index
                    });
                    state.faces.push(face);
                }
                Payload::Favorites(list) => state.favorites = list,
                Payload::Recents(list) => state.recents = list,
                Payload::Rules(rules) => state.family_rules = rules,
                _ => unreachable!(),
            }
            bundle.fonts = Some(state);
        }
    }
    super::apply_extensions(db, bundle, policy)?;
    Ok(())
}

// Each entity is a complete value. Keep the highest generation, breaking
// concurrent ties by immutable operation ID so arrival order cannot resurrect
// a stale value or change the winner. Tombstones retain their head too.
fn becomes_head(db: &Connection, op: &ExtensionOperation) -> Result<bool> {
    let changed = db.execute(
        "INSERT INTO ext_entity_heads(entity_kind,entity_id,generation,operation_id)
         VALUES (?1,?2,?3,?4) ON CONFLICT(entity_kind,entity_id) DO UPDATE SET
         generation=excluded.generation,operation_id=excluded.operation_id
         WHERE (excluded.generation,excluded.operation_id) >
               (ext_entity_heads.generation,ext_entity_heads.operation_id)",
        params![
            serde_json::to_string(&op.entity_kind)?,
            op.entity_id,
            op.generation,
            op.operation_id
        ],
    )?;
    Ok(changed == 1)
}
fn payload_digest(op: &ExtensionOperation) -> Result<String> {
    Ok(match op.operation {
        ExtensionOpKind::Delete => "deleted".into(),
        ExtensionOpKind::Upsert => sha256(serde_json::to_string(&op.payload)?.as_bytes()),
    })
}

fn confirm_head(db: &Connection, destination: &str, op: &ExtensionOperation) -> Result<()> {
    db.execute(
        "INSERT INTO ext_confirmed_heads(destination,entity_kind,entity_id,generation,payload_digest)
         VALUES (?1,?2,?3,?4,?5)
         ON CONFLICT(destination,entity_kind,entity_id) DO UPDATE SET
           generation=excluded.generation,payload_digest=excluded.payload_digest
         WHERE excluded.generation >= ext_confirmed_heads.generation",
        params![destination, serde_json::to_string(&op.entity_kind)?, op.entity_id,
                op.generation, payload_digest(op)?],
    )?;
    Ok(())
}

fn save_head(db: &Connection, op: &ExtensionOperation) -> Result<()> {
    db.execute(
        "INSERT INTO ext_local_heads(entity_kind,entity_id,payload_digest,generation)
         VALUES (?1,?2,?3,?4)
         ON CONFLICT(entity_kind,entity_id) DO UPDATE SET
           payload_digest=excluded.payload_digest,generation=excluded.generation",
        params![
            serde_json::to_string(&op.entity_kind)?,
            op.entity_id,
            payload_digest(op)?,
            op.generation
        ],
    )?;
    Ok(())
}

/// A snapshot changes a global version only on an actual local edit. A new
/// destination (including a different root) still needs every current version.
pub fn capture_snapshot(
    db: &Connection,
    destination: &str,
    writer: &str,
    policy: ExtensionPolicy,
) -> Result<usize> {
    capture_with_writers(db, destination, |_| writer, policy)
}

/// Each stream can rotate independently after a confirmed remote loss.
pub fn capture_with_writers<'a>(
    db: &Connection,
    destination: &str,
    writer: impl Fn(ExtensionStream) -> &'a str,
    policy: ExtensionPolicy,
) -> Result<usize> {
    ensure_schema(db)?;
    atomic(db, || capture(db, destination, writer, policy))
}

fn capture<'a>(
    db: &Connection,
    destination: &str,
    writer: impl Fn(ExtensionStream) -> &'a str,
    policy: ExtensionPolicy,
) -> Result<usize> {
    use ExtensionEntityKind::*;
    let bundle = super::export_extensions(db, policy)?;
    let excluded = super::excluded_books(db)?;
    let mut items: Vec<(ExtensionEntityKind, String, Value)> = Vec::new();
    for profile in bundle.profiles {
        items.push((
            TranslationProfile,
            profile.id.clone(),
            serde_json::to_value(profile)?,
        ));
    }
    if let Some(selection) = bundle.selection {
        items.push((
            TranslationSelection,
            "default".into(),
            serde_json::to_value(selection)?,
        ));
    }
    for book in bundle.books {
        if excluded.contains(&book.book_id) {
            continue;
        }
        let id = book.book_id.clone();
        items.push((TranslationBook, id, serde_json::to_value(book)?));
    }
    for dictionary in bundle.dictionaries {
        let id = dictionary.dictionary_id.clone();
        items.push((DictionaryCatalog, id, serde_json::to_value(dictionary)?));
    }
    if let Some(fonts) = bundle.fonts {
        if let Some(preference) = fonts.preference {
            items.push((
                FontPreference,
                "default".into(),
                serde_json::to_value(preference)?,
            ));
        }
        for face in fonts.faces {
            let id = format!("{}-{}", face.content_digest, face.face_index);
            items.push((FontFace, id, serde_json::to_value(face)?));
        }
        // An unconfigured device exports three empty vectors. Only an
        // observed transition from a real list to empty is a local clear.
        for (kind, list) in [
            (FontFavorites, serde_json::to_value(fonts.favorites)?),
            (FontRecents, serde_json::to_value(fonts.recents)?),
            (FontFamilyRules, serde_json::to_value(fonts.family_rules)?),
        ] {
            if list.as_array().is_some_and(|v| !v.is_empty()) {
                items.push((kind, "default".into(), list));
            }
        }
    }
    if let Some(habits) = bundle.habits {
        items.push((
            ReadingHabits,
            "default".into(),
            serde_json::to_value(habits)?,
        ));
    }
    let mut previous = std::collections::BTreeMap::new();
    let mut q =
        db.prepare("SELECT entity_kind,entity_id,payload_digest,generation FROM ext_local_heads")?;
    let mut rows = q.query([])?;
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        let kind: ExtensionEntityKind = super::decode(&key)?;
        if kind.enabled(policy) {
            previous.insert(
                (key, row.get::<_, String>(1)?),
                (row.get::<_, String>(2)?, row.get::<_, u64>(3)?),
            );
        }
    }
    drop(rows);
    drop(q);
    let mut seen = HashSet::new();
    for (kind, id, _) in &items {
        seen.insert((serde_json::to_string(kind)?, id.clone()));
    }
    for ((key, id), (digest, _)) in &previous {
        let kind = super::decode(key)?;
        // Local quarantine or takedown removes a book from sync; it must not
        // turn into a Delete operation or head bump.
        if kind == TranslationBook && excluded.contains(id) {
            continue;
        }
        if !seen.contains(&(key.clone(), id.clone())) {
            // V1 captured virgin empty font lists. Their empty digest alone
            // is not evidence of an explicit user deletion.
            if matches!(kind, FontFavorites | FontRecents | FontFamilyRules)
                && digest == &sha256(b"[]")
            {
                continue;
            }
            items.push((kind, id.clone(), Value::Null));
        }
    }

    let mut enqueued = 0;
    for (kind, entity_id, payload) in items {
        let writer = writer(kind.stream());
        scope(destination, writer)?;
        let kind_key = serde_json::to_string(&kind)?;
        let prior = previous.get(&(kind_key.clone(), entity_id.clone()));
        let mut op = ExtensionOperation {
            schema_version: 1,
            operation_id: String::new(),
            entity_kind: kind,
            entity_id,
            writer: writer.into(),
            generation: 1,
            parents: vec![],
            operation: if payload.is_null() {
                ExtensionOpKind::Delete
            } else {
                ExtensionOpKind::Upsert
            },
            payload,
        };
        let digest = payload_digest(&op)?;
        let unchanged = prior.is_some_and(|(d, _)| d == &digest);
        let generation = if let Some((_, generation)) = prior.filter(|_| unchanged) {
            *generation
        } else {
            let now =
                (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000).max(1) as u64;
            let floor = prior.map_or(0, |(_, g)| *g);
            ensure!(floor < i64::MAX as u64, "invalid extension generation");
            now.max(floor + 1)
        };
        op.generation = generation;
        // Recreate the V1 ID exactly so old ext_sent and frozen outbox rows
        // remain usable without trusting the global digest as proof of delivery.
        let seed = format!("{kind_key}|{}|{generation}|{digest}", op.entity_id);
        op.operation_id = format!("e{}", &sha256(seed.as_bytes())[..40]);
        let other_writer: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM ext_ops WHERE stream=?1 AND operation_id=?2 AND writer<>?3)",
            params![kind.stream().namespace(), op.operation_id, writer],
            |r| r.get(0),
        )?;
        if other_writer {
            op.operation_id = format!("e{}", &sha256(format!("{seed}|{writer}").as_bytes())[..40]);
        }
        let confirmed: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM ext_confirmed_heads
             WHERE destination=?1 AND entity_kind=?2 AND entity_id=?3 AND generation=?4 AND payload_digest=?5)",
            params![destination, kind_key, op.entity_id, generation, digest],
            |r| r.get(0),
        )?;
        if unchanged && confirmed {
            continue;
        }
        enqueued += usize::from(queue(db, destination, &op)?);
        if !unchanged {
            save_head(db, &op)?;
        }
        // Local edits participate in the same ordering as received versions.
        // A relay of an unchanged remote value must not replace its tie-breaker.
        if !unchanged
            || !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ext_entity_heads
             WHERE entity_kind=?1 AND entity_id=?2 AND generation>=?3)",
                params![kind_key, op.entity_id, generation],
                |r| r.get::<_, bool>(0),
            )?
        {
            becomes_head(db, &op)?;
        }
    }
    Ok(enqueued)
}

fn apply_one(
    db: &Connection,
    destination: &str,
    op: &ExtensionOperation,
    policy: ExtensionPolicy,
) -> Result<usize> {
    confirm_head(db, destination, op)?;
    let inserted = db.execute(
        "INSERT OR IGNORE INTO ext_applied(stream,operation_id) VALUES (?1,?2)",
        params![op.entity_kind.stream().namespace(), op.operation_id],
    )?;
    // V1 local snapshots were absent from ext_entity_heads. An older
    // inbound operation must not overwrite such a snapshot during migration.
    if inserted == 0
        || db.query_row(
            "SELECT EXISTS(SELECT 1 FROM ext_local_heads
         WHERE entity_kind=?1 AND entity_id=?2 AND generation>?3)",
            params![
                serde_json::to_string(&op.entity_kind)?,
                op.entity_id,
                op.generation
            ],
            |r| r.get::<_, bool>(0),
        )?
        || !becomes_head(db, op)?
    {
        return Ok(0);
    }
    materialize(db, op, policy)?;
    save_head(db, op)?;
    Ok(1)
}

/// Run once before listing a destination on every sync, even on an empty
/// remote listing. Policy changes never require another GET for indexed rows.
pub fn replay_pending(
    db: &Connection,
    destination: &str,
    policy: ExtensionPolicy,
) -> Result<usize> {
    ensure_schema(db)?;
    atomic(db, || {
        let mut count = 0;
        // Read one row at a time and close the statement before materializing.
        let mut after = 0_i64;
        loop {
            let row: Option<(i64, String)> = db
                .query_row(
                    "SELECT p.rowid,o.operation_json FROM ext_pending_apply p
                 JOIN ext_ops o USING(stream,operation_id)
                 WHERE p.destination=?1 AND p.rowid>?2 ORDER BY p.rowid LIMIT 1",
                    params![destination, after],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((id, json)) = row else { break };
            after = id;
            let op: ExtensionOperation = super::decode(&json)?;
            if op.entity_kind.enabled(policy) {
                count += apply_one(db, destination, &op, policy)?;
                db.execute("DELETE FROM ext_pending_apply WHERE rowid=?1", [id])?;
            }
        }
        Ok(count)
    })
}

pub fn replay_segment(
    db: &Connection,
    destination: &str,
    path: &str,
    bytes: &[u8],
    policy: ExtensionPolicy,
) -> Result<usize> {
    let segment = ExtensionSegment::decode(path, bytes)?;
    scope(destination, &segment.writer)?;
    let stream = segment.stream.namespace();
    let digest = sha256(bytes);
    ensure_schema(db)?;
    atomic(db, || {
        let current = received_checkpoint_inner(
            db,
            destination,
            segment.stream,
            &segment.writer,
            Direction::Incoming,
        )?;
        if segment.sequence <= current {
            let receipt: Option<String> = db
                .query_row(
                    "SELECT digest FROM ext_segment_receipts
                 WHERE destination=?1 AND stream=?2 AND writer=?3 AND sequence=?4",
                    params![destination, stream, segment.writer, segment.sequence],
                    |r| r.get(0),
                )
                .optional()?;
            ensure!(
                receipt.as_deref() == Some(digest.as_str()),
                "journal_collision"
            );
            let legacy = db.execute(
                "DELETE FROM ext_legacy_receipts
                 WHERE destination=?1 AND stream=?2 AND writer=?3 AND sequence=?4",
                params![destination, stream, segment.writer, segment.sequence],
            )?;
            if legacy == 0 {
                return replay_pending(db, destination, policy);
            }
        } else {
            ensure!(segment.sequence == current + 1, "journal_gap");
            db.execute(
                "INSERT INTO ext_segment_receipts(destination,stream,writer,sequence,digest)
                 VALUES (?1,?2,?3,?4,?5)",
                params![
                    destination,
                    stream,
                    segment.writer,
                    segment.sequence,
                    digest
                ],
            )?;
            advance(db, destination, &segment, Direction::Incoming, &digest)?;
        }
        let mut count = 0;
        for op in &segment.operations {
            remember(db, op)?;
            if op.entity_kind.enabled(policy) {
                count += apply_one(db, destination, op, policy)?;
            } else {
                db.execute(
                    "INSERT OR IGNORE INTO ext_pending_apply
                     (destination,stream,writer,sequence,operation_id) VALUES (?1,?2,?3,?4,?5)",
                    params![
                        destination,
                        stream,
                        segment.writer,
                        segment.sequence,
                        op.operation_id
                    ],
                )?;
            }
        }
        Ok(count)
    })
}
