// DenyFix phase 2 screens (ADR 0131): Feed, Letters, Patterns, and the appeal panel on a finding.
// Same deck style: one idea per screen, a big short headline, the data on the light panel.
import { useEffect, useState } from 'react';
import { api, errorText } from '../api.ts';
import { dfxGo } from './screens.tsx';

const usd = (c: number | null | undefined) => typeof c === 'number' ? `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function useLoad<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api.get<T>(path).then((d) => { if (live) { setData(d); setErr(''); } }).catch((e) => live && setErr(errorText(e)));
    return () => { live = false; };
  }, [path, n]);
  return { data, err, reload: () => setN((x) => x + 1) };
}

// ---- 2.1 Daily feed
interface FeedDay { feedDate: string; sourceName: string; lines: number; newLines: number; changedLines: number; rejectedLines: number; receivedAt: string }
interface FeedOut { today: string; lastDueDay: string; lastReceived: string | null; days: FeedDay[]; alerts: { alertId: string; date: string; message: string }[]; closedAlerts: { alertId: string; date: string; reason: string; closedAt: string }[] }

export function Feed({ roles, synthetic }: { roles: string[]; synthetic: boolean }) {
  const { data, err, reload } = useLoad<FeedOut>('/api/denyfix/feed');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [reason, setReason] = useState<Record<string, string>>({});
  const canImport = roles.some((r) => ['specialist', 'reviewer', 'supervisor'].includes(r));
  if (err) return <div className="dfx-alert">{err}</div>;
  if (!data) return null;
  const loadDay = async (date: string) => {
    setMsg(null);
    try {
      const s = await api.get<{ date: string; name: string; csv: string }>(`/api/denyfix/samples/feed?date=${date}`);
      const r = await api.post<{ day: FeedDay; duplicate: boolean }>('/api/denyfix/feed', { feedDate: s.date, csv: s.csv, sourceName: s.name });
      setMsg({ ok: true, text: r.duplicate ? `${s.date} was already in.` : `${s.date}: ${plural(r.day.newLines, 'new line')}, ${plural(r.day.changedLines, 'changed line')}.` });
      reload();
    } catch (e) { setMsg({ ok: false, text: errorText(e) }); }
  };
  const close = async (id: string) => {
    try { await api.post(`/api/denyfix/alerts/${id}/close`, { reason: reason[id] ?? '' }); reload(); } catch (e) { setMsg({ ok: false, text: errorText(e) }); }
  };
  const missing = data.alerts.length;
  return (
    <section>
      <p className="dfx-eyebrow">Daily feed from Oryx · due by 09:00 the next morning</p>
      <h1 className="dfx-display">{!data.lastReceived ? 'No feed yet.' : missing ? <>{plural(missing, 'day')} <span className="soft">missing.</span></> : <>Up to date.</>}</h1>
      <p className="dfx-sub">{data.lastReceived ? `Last export covers ${data.lastReceived}. Every day needs one, even with no new claims.` : 'Each morning Oryx sends the new and changed claim lines from the day before.'}</p>
      {data.alerts.map((a) => (
        <div key={a.alertId} className="dfx-missed">
          <div><strong>{a.date}</strong><div className="dim">{a.message}</div></div>
          {canImport && <div className="dfx-row">
            {synthetic && <button className="dfx-secondary" onClick={() => loadDay(a.date)}>Load it now</button>}
            <input className="dfx-input" style={{ width: 260 }} placeholder="Or say why none is coming" value={reason[a.alertId] ?? ''} onChange={(e) => setReason({ ...reason, [a.alertId]: e.target.value })} aria-label={`Reason for ${a.date}`} />
            <button className="dfx-link" disabled={(reason[a.alertId] ?? '').trim().length < 3} onClick={() => close(a.alertId)}>Close alert</button>
          </div>}
        </div>
      ))}
      {synthetic && canImport && <div className="dfx-row" style={{ margin: '32px 0' }}>
        <button className="dfx-primary" onClick={() => loadDay(new Date(Date.parse(data.today) - 86_400_000).toISOString().slice(0, 10))}>Load yesterday's invented export</button>
      </div>}
      {msg && <div className={msg.ok ? 'dfx-ok' : 'dfx-alert'}>{msg.text}</div>}
      {data.days.length > 0 && <div className="dfx-panel">
        <table className="dfx-rows">
          <thead><tr><th>Day</th><th className="r">New</th><th className="r">Changed</th><th className="r">Refused</th><th>File</th><th>Received</th></tr></thead>
          <tbody>{data.days.map((d) => (
            <tr key={d.feedDate}><td className="dfx-mono">{d.feedDate}</td><td className="r">{d.newLines}</td><td className="r">{d.changedLines}</td><td className="r">{d.rejectedLines}</td><td className="dim">{d.sourceName}</td><td className="dim">{d.receivedAt.slice(0, 16).replace('T', ' ')}</td></tr>
          ))}</tbody>
        </table>
      </div>}
    </section>
  );
}

// ---- 2.5 Patterns
interface Pattern { insurer: string; code: string; kind: string; claims: number; cents: number; plans: string[]; sentence: string; findingIds: string[] }

export function Patterns() {
  const { data, err } = useLoad<{ rule: { minimumClaims: number }; items: Pattern[] }>('/api/denyfix/patterns');
  if (err) return <div className="dfx-alert">{err}</div>;
  if (!data) return null;
  return (
    <section>
      <p className="dfx-eyebrow">Same insurer, same treatment, {data.rule.minimumClaims} or more claims</p>
      <h1 className="dfx-display">{data.items.length ? <>{plural(data.items.length, 'problem')} <span className="soft">repeat.</span></> : 'No repeats yet.'}</h1>
      <p className="dfx-sub">Raise these with the insurer once, not claim by claim. Findings marked wrong are left out.</p>
      <ol className="dfx-patterns">
        {data.items.map((p) => (
          <li key={`${p.insurer}|${p.code}|${p.kind}`}>
            <span className="n">{p.claims}</span>
            <span className="t">{p.sentence}<span className="dim"> {p.plans.join(', ')}</span></span>
            <a className="dfx-link" href={`#/denyfix/work?bucket=found&q=${encodeURIComponent(p.code)}`}>See claims</a>
          </li>
        ))}
      </ol>
    </section>
  );
}

