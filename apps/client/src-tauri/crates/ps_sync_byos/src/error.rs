//! Public sync failures are built from allowlisted values. The diagnostic chain
//! is for classification only, including when a provider returns an HTML body.
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncStage {
    Preparing,
    OpeningDatabase,
    LoadingCredentials,
    RefreshingAuthorization,
    ResolvingRoot,
    CapturingLocalChanges,
    ListingRemoteSegments,
    DownloadingSegments,
    ReplayingSegments,
    ApplyingChanges,
    UploadingSegments,
    TransferringAssets,
    Committing,
}

macro_rules! errors {
    ($($code:ident => ($message:literal, $action:literal, $retry:literal)),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        pub enum SyncErrorCode { $($code),+ }

        pub fn user_message_for_error(code: &SyncErrorCode) -> &'static str {
            match code { $(SyncErrorCode::$code => $message),+ }
        }

        pub fn recovery_action_for_error(code: &SyncErrorCode) -> &'static str {
            match code { $(SyncErrorCode::$code => $action),+ }
        }

        fn retryable(code: SyncErrorCode) -> bool {
            match code { $(SyncErrorCode::$code => $retry),+ }
        }
    };
}

errors! {
    AuthExpired => ("授权已过期，请重新连接云盘。", "reconnect", false),
    RefreshUnavailable => ("无法刷新授权，请重新连接云盘。", "reconnect", false),
    ScopeInsufficient => ("云盘权限不足，请重新授权。", "reauthorize", false),
    RootMissing => ("找不到同步文件夹，请重新选择。", "select_root", false),
    RootAmbiguous => ("找到多个同名同步文件夹，请选择一个。", "select_root", false),
    QuotaExceeded => ("云盘空间不足，请清理空间后重试。", "free_space", false),
    RateLimited => ("请求过于频繁，请稍后重试。", "retry_later", true),
    ProxyUnavailable => ("无法连接代理服务器，请检查代理设置。", "check_proxy", true),
    ProxyAuthentication => ("代理服务器需要身份验证，请检查代理设置。", "check_proxy", false),
    DnsFailure => ("无法解析服务器地址，请检查网络连接。", "check_network", true),
    TlsFailure => ("无法建立安全连接，请检查系统时间和网络设置。", "check_network", false),
    NetworkTimeout => ("网络连接超时，请稍后重试。", "retry", true),
    DatabaseBusy => ("本地数据库正忙，请稍后重试。", "retry", true),
    DatabaseSchema => ("本地数据库版本不兼容，请更新应用。", "update_app", false),
    PartitionMismatch => ("同步空间不匹配，请检查账号和同步文件夹。", "check_vault", false),
    CaptureInvalidRow => ("本地数据异常，无法记录更改。", "check_local_data", false),
    JournalGap => ("同步记录不完整，请检查云端文件。", "check_journal", false),
    JournalCollision => ("同步记录发生冲突，请检查云端文件。", "check_journal", false),
    SegmentInvalid => ("同步文件损坏或格式不正确。", "check_journal", false),
    OperationTooLarge => ("单条更改过大，无法同步。", "reduce_size", false),
    UnsupportedEntityVersion => ("同步数据版本过新，请更新应用。", "update_app", false),
    TypographyInvalid => ("排版设置无效，请检查后重试。", "check_typography", false),
    OriginalManifestInvalid => ("原书文件清单无效，请重新上传原书。", "upload_original", false),
    OriginalIntegrityFailure => ("原书文件校验失败，请重新传输。", "transfer_original", true),
    Conflict => ("存在同步冲突，请选择要保留的版本。", "resolve_conflict", false),
    Cancelled => ("同步已取消。", "none", false),
    Unknown => ("同步失败，请稍后重试。", "retry", false),
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByosFailure {
    pub version: u16,
    pub code: SyncErrorCode,
    pub phase: SyncStage,
    pub provider: String,
    pub retryable: bool,
    pub action: String,
    pub http_status: Option<u16>,
    pub retry_after_seconds: Option<u64>,
    pub entity_kind: Option<String>,
    pub sequence: Option<u64>,
    pub attempt_id: String,
    pub message: String,
}

fn public_provider(value: &str) -> &'static str {
    match value.to_ascii_lowercase().as_str() {
        "gdrive" => "gdrive",
        "google_drive" => "google_drive",
        "onedrive" => "onedrive",
        "webdav" => "webdav",
        "local" => "local",
        "filesystem" => "filesystem",
        _ => "unknown",
    }
}

