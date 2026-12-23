/** The types of the web SDK. They go into the public npm package, so nothing internal belongs here. */
export type AuthUserStatus =
  | 'pending_verification'
  | 'active'
  | 'suspended'
  | 'disabled'
  | 'locked'
  | 'deleted';

export type SecurityEventType =
  | 'signup'
  | 'login_success'
  | 'login_failed'
  | 'logout'
  | 'logout_all'
  | 'token_refreshed'
  | 'refresh_token_reuse_detected'
  | 'session_revoked'
  | 'email_verified'
  | 'otp_sent'
  | 'password_changed'
  | 'password_reset_requested'
  | 'password_reset_completed'
  | 'mfa_enabled'
  | 'mfa_disabled'
  | 'recovery_code_used'
  | 'passkey_registered'
  | 'passkey_login'
  | 'passkey_removed'
  | 'account_locked'
  | 'account_unlocked'
  | 'account_deleted'
  | 'profile_updated';

export interface AuthUser {
  uid: string;
  email: string;
  username?: string;
  displayName: string;
  photoUrl?: string;
  phoneNumber?: string;
  phoneVerified?: boolean;
  provider: 'password' | 'passkey' | 'github' | 'nexa' | 'google' | 'phone' | 'anonymous';
  /** Set when Nexa is linked: an id of the person's NEXA ID that is different in every project. */
  nexaId?: string;
  /** The same for Google. */
  googleId?: string;
  status?: AuthUserStatus;
  disabled: boolean;
  emailVerified: boolean;
  mfaEnrolled?: boolean;
  mfaFactor?: 'totp' | 'sms' | 'email';
  failedLoginAttempts?: number;
  lockedUntil?: string;
  passwordUpdatedAt?: string;
  customClaims?: Record<string, unknown>;
  /** Imported from Firebase: the ids Google and others gave. */
  importedProviders?: Array<{ providerId: string; rawId: string }>;
  createdAt: string;
  lastSignInAt: string;
}

export interface AuthSessionRecord {
  id: string;
  projectId: string;
  uid: string;
  deviceName: string;
  browser: string;
  os: string;
  ipAddress: string;
  userAgent: string;
  trusted: boolean;
  createdAt: string;
  lastActivityAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  revokedAt?: string;
  revokeReason?: string;
}

export interface AuthSecurityEvent {
  id: string;
  projectId: string;
  uid?: string;
  email: string;
  eventType: SecurityEventType;
  ipAddress: string;
  deviceSummary: string;
  success: boolean;
  detail: string;
  timestamp: string;
}

export interface PasskeyCredentialMeta {
  id: string;
  uid: string;
  projectId: string;
  name: string;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: string;
  lastUsedAt?: string;
}
