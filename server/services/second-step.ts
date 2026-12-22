// The second sign-in step (DenyFix requirement 1.7, ADR 0131). Nobody reaches DenyFix data on a
// password or development token alone: the session must also hold a second factor, either
//  - an authenticator code (RFC 6238 TOTP, SHA-1, 30 s, 6 digits, one step of clock drift), or
//  - an identity-provider sign-in whose ID token reports multi-factor in `amr` (RFC 8176).
// Named API keys are service accounts and are scoped by their own key; they are not people.
import { createHmac, createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { type Db, one, run } from '../db/db.ts';
import { AppError, now, nowIso, sha256 } from '../util.ts';
import type { Config } from '../config.ts';
import { authEvent, parseCookies } from './web-sessions.ts';

export const STEP_SECONDS = 30;
export const MAX_FAILURES = 5;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('invalid base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function base32Encode(b: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of b) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4226 HOTP value for one counter. */
export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_SECONDS);
export const totp = (secretB32: string, ms: number) => hotp(base32Decode(secretB32), stepAt(ms));

/** The matching time step within one step of drift, or null. Constant work for every candidate. */
export function matchTotp(secretB32: string, code: string, ms: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const key = base32Decode(secretB32);
  let hit: number | null = null;
  for (const d of [-1, 0, 1]) { const st = stepAt(ms) + d; if (hotp(key, st) === code && hit === null) hit = st; }
  return hit;
}

/** The invented secret every synthetic DenyFix user gets, so the demo can show today's code. */
export const syntheticSecret = (userId: string) => base32Encode(createHash('sha256').update(`synthetic-totp:${userId}`).digest().subarray(0, 20));

export function enrolSynthetic(db: Db, userId: string): void {
  run(db, 'INSERT OR IGNORE INTO user_totp (user_id, secret_b32, synthetic, created_at) VALUES (?,?,1,?)', userId, syntheticSecret(userId), nowIso());
}

/** RFC 8176: 'mfa' says several factors were used; otherwise two different methods must be listed. */
export function amrIsMultiFactor(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  const v = new Set(amr.filter((x): x is string => typeof x === 'string'));
  if (v.has('mfa')) return true;
  const known = ['pwd', 'otp', 'hwk', 'swk', 'sms', 'fpt', 'face', 'iris', 'pin', 'tel', 'sc', 'kba', 'pop'];
  return [...v].filter((x) => known.includes(x)).length >= 2;
}

type Where = { table: 'sessions' | 'web_sessions'; key: string; col: 'token_sha256' | 'session_hmac' };

function sessionOf(req: IncomingMessage, cfg: Config): Where {
  const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  if (bearer) return { table: 'sessions', col: 'token_sha256', key: sha256(bearer) };
  const cookie = parseCookies(req)[cfg.session.cookieName];
  if (!cookie) throw new AppError(401, 'unauthenticated', 'Sign in required');
  return { table: 'web_sessions', col: 'session_hmac', key: createHmac('sha256', cfg.session.secret).update(cookie).digest('hex') };
}

export function secondStepState(db: Db, userId: string, factor: string | null | undefined) {
  const t = one<{ synthetic: number }>(db, 'SELECT synthetic FROM user_totp WHERE user_id=?', userId);
  return { done: Boolean(factor), method: factor ?? null, enrolled: Boolean(t), synthetic: Boolean(t?.synthetic) };
}

/** Checks an authenticator code for the caller's own session (already authenticated by the caller). */
export function completeSecondStep(db: Db, cfg: Config, req: IncomingMessage, userId: string, code: unknown): { done: true; method: string } {
  const w = sessionOf(req, cfg);
  const s = one<{ second_factor: string | null; second_step_failures: number }>(db, `SELECT second_factor, second_step_failures FROM ${w.table} WHERE ${w.col}=?`, w.key);
  if (!s) throw new AppError(401, 'unauthenticated', 'Sign in required');
  if (s.second_factor) return { done: true, method: s.second_factor };
  if (s.second_step_failures >= MAX_FAILURES) throw new AppError(429, 'second_step_locked', 'Too many wrong codes. Sign in again to get new tries.');
  const t = one<{ secret_b32: string; last_step: number }>(db, 'SELECT secret_b32, last_step FROM user_totp WHERE user_id=?', userId);
  if (!t) throw new AppError(403, 'second_step_not_enrolled', 'No authenticator is set up for this person. Ask an administrator, or sign in with your company login.');
  const step = matchTotp(t.secret_b32, String(code ?? '').trim(), now().getTime());
  if (step === null || step <= t.last_step) {
    run(db, `UPDATE ${w.table} SET second_step_failures = second_step_failures + 1 WHERE ${w.col}=?`, w.key);
    authEvent(db, { type: 'second_step_failed', actor: userId, userId, details: { reason: step === null ? 'wrong_code' : 'code_reused', failures: s.second_step_failures + 1 } });
    throw new AppError(401, 'second_step_wrong', step === null ? 'That code is not right. Check the time on your phone and try again.' : 'That code was already used. Wait for the next one.');
  }
  run(db, 'UPDATE user_totp SET last_step=? WHERE user_id=?', step, userId);
  run(db, `UPDATE ${w.table} SET second_factor='totp' WHERE ${w.col}=?`, w.key);
  authEvent(db, { type: 'second_step_passed', actor: userId, userId, details: { method: 'totp' } });
  return { done: true, method: 'totp' };
}