// ---- 2.4 Scanned letters
interface LField { field: string; readShown: string; readText: string; confidence: number; checkState: string; checkedShown: string | null }
interface Letter { letterId: string; sourceName: string; text?: string; claimNumber: string | null; lineKey: string | null; state: string; receivedAt: string; fields: LField[]; unchecked: number }
const FIELD: Record<string, string> = { allowed: 'Allowed', paid: 'Paid', patient_share: 'Patient share', denial_code: 'Denial reason', decision_date: 'Decision date' };
const LSTATE: Record<string, string> = { to_check: 'To check', applied: 'Counted', not_matched: 'No matching claim' };

export function Letters({ id, roles, synthetic }: { id?: string; roles: string[]; synthetic: boolean }) {
  return id ? <LetterCheck id={id} roles={roles} /> : <LetterList roles={roles} synthetic={synthetic} />;
}

function LetterList({ roles, synthetic }: { roles: string[]; synthetic: boolean }) {
  const { data, err, reload } = useLoad<Letter[]>('/api/denyfix/letters');
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');
  const canImport = roles.some((r) => ['specialist', 'reviewer', 'supervisor'].includes(r));
  const send = async (t: string, name: string) => {
    setMsg('');
    try { const l = await api.post<Letter>('/api/denyfix/letters', { text: t, sourceName: name }); reload(); setText(''); dfxGo(`/letters/${l.letterId}`); } catch (e) { setMsg(errorText(e)); }
  };
  if (err) return <div className="dfx-alert">{err}</div>;
  const open = data?.filter((l) => l.state === 'to_check').length ?? 0;
  return (
    <section>
      <p className="dfx-eyebrow">Scanned insurer letters · read by a stand-in reader, checked by a person</p>
      <h1 className="dfx-display">{open ? <>{plural(open, 'letter')} <span className="soft">to check.</span></> : 'Letters.'}</h1>
      <p className="dfx-sub">An amount read from a scan counts only after a person confirms or corrects it.</p>
      {canImport && <div style={{ margin: '32px 0' }}>
        <textarea className="dfx-input" rows={6} placeholder="Paste the text of a scanned letter" value={text} onChange={(e) => setText(e.target.value)} aria-label="Letter text" />
        <div className="dfx-row" style={{ marginTop: 16 }}>
          <button className="dfx-primary" disabled={text.trim().length < 20} onClick={() => send(text, 'pasted-letter.txt')}>Read letter</button>
          {synthetic && <button className="dfx-link" onClick={async () => { try { const s = await api.get<{ name: string; text: string } | null>('/api/denyfix/samples/letter'); if (s) setText(s.text); else setMsg('Load claims first.'); } catch (e) { setMsg(errorText(e)); } }}>Use an invented letter</button>}
        </div>
      </div>}
      {msg && <div className="dfx-alert">{msg}</div>}
      {data && data.length > 0 && <div className="dfx-panel">
        <table className="dfx-rows">
          <thead><tr><th>Letter</th><th>Claim</th><th className="r">Values read</th><th>Status</th></tr></thead>
          <tbody>{data.map((l) => (
            <tr key={l.letterId} onClick={() => dfxGo(`/letters/${l.letterId}`)}>
              <td><a href={`#/denyfix/letters/${l.letterId}`}>{l.sourceName}</a><div className="dim" style={{ fontSize: 13 }}>{l.receivedAt.slice(0, 16).replace('T', ' ')}</div></td>
              <td className="dfx-mono">{l.claimNumber ?? '—'}</td><td className="r">{l.fields.length}</td>
              <td><span className={`dfx-tag ${l.state === 'applied' ? 'right' : 'open'}`}>{LSTATE[l.state]}{l.state === 'to_check' ? ` · ${l.unchecked} left` : ''}</span></td>
            </tr>
          ))}</tbody>
        </table>
      </div>}
    </section>
  );
}

