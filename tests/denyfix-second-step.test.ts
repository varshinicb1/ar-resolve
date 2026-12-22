// DenyFix 1.7: nobody gets in without a second sign-in step (ADR 0131).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { start } from './helpers.ts';
import { openDb, one, all, run, type Db } from '../server/db/db.ts';
import { seed } from '../server/services/seed.ts';
import { createApp } from '../server/http/app.ts';
import { loadConfig } from '../server/config.ts';
import { linkIdentity } from '../server/services/admin.ts';
import { createLogger } from '../server/log.ts';
import { setClock } from '../server/util.ts';
import { hotp, base32Decode, base32Encode, totp, amrIsMultiFactor, stepAt } from '../server/services/second-step.ts';
import { startMockIdp, type MockIdp } from './oidc-mock.ts';

const dfx = (token: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${token}`, 'x-tenant': 'tn_revgen', 'x-client': 'cl_dfx_pine', 'content-type': 'application/json', ...extra });

test('1.7 TOTP matches the RFC 6238 SHA-1 test vectors', () => {
  const key = Buffer.from('12345678901234567890');
  // RFC 6238 appendix B (8 digits) at T=59 s and T=1111111109 s.
  assert.equal(hotp(key, stepAt(59_000), 8), '94287082');
  assert.equal(hotp(key, stepAt(1111111109_000), 8), '07081804');
  assert.equal(hotp(key, stepAt(1234567890_000), 8), '89005924');
  assert.deepEqual(base32Decode(base32Encode(key)), key);
  assert.equal(amrIsMultiFactor(['pwd']), false);
  assert.equal(amrIsMultiFactor(['mfa']), true);
  assert.equal(amrIsMultiFactor(['pwd', 'otp']), true);
  assert.equal(amrIsMultiFactor('mfa'), false);
});

test('1.7 a signed-in person without the second step sees no DenyFix data; a right code opens it', async () => {
  const h = await start();
  try {
    const login = await (await fetch(`${h.base}/api/dev/login`, { method: 'POST', body: JSON.stringify({ userId: 'u_dfx_bailey' }) })).json();
    const get = (p: string) => fetch(h.base + p, { headers: dfx(login.token) });
    const r = await get('/api/denyfix/results');
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'second_step_required');
    const state = await (await get('/api/auth/second-step')).json();
    assert.deepEqual({ done: state.done, enrolled: state.enrolled }, { done: false, enrolled: true });

    const code = (await (await get('/api/dev/second-step-code')).json()).code;
    const ok = await fetch(`${h.base}/api/auth/second-step`, { method: 'POST', headers: dfx(login.token), body: JSON.stringify({ code }) });
    assert.equal(ok.status, 200);
    assert.equal((await get('/api/denyfix/results')).status, 200);
    assert.equal((await get('/api/auth/second-step').then((x) => x.json())).method, 'totp');
    const passed = all(h.db, "SELECT 1 FROM auth_events WHERE event_type='second_step_passed' AND user_id='u_dfx_bailey'");
    assert.equal(passed.length, 1);

    // The same code cannot open a second session.
    const again = await (await fetch(`${h.base}/api/dev/login`, { method: 'POST', body: JSON.stringify({ userId: 'u_dfx_bailey' }) })).json();
    const reuse = await fetch(`${h.base}/api/auth/second-step`, { method: 'POST', headers: dfx(again.token), body: JSON.stringify({ code }) });
    assert.equal(reuse.status, 401);
    assert.equal((await reuse.json()).error.code, 'second_step_wrong');
  } finally { await h.close(); }
});

test('1.7 five wrong codes lock the session; a person with no authenticator is refused', async () => {
  const h = await start();
  try {
    const { token } = await (await fetch(`${h.base}/api/dev/login`, { method: 'POST', body: JSON.stringify({ userId: 'u_dfx_lee' }) })).json();
    const secret = one<{ secret_b32: string }>(h.db, 'SELECT secret_b32 FROM user_totp WHERE user_id=?', 'u_dfx_lee')!.secret_b32;
    const right = totp(secret, Date.now());
    const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, '0');
    const send = (code: string) => fetch(`${h.base}/api/auth/second-step`, { method: 'POST', headers: dfx(token), body: JSON.stringify({ code }) });
    for (let i = 0; i < 5; i++) assert.equal((await send(i === 0 ? 'abc' : wrong)).status, 401);
    const locked = await send(right);
    assert.equal(locked.status, 429, 'even the right code is refused once the session is locked');
    assert.equal((await locked.json()).error.code, 'second_step_locked');
    assert.equal(all(h.db, "SELECT 1 FROM auth_events WHERE event_type='second_step_failed' AND user_id='u_dfx_lee'").length, 5);

    run(h.db, 'DELETE FROM user_totp WHERE user_id=?', 'u_dfx_owen');
    const owen = await (await fetch(`${h.base}/api/dev/login`, { method: 'POST', body: JSON.stringify({ userId: 'u_dfx_owen' }) })).json();
    const r = await fetch(`${h.base}/api/auth/second-step`, { method: 'POST', headers: dfx(owen.token), body: JSON.stringify({ code: '123456' }) });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'second_step_not_enrolled');
  } finally { await h.close(); }
});

test('1.7 the existing AR Resolve screens are unchanged by the DenyFix second step', async () => {
  const h = await start();
  try {
    const ana = await h.as('u_ana');
    assert.equal((await ana.get('/api/accounts')).status, 200);
  } finally { await h.close(); }
});

let idp: MockIdp; let db: Db; let server: Server; let base = ''; let n = 0;
before(async () => {
  idp = await startMockIdp();
  db = openDb(':memory:');
  seed(db);
  const cfg = loadConfig({ AR_OIDC_ISSUER: idp.issuer, AR_OIDC_CLIENT_ID: idp.clientId, AR_OIDC_CLIENT_SECRET: idp.clientSecret,
    AR_OIDC_REDIRECT_URI: 'http://127.0.0.1/api/auth/callback', AR_OIDC_POST_LOGOUT_REDIRECT_URI: 'http://127.0.0.1/', AR_OIDC_ALLOWED_ALGS: 'RS256,ES256' });
  server = createApp(db, { config: cfg, logger: createLogger({ sink: () => {} }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  linkIdentity(db, 'operator:test', { userId: 'u_dfx_bailey', issuer: idp.issuer, subject: 'sub-bailey' });
});
after(async () => { setClock(null); await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }); await idp.close(); });

async function ssoCookie(amr?: string[]) {
  const r = await fetch(`${base}/api/auth/login?returnTo=${encodeURIComponent('/#/denyfix')}`, { redirect: 'manual' });
  const p = new URL(r.headers.get('location')!).searchParams;
  const code = `code-${++n}`;
  const t = Math.floor(Date.now() / 1000);
  idp.issueCode(code, { challenge: p.get('code_challenge')!, claims: { iss: idp.issuer, aud: idp.clientId, sub: 'sub-bailey', nonce: p.get('nonce'), iat: t, exp: t + 300, ...(amr ? { amr } : {}) } });
  const cb = await fetch(`${base}/api/auth/callback?code=${code}&state=${encodeURIComponent(p.get('state')!)}`, { redirect: 'manual', headers: { cookie: `ar_oidc=${p.get('state')}` } });
  return cb.headers.getSetCookie().find((c) => c.startsWith('ar_session=') && !c.startsWith('ar_session=;'))!.split(';')[0];
}
const cookieGet = (cookie: string, path: string) => fetch(base + path, { headers: { cookie, 'x-tenant': 'tn_revgen', 'x-client': 'cl_dfx_pine' } });

test('1.7 a company login that reports multi-factor meets the step; one that does not still asks for a code', async () => {
  const strong = await ssoCookie(['pwd', 'mfa']);
  assert.equal((await cookieGet(strong, '/api/denyfix/results')).status, 200);
  assert.match((await (await cookieGet(strong, '/api/auth/second-step')).json()).method, /^idp:/);

  const weak = await ssoCookie(['pwd']);
  const r = await cookieGet(weak, '/api/denyfix/results');
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error.code, 'second_step_required');
  // A cookie session must send its CSRF token to post a code.
  const noCsrf = await fetch(`${base}/api/auth/second-step`, { method: 'POST', headers: { cookie: weak, 'content-type': 'application/json' }, body: JSON.stringify({ code: '000000' }) });
  assert.equal(noCsrf.status, 403);
  const csrf = (await (await cookieGet(weak, '/api/auth/session')).json()).csrfToken;
  const secret = one<{ secret_b32: string }>(db, 'SELECT secret_b32 FROM user_totp WHERE user_id=?', 'u_dfx_bailey')!.secret_b32;
  const ok = await fetch(`${base}/api/auth/second-step`, { method: 'POST', headers: { cookie: weak, 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ code: totp(secret, Date.now()) }) });
  assert.equal(ok.status, 200, await ok.text());
  assert.equal((await cookieGet(weak, '/api/denyfix/results')).status, 200);
});
