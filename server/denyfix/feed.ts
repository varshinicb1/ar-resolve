// DenyFix 2.1: the daily feed (ADR 0131). Oryx sends new and changed claim lines once a day as a
// claims-format export. Each export covers one practice day. An export for day D is due by
// FEED.dueHour local time on day D+1; a day with nothing by then raises one alert. Loading reuses the
// phase 1 loader, so the privacy screen, line reports, control totals and duplicate checks all apply.
import { type Db, all, one, run } from '../db/db.ts';
import { conflict, invalid, newId, notFound, now, nowIso, sha256 } from '../util.ts';
import { requirePerm, type Scope } from '../services/auth.ts';
import { audit } from '../services/audit.ts';
import { addDays, parseDate } from '../../shared/denyfix/values.ts';
import { loadFile, type LoadReport } from './load.ts';
import { ptx } from './store.ts';

export const FEED = Object.freeze({
  id: 'DFX-FEED', version: 1,
  timeZone: 'America/New_York', // practice local time; per-practice setting is a phase 3 item
  dueHour: 9,                   // the export for a day is due by 09:00 the next morning
  lookbackDays: 60,             // missed days older than this are not raised again
  everyDay: true,               // weekends included: an export with no lines still proves the job ran
});

/** Local date and hour in the feed's time zone. */
export function localNow(at = now()): { date: string; hour: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: FEED.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(at).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** The latest day whose export should have arrived by now. */
export const lastDueDay = (at = now()) => { const l = localNow(at); return addDays(l.date, l.hour >= FEED.dueHour ? -1 : -2); };

export interface FeedDay { feedDate: string; sourceName: string; lines: number; newLines: number; changedLines: number; unchangedLines: number; rejectedLines: number; receivedBy: string; receivedAt: string; batchId: string | null }

const dayOut = (r: Record<string, any>): FeedDay => ({ feedDate: r.feed_date, sourceName: r.source_name, lines: r.lines, newLines: r.new_lines, changedLines: r.changed_lines, unchangedLines: r.unchanged_lines, rejectedLines: r.rejected_lines, receivedBy: r.received_by, receivedAt: r.received_at, batchId: r.batch_id });

export function receiveDay(control: Db, practice: Db, scope: Scope, input: { feedDate?: unknown; sourceName?: unknown; csv?: unknown }) {
  requirePerm(scope, 'import');
  const feedDate = parseDate(String(input.feedDate ?? ''));
  if (!feedDate) throw invalid('feedDate must be a date (YYYY-MM-DD)');
  if (feedDate > localNow().date) throw invalid('An export cannot cover a day that has not happened yet');
  const csv = String(input.csv ?? '');
  const sourceName = String(input.sourceName || `oryx-daily-${feedDate}.csv`).slice(0, 120);
  const prior = one<Record<string, any>>(practice, 'SELECT * FROM dfx_feed_days WHERE feed_date=?', feedDate);
  if (prior) {
    if (prior.source_sha256 === sha256(csv)) return { day: dayOut(prior), duplicate: true, report: null as LoadReport | null, alerts: openAlerts(practice) };
    throw conflict('feed_day_exists', `The export for ${feedDate} was already received (${prior.source_name}). Send corrections in the next day's export.`);
  }
  const report = loadFile(control, practice, scope, { kind: 'claims', sourceName, csv, commit: true });
  ptx(practice, () => {
    run(practice, 'INSERT INTO dfx_feed_days VALUES (?,?,?,?,?,?,?,?,?,?,?)', feedDate, sourceName, report.sourceSha256, report.batchId ?? report.duplicateOf,
      report.rows, report.created, report.updated, report.unchanged, report.rejected, scope.userId, nowIso());
    const late = one<{ alert_id: string }>(practice, "SELECT alert_id FROM dfx_alerts WHERE alert_key=? AND closed_at IS NULL", `missed_day|${feedDate}`);
    if (late) run(practice, "UPDATE dfx_alerts SET closed_by='system:feed', closed_at=?, close_reason='The export arrived late' WHERE alert_id=?", nowIso(), late.alert_id);
  });
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_feed_day', objectId: feedDate, eventType: 'dfx_feed_received',
    details: { feedDate, sourceSha256: report.sourceSha256, lines: report.rows, newLines: report.created, changedLines: report.updated, rejectedLines: report.rejected } });
  checkMissed(control, practice, scope);
  return { day: dayOut(one<Record<string, any>>(practice, 'SELECT * FROM dfx_feed_days WHERE feed_date=?', feedDate)!), duplicate: false, report, alerts: openAlerts(practice) };
}

