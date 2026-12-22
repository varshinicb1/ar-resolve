import { useEffect, useState } from 'react';
import { api, errorText, type ApiError } from '../api.ts';
import { AppealPanel } from './screens2.tsx';

export const dfxGo = (path: string) => { location.hash = `/denyfix${path}`; };

const usd = (c: number | null | undefined) => typeof c === 'number' ? `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const usdShort = (c: number) => c >= 100_000_00 ? `$${(c / 100_000_00).toFixed(1)}M` : usd(c);
const KIND: Record<string, string> = { short_payment: 'Short payment', downcode: 'Code changed', denial: 'Denial' };
const REVIEW: Record<string, string> = { open: 'To check', right: 'Right', wrong: 'Wrong', unsure: 'Unsure' };
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function useLoad<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api.get<T>(path).then((d) => { if (live) { setData(d); setErr(''); } }).catch((e) => live && setErr(errorText(e)));
    return () => { live = false; };
  }, [path, n, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, err, reload: () => setN((x) => x + 1) };
}

export function Heartbeat() {
  return (
    <svg className="dfx-beat" viewBox="0 0 1200 72" preserveAspectRatio="none" aria-hidden="true">
      <path vectorEffect="non-scaling-stroke" d="M0 40 H470 L492 40 L504 22 L516 40 L540 40 L552 6 L566 66 L580 40 L600 40 L612 30 L622 40 H1200" />
    </svg>
  );
}

interface Totals {
  found: { cents: number; findings: number }; confirmed: { cents: number; findings: number }; collected: { cents: number; findings: number };
  dueSoon?: { findings: number; cents: number; withinDays: number };
  needs: Record<string, number>; reviews: Record<string, number>; claimLines: number; reviewedCount: number; confirmedShare: number | null;
  byKind: Record<string, { cents: number; findings: number }>;
}

// ---- Results: one number, then three
export function Results({ practice }: { practice: string }) {
  const { data: t, err } = useLoad<Totals>('/api/denyfix/results');
  if (err) return <div className="dfx-alert">{err}</div>;
  if (!t) return null;
  if (!t.claimLines) return (
    <section>
      <p className="dfx-eyebrow">{practice}</p>
      <h1 className="dfx-display">Nothing loaded yet.</h1>
      <p className="dfx-sub">Load an export of claims, payments and contract fees. DenyFix checks each line against the fee in force on its treatment date.</p>
      <Heartbeat />
      <a className="dfx-primary" href="#/denyfix/load">Load an export</a>
    </section>
  );
  const needs = (t.needs.fee_needed ?? 0) + (t.needs.data_needed ?? 0);
  return (
    <section>
      <p className="dfx-eyebrow">{practice} · {plural(t.claimLines, 'claim line')} checked</p>
      <h1 className="dfx-display">{usdShort(t.found.cents)} <span className="soft">found.</span></h1>
      <Heartbeat />
      <div className="dfx-trio">
        <a href="#/denyfix/work?bucket=found"><div className="label">Found</div><div className="num">{usd(t.found.cents)}</div><div className="hint">{plural(t.found.findings, 'claim line')}</div></a>
        <a href="#/denyfix/work?bucket=confirmed"><div className="label">Confirmed by RevGen</div><div className="num">{usd(t.confirmed.cents)}</div><div className="hint">{plural(t.confirmed.findings, 'claim line')}</div></a>
        <a href="#/denyfix/work?bucket=collected"><div className="label">Collected</div><div className="num">{usd(t.collected.cents)}</div><div className="hint">{plural(t.collected.findings, 'claim line')}</div></a>
      </div>
      <p className="dfx-quiet">
        {t.dueSoon && t.dueSoon.findings > 0 && <><a href="#/denyfix/work?bucket=found">{plural(t.dueSoon.findings, 'claim')}, {usd(t.dueSoon.cents)}, reach their appeal deadline within {t.dueSoon.withinDays} days.</a> </>}
        {needs > 0 && <><a href="#/denyfix/work?bucket=needs_data">{plural(needs, 'line')} need a fee or data</a> and add $0 until then. </>}
        {t.reviewedCount > 0 && <>{Math.round((t.confirmedShare ?? 0) * 100)}% of {plural(t.reviewedCount, 'reviewed finding')} marked right.</>}
      </p>
    </section>
  );
}

// ---- Work list
interface Item { urgency: 'due_soon' | 'past' | null; daysLeft: number | null; findingId: string; kind: string; state: string; amountCents: number; deadline: string | null; review: string; collectedCents: number; claimNumber: string; lineNumber: string; insurer: string; plan: string; code: string; paidCode: string | null; treatmentDate: string }
interface ListOut { bucket: string; total: number; totalCents: number; page: number; pageSize: number; dueSoon: number; dueSoonDays: number; items: Item[] }

const BUCKETS: [string, string][] = [['found', 'Found'], ['confirmed', 'Confirmed'], ['collected', 'Collected'], ['needs_data', 'Needs a fee'], ['wrong', 'Marked wrong']];
const HEAD: Record<string, (n: number) => string> = {
  found: (n) => `${plural(n, 'claim')} to check.`, confirmed: (n) => `${plural(n, 'claim')} confirmed.`, collected: (n) => `${plural(n, 'claim')} paid back.`,
  needs_data: (n) => `${plural(n, 'claim')} need a fee.`, wrong: (n) => `${plural(n, 'claim')} marked wrong.`,
};

export function WorkList({ params }: { params: URLSearchParams }) {
  const bucket = BUCKETS.some(([b]) => b === params.get('bucket')) ? params.get('bucket')! : 'found';
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [bucket, kind, q]);
  const qs = new URLSearchParams({ bucket, page: String(page), pageSize: '25', ...(kind ? { kind } : {}), ...(q ? { q } : {}) });
  const { data, err } = useLoad<ListOut>(`/api/denyfix/findings?${qs}`);
  return (
    <section>
      <h1 className="dfx-h1">{data ? HEAD[bucket](data.total) : '\u00a0'}</h1>
      <p className="dfx-sub">{data ? `${usd(data.totalCents)}${bucket === 'collected' ? ' collected' : ''}. ${data.dueSoon ? `${plural(data.dueSoon, 'claim')} due within ${data.dueSoonDays} days come first, then` : ''} ${data.dueSoon ? 'the' : 'The'} biggest amount.` : '\u00a0'}</p>
      <div className="dfx-tools">
        <div className="dfx-seg" role="group" aria-label="Which claims">
          {BUCKETS.map(([b, label]) => <button key={b} aria-pressed={b === bucket} onClick={() => dfxGo(`/work?bucket=${b}`)}>{label}</button>)}
        </div>
        <div className="dfx-seg" role="group" aria-label="Type">
          {[['', 'All'], ['short_payment', 'Short payment'], ['downcode', 'Code changed'], ['denial', 'Denial']].map(([k, label]) => <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{label}</button>)}
        </div>
        <input className="dfx-search" placeholder="Claim, insurer or code" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
      </div>
      {err && <div className="dfx-alert">{err}</div>}
      <div className="dfx-panel">
        {data && !data.items.length ? <div className="dfx-empty">Nothing here.</div> : (
          <table className="dfx-rows">
            <thead><tr><th className="r">Amount</th><th>Claim</th><th>Insurer</th><th>Code</th><th>Treated</th><th>Deadline</th><th>Status</th></tr></thead>
            <tbody>
              {data?.items.map((i) => (
                <tr key={i.findingId} onClick={() => dfxGo(`/finding/${i.findingId}`)}>
                  <td className="r amt"><a href={`#/denyfix/finding/${i.findingId}`}>{i.state === 'counted' ? usd(bucket === 'collected' ? i.collectedCents : i.amountCents) : i.state === 'fee_needed' ? 'Fee needed' : 'Data needed'}</a></td>
                  <td><span className="dfx-mono">{i.claimNumber}</span> <span className="dim">· {i.lineNumber}</span><div className="dim" style={{ fontSize: 13, marginTop: 4 }}>{KIND[i.kind]}</div></td>
                  <td>{i.insurer}<div className="dim" style={{ fontSize: 13, marginTop: 4 }}>{i.plan}</div></td>
                  <td className="dfx-mono">{i.code}{i.paidCode && i.paidCode !== i.code ? ` → ${i.paidCode}` : ''}</td>
                  <td className="dim">{i.treatmentDate}</td>
                  <td className="dim">{i.deadline ?? '—'}{i.urgency === 'due_soon' && <div className="dfx-due">{i.daysLeft === 0 ? 'Due today' : `${i.daysLeft} days left`}</div>}{i.urgency === 'past' && <div className="dim" style={{ fontSize: 13 }}>Window closed</div>}</td>
                  <td><span className={`dfx-tag ${i.review}`}>{REVIEW[i.review]}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {data && data.total > data.pageSize && (
          <div className="dfx-more">
            <span>{(data.page - 1) * data.pageSize + 1} to {Math.min(data.total, data.page * data.pageSize)} of {data.total.toLocaleString('en-US')}</span>
            <span className="dfx-row"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button><button disabled={page * data.pageSize >= data.total} onClick={() => setPage(page + 1)}>Next</button></span>
          </div>
        )}
      </div>
    </section>
  );
}