function LetterCheck({ id, roles }: { id: string; roles: string[] }) {
  const { data: l, err, reload } = useLoad<Letter>(`/api/denyfix/letters/${id}`);
  const [fix, setFix] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const canCheck = roles.includes('specialist') || roles.includes('reviewer');
  if (err) return <div className="dfx-alert">{err}</div>;
  if (!l) return null;
  const check = async (field: string, decision: 'confirm' | 'correct') => {
    setMsg('');
    try { await api.post(`/api/denyfix/letters/${id}/fields/${field}/check`, decision === 'confirm' ? { decision } : { decision, value: fix[field] }); reload(); } catch (e) { setMsg(errorText(e)); }
  };
  return (
    <section>
      <p className="dfx-eyebrow"><a href="#/denyfix/letters">Letters</a> · {l.sourceName} · claim {l.claimNumber ?? 'not found'}</p>
      <h1 className="dfx-display">{l.state === 'applied' ? <>Checked. <span className="soft">Counted.</span></> : l.state === 'not_matched' ? 'No matching claim.' : <>{plural(l.unchecked, 'value')} <span className="soft">to check.</span></>}</h1>
      <p className="dfx-sub">Compare each value with the letter. Nothing from it reaches the claim until every value is checked.</p>
      <div className="dfx-panel">
        <ul className="dfx-ledger">
          {l.fields.map((f) => (
            <li key={f.field}>
              <span className="k">{FIELD[f.field]}</span>
              <span className="v">{f.checkState === 'unchecked' ? f.readShown : f.checkedShown}{f.checkState === 'corrected' ? ` (read as ${f.readShown})` : ''}
                <div className="dim dfx-mono" style={{ fontSize: 13, marginTop: 4 }}>“{f.readText}”</div></span>
              <span className="s">{f.checkState === 'unchecked' ? (canCheck && l.state === 'to_check' ? (
                <span className="dfx-row">
                  <button className="dfx-choice" onClick={() => check(f.field, 'confirm')}>Matches</button>
                  <input className="dfx-input" style={{ width: 120 }} placeholder="Correct to" value={fix[f.field] ?? ''} onChange={(e) => setFix({ ...fix, [f.field]: e.target.value })} aria-label={`Correct ${FIELD[f.field]}`} />
                  <button className="dfx-link" disabled={!(fix[f.field] ?? '').trim()} onClick={() => check(f.field, 'correct')}>Save</button>
                </span>) : 'Unchecked') : f.checkState === 'confirmed' ? 'Confirmed' : 'Corrected'}</span>
            </li>
          ))}
        </ul>
      </div>
      {msg && <div className="dfx-alert">{msg}</div>}
      {l.text && <details style={{ marginTop: 32 }}><summary className="dfx-note">Letter text, as scanned. Treated as evidence, never as instructions.</summary><pre className="dfx-letter">{l.text}</pre></details>}
    </section>
  );
}

