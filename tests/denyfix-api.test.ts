// DenyFix phase 1 through the HTTP API (ADR 0130), one test per requirement in 1.1 to 1.7.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start, type Client, type Harness } from './helpers.ts';
import { all } from '../server/db/db.ts';
import { generate, feesCsv, appealRulesCsv } from '../server/denyfix/samples.ts';

const T = 'tn_revgen';
const as = (h: Harness, user: string, practice = 'cl_dfx_pine') => h.as(user, T, practice);
const load = (c: Client, kind: string, csv: string, sourceName = `${kind}.csv`) => c.post('/api/denyfix/files', { kind, csv, sourceName });

async function loaded(h: Harness, lines = 200, seed = 7, practice = 'cl_dfx_pine') {
  const c = await as(h, 'u_dfx_lee', practice);
  const d = generate({ lines, seed });
  for (const [kind, csv] of [['fees', d.feesCsv], ['appeal_rules', d.appealRulesCsv], ['claims', d.claimsCsv]] as const) {
    const r = await load(c, kind, csv);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  return { c, d };
}

async function allFindings(c: Client, bucket = 'all') {
  const out: any[] = [];
  for (let page = 1; ; page++) {
    const r = await c.get(`/api/denyfix/findings?bucket=${bucket}&pageSize=200&page=${page}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    out.push(...r.body.items);
    if (out.length >= r.body.total) return out;
  }
}

test('1.1 a 10,000-line file loads and its totals match the file to the cent', async () => {
  const h = await start();
  try {
    const c = await as(h, 'u_dfx_lee');
    const d = generate({ lines: 10_000, seed: 3 });
    assert.equal((await load(c, 'fees', d.feesCsv)).status, 200);
    const r = await load(c, 'claims', d.claimsCsv);
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.rows, 10_000);
    assert.equal(r.body.accepted, 10_000);
    assert.equal(r.body.rejected, 0);
    assert.equal(r.body.controlTotals.billed.accepted, d.fileTotals.billed);
    assert.equal(r.body.controlTotals.billed.file, d.fileTotals.billed);
    assert.equal(r.body.controlTotals.allowed.accepted, d.fileTotals.allowed);
    assert.equal(r.body.controlTotals.paid.accepted, d.fileTotals.paid);
    const res = await c.get('/api/denyfix/results');
    assert.equal(res.body.claimLines, 10_000);
    // The found total equals the planted answers to the cent.
    const planted = [...d.answers.values()].filter((a) => a.state === 'counted').reduce((s, a) => s + a.amountCents, 0);
    assert.equal(res.body.found.cents, planted);
  } finally { await h.close(); }
});

test('1.1 a bad row is listed with its reason, never dropped in silence', async () => {
  const h = await start();
  try {
    const c = await as(h, 'u_dfx_lee');
    const d = generate({ lines: 5, seed: 1 });
    const lines = d.claimsCsv.trim().split('\n');
    const bad = [lines[0], lines[1],
      lines[2].replace(/,2026-\d\d-\d\d,/, ',2026-02-30,'),
      lines[3].replace(/,D\d{4},/, ',X123,'),
      lines[1], // the same claim line again
      lines[4].replace(/,(\d+\.\d\d),/, ',12.345,')].join('\n');
    const r = await load(c, 'claims', bad);
    assert.equal(r.status, 200);
    assert.equal(r.body.rows, 5);
    assert.equal(r.body.accepted + r.body.rejected, r.body.rows);
    const byLine = Object.fromEntries(r.body.problems.map((p: any) => [p.line, p.reasons.join('; ')]));
    assert.match(byLine[3], /not a real date/);
    assert.match(byLine[4], /not a dental \(CDT\) code/);
    assert.match(byLine[5], /Same claim line as line 2/);
    assert.match(byLine[6], /not a dollar amount/);
    const stored = await c.get(`/api/denyfix/files/${r.body.batchId}/rejections`);
    assert.equal(stored.body.length, 4);
  } finally { await h.close(); }
});

test('1.1 loading the same file twice creates no duplicates', async () => {
  const h = await start();
  try {
    const { c, d } = await loaded(h, 120);
    const before = (await c.get('/api/denyfix/results')).body;
    const again = await load(c, 'claims', d.claimsCsv, 'again.csv');
    assert.equal(again.status, 200);
    assert.ok(again.body.duplicateOf);
    assert.equal(again.body.created, 0);
    // The same lines in a different file (reordered) change nothing either.
    const [head, ...rows] = d.claimsCsv.trim().split('\n');
    const reordered = await load(c, 'claims', [head, ...rows.reverse()].join('\n') + '\n', 'reordered.csv');
    assert.equal(reordered.body.duplicateOf, null);
    assert.equal(reordered.body.created, 0);
    assert.equal(reordered.body.unchanged, 120);
    const after = (await c.get('/api/denyfix/results')).body;
    assert.deepEqual(after, before);
  } finally { await h.close(); }
});

test('1.2 each fee needs an insurer, a plan, a start and an end date; overlapping fees are refused', async () => {
  const h = await start();
  try {
    const c = await as(h, 'u_dfx_lee');
    const csv = ['insurer,plan,procedure_code,fee,start_date,end_date',
      'Northwind Dental,PPO Gold,D1110,98.00,2026-01-01,2026-12-31',
      'Northwind Dental,,D1110,98.00,2026-01-01,2026-12-31',
      'Northwind Dental,PPO Gold,D0120,48.00,2026-01-01,',
      'Northwind Dental,PPO Gold,D1110,99.00,2026-06-01,2027-05-31',
      ',PPO Gold,D0150,82.00,2026-01-01,2026-12-31'].join('\n');
    const r = await load(c, 'fees', csv);
    assert.equal(r.body.accepted, 1);
    const byLine = Object.fromEntries(r.body.problems.map((p: any) => [p.line, p.reasons.join('; ')]));
    assert.match(byLine[3], /plan is empty/);
    assert.match(byLine[4], /end_date is empty/);
    assert.match(byLine[5], /Overlaps the fee at line 2/);
    assert.match(byLine[6], /insurer is empty/);
  } finally { await h.close(); }
});

test('1.2 a claim uses the fee in force on its treatment date; a missing fee is "fee needed" and adds $0', async () => {
  const h = await start();
  try {
    const { c, d } = await loaded(h, 200, 7);
    const items = await allFindings(c, 'all');
    const old = [...d.answers].filter(([, a]) => a.scenario === 'old_fee').map(([k]) => k);
    assert.ok(old.length > 0, 'the set plants 2025 claims paid at the 2025 fee');
    for (const k of old) assert.ok(!items.some((i) => `${i.claimNumber}#${i.lineNumber}` === k), `${k} was paid at the fee in force and must not be flagged`);
    const needs = items.filter((i) => i.state === 'fee_needed');
    assert.ok(needs.length > 0);
    assert.ok(needs.every((i) => i.amountCents === 0));
    const res = (await c.get('/api/denyfix/results')).body;
    assert.equal(res.needs.fee_needed, needs.length);
  } finally { await h.close(); }
});

test('1.3 on 200 claims with known answers every planted short payment is found, with no false alarms', async () => {
  const h = await start();
  try {
    const { c, d } = await loaded(h, 200, 7);
    const items = await allFindings(c, 'all');
    const got = new Map(items.map((i) => [`${i.claimNumber}#${i.lineNumber}`, i]));
    let planted = 0;
    for (const [k, a] of d.answers) {
      const f = got.get(k);
      if (a.state === 'no_difference') { assert.equal(f, undefined, `${k} (${a.scenario}) must not be flagged`); continue; }
      planted++;
      assert.ok(f, `${k} (${a.scenario}) was not found`);
      assert.equal(f.kind, a.kind, k);
      assert.equal(f.state, a.state, k);
      assert.equal(f.amountCents, a.amountCents, `${k} (${a.scenario})`);
    }
    assert.equal(items.length, planted);
    const scen = new Set([...d.answers.values()].map((a) => a.scenario));
    for (const s of ['deductible_only', 'contract_short', 'payment_short', 'both_short', 'downcode', 'denial', 'denial_appealed', 'fee_needed', 'data_needed', 'old_fee']) assert.ok(scen.has(s as never), `the set includes ${s}`);
  } finally { await h.close(); }
});

test('1.4 each denial shows its reason, date, amount and whether an appeal exists; deadlines only when a rule was given', async () => {
  const h = await start();
  try {
    const { c } = await loaded(h, 200, 7);
    const all = (await c.get('/api/denyfix/denials?filter=all')).body.items;
    const open = (await c.get('/api/denyfix/denials')).body.items;
    assert.ok(all.some((x: any) => x.appealed) && open.every((x: any) => !x.appealed));
    for (const x of all) {
      assert.match(x.denialCode, /^CO-\d+$/);
      assert.match(x.decisionDate, /^\d{4}-\d\d-\d\d$/);
      assert.equal(typeof x.amountCents, 'number');
      if (x.insurer === 'Summit Mutual') assert.equal(x.deadline, null, 'no rule from Summit Mutual: no deadline shown');
      else assert.match(x.deadline, /^\d{4}-\d\d-\d\d$/);
    }
    assert.ok(all.some((x: any) => x.insurer === 'Summit Mutual'), 'the set has a denial without a rule');
  } finally { await h.close(); }
});

test('1.5 open a finding and see the proof; mark right, wrong or unsure with a reason; wrong leaves the total at once', async () => {
  const h = await start();
  try {
    await loaded(h, 200, 7);
    const bailey = await as(h, 'u_dfx_bailey');
    const list = (await bailey.get('/api/denyfix/findings')).body; // click one
    const first = list.items[0];
    const detail = (await bailey.get(`/api/denyfix/findings/${first.findingId}`)).body; // click two: the proof
    const labels = detail.evaluation.proof.map((p: any) => p.label);
    assert.ok(labels.includes('Contract fee in force'));
    assert.ok(detail.evaluation.proof.some((p: any) => p.source?.file === 'claims.csv'));
    const before = (await bailey.get('/api/denyfix/results')).body;
    assert.equal((await bailey.post(`/api/denyfix/findings/${first.findingId}/review`, { decision: 'wrong', reason: '', evidenceSha256: detail.evidenceSha256 })).status, 400);
    assert.equal((await bailey.post(`/api/denyfix/findings/${first.findingId}/review`, { decision: 'wrong', reason: 'x', evidenceSha256: 'stale' })).status, 400);
    assert.equal((await bailey.post(`/api/denyfix/findings/${first.findingId}/review`, { decision: 'wrong', reason: 'Plan pays the alternate benefit', evidenceSha256: 'stale' })).status, 409);
    const wrong = await bailey.post(`/api/denyfix/findings/${first.findingId}/review`, { decision: 'wrong', reason: 'Plan pays the alternate benefit', evidenceSha256: detail.evidenceSha256 });
    assert.equal(wrong.status, 200);
    assert.equal(wrong.body.totals.found.cents, before.found.cents - first.amountCents);
    const second = list.items[1];
    const d2 = (await bailey.get(`/api/denyfix/findings/${second.findingId}`)).body;
    const unsure = await bailey.post(`/api/denyfix/findings/${second.findingId}/review`, { decision: 'unsure', reason: 'Need the EOB', evidenceSha256: d2.evidenceSha256 });
    assert.equal(unsure.body.totals.found.cents, wrong.body.totals.found.cents, 'unsure stays in found');
    const right = await bailey.post(`/api/denyfix/findings/${second.findingId}/review`, { decision: 'right', reason: 'Matches the contract', evidenceSha256: d2.evidenceSha256 });
    assert.equal(right.body.totals.confirmed.cents, second.amountCents);
    const history = (await bailey.get(`/api/denyfix/findings/${second.findingId}`)).body.events.map((e: any) => e.event);
    assert.deepEqual(history, ['marked_unsure', 'marked_right']);
  } finally { await h.close(); }
});

test('1.5 a reviewed finding goes back to open when its evidence changes', async () => {
  const h = await start();
  try {
    const { c, d } = await loaded(h, 60, 7);
    const f = (await c.get('/api/denyfix/findings?kind=short_payment')).body.items[0];
    const det = (await c.get(`/api/denyfix/findings/${f.findingId}`)).body;
    await c.post(`/api/denyfix/findings/${f.findingId}/review`, { decision: 'right', reason: 'Checked', evidenceSha256: det.evidenceSha256 });
    const [head, ...rows] = d.claimsCsv.trim().split('\n');
    const idx = rows.findIndex((r) => r.startsWith(`${f.claimNumber},${f.lineNumber},`));
    const cells = rows[idx].split(',');
    cells[12] = (Number(cells[12]) + 1).toFixed(2); // the paid amount changed in a later export
    const r = await load(c, 'claims', [head, cells.join(',')].join('\n') + '\n', 'corrected.csv');
    assert.equal(r.body.updated, 1);
    const now = (await c.get(`/api/denyfix/findings/${f.findingId}`)).body;
    assert.equal(now.review, 'open');
    assert.notEqual(now.evidenceSha256, det.evidenceSha256);
    assert.ok(now.events.some((e: any) => e.event === 'evidence_changed'));
  } finally { await h.close(); }
});

test('1.6 found, confirmed and collected are three separate numbers, and each opens to its claims', async () => {
  const h = await start();
  try {
    const { c } = await loaded(h, 200, 7);
    const items = (await c.get('/api/denyfix/findings?pageSize=3')).body.items;
    for (const it of items) {
      const det = (await c.get(`/api/denyfix/findings/${it.findingId}`)).body;
      await c.post(`/api/denyfix/findings/${it.findingId}/review`, { decision: 'right', reason: 'Confirmed against the contract', evidenceSha256: det.evidenceSha256 });
    }
    assert.equal((await c.post(`/api/denyfix/findings/${items[0].findingId}/collected`, { collectedCents: items[0].amountCents + 1 })).status, 400);
    const col = await c.post(`/api/denyfix/findings/${items[0].findingId}/collected`, { collectedCents: 1234 });
    assert.equal(col.status, 200);
    const again = await c.post(`/api/denyfix/findings/${items[0].findingId}/collected`, { collectedCents: 1234 });
    assert.equal(again.body.unchanged, true);
    const t = (await c.get('/api/denyfix/results')).body;
    assert.equal(t.confirmed.cents, items.reduce((s: number, i: any) => s + i.amountCents, 0));
    assert.equal(t.collected.cents, 1234);
    assert.ok(t.found.cents > t.confirmed.cents);
    for (const [bucket, key] of [['found', 'found'], ['confirmed', 'confirmed'], ['collected', 'collected']] as const) {
      const l = (await c.get(`/api/denyfix/findings?bucket=${bucket}`)).body;
      assert.equal(l.totalCents, t[key].cents, bucket);
      assert.equal(l.total, t[key].findings, bucket);
    }
    const det = (await c.get(`/api/denyfix/findings/${items[0].findingId}`)).body;
    assert.equal((await c.post(`/api/denyfix/findings/${items[0].findingId}/review`, { decision: 'wrong', reason: 'changed my mind', evidenceSha256: det.evidenceSha256 })).status, 409);
  } finally { await h.close(); }
});

test('1.7 a user from one practice cannot open another practice\'s claims; each practice has its own database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dfx-'));
  const prev = process.env.AR_DENYFIX_DIR;
  process.env.AR_DENYFIX_DIR = dir;
  const h = await start();
  try {
    await loaded(h, 40, 7, 'cl_dfx_pine');
    await loaded(h, 40, 8, 'cl_dfx_cedar');
    assert.ok(existsSync(join(dir, T, 'cl_dfx_pine.sqlite')) && existsSync(join(dir, T, 'cl_dfx_cedar.sqlite')));
    const lee = await as(h, 'u_dfx_lee', 'cl_dfx_cedar');
    const cedarId = (await lee.get('/api/denyfix/findings')).body.items[0].findingId;
    const bailey = await as(h, 'u_dfx_bailey', 'cl_dfx_cedar'); // Bailey works Pine and Harbor only
    assert.equal((await bailey.get('/api/denyfix/findings')).status, 404);
    const baileyPine = await as(h, 'u_dfx_bailey', 'cl_dfx_pine');
    assert.equal((await baileyPine.get(`/api/denyfix/findings/${cedarId}`)).status, 404, 'a Cedar finding id is not visible from Pine');
    const owner = await as(h, 'u_dfx_owen');
    assert.equal((await owner.get('/api/denyfix/results')).status, 200, 'the owner sees results');
    const f = (await owner.get('/api/denyfix/findings')).body.items[0];
    assert.equal((await owner.post(`/api/denyfix/findings/${f.findingId}/review`, { decision: 'right', reason: 'looks fine', evidenceSha256: 'x' })).status, 403);
    assert.equal((await load(owner, 'claims', 'claim_number\n')).status, 403);
  } finally {
    await h.close();
    if (prev === undefined) delete process.env.AR_DENYFIX_DIR; else process.env.AR_DENYFIX_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1.7 every view of a claim is logged with the person and the time', async () => {
  const h = await start();
  try {
    await loaded(h, 40, 7);
    const bailey = await as(h, 'u_dfx_bailey');
    const f = (await bailey.get('/api/denyfix/findings')).body.items[0];
    await bailey.get(`/api/denyfix/findings/${f.findingId}`);
    await bailey.get(`/api/denyfix/findings/${f.findingId}`);
    const views = all<{ actor_id: string; event_at: string; client_id: string }>(h.db, "SELECT actor_id, event_at, client_id FROM audit_events WHERE event_type='dfx_claim_viewed' AND object_id=?", f.findingId);
    assert.equal(views.length, 2);
    assert.ok(views.every((v) => v.actor_id === 'u_dfx_bailey' && v.client_id === 'cl_dfx_pine' && /^\d{4}-\d\d-\d\dT/.test(v.event_at)));
    const listViews = all<{ details: string }>(h.db, "SELECT details FROM audit_events WHERE event_type='dfx_worklist_viewed' AND actor_id='u_dfx_bailey'");
    assert.ok(JSON.parse(listViews[0].details).findingIds.includes(f.findingId));
  } finally { await h.close(); }
});

