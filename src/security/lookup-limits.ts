/**
 * Guardrails for looking people up by phone number. WhatsApp watches for accounts that check many
 * numbers (what scrapers and spammers do) and restricts or bans them, so lookups are counted per
 * day, in the owner's time zone, and spaced at least a few seconds apart, whatever Claude is asked.
 *
 * Only counts are kept: one row per day and kind of lookup, never a number, a name or a result.
 * The rows of past days are dropped as soon as a new day's first lookup is counted.
 */
import type { Db } from '../db.js';

/** Shortest time between two lookups. */
export const LOOKUP_MIN_GAP_MS = 5_000;

export type LookupKind = 'phone';

export type LookupTake =
  | { ok: true; used: number; limit: number; left: number }
  /**
   * retryAt: when a lookup will be allowed again (ms); waitMs: how long from now. paused: WhatsApp
   * itself answered that the account queries too much (rate-overlimit), see pauseUntilTomorrow().
   */
  | { ok: false; reason: 'spacing' | 'daily' | 'paused'; retryAt: number; waitMs: number; limit: number };

/** "2026-12-05": the calendar day of an instant in a zone. */
export function localDay(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** Offset of a zone from UTC at an instant, in minutes. */
function offsetMinutes(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return Math.round((Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - utcMs) / 60000);
}

/** The instant the next day starts in a zone (local midnight), in ms. */
export function nextLocalMidnight(ms: number, tz: string): number {
  const [y, m, d] = localDay(ms, tz).split('-').map(Number) as [number, number, number];
  const naive = Date.UTC(y, m - 1, d + 1);
  // The zone's offset at that wall-clock time (checked twice around DST changes).
  let utc = naive - offsetMinutes(naive, tz) * 60000;
  utc = naive - offsetMinutes(utc, tz) * 60000;
  return utc;
}

export class LookupLimits {
  /** When the last lookup was counted, and the one before it (to undo a lookup that never went out). */
  private lastAt = 0;
  private previousAt = 0;
  /** Until when no lookup is made after WhatsApp said rate-overlimit (kept in memory only). */
  private pausedUntil = 0;

  constructor(
    private readonly db: Db,
    private readonly opts: { daily: Record<LookupKind, number>; timeZone: string; minGapMs?: number },
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS lookup_counts (
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (day, kind)
    )`);
  }

  limit(kind: LookupKind): number {
    return this.opts.daily[kind];
  }

  /** Lookups of this kind counted today. */
  used(kind: LookupKind): number {
    const row = this.db.prepare('SELECT count FROM lookup_counts WHERE day = ? AND kind = ?').get(localDay(this.now(), this.opts.timeZone), kind) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /** Counts one lookup now, or says why not and when to try again. */
  take(kind: LookupKind): LookupTake {
    const now = this.now();
    const limit = this.limit(kind);
    const day = localDay(now, this.opts.timeZone);
    const used = this.used(kind);
    if (now < this.pausedUntil) return { ok: false, reason: 'paused', retryAt: this.pausedUntil, waitMs: this.pausedUntil - now, limit };
    if (used >= limit) {
      const retryAt = nextLocalMidnight(now, this.opts.timeZone);
      return { ok: false, reason: 'daily', retryAt, waitMs: retryAt - now, limit };
    }
    const gap = this.opts.minGapMs ?? LOOKUP_MIN_GAP_MS;
    if (now - this.lastAt < gap) return { ok: false, reason: 'spacing', retryAt: this.lastAt + gap, waitMs: this.lastAt + gap - now, limit };
    this.db.prepare('DELETE FROM lookup_counts WHERE day <> ?').run(day);
    this.db.prepare('INSERT INTO lookup_counts (day, kind, count) VALUES (?, ?, 1) ON CONFLICT(day, kind) DO UPDATE SET count = count + 1').run(day, kind);
    this.previousAt = this.lastAt;
    this.lastAt = now;
    return { ok: true, used: used + 1, limit, left: limit - used - 1 };
  }

  /**
   * WhatsApp answered rate-overlimit: it is already watching this account, and it gives no time to
   * wait. No lookup until the next local midnight, and for an hour at least.
   */
  pauseUntilTomorrow(): number {
    const now = this.now();
    this.pausedUntil = Math.max(this.pausedUntil, nextLocalMidnight(now, this.opts.timeZone), now + 3600_000);
    return this.pausedUntil;
  }

  /** Undoes the last take(): the lookup never reached WhatsApp (not connected). */
  giveBack(kind: LookupKind): void {
    this.db.prepare('UPDATE lookup_counts SET count = count - 1 WHERE day = ? AND kind = ? AND count > 0').run(localDay(this.now(), this.opts.timeZone), kind);
    this.lastAt = this.previousAt;
  }
}