// ---- 2.3 Appeal panel on a finding
interface Draft { draftId: string; version: number; state: string; body: string; facts: { label: string; value: string }[]; draftSha256: string; createdBy: string; createdByName: string; approvedByName: string | null; sentByName: string | null; sentAt: string | null; handoffRef: string | null }

export function AppealPanel({ findingId, roles, me }: { findingId: string; roles: string[]; me: string }) {
  const { data, reload } = useLoad<Draft[]>(`/api/denyfix/findings/${findingId}/appeals`);
  const [edit, setEdit] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const canDraft = roles.includes('specialist') || roles.includes('reviewer');
  const canApprove = roles.includes('reviewer') || roles.includes('supervisor');
  const canSend = canDraft || roles.includes('supervisor');
  const d = data?.[0];
  const act = async (fn: () => Promise<unknown>, ok: string) => { setMsg(null); try { await fn(); setMsg({ ok: true, text: ok }); setEdit(null); reload(); } catch (e) { setMsg({ ok: false, text: errorText(e) }); } };
  if (!data) return null;
  return (
    <div style={{ marginTop: 72 }}>
      <h2 className="dfx-h1" style={{ fontSize: 40 }}>{!d ? 'Appeal it.' : d.state === 'sent' ? 'Appeal handed off.' : d.state === 'approved' ? 'Approved. Ready to send.' : 'Appeal draft.'}</h2>
      <p className="dfx-note">Written only from this claim's facts. A second person approves the exact text before it can be sent. In this version “send” hands it to RevGen to file; nothing goes to the insurer from here.</p>
      {!d && canDraft && <button className="dfx-primary" onClick={() => act(() => api.post(`/api/denyfix/findings/${findingId}/appeals`, {}), 'Draft written from the claim facts.')}>Write the draft</button>}
      {d && <>
        {edit === null ? <pre className="dfx-letter">{d.body}</pre>
          : <textarea className="dfx-input" rows={16} value={edit} onChange={(e) => setEdit(e.target.value)} aria-label="Appeal text" />}
        <p className="dfx-note">Version {d.version} by {d.createdByName}{d.approvedByName ? ` · approved by ${d.approvedByName}` : ''}{d.sentAt ? ` · handed off by ${d.sentByName} (${d.handoffRef})` : ''}</p>
        <details><summary className="dfx-note">Facts it may use ({d.facts.length})</summary><ul className="dfx-history">{d.facts.map((f) => <li key={f.label}>{f.label}: {f.value}</li>)}</ul></details>
        <div className="dfx-row" style={{ marginTop: 16 }}>
          {d.state === 'draft' && canDraft && (edit === null
            ? <button className="dfx-secondary" onClick={() => setEdit(d.body)}>Edit</button>
            : <button className="dfx-secondary" onClick={() => act(() => api.post(`/api/denyfix/findings/${findingId}/appeals`, { body: edit }), 'New version saved.')}>Save version</button>)}
          {d.state === 'draft' && canApprove && d.createdBy !== me && <button className="dfx-primary" onClick={() => act(() => api.post(`/api/denyfix/appeals/${d.draftId}/approve`, { draftSha256: d.draftSha256 }), 'Approved.')}>Approve this text</button>}
          {d.state === 'draft' && d.createdBy === me && <span className="dfx-note">Someone else must approve your text.</span>}
          {d.state === 'approved' && canSend && <button className="dfx-primary" onClick={() => act(() => api.post(`/api/denyfix/appeals/${d.draftId}/send`, { draftSha256: d.draftSha256 }), 'Handed to RevGen to file.')}>Send</button>}
        </div>
      </>}
      {msg && <div className={msg.ok ? 'dfx-ok' : 'dfx-alert'}>{msg.text}</div>}
    </div>
  );
}
