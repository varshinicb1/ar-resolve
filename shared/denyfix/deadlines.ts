// DenyFix 2.2 (ADR 0131): findings close to their appeal deadline move to the top of the work list.
export const DEADLINES = Object.freeze({ id: 'DFX-DUE', version: 1, dueSoonDays: 14 });

export type Urgency = 'due_soon' | 'past' | null;

export function daysBetween(from: string, to: string): number {
  const t = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return Math.round((t(to) - t(from)) / 86_400_000);
}

/** due_soon: today up to dueSoonDays ahead, inclusive. past: the window has closed. */
export function urgencyOf(deadline: string | null, today: string): { urgency: Urgency; daysLeft: number | null } {
  if (!deadline) return { urgency: null, daysLeft: null };
  const daysLeft = daysBetween(today, deadline);
  return { urgency: daysLeft < 0 ? 'past' : daysLeft <= DEADLINES.dueSoonDays ? 'due_soon' : null, daysLeft };
}
