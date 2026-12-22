// DenyFix for Oryx, phase 1 routes (ADR 0130). Scope is resolved against the caller's grants
// first; only then is that practice's own database opened.
import type { ModuleApi } from '../app.ts';
import { PracticeStores } from '../../denyfix/store.ts';
import { batchRejections, listBatches, loadFile, type FileKind } from '../../denyfix/load.ts';
import { denials, findingDetail, listFindings, recordCollected, results, reviewFinding } from '../../denyfix/findings.ts';
import { RULE, RULE_SHA256 } from '../../../shared/denyfix/rule.ts';
import { sampleFiles } from '../../denyfix/samples.ts';
import { requirePerm } from '../../services/auth.ts';

// A 10,000-line export is about 1.6 MB; uploads get their own limit, other routes keep theirs.
const UPLOAD_LIMIT = Math.min(Number(process.env.AR_DENYFIX_UPLOAD_LIMIT_BYTES) || 16_000_000, 20_000_000);

export function register({ db, route, scoped, config }: ModuleApi): void {
  const stores = new PracticeStores(process.env.AR_DENYFIX_DIR || ':memory:');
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
}
