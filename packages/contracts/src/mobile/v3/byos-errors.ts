export type ByosErrorCode =
  | "auth_expired"
  | "refresh_unavailable"
  | "scope_insufficient"
  | "root_missing"
  | "root_ambiguous"
  | "quota_exceeded"
  | "rate_limited"
  | "proxy_unavailable"
  | "proxy_authentication"
  | "dns_failure"
  | "tls_failure"
  | "network_timeout"
  | "database_busy"
  | "database_schema"
  | "partition_mismatch"
  | "capture_invalid_row"
  | "journal_gap"
  | "journal_collision"
  | "segment_invalid"
  | "operation_too_large"
  | "unsupported_entity_version"
  | "typography_invalid"
  | "original_manifest_invalid"
  | "original_integrity_failure"
  | "conflict"
  | "cancelled"
  | "unknown";

/** Wire values shared with client sync progress and its exhaustive label map. */
export type ByosSyncPhase =
  | "preparing"
  | "metadataUpload"
  | "metadataDownload"
  | "originalsUpload"
  | "originalsDownload"
  | "auditing"
  | "pruning"
  | "deleting"
  | "failed"
  | "partial"
  | "completed"
  | "cancelled";

export type ByosRecoveryAction =
  | "none"
  | "retry"
  | "retry_later"
  | "reauthorize"
  | "select_root"
  | "free_space"
  | "check_proxy"
  | "check_network"
  | "check_database"
  | "update_client"
  | "resolve_conflict";

type ByosProvider = "webdav" | "s3" | "gdrive" | "onedrive";

/** Public, sanitized failure. Never pass through transport bodies or diagnostic traces. */
export interface ByosFailure {
  readonly version: 1;
  readonly code: ByosErrorCode;
  readonly phase: ByosSyncPhase;
  readonly provider: ByosProvider;
  readonly retryable: boolean;
  readonly action: ByosRecoveryAction;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly entityKind?: string;
  readonly sequence?: number;
  readonly attemptId: string;
  /** Optional safe localized copy supplied by the native error mapper. */
  readonly messageZh?: string;
}

export type ByosAttemptOutcome =
  | "running"
  | "success"
  | "partial"
  | "failure"
  | "cancelled"
  | "interrupted";

/** One local attempt, including unfinished work recovered after restart. */
export interface ByosSyncAttemptRecord {
  readonly version: 1;
  readonly attemptId: string;
  readonly provider: ByosProvider;
  readonly trigger: "manual" | "auto_launch" | "auto_debounced" | "book" | "prune";
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly phase: ByosSyncPhase;
  readonly outcome: ByosAttemptOutcome;
  readonly uploadedBooks: number;
  readonly downloadedBooks: number;
  readonly bytesTransferred: number;
  readonly conflictsCount: number;
  readonly omittedCount: number;
  readonly failure?: ByosFailure;
}