test('privacy: files with patient names, birth dates, SSNs, or card or bank details are refused whole', async () => {
  const h = await start();
  try {
    const c = await as(h, 'u_dfx_lee');
    const base = generate({ lines: 3, seed: 2 }).claimsCsv.trim().split('\n');
    const withCol = (name: string, value: string) => [`${base[0]},${name}`, ...base.slice(1).map((l) => `${l},${value}`)].join('\n');
    for (const [csv, category] of [
      [withCol('patient_name', 'Invented Person'), 'patient name'], [withCol('Date of Birth', '1980-01-01'), 'birth date'],
      [withCol('bank_account', '000123'), 'bank details'], [withCol('memo', '4111 1111 1111 1111'), 'card number'], [withCol('memo', 'ssn 123-45-6789'), 'social security number'],
    ]) {
      const r = await load(c, 'claims', csv);
      assert.equal(r.status, 422, category);
      assert.equal(r.body.error.code, 'privacy_rejected');
      assert.match(r.body.error.message, new RegExp(category));
      assert.ok(!JSON.stringify(r.body).includes('4111') && !JSON.stringify(r.body).includes('Invented Person'), 'the value is never repeated back');
    }
    assert.equal((await c.get('/api/denyfix/files')).body.length, 0, 'nothing was kept');
    assert.equal((await c.get('/api/denyfix/results')).body.claimLines, 0);
    assert.equal(all(h.db, "SELECT 1 FROM audit_events WHERE event_type='dfx_file_privacy_rejected'").length, 5);
  } finally { await h.close(); }
});

test('preview shows what a load would do and stores nothing; samples exist only in the synthetic environment', async () => {
  const h = await start();
  try {
    const c = await as(h, 'u_dfx_lee');
    assert.equal((await load(c, 'fees', feesCsv())).status, 200);
    assert.equal((await load(c, 'appeal_rules', appealRulesCsv())).status, 200);
    const s = (await c.get('/api/denyfix/samples')).body;
    const p = await c.post('/api/denyfix/files/preview', { kind: 'claims', csv: s.claims.csv, sourceName: s.claims.name });
    assert.equal(p.status, 200);
    assert.equal(p.body.committed, false);
    assert.equal(p.body.created, p.body.accepted);
    assert.equal((await c.get('/api/denyfix/results')).body.claimLines, 0);
    assert.equal((await c.post('/api/denyfix/files/preview', { kind: 'claims', csv: s.refused.csv })).status, 422);
  } finally { await h.close(); }
});
