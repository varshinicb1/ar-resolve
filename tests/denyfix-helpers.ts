// Shared DenyFix test set-up. Every DenyFix session passes the second sign-in step (1.7, ADR 0131):
// the invented authenticator's code is read from the synthetic-only demo route. A code is good once
// per person per 30 s, so signing the same person in again clears the used-step marker first
// (test set-up only; the server itself never does this).
import assert from 'node:assert/strict';
import { run } from '../server/db/db.ts';
import type { Client, Harness } from './helpers.ts';

export async function passSecondStep(h: Harness, c: Client, user: string): Promise<Client> {
  run(h.db, 'UPDATE user_totp SET last_step=0 WHERE user_id=?', user);
  const code = (await c.get('/api/dev/second-step-code')).body.code;
  const r = await c.post('/api/auth/second-step', { code });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return c;
}

export const dfxAs = async (h: Harness, user: string, practice = 'cl_dfx_pine') => passSecondStep(h, await h.as(user, 'tn_revgen', practice), user);
