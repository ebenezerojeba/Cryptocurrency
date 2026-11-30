export type AuthErrorCode =
  | "INVALID_INPUT"
  | "COUNTRY_NOT_AVAILABLE"
  | "REGISTRATION_CLOSED"
  | "TERMS_NOT_ACCEPTED"
  | "UNDER_AGE"
  | "INVALID_CREDENTIALS"
  | "EMAIL_NOT_VERIFIED"
  | "ACCOUNT_SUSPENDED"
  | "TOO_MANY_ATTEMPTS"
  | "INVALID_TOKEN"
  | "INVALID_CODE"
  | "UNAUTHENTICATED"
  | "REAUTH_REQUIRED"
  | "TWO_FACTOR_ALREADY_ENABLED"
  | "TWO_FACTOR_NOT_ENABLED";

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly field: string | undefined;
  constructor(code: AuthErrorCode, field?: string) {
    super(field ? `${code}: ${field}` : code);
    this.code = code;
    this.field = field;
  }
}