/** Raises one alert per missed day since the first export (idempotent; safe to run from a scheduler). */
export function checkMissed(control: Db, practice: Db, scope: Pick<Scope, 'tenantId' | 'clientId'>): number {
  const first = one<{ d: string | null }>(practice, 'SELECT min(feed_date) d FROM dfx_feed_days')?.d;
  if (!first) return 0;
  const last = lastDueDay();
  let from = first;
  const floor = addDays(last, -FEED.lookbackDays + 1);
  if (from < floor) from = floor;
  const have = new Set(all<{ feed_date: string }>(practice, 'SELECT feed_date FROM dfx_feed_days WHERE feed_date BETWEEN ? AND ?', from, last).map((r) => r.feed_date));
  let raised = 0;
  for (let d = from; d <= last; d = addDays(d, 1)) {
    if (have.has(d)) continue;
    const key = `missed_day|${d}`;
    if (one(practice, 'SELECT 1 FROM dfx_alerts WHERE alert_key=?', key)) continue;
    const id = newId('dfa');
    run(practice, 'INSERT INTO dfx_alerts (alert_id, alert_key, kind, subject_date, message, raised_at) VALUES (?,?,?,?,?,?)', id, key, 'missed_day', d,
      `No daily export from Oryx for ${d}. It was due by ${String(FEED.dueHour).padStart(2, '0')}:00 on ${addDays(d, 1)}.`, nowIso());
    audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: 'system:feed', objectType: 'dfx_alert', objectId: id, eventType: 'dfx_feed_missed', details: { feedDate: d } });
    raised++;
  }
  return raised;
}

export function openAlerts(practice: Db) {
  return all<Record<string, any>>(practice, 'SELECT * FROM dfx_alerts WHERE closed_at IS NULL ORDER BY subject_date DESC')
    .map((a) => ({ alertId: a.alert_id, kind: a.kind, date: a.subject_date, message: a.message, raisedAt: a.raised_at }));
}

export function feedStatus(control: Db, practice: Db, scope: Scope) {
  requirePerm(scope, 'view');
  checkMissed(control, practice, scope);
  const days = all<Record<string, any>>(practice, 'SELECT * FROM dfx_feed_days ORDER BY feed_date DESC LIMIT 30').map(dayOut);
  const l = localNow();
  return { rule: FEED, today: l.date, lastDueDay: lastDueDay(), lastReceived: days[0]?.feedDate ?? null, days, alerts: openAlerts(practice),
    closedAlerts: all<Record<string, any>>(practice, 'SELECT * FROM dfx_alerts WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 10')
      .map((a) => ({ alertId: a.alert_id, date: a.subject_date, message: a.message, closedBy: a.closed_by, closedAt: a.closed_at, reason: a.close_reason })) };
}

/** A person closes a missed-day alert with a reason (e.g. the practice was closed and Oryx confirmed no export). */
export function closeAlert(control: Db, practice: Db, scope: Scope, alertId: string, input: { reason?: unknown }) {
  requirePerm(scope, 'dfx_feed_alert');
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) throw invalid('Say why the alert can be closed');
  const a = one<{ closed_at: string | null }>(practice, 'SELECT closed_at FROM dfx_alerts WHERE alert_id=?', alertId);
  if (!a) throw notFound('Alert');
  if (a.closed_at) return { ok: true, alreadyClosed: true };
  run(practice, 'UPDATE dfx_alerts SET closed_by=?, closed_at=?, close_reason=? WHERE alert_id=?', scope.userId, nowIso(), reason.slice(0, 500), alertId);
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_alert', objectId: alertId, eventType: 'dfx_alert_closed', details: { reason: reason.slice(0, 500) } });
  return { ok: true, alreadyClosed: false };
}
