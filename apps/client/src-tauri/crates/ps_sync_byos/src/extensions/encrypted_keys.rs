//! Explicit opt-in only. The translation helpers receive a caller-supplied key store.
use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use std::fmt;

pub const NAMESPACE: &str = "vault/encrypted/v1/translation-keys";
const MEMORY_KIB: u32 = 19_456;
const ITERATIONS: u32 = 2;
const LANES: u32 = 1;
const MAX_BYTES: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialError {
    InvalidContext,
    InvalidEnvelope,
    RandomnessUnavailable,
    DerivationFailed,
    AuthenticationFailed,
}

impl fmt::Display for CredentialError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidContext => "invalid credential context",
            Self::InvalidEnvelope => "invalid encrypted credential",
            Self::RandomnessUnavailable => "credential randomness unavailable",
            Self::DerivationFailed => "credential derivation failed",
            Self::AuthenticationFailed => "credential authentication failed",
        })
    }
}

impl std::error::Error for CredentialError {}

type Result<T> = std::result::Result<T, CredentialError>;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EncryptedCredentialEnvelopeV1 {
    pub version: u16,
    pub m_cost: u32,
    pub t_cost: u32,
    pub p_cost: u32,
    pub salt: [u8; 16],
    pub nonce: [u8; 24],
    pub ciphertext: Vec<u8>,
}

impl EncryptedCredentialEnvelopeV1 {
    pub fn validate(&self) -> Result<()> {
        // Bound work before invoking Argon2 on an untrusted envelope.
        if self.version != 1
            || !(MEMORY_KIB..=65_536).contains(&self.m_cost)
            || !(ITERATIONS..=4).contains(&self.t_cost)
            || !(LANES..=4).contains(&self.p_cost)
            || !(17..=MAX_BYTES + 16).contains(&self.ciphertext.len())
        {
            return Err(CredentialError::InvalidEnvelope);
        }
        Ok(())
    }

    fn cipher(&self, passphrase: &[u8]) -> Result<XChaCha20Poly1305> {
        if passphrase.is_empty() || passphrase.len() > MAX_BYTES {
            return Err(CredentialError::InvalidContext);
        }
        let params = Params::new(self.m_cost, self.t_cost, self.p_cost, Some(32))
            .map_err(|_| CredentialError::InvalidEnvelope)?;
        let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
        let mut key = [0u8; 32];
        let cipher = argon
            .hash_password_into(passphrase, &self.salt, &mut key)
            .map(|_| XChaCha20Poly1305::new((&key).into()))
            .map_err(|_| CredentialError::DerivationFailed);
        key.fill(0);
        cipher
    }
}

#[derive(Clone, Copy)]
pub struct CredentialContext<'a> {
    pub vault_id: &'a str,
    pub profile_id: &'a str,
    pub endpoint_origin: &'a str,
}

impl CredentialContext<'_> {
    fn aad(self, version: u16) -> Result<Vec<u8>> {
        if !super::valid_id(self.vault_id) || !super::valid_id(self.profile_id) {
            return Err(CredentialError::InvalidContext);
        }
        let url = super::translation::endpoint(self.endpoint_origin)
            .map_err(|_| CredentialError::InvalidContext)?;
        // Keep the v1 origin-only AAD for legacy callers. Bind a full provider
        // endpoint, including the exact path, when the caller supplies one.
        let endpoint = if url.path() == "/" {
            url.origin().ascii_serialization()
        } else {
            self.endpoint_origin.to_owned()
        };
        serde_json::to_vec(&(NAMESPACE, version, self.vault_id, self.profile_id, endpoint))
            .map_err(|_| CredentialError::InvalidContext)
    }
}

pub fn seal_credential(
    context: CredentialContext<'_>,
    passphrase: &[u8],
    credential: &[u8],
) -> Result<EncryptedCredentialEnvelopeV1> {
    if credential.is_empty() || credential.len() > MAX_BYTES {
        return Err(CredentialError::InvalidContext);
    }
    let aad = context.aad(1)?;
    let mut envelope = EncryptedCredentialEnvelopeV1 {
        version: 1,
        m_cost: MEMORY_KIB,
        t_cost: ITERATIONS,
        p_cost: LANES,
        salt: [0; 16],
        nonce: [0; 24],
        ciphertext: Vec::new(),
    };
    OsRng
        .try_fill_bytes(&mut envelope.salt)
        .map_err(|_| CredentialError::RandomnessUnavailable)?;
    OsRng
        .try_fill_bytes(&mut envelope.nonce)
        .map_err(|_| CredentialError::RandomnessUnavailable)?;
    envelope.ciphertext = envelope
        .cipher(passphrase)?
        .encrypt(
            XNonce::from_slice(&envelope.nonce),
            Payload {
                msg: credential,
                aad: &aad,
            },
        )
        .map_err(|_| CredentialError::AuthenticationFailed)?;
    Ok(envelope)
}