fn number_after(s: &str, labels: &[&str]) -> Option<u64> {
    labels.iter().find_map(|label| {
        let (_, rest) = s.split_once(label)?;
        let digits = rest.trim_start_matches([' ', ':', '=', '(']);
        let n = digits.bytes().take_while(u8::is_ascii_digit).count();
        if !digits[n..].is_empty()
            && !digits[n..].starts_with([' ', '\t', '\r', '\n', ')', ',', ';', ':'])
        {
            return None;
        }
        digits[..n].parse().ok()
    })
}

fn from_text(s: &str, stage: SyncStage) -> Option<SyncErrorCode> {
    use SyncErrorCode::*;
    let has = |patterns: &[&str]| patterns.iter().any(|p| s.contains(*p));
    let code = if has(&["cancelled", "canceled", "已取消"]) {
        Cancelled
    } else if has(&[
        "invalid_grant",
        "auth_expired",
        "unauthorized",
        "授权已过期",
    ]) {
        AuthExpired
    } else if has(&[
        "refresh_unavailable",
        "missing refresh",
        "no refresh token",
        "无法刷新授权",
    ]) {
        RefreshUnavailable
    } else if has(&[
        "quota_exceeded",
        "quota exceeded",
        "storagequotaexceeded",
        "insufficientstorage",
        "空间不足",
    ]) {
        QuotaExceeded
    } else if has(&[
        "ratelimit",
        "rate limit",
        "rate_limited",
        "too many requests",
        "请求过于频繁",
    ]) {
        RateLimited
    } else if has(&[
        "scope_insufficient",
        "insufficient_scope",
        "insufficientpermissions",
        "权限不足",
    ]) {
        ScopeInsufficient
    } else if has(&[
        "root_ambiguous",
        "ambiguous root",
        "multiple roots",
        "multiple unmarked powlshaw folders",
        "同名同步",
    ]) {
        RootAmbiguous
    } else if has(&[
        "root_missing",
        "root missing",
        "root not found",
        "找不到同步",
    ]) {
        RootMissing
    } else if has(&["proxy_authentication", "proxy authentication", "代理认证"]) {
        ProxyAuthentication
    } else if has(&[
        "proxy_unavailable",
        "proxy connect",
        "proxy error",
        "无法连接代理",
    ]) {
        ProxyUnavailable
    } else if has(&["dns", "failed to lookup", "name resolution", "域名解析"]) {
        DnsFailure
    } else if has(&["tls", "certificate", "ssl error", "证书"]) {
        TlsFailure
    } else if has(&["timed out", "timeout", "超时"]) {
        NetworkTimeout
    } else if has(&[
        "database_busy",
        "database is locked",
        "sqlite_busy",
        "sqlite_locked",
    ]) {
        DatabaseBusy
    } else if has(&[
        "database_schema",
        "sqlite_schema",
        "no such table",
        "no such column",
    ]) {
        DatabaseSchema
    } else if has(&[
        "partition_mismatch",
        "partition mismatch",
        "personal partition required",
        "分区不匹配",
    ]) {
        PartitionMismatch
    } else if has(&["capture_invalid_row", "invalid row"]) {
        CaptureInvalidRow
    } else if has(&["journal_gap", "journal gap", "sequence gap", "序号不连续"]) {
        JournalGap
    } else if has(&[
        "journal_collision",
        "journal collision",
        "sequence collision",
        "operation collision",
        "immutable segment",
        "序号冲突",
    ]) {
        JournalCollision
    } else if has(&["operation_too_large", "operation too large", "单条更改过大"]) {
        OperationTooLarge
    } else if has(&[
        "unsupported_entity_version",
        "unsupported entity",
        "unsupported schema",
    ]) {
        UnsupportedEntityVersion
    } else if has(&["typography", "排版设置"]) {
        TypographyInvalid
    } else if has(&["original_manifest_invalid", "original manifest", "原书清单"]) {
        OriginalManifestInvalid
    } else if has(&["original_integrity_failure", "original digest", "原书校验"])
        || (stage == SyncStage::TransferringAssets && has(&["digest", "integrity", "checksum"]))
    {
        OriginalIntegrityFailure
    } else if has(&[
        "segment_invalid",
        "invalid segment",
        "segment digest",
        "segment checksum",
    ]) {
        SegmentInvalid
    } else if has(&["conflict", "同步冲突"]) {
        Conflict
    } else {
        return None;
    };
    Some(code)
}