// ---- Finding: the proof, then the decision
interface Proof { label: string; value: string; source?: { file: string; line: number } }
interface Detail {
  findingId: string; kind: string; state: string; amountCents: number; basis: string | null; deadline: string | null; review: string; reviewedBy: string | null; reviewedByName: string | null; reviewedAt: string | null;
  reviewReason: string | null; collectedCents: number; evidenceSha256: string; ruleId: string; ruleVersion: number;
  evaluation: { proof: Proof[] }; line: { insurer: string; plan: string; claimNumber: string; lineNumber: string };
  events: { event: string; actorId: string; actorName: string; at: string; details: Record<string, unknown> }[];
}

export function Finding({ id, roles, me }: { id: string; roles: string[]; me: string }) {
  const { data: f, err, reload } = useLoad<Detail>(`/api/denyfix/findings/${id}`);
  const [choice, setChoice] = useState<string>('');
  const [reason, setReason] = useState('');
  const [collected, setCollected] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const canReview = roles.includes('specialist') || roles.includes('reviewer');
  const canCollect = canReview || roles.includes('supervisor');
  useEffect(() => { if (f) { setChoice(f.review === 'open' ? '' : f.review); setCollected(f.collectedCents ? (f.collectedCents / 100).toFixed(2) : ''); } }, [f]);
  if (err) return <div className="dfx-alert">{err}</div>;
  if (!f) return null;
  const headline = f.state === 'counted' ? <>{usd(f.amountCents)} <span className="soft">{f.kind === 'denial' ? 'denied.' : 'owed.'}</span></>
    : f.state === 'fee_needed' ? <>Fee needed.</> : f.state === 'appealed' ? <>Already appealed.</> : <>Data needed.</>;
  const save = async () => {
    setMsg(null);
    try {
      await api.post(`/api/denyfix/findings/${id}/review`, { decision: choice, reason, evidenceSha256: f.evidenceSha256 });
      setMsg({ ok: true, text: choice === 'wrong' ? 'Marked wrong. The amount left the total.' : `Marked ${choice}.` }); setReason(''); reload();
    } catch (e) { setMsg({ ok: false, text: (e as ApiError).code === 'stale_review' ? 'This claim changed after you opened it. Look at the proof again.' : errorText(e) }); if ((e as ApiError).code === 'stale_review') reload(); }
  };
  const saveCollected = async () => {
    setMsg(null);
    const cents = Math.round(Number(collected.replace(/[$,]/g, '')) * 100);
    try { await api.post(`/api/denyfix/findings/${id}/collected`, { collectedCents: cents }); setMsg({ ok: true, text: `${usd(cents)} recorded as collected.` }); reload(); } catch (e) { setMsg({ ok: false, text: errorText(e) }); }
  };
  return (
    <section>
      <p className="dfx-eyebrow"><a href="#/denyfix/work">Work list</a> · {KIND[f.kind]} · {f.line.insurer}, {f.line.plan}{f.deadline ? ` · appeal by ${f.deadline}` : ''}</p>
      <h1 className="dfx-display">{headline}</h1>
      <div className="dfx-panel">
        <ul className="dfx-ledger">
          {f.evaluation.proof.map((p, i) => (
            <li key={i} className={p.label.startsWith('Owed') || p.label === 'Amount at stake' ? 'total' : undefined}>
              <span className="k">{p.label}</span><span className="v">{p.value}</span>
              <span className="s dfx-mono">{p.source ? `${p.source.file} · line ${p.source.line}` : ''}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="dfx-note">Rule {f.ruleId} v{f.ruleVersion}. Plain arithmetic on the export; no AI is used for amounts.</p>
      {f.state !== 'no_difference' && (
        <div className="dfx-decide">
          <h2 className="dfx-h1" style={{ fontSize: 40 }}>Is this right?</h2>
          {f.review !== 'open' && <p className="dfx-note">Marked {f.review} by {f.reviewedByName} on {f.reviewedAt?.slice(0, 10)}: “{f.reviewReason}”</p>}
          {canReview ? <>
            <div className="dfx-choices" role="group" aria-label="Decision">
              {['right', 'wrong', 'unsure'].map((c) => <button key={c} className="dfx-choice" aria-pressed={choice === c} onClick={() => setChoice(c)}>{REVIEW[c]}</button>)}
            </div>
            <textarea className="dfx-input" rows={2} placeholder="Why? One line is enough." value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason" />
            <div className="dfx-row" style={{ marginTop: 16 }}><button className="dfx-primary" disabled={!choice || reason.trim().length < 3} onClick={save}>Save</button></div>
          </> : <p className="dfx-note">Your role can read findings but not mark them.</p>}
          {f.review === 'right' && canCollect && (
            <div style={{ marginTop: 56 }}>
              <h2 className="dfx-h1" style={{ fontSize: 40 }}>Collected so far</h2>
              <div className="dfx-row" style={{ marginTop: 20 }}>
                <input className="dfx-input" style={{ width: 220 }} inputMode="decimal" placeholder="0.00" value={collected} onChange={(e) => setCollected(e.target.value)} aria-label="Collected in dollars" />
                <button className="dfx-secondary" onClick={saveCollected}>Record</button>
              </div>
            </div>
          )}
          {msg && <div className={msg.ok ? 'dfx-ok' : 'dfx-alert'}>{msg.text}</div>}
          {f.state === 'counted' && f.review !== 'wrong' && <AppealPanel findingId={f.findingId} roles={roles} me={me} />}
          {f.events.length > 0 && <ul className="dfx-history">{f.events.map((e, i) => <li key={i}>{e.at.slice(0, 16).replace('T', ' ')} · {e.event.replace('marked_', 'marked ').replace('_', ' ')} · {e.actorName}</li>)}</ul>}
        </div>
      )}
    </section>
  );
}

// ---- Denials nobody appealed
interface Denial { findingId: string; amountCents: number; denialCode: string; decisionDate: string | null; deadline: string | null; deadlineGivenBy: string | null; appealed: boolean; feeNeeded: boolean; claimNumber: string; lineNumber: string; insurer: string; code: string }

export function Denials() {
  const [all, setAll] = useState(false);
  const { data, err } = useLoad<{ items: Denial[] }>(`/api/denyfix/denials${all ? '?filter=all' : ''}`);
  const open = data?.items.filter((d) => !d.appealed) ?? [];
  const atStake = open.reduce((s, d) => s + d.amountCents, 0);
  return (
    <section>
      <h1 className="dfx-h1">{data ? `${plural(open.length, 'denial')} nobody appealed.` : '\u00a0'}</h1>
      <p className="dfx-sub">{data ? `${usd(atStake)} at the contract fee. A deadline shows only when RevGen or the insurer gave us the rule.` : '\u00a0'}</p>
      <div className="dfx-tools">
        <div className="dfx-seg" role="group" aria-label="Which denials">
          <button aria-pressed={!all} onClick={() => setAll(false)}>Not appealed</button>
          <button aria-pressed={all} onClick={() => setAll(true)}>All denials</button>
        </div>
      </div>
      {err && <div className="dfx-alert">{err}</div>}
      <div className="dfx-panel">
        {data && !data.items.length ? <div className="dfx-empty">No denials.</div> : (
          <table className="dfx-rows">
            <thead><tr><th className="r">Amount</th><th>Claim</th><th>Reason</th><th>Decided</th><th>Appeal by</th><th>Appeal</th></tr></thead>
            <tbody>
              {data?.items.map((d) => (
                <tr key={d.findingId} onClick={() => dfxGo(`/finding/${d.findingId}`)}>
                  <td className="r amt">{d.feeNeeded ? 'Fee needed' : usd(d.amountCents)}</td>
                  <td><span className="dfx-mono">{d.claimNumber}</span> <span className="dim">· {d.lineNumber}</span><div className="dim" style={{ fontSize: 13, marginTop: 4 }}>{d.insurer} · {d.code}</div></td>
                  <td className="dfx-mono">{d.denialCode}</td>
                  <td className="dim">{d.decisionDate ?? '—'}</td>
                  <td>{d.deadline ?? <span className="dim">No rule given</span>}</td>
                  <td><span className={`dfx-tag ${d.appealed ? 'right' : 'open'}`}>{d.appealed ? 'Appealed' : 'None'}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

// ---- Load
interface Report { kind: string; sourceName: string; committed: boolean; duplicateOf: string | null; rows: number; accepted: number; rejected: number; unchanged: number; updated: number; created: number; ignoredColumns: string[]; problems: { line: number; reasons: string[] }[]; controlTotals: Record<string, { file: number; accepted: number; rejectedRows: number }> }
type Samples = Record<'claims' | 'fees' | 'appealRules' | 'refused', { name: string; csv: string }> & { note: string };

const STEPS: { kind: string; title: string; text: string; sample: keyof Samples }[] = [
  { kind: 'fees', title: 'Contract fees', text: 'Insurer, plan, code, fee, start date and end date.', sample: 'fees' },
  { kind: 'appeal_rules', title: 'Appeal windows', text: 'Optional. Days to appeal, and who said so. Without it, no deadline is shown.', sample: 'appealRules' },
  { kind: 'claims', title: 'Claims and payments', text: 'One row per claim line, with allowed, paid and patient share.', sample: 'claims' },
];

function LoadStep({ n, step, samples, canImport }: { n: number; step: (typeof STEPS)[number]; samples: Samples | null; canImport: boolean }) {
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const preview = async (f: { name: string; csv: string }) => {
    setFile(f); setReport(null); setErr('');
    try { setReport(await api.post<Report>('/api/denyfix/files/preview', { kind: step.kind, sourceName: f.name, csv: f.csv })); } catch (e) { setErr(errorText(e)); }
  };
  const commit = async () => {
    if (!file) return;
    setBusy(true);
    try { setReport(await api.post<Report>('/api/denyfix/files', { kind: step.kind, sourceName: file.name, csv: file.csv })); } catch (e) { setErr(errorText(e)); }
    setBusy(false);
  };
  return (
    <div className="dfx-step">
      <div className="n">{String(n).padStart(2, '0')}</div>
      <div><h2>{step.title}</h2><p>{step.text}</p></div>
      <div className="actions">
        {canImport && <label className="dfx-secondary dfx-file">Choose CSV<input type="file" accept=".csv,text/csv" onChange={async (e) => { const f = e.target.files?.[0]; if (f) preview({ name: f.name, csv: await f.text() }); e.target.value = ''; }} /></label>}
        {canImport && samples && <button className="dfx-link" onClick={() => preview(samples[step.sample] as { name: string; csv: string })}>Use invented sample</button>}
      </div>
      {(report || err) && (
        <div className="dfx-result">
          {err && <div className="dfx-alert">{err}</div>}
          {report && (
            <div className={report.rejected ? 'dfx-alert' : 'dfx-ok'} style={report.rejected ? { background: 'rgba(224,166,43,.10)', borderColor: 'rgba(224,166,43,.45)', color: '#FFF1D6' } : undefined}>
              <b>{report.sourceName}</b>: {plural(report.rows, 'row')}, {report.accepted.toLocaleString('en-US')} ready{report.rejected ? `, ${report.rejected} refused` : ''}.
              {report.duplicateOf ? ' This exact file was loaded before; nothing changes.' : report.committed ? ` Loaded: ${report.created} new, ${report.updated} changed, ${report.unchanged} unchanged.` : ` ${report.created} new, ${report.updated} changed, ${report.unchanged} unchanged.`}
              {report.controlTotals.billed && <> Billed {usd(report.controlTotals.billed.accepted)} of {usd(report.controlTotals.billed.file)} in the file.</>}
              {report.ignoredColumns.length > 0 && <> Ignored columns: {report.ignoredColumns.join(', ')}.</>}
              {report.problems.length > 0 && <ul className="dfx-problems">{report.problems.slice(0, 200).map((p) => <li key={p.line}><b>Line {p.line}</b>{p.reasons.join('; ')}</li>)}</ul>}
              {!report.committed && !report.duplicateOf && report.accepted > 0 && <div className="dfx-row" style={{ marginTop: 16 }}><button className="dfx-primary" disabled={busy} onClick={commit}>Load {plural(report.accepted, 'row')}</button></div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Load({ roles, synthetic }: { roles: string[]; synthetic: boolean }) {
  const canImport = roles.includes('specialist') || roles.includes('supervisor');
  const { data: samples } = useLoad<Samples>(synthetic && canImport ? '/api/denyfix/samples' : null);
  const [refused, setRefused] = useState('');
  return (
    <section>
      <h1 className="dfx-h1">Load an export.</h1>
      <p className="dfx-sub">Every refused row is listed with its reason. Loading the same file twice changes nothing. Files with patient names, birth dates, or card or bank details are refused whole.</p>
      {!canImport && <div className="dfx-alert">Your role can read results but not load files.</div>}
      <div className="dfx-steps">{STEPS.map((s, i) => <LoadStep key={s.kind} n={i + 1} step={s} samples={samples} canImport={canImport} />)}</div>
      {samples && (
        <div style={{ marginTop: 40 }}>
          <button className="dfx-link" onClick={async () => {
            try { await api.post('/api/denyfix/files/preview', { kind: 'claims', sourceName: samples.refused.name, csv: samples.refused.csv }); } catch (e) { setRefused(errorText(e)); }
          }}>See what happens to a file with patient names</button>
          {refused && <div className="dfx-alert">{refused}</div>}
        </div>
      )}
    </section>
  );
}
