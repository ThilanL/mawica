export type HoloErrorCode =
  | "NOT_FOUND"
  | "CONSENT_REQUIRED"
  | "INVALID_REQUEST"
  | "UNSUPPORTED_TYPE"
  | "TYPE_MISMATCH"
  | "TOO_LARGE"
  | "TOO_SMALL"
  | "TOO_MANY_PENDING"
  | "RATE_LIMITED"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "IDEMPOTENCY_KEY_REUSED"
  | "ACCOUNT_SUSPENDED"
  | "CHUNK_OUT_OF_RANGE"
  | "CHUNK_LENGTH_MISMATCH"
  | "CHUNK_CONFLICT"
  | "UPLOAD_CLOSED"
  | "UPLOAD_INCOMPLETE"
  | "ATTACHED"
  | "STORAGE_UNAVAILABLE"
  | "TIER_RETIRED"
  | "ENTITLEMENT_REQUIRED"
  | "PILOT_LIMIT";

/** Customer-safe error: message and code only. Never carries file names, storage URLs, tokens or tool output. */
export class HoloError extends Error {
  constructor(
    public readonly code: HoloErrorCode,
    message: string,
    public readonly status = 400,
    public readonly retryAfterSeconds?: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Storage failure. The message holds an operation name and status code only. */
export class HoloStorageError extends Error {
  constructor(public readonly op: string, public readonly status?: number) {
    super(`HoloWish storage ${op} failed${status ? ` (status ${status})` : ""}`);
  }
}