pub fn open_credential(
    context: CredentialContext<'_>,
    passphrase: &[u8],
    envelope: &EncryptedCredentialEnvelopeV1,
) -> Result<Vec<u8>> {
    envelope.validate()?;
    let aad = context.aad(envelope.version)?;
    envelope
        .cipher(passphrase)?
        .decrypt(
            XNonce::from_slice(&envelope.nonce),
            Payload {
                msg: &envelope.ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| CredentialError::AuthenticationFailed)
}

pub fn rewrap_credential(
    context: CredentialContext<'_>,
    old_passphrase: &[u8],
    new_passphrase: &[u8],
    envelope: &EncryptedCredentialEnvelopeV1,
) -> Result<EncryptedCredentialEnvelopeV1> {
    let mut clear = open_credential(context, old_passphrase, envelope)?;
    let result = seal_credential(context, new_passphrase, &clear);
    clear.fill(0);
    result
}

// Previous contract readers used padded base64 and a separate binding.
// Accept that layout only on the v1 migration path, never as a new upload.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LegacyKdf {
    salt: String,
    #[serde(rename = "memoryKiB")]
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LegacyBinding {
    partition_id: String,
    profile_id: String,
    provider_kind: String,
    base_url_digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyEnvelope {
    version: u16,
    alg: String,
    kdf: LegacyKdf,
    nonce: String,
    ciphertext: String,
    binding: LegacyBinding,
}

fn legacy_bytes(value: &str) -> Result<Vec<u8>> {
    let invalid = CredentialError::InvalidEnvelope;
    let body = value.trim_end_matches('=');
    if value.len() % 4 != 0 || value.len() - body.len() > 2 || body.len() > 22_000 {
        return Err(invalid);
    }
    let mut output = Vec::with_capacity(body.len() * 3 / 4);
    let (mut bits, mut pending) = (0u16, 0);
    for byte in body.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(invalid),
        };
        bits = (bits << 6) | u16::from(digit);
        pending += 6;
        if pending >= 8 {
            pending -= 8;
            output.push((bits >> pending) as u8);
            bits &= (1 << pending) - 1;
        }
    }
    if bits != 0 || pending == 6 {
        return Err(invalid);
    }
    Ok(output)
}

pub fn read_legacy_envelope(
    bytes: &[u8],
    profile: &super::translation::PortableTranslationProfileV1,
) -> Result<EncryptedCredentialEnvelopeV1> {
    let invalid = CredentialError::InvalidEnvelope;
    if bytes.len() > 72 * 1024 || bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(invalid);
    }
    if let Ok(envelope) = serde_json::from_slice::<EncryptedCredentialEnvelopeV1>(bytes) {
        envelope.validate()?;
        return Ok(envelope);
    }
    let old: LegacyEnvelope = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    let kind = match profile.protocol.as_str() {
        "openai" | "openai-compatible" => "openai_compatible",
        other => other,
    };
    if old.alg != "argon2id-xchacha20-poly1305"
        || old.binding.partition_id != "personal"
        || old.binding.profile_id != profile.id
        || old.binding.provider_kind != kind
        || old.binding.base_url_digest != super::assets::sha256(profile.base_url.as_bytes())
    {
        return Err(invalid);
    }
    let envelope = EncryptedCredentialEnvelopeV1 {
        version: old.version,
        m_cost: old.kdf.memory_kib,
        t_cost: old.kdf.iterations,
        p_cost: old.kdf.parallelism,
        salt: legacy_bytes(&old.kdf.salt)?
            .try_into()
            .map_err(|_| invalid)?,
        nonce: legacy_bytes(&old.nonce)?.try_into().map_err(|_| invalid)?,
        ciphertext: legacy_bytes(&old.ciphertext)?,
    };
    envelope.validate()?;
    Ok(envelope)
}

/// Keep the exact URL (including path and trailing slash) used by Profile::slot.
pub fn translation_slot(profile_id: &str, base_url: &str) -> String {
    format!(
        "translation-{}-{}",
        profile_id,
        super::assets::sha256(base_url.as_bytes())
    )
}

fn install(
    store: &mut impl ps_keystore::KeyStore,
    profile_id: &str,
    base_url: &str,
    clear: &[u8],
) -> anyhow::Result<()> {
    let key = std::str::from_utf8(clear)
        .ok()
        .filter(|key| !key.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("invalid_translation_key_input"))?;
    store
        .set(&translation_slot(profile_id, base_url), key)
        .map_err(|_| anyhow::anyhow!("vault_error"))
}

pub fn seal_translation_key(
    store: &mut impl ps_keystore::KeyStore,
    passphrase: &str,
    profile_id: &str,
    api_key: &str,
    vault_id: &str,
    endpoint_origin: &str,
) -> anyhow::Result<EncryptedCredentialEnvelopeV1> {
    let context = CredentialContext {
        vault_id,
        profile_id,
        endpoint_origin,
    };
    let envelope = seal_credential(context, passphrase.as_bytes(), api_key.as_bytes())?;
    install(store, profile_id, endpoint_origin, api_key.as_bytes())?;
    Ok(envelope)
}

pub fn open_translation_key(
    store: &mut impl ps_keystore::KeyStore,
    passphrase: &str,
    envelope: &EncryptedCredentialEnvelopeV1,
    vault_id: &str,
    profile_id: &str,
    endpoint_origin: &str,
) -> anyhow::Result<()> {
    let context = CredentialContext {
        vault_id,
        profile_id,
        endpoint_origin,
    };
    let mut clear = open_credential(context, passphrase.as_bytes(), envelope)?;
    let result = install(store, profile_id, endpoint_origin, &clear);
    clear.fill(0);
    result
}

pub fn rewrap_translation_key(
    _store: &mut impl ps_keystore::KeyStore,
    old_passphrase: &str,
    new_passphrase: &str,
    envelope: &EncryptedCredentialEnvelopeV1,
    vault_id: &str,
    profile_id: &str,
    endpoint_origin: &str,
) -> anyhow::Result<EncryptedCredentialEnvelopeV1> {
    let context = CredentialContext {
        vault_id,
        profile_id,
        endpoint_origin,
    };
    Ok(rewrap_credential(
        context,
        old_passphrase.as_bytes(),
        new_passphrase.as_bytes(),
        envelope,
    )?)
}
