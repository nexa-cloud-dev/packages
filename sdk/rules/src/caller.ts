import type { RulesRequest } from './evaluate.ts';

/** The signed-in user of an app, as its access token says. */
export interface TokenCaller { uid?: string; email?: string; isAdmin?: boolean; claims?: Record<string, unknown>; issuedAt?: number; expiresAt?: number }
/** The same user, as the account says. */
export interface AccountOfCaller { email?: string; emailVerified?: boolean; displayName?: string; photoUrl?: string; phoneNumber?: string; phoneVerified?: boolean; provider?: string; googleId?: string }

/** The names Firebase uses in request.auth.token.firebase.sign_in_provider. */
const PROVIDER: Record<string, string> = { google: 'google.com', github: 'github.com', nexa: 'oidc.nexa', passkey: 'custom' };

/** What rules see as request.auth. The e-mail and whether it is verified come from the account, not from the token. */
export function rulesCaller(projectId: string, caller: TokenCaller | null | undefined, account: AccountOfCaller | null | undefined): Pick<RulesRequest, 'authenticated' | 'uid' | 'email' | 'emailVerified' | 'isAdmin' | 'claims' | 'token'> {
  if (!caller?.uid) return { authenticated: false };
  const email = account ? account.email : caller.email;
  const phone = account?.phoneNumber && account.phoneVerified ? account.phoneNumber : '';
  return {
    authenticated: true,
    uid: caller.uid,
    ...(email ? { email } : {}),
    emailVerified: Boolean(account?.emailVerified),
    isAdmin: Boolean(caller.isAdmin),
    claims: caller.claims || {},
    // Only rules made for Firebase see this.
    token: {
      aud: projectId,
      ...(account?.displayName ? { name: account.displayName } : {}),
      ...(account?.photoUrl ? { picture: account.photoUrl } : {}),
      ...(phone ? { phone_number: phone } : {}),
      ...(caller.issuedAt !== undefined ? { iat: caller.issuedAt, auth_time: caller.issuedAt } : {}),
      ...(caller.expiresAt !== undefined ? { exp: caller.expiresAt } : {}),
      firebase: {
        ...(account?.provider ? { sign_in_provider: Object.hasOwn(PROVIDER, account.provider) ? PROVIDER[account.provider] : account.provider } : {}),
        identities: { ...(email ? { email: [email] } : {}), ...(phone ? { phone: [phone] } : {}), ...(account?.googleId ? { 'google.com': [account.googleId] } : {}) },
      },
    },
  };
}