pub fn classify_sync_error(error: &anyhow::Error, stage: SyncStage, provider: &str) -> ByosFailure {
    use SyncErrorCode::*;
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let mut status = None;
    let mut retry_after = None;
    let mut hint = None;
    let mut typed = None;
    for cause in error.chain() {
        if let Some(rusqlite::Error::SqliteFailure(sqlite, _)) =
            cause.downcast_ref::<rusqlite::Error>()
        {
            match sqlite.extended_code & 255 {
                5 | 6 => typed = Some(DatabaseBusy),
                17 => typed = Some(DatabaseSchema),
                _ => {}
            }
        }
        if let Some(http) = cause.downcast_ref::<reqwest::Error>() {
            status = http.status().map(|s| s.as_u16()).or(status);
            if http.is_timeout() {
                typed = Some(NetworkTimeout);
            }
        }
        let text = cause.to_string().to_ascii_lowercase();
        status = status.or_else(|| {
            number_after(
                &text,
                &["http status", "http ", "status code", "status:", "status "],
            )
            .filter(|n| (400..=599).contains(n))
            .map(|n| n as u16)
        });
        retry_after = retry_after.or_else(|| {
            number_after(&text, &["retry-after:", "retry_after_seconds="]).filter(|n| *n <= 86_400)
        });
        hint = from_text(&text, stage).or(hint);
    }
    let code = typed.or(hint).unwrap_or(match status {
        Some(401) => AuthExpired,
        Some(403) => ScopeInsufficient,
        Some(404 | 410) if stage == SyncStage::ResolvingRoot => RootMissing,
        Some(407) => ProxyAuthentication,
        Some(408 | 504) => NetworkTimeout,
        Some(409 | 412) => Conflict,
        Some(429) => RateLimited,
        Some(507) => QuotaExceeded,
        _ => Unknown,
    });
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    ByosFailure {
        version: 1,
        code,
        phase: stage,
        provider: public_provider(provider).into(),
        retryable: retryable(code) || (code == Unknown && matches!(status, Some(500..=599))),
        action: recovery_action_for_error(&code).into(),
        http_status: status,
        retry_after_seconds: if matches!(status, Some(429 | 503)) || code == RateLimited {
            retry_after
        } else {
            None
        },
        entity_kind: None,
        sequence: None,
        attempt_id: format!("{now:x}-{:x}", NEXT.fetch_add(1, Ordering::Relaxed)),
        message: user_message_for_error(&code).into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::anyhow;

    #[test]
    fn allowlists_all_output_and_reads_inner_status() {
        let e = anyhow!("HTTP 429 Retry-After: 12 <REDACTED>").context("private/filename");
        let f = classify_sync_error(&e, SyncStage::UploadingSegments, "<REDACTED>");
        assert_eq!(f.code, SyncErrorCode::RateLimited);
        assert_eq!(f.retry_after_seconds, Some(12));
        assert_eq!(f.provider, "unknown");
        assert!(f.retryable);
        let json = serde_json::to_string(&f).unwrap();
        assert!(!json.contains("REDACTED") && !json.contains("filename"));
        assert_eq!(serde_json::from_str::<ByosFailure>(&json).unwrap(), f);
    }

    #[test]
    fn handles_extended_sqlite_codes() {
        let e = rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(517), None);
        let f = classify_sync_error(&anyhow::Error::new(e), SyncStage::Committing, "local");
        assert_eq!(f.code, SyncErrorCode::DatabaseBusy);
        assert!(f.retryable);
    }

    #[test]
    fn permanent_failures_are_not_retried() {
        for (text, expected) in [
            ("HTTP 401", SyncErrorCode::AuthExpired),
            (
                "HTTP 403 storageQuotaExceeded",
                SyncErrorCode::QuotaExceeded,
            ),
            ("HTTP 407", SyncErrorCode::ProxyAuthentication),
            ("journal_gap", SyncErrorCode::JournalGap),
            (
                "personal partition required",
                SyncErrorCode::PartitionMismatch,
            ),
            ("immutable segment", SyncErrorCode::JournalCollision),
            ("operation collision", SyncErrorCode::JournalCollision),
            (
                "multiple unmarked PowlShaw folders",
                SyncErrorCode::RootAmbiguous,
            ),
            ("cancelled", SyncErrorCode::Cancelled),
        ] {
            let f = classify_sync_error(&anyhow!(text), SyncStage::Preparing, "onedrive");
            assert_eq!(f.code, expected);
            assert!(!f.retryable);
        }
    }
}
