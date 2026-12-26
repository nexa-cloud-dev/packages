// Sign-in: accounts, sessions and tokens. Codes are never sent: they are shown in the terminal.
import crypto from 'node:crypto';
import { rulesCaller, type TokenCaller } from '../../rules/src/index.ts';
import { Problem } from './problem.ts';
import { newId, type Store, type User } from './store.ts';

const DAY = 86_400;
type Body = Record<string, unknown>;
export interface Caller extends TokenCaller { uid: string; session: string; user: User }

/** Compares in the same time, wherever the difference is. */
function same(a: string, b: string): boolean {
  const key = crypto.randomBytes(16);
  const mix = (v: string): Buffer => crypto.createHmac('sha256', key).update(v).digest();
  return crypto.timingSafeEqual(mix(a), mix(b));
}
const hash = (password: string, salt = crypto.randomBytes(16).toString('hex')): string => `${salt}:${crypto.scryptSync(password, salt, 32).toString('hex')}`;
const person = (provider: User['provider'], uid: string, email: string, displayName: string, more: Partial<User> = {}): User => {
  const now = new Date().toISOString();
  return { createdAt: now, lastSignInAt: now, uid, email, displayName, provider, emailVerified: provider === 'phone', disabled: false, status: 'active', ...more };
};
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export class Accounts {
  private readonly project: string;
  private readonly store: Store;
  private readonly say: (line: string) => void;
  /** New at every start. A token of the emulator opens nothing else, and no other token opens the emulator. */
  private readonly key = crypto.randomBytes(32);
  private codes = new Map<string, { code: string; until: number; tries: number }>();
  constructor(project: string, store: Store, say: (line: string) => void) { this.project = project; this.store = store; this.say = say; }

  private sign(part: string): string { return crypto.createHmac('sha256', this.key).update(part).digest('base64url'); }
  private token(user: User, session: string): string {
    const now = Math.floor(Date.now() / 1000);
    const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    const part = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({
      iss: 'nexa-emulator', emulator: true, aud: this.project, sub: user.uid, uid: user.uid, email: user.email, sid: session,
      admin: user.customClaims?.admin === true, claims: user.customClaims ?? {}, iat: now, exp: now + DAY,
    })}`;
    return `${part}.${this.sign(part)}`;
  }
  /** Who sent this token. null: nobody the emulator knows. */
  caller(token: string): Caller | null {
    const [head, body, signature] = token.split('.');
    if (!signature || !same(signature, this.sign(`${head}.${body}`))) return null;
    const t = JSON.parse(Buffer.from(body, 'base64url').toString()) as { uid: string; email: string; sid: string; admin: boolean; claims: Body; iat: number; exp: number };
    const user = this.store.users.get(t.uid);
    if (!user || user.disabled || t.exp * 1000 < Date.now() || this.store.sessions.get(t.sid)?.uid !== t.uid) return null;
    return { uid: t.uid, email: t.email, session: t.sid, isAdmin: t.admin, claims: t.claims, issuedAt: t.iat, expiresAt: t.exp, user };
  }
  /** What rules see as request.auth. */
  forRules(c: Caller | null): ReturnType<typeof rulesCaller> { return rulesCaller(this.project, c, c?.user); }

  private signedIn(user: User): Body {
    const [id, refresh] = [newId('ses'), `nx_rt_emulator_${crypto.randomBytes(24).toString('hex')}`];
    this.store.sessions.set(id, { id, uid: user.uid, refresh, created: new Date().toISOString() });
    const idToken = this.token(user, id);
    return { localId: user.uid, uid: user.uid, idToken, accessToken: idToken, refreshToken: refresh, sessionId: id, expiresIn: String(DAY) };
  }
  private endSessions(uid: string, except?: string): number {
    const list = [...this.store.sessions.values()].filter((s) => s.uid === uid && s.id !== except);
    for (const s of list) this.store.sessions.delete(s.id);
    return list.length;
  }
  private byEmail(email: string): User | undefined { return [...this.store.users.values()].find((u) => u.email.toLowerCase() === email); }
  private setPassword(user: User, password: string): void {
    if (password.length < 6) throw new Problem(400, 'WEAK_PASSWORD: Minimum 6 characters required');
    this.store.passwords.set(user.uid, hash(password));
    user.passwordUpdatedAt = new Date().toISOString();
  }
  private passwordIs(uid: string, given: unknown): boolean {
    const saved = this.store.passwords.get(uid);
    return Boolean(saved) && same(hash(String(given ?? ''), saved!.split(':')[0]), saved!);
  }
  private newCode(kind: string, who: string, minutes: number): string {
    const code = String(crypto.randomInt(100_000, 1_000_000));
    this.codes.set(`${kind}:${who}`, { code, until: Date.now() + minutes * 60_000, tries: 0 });
    this.say(`${kind} code for ${who}: ${code}`);
    return code;
  }
  private useCode(kind: string, who: string, given: unknown): 'right' | 'wrong' | 'none' {
    const key = `${kind}:${who}`;
    const c = this.codes.get(key);
    if (!c || c.until < Date.now()) return 'none';
    if (!same(text(given), c.code)) { if ((c.tries += 1) >= 5) this.codes.delete(key); return 'wrong'; }
    this.codes.delete(key);
    return 'right';
  }

  /** For the app and for the page in the browser. */
  create(b: Body): User {
    const email = text(b.email).toLowerCase();
    const [name, host, more] = email.split('@');
    if (!name || !host || more !== undefined || /\s/.test(email) || !/.\../.test(host)) throw new Problem(400, 'INVALID_EMAIL');
    const username = text(b.username).toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    if (this.byEmail(email)) throw new Problem(409, 'EMAIL_EXISTS');
    if (username && [...this.store.users.values()].some((u) => u.username === username)) throw new Problem(409, 'USERNAME_EXISTS');
    if (!b.password || typeof b.password !== 'string') throw new Problem(400, 'PASSWORD_REQUIRED');
    const user = person('password', newId('usr'), email, text(b.displayName) || name, username ? { username } : {});
    this.setPassword(user, b.password);
    this.store.users.set(user.uid, user);
    this.store.changed();
    return user;
  }
  delete(uid: string): void { this.endSessions(uid); this.store.users.delete(uid); this.store.passwords.delete(uid); this.store.changed(); }
  setDisabled(uid: string, disabled: boolean): void {
    const u = this.store.users.get(uid);
    if (!u) throw new Problem(404, 'USER_NOT_FOUND');
    Object.assign(u, { disabled, status: disabled ? 'suspended' : 'active' });
    if (disabled) this.endSessions(uid);
    this.store.changed();
  }
  setClaims(uid: string, claims: Body): void {
    const u = this.store.users.get(uid);
    if (!u) throw new Problem(404, 'USER_NOT_FOUND');
    u.customClaims = claims;
    this.store.changed();
  }

  /** /auth/... */
  answer(method: string, way: string, b: Body, caller: Caller | null): [status: number, body: Body] {
    const { store } = this;
    const me = (): Caller => { if (!caller) throw new Problem(401, 'AUTH_REQUIRED_OR_SESSION_REVOKED'); return caller; };
    const off = (code: string, name: string): never => { throw new Problem(403, code, { detail: `"${name}" is off, as in a new project. Turn it on in the emulator's page.` }); };
    const now = new Date().toISOString();
    switch (`${method} ${way}`) {
      case 'POST signup': {
        if (!store.settings.signUps) off('SIGNUPS_DISABLED: New end-user creation is disabled in Auth Settings', 'New accounts');
        const user = this.create(b);
        const code = this.newCode('E-mail', user.email, 60);
        return [201, {
          kind: 'nexaid#SignupNewUserResponse', email: user.email, ...(user.username ? { username: user.username } : {}), displayName: user.displayName, status: user.status,
          emailVerified: false, customClaims: {}, ...this.signedIn(user), emailVerificationSent: false, previewVerificationOtp: code,
        }];
      }
      case 'POST signin': {
        const name = text(b.email) || text(b.username);
        if (!name || !b.password) throw new Problem(400, 'CREDENTIALS_REQUIRED');
        const user = this.byEmail(name.toLowerCase()) ?? [...store.users.values()].find((u) => u.username === name.toLowerCase());
        if (!user || !this.passwordIs(user.uid, b.password)) throw new Problem(401, 'INVALID_CREDENTIALS');
        if (user.disabled) throw new Problem(403, 'USER_DISABLED');
        user.lastSignInAt = now;
        store.changed();
        return [200, {
          kind: 'nexaid#VerifyPasswordResponse', email: user.email, displayName: user.displayName,
          emailVerified: user.emailVerified, status: user.status, customClaims: user.customClaims ?? {}, ...this.signedIn(user), registered: true,
        }];
      }
      case 'POST refresh': {
        if (!b.refreshToken) throw new Problem(400, 'REFRESH_TOKEN_REQUIRED');
        const s = [...store.sessions.values()].find((x) => same(x.refresh, String(b.refreshToken)));
        const user = s && store.users.get(s.uid);
        if (!s || !user || user.disabled) throw new Problem(401, 'INVALID_REFRESH_TOKEN: Refresh token is invalid or revoked');
        s.refresh = `nx_rt_emulator_${crypto.randomBytes(24).toString('hex')}`;
        const idToken = this.token(user, s.id);
        return [200, { uid: user.uid, email: user.email, idToken, accessToken: idToken, refreshToken: s.refresh, sessionId: s.id, expiresIn: String(DAY) }];
      }
      case 'POST signout':
        if (caller) store.sessions.delete(caller.session);
        return [200, { signedOut: true }];
      case 'POST logout-all': return [200, { revokedCount: this.endSessions(me().uid) }];
      case 'GET user': return [200, { user: me().user, sessionId: me().session, claims: me().claims }];
      case 'PATCH user': {
        const { user } = me();
        if (text(b.displayName)) user.displayName = text(b.displayName).slice(0, 80);
        if (typeof b.phoneNumber === 'string' && (text(b.phoneNumber) || undefined) !== user.phoneNumber) Object.assign(user, { phoneNumber: text(b.phoneNumber) || undefined, phoneVerified: false });
        if (typeof b.photoUrl === 'string' && (!text(b.photoUrl) || /^https?:\/\//i.test(text(b.photoUrl)))) user.photoUrl = text(b.photoUrl) || undefined;
        const username = text(b.username).toLowerCase().replace(/[^a-z0-9_.-]/g, '');
        if (username) {
          if ([...store.users.values()].some((u) => u !== user && u.username === username)) throw new Problem(409, 'USERNAME_EXISTS');
          user.username = username;
        }
        store.changed();
        return [200, { user }];
      }
      case 'DELETE user': {
        const { uid } = me();
        if (!store.settings.deleteOwnAccount) off('SELF_DELETION_DISABLED', 'People can delete their account');
        const ended = this.endSessions(uid);
        this.delete(uid);
        return [200, { deleted: true, status: 'deleted', revokedSessions: ended }];
      }
      case 'POST signin-anonymously': {
        if (!store.settings.guests) off('ANONYMOUS_AUTH_DISABLED', 'Guests');
        const uid = newId('anon');
        const user = person('anonymous', uid, `${uid}@anonymous.nexaid.local`, 'Guest');
        store.users.set(uid, user);
        store.changed();
        const { sessionId: _online, ...rest } = this.signedIn(user);
        return [201, { ...rest, isAnonymous: true }];
      }
      case 'POST send-otp': {
        if (!store.settings.phone) off('PHONE_AUTH_DISABLED', 'Phone');
        if (!b.phoneNumber || typeof b.phoneNumber !== 'string') throw new Problem(400, 'MISSING_PHONE_NUMBER');
        const phone = text(b.phoneNumber).replace(/[\s-]/g, '');
        if (!/^\+?[1-9]\d{7,14}$/.test(phone)) throw new Problem(400, 'INVALID_PHONE_NUMBER');
        return [200, { sent: true, provider: 'preview', expiresInSeconds: 300, previewOtp: this.newCode('Phone', phone, 5) }];
      }
      case 'POST verify-otp': {
        if (!store.settings.phone) off('PHONE_AUTH_DISABLED', 'Phone');
        const phone = text(b.phoneNumber).replace(/[\s-]/g, '');
        const used = this.useCode('Phone', phone, b.otp);
        if (used !== 'right') throw used === 'none' ? new Problem(400, 'OTP_EXPIRED_OR_NOT_FOUND') : new Problem(401, 'INVALID_OTP');
        let user = [...store.users.values()].find((u) => u.phoneNumber === phone && u.phoneVerified);
        if (user?.disabled) throw new Problem(403, 'USER_DISABLED');
        user ??= person('phone', newId('usr'), `${phone.replace(/\D/g, '')}@phone.nexaid.local`, text(b.displayName) || phone, { phoneNumber: phone, phoneVerified: true });
        user.lastSignInAt = now;
        store.users.set(user.uid, user);
        store.changed();
        return [200, { email: user.email, displayName: user.displayName, ...this.signedIn(user) }];
      }
      case 'POST change-password': {
        const { user, session } = me();
        if (!b.newPassword || typeof b.newPassword !== 'string') throw new Problem(400, 'NEW_PASSWORD_REQUIRED');
        if (store.passwords.has(user.uid) && !this.passwordIs(user.uid, b.currentPassword)) throw new Problem(401, 'INVALID_CURRENT_PASSWORD');
        this.setPassword(user, b.newPassword);
        store.changed();
        return [200, { changed: true, revokedOtherSessions: this.endSessions(user.uid, session) }];
      }
      case 'POST forgot-password': case 'POST resend-verification': {
        const email = text(b.email).toLowerCase();
        if (!email) throw new Problem(400, 'EMAIL_REQUIRED');
        const forgot = way === 'forgot-password';
        const code = this.byEmail(email) && this.newCode(forgot ? 'Password' : 'E-mail', email, 60);
        return [200, {
          accepted: true, message: forgot ? 'If an account matches that email address, password reset instructions have been sent.' : 'If your account requires verification, a verification code has been issued.',
          ...(code ? { previewOtp: code } : {}),
        }];
      }
      case 'POST reset-password': case 'POST verify-email': {
        const reset = way === 'reset-password';
        if (reset && (!b.newPassword || typeof b.newPassword !== 'string')) throw new Problem(400, 'NEW_PASSWORD_REQUIRED');
        const email = text(b.email).toLowerCase();
        const given = text(b.otp);
        if (!email || !given) throw new Problem(400, 'MISSING_VERIFICATION: Token or email + OTP is required');
        const kind = reset ? 'Password' : 'E-mail';
        const used = this.useCode(kind, email, given);
        if (used === 'wrong') throw new Problem(401, `INVALID_OTP: Invalid verification code (${5 - (this.codes.get(`${kind}:${email}`)?.tries ?? 5)} attempts remaining)`);
        const user = this.byEmail(email);
        if (used === 'none' || !user) throw new Problem(400, 'OTP_NOT_FOUND: No active verification code for this email');
        if (reset) this.setPassword(user, b.newPassword as string); else user.emailVerified = true;
        store.changed();
        return [200, reset ? { reset: true, revokedSessions: this.endSessions(user.uid) } : { verified: true, uid: user.uid, email, status: user.status }];
      }
      default:
        throw new Problem(501, 'NOT_IN_EMULATOR', { detail: `${method} /auth/${way} is not available in the emulator` });
    }
  }
}
