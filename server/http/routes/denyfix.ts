// DenyFix for Oryx, phase 1 routes (ADR 0130). Scope is resolved against the caller's grants
// first; only then is that practice's own database opened. Every route also requires the second
// sign-in step (requirement 1.7, ADR 0131).
import type { ModuleApi } from '../app.ts';
import { PracticeStores } from '../../denyfix/store.ts';
import { AppError } from '../../util.ts';
import { batchRejections, listBatches, loadFile, type FileKind } from '../../denyfix/load.ts';
import { denials, findingDetail, listFindings, recordCollected, results, reviewFinding } from '../../denyfix/findings.ts';
import { RULE, RULE_SHA256 } from '../../../shared/denyfix/rule.ts';
import { dailyExport, sampleFiles } from '../../denyfix/samples.ts';
import { closeAlert, feedStatus, localNow, receiveDay } from '../../denyfix/feed.ts';
import { approveDraft, listDrafts, saveDraft, sendDraft } from '../../denyfix/appeals.ts';
import { checkField, letterDetail, listLetters, receiveLetter, sampleLetter } from '../../denyfix/letters.ts';
import { patterns } from '../../denyfix/patterns.ts';
import { recompute } from '../../denyfix/findings.ts';
import { one } from '../../db/db.ts';
import { addDays } from '../../../shared/denyfix/values.ts';
import { requirePerm } from '../../services/auth.ts';

// A 10,000-line export is about 1.6 MB; uploads get their own limit, other routes keep theirs.
const UPLOAD_LIMIT = Math.min(Number(process.env.AR_DENYFIX_UPLOAD_LIMIT_BYTES) || 16_000_000, 20_000_000);

export function register({ db, route, strongScoped: scoped, config }: ModuleApi): void {
  // A practice database opened after a rule version change is re-evaluated once (reviews bound to
  // the old evidence reopen, as with any other evidence change).
  const stores = new PracticeStores(process.env.AR_DENYFIX_DIR || ':memory:', (p) => {
    if (one(p, 'SELECT 1 FROM dfx_findings WHERE rule_version<>? LIMIT 1', RULE.version)) recompute(p, 'system:rule_upgrade', null);
  });
  const ctxOf = (c: Parameters<typeof scoped>[0]) => { const s = scoped(c); return { s, p: stores.forScope(s) }; };

  route('GET', '/api/denyfix/rule', (c) => { scoped(c); return { rule: RULE, sha256: RULE_SHA256 }; });
  route('POST', '/api/denyfix/files/preview', (c) => { const { s, p } = ctxOf(c); return loadFile(db, p, s, { kind: c.body?.kind as FileKind, sourceName: String(c.body?.sourceName ?? ''), csv: String(c.body?.csv ?? ''), commit: false }); }, { bodyLimitBytes: UPLOAD_LIMIT });
  route('POST', '/api/denyfix/files', (c) => { const { s, p } = ctxOf(c); return loadFile(db, p, s, { kind: c.body?.kind as FileKind, sourceName: String(c.body?.sourceName ?? ''), csv: String(c.body?.csv ?? ''), commit: true }); }, { bodyLimitBytes: UPLOAD_LIMIT });
  route('GET', '/api/denyfix/files', (c) => { const { s, p } = ctxOf(c); return listBatches(p, s); });
  route('GET', '/api/denyfix/files/:id/rejections', (c) => { const { s, p } = ctxOf(c); return batchRejections(p, s, c.params.id); });
  if (config.synthetic) route('GET', '/api/denyfix/samples', (c) => { const s = scoped(c); requirePerm(s, 'import'); return sampleFiles(s.clientId); });

  route('GET', '/api/denyfix/results', (c) => { const { s, p } = ctxOf(c); return results(p, s); });
  route('GET', '/api/denyfix/findings', (c) => {
    const { s, p } = ctxOf(c);
    const q = c.query;
    return listFindings(db, p, s, { bucket: q.get('bucket') ?? undefined, kind: q.get('kind') ?? undefined, review: q.get('review') ?? undefined, q: q.get('q') ?? undefined, page: Number(q.get('page') ?? 1), pageSize: Number(q.get('pageSize') ?? 50) });
  });
  route('GET', '/api/denyfix/findings/:id', (c) => { const { s, p } = ctxOf(c); return findingDetail(db, p, s, c.params.id); });
  route('POST', '/api/denyfix/findings/:id/review', (c) => { const { s, p } = ctxOf(c); return reviewFinding(db, p, s, c.params.id, c.body ?? {}); });
  route('POST', '/api/denyfix/findings/:id/collected', (c) => { const { s, p } = ctxOf(c); return recordCollected(db, p, s, c.params.id, c.body ?? {}); });
  route('GET', '/api/denyfix/denials', (c) => { const { s, p } = ctxOf(c); return denials(db, p, s, c.query.get('filter') === 'all' ? 'all' : 'unappealed'); });

  // ---- phase 2 (ADR 0131)
  route('GET', '/api/denyfix/feed', (c) => { const { s, p } = ctxOf(c); return feedStatus(db, p, s); });
  route('POST', '/api/denyfix/feed', (c) => { const { s, p } = ctxOf(c); return receiveDay(db, p, s, c.body ?? {}); }, { bodyLimitBytes: UPLOAD_LIMIT });
  route('POST', '/api/denyfix/alerts/:id/close', (c) => { const { s, p } = ctxOf(c); return closeAlert(db, p, s, c.params.id, c.body ?? {}); });
  if (config.synthetic) route('GET', '/api/denyfix/samples/feed', (c) => {
    const s = scoped(c); requirePerm(s, 'import');
    const date = c.query.get('date') ?? addDays(localNow().date, -1);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError(400, 'invalid_request', 'date must be YYYY-MM-DD');
    return { date, ...dailyExport(date) };
  });

  route('GET', '/api/denyfix/findings/:id/appeals', (c) => { const { s, p } = ctxOf(c); return listDrafts(db, p, s, c.params.id); });
  route('POST', '/api/denyfix/findings/:id/appeals', (c) => { const { s, p } = ctxOf(c); return saveDraft(db, p, s, c.params.id, c.body ?? {}); });
  route('POST', '/api/denyfix/appeals/:id/approve', (c) => { const { s, p } = ctxOf(c); return approveDraft(db, p, s, c.params.id, c.body ?? {}); });
  route('POST', '/api/denyfix/appeals/:id/send', (c) => { const { s, p } = ctxOf(c); return sendDraft(db, p, s, c.params.id, c.body ?? {}); });

  route('GET', '/api/denyfix/letters', (c) => { const { s, p } = ctxOf(c); return listLetters(p, s); });
  route('POST', '/api/denyfix/letters', (c) => { const { s, p } = ctxOf(c); return receiveLetter(db, p, s, c.body ?? {}); }, { bodyLimitBytes: 256_000 });
  route('GET', '/api/denyfix/letters/:id', (c) => { const { s, p } = ctxOf(c); return letterDetail(db, p, s, c.params.id); });
  route('POST', '/api/denyfix/letters/:id/fields/:field/check', (c) => { const { s, p } = ctxOf(c); return checkField(db, p, s, c.params.id, c.params.field, c.body ?? {}); });
  if (config.synthetic) route('GET', '/api/denyfix/samples/letter', (c) => { const { s, p } = ctxOf(c); requirePerm(s, 'import'); return sampleLetter(p); });

  route('GET', '/api/denyfix/patterns', (c) => { const { s, p } = ctxOf(c); return patterns(p, s); });
}
