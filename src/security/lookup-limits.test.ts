import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../db.js';
import { localDay, LookupLimits, nextLocalMidnight } from './lookup-limits.js';

function limits(daily = 3, start = Date.UTC(2026, 11, 5, 10, 0)) {
  const db = openDatabase(':memory:');
  const clock = { now: start };
  return { db, clock, l: new LookupLimits(db, { daily: { phone: daily }, timeZone: 'Europe/Paris' }, () => clock.now) };
}

test('lookups: a daily allowance, at least 5 seconds apart', () => {
  const { l, clock } = limits(3);
  assert.deepEqual(l.take('phone'), { ok: true, used: 1, limit: 3, left: 2 });
  const tooSoon = l.take('phone');
  assert.equal(tooSoon.ok, false);
  assert.deepEqual(tooSoon, { ok: false, reason: 'spacing', retryAt: clock.now + 5000, waitMs: 5000, limit: 3 });
  clock.now += 4999;
  assert.equal(l.take('phone').ok, false);
  clock.now += 1;
  assert.equal(l.take('phone').ok, true);
  clock.now += 5000;
  assert.deepEqual(l.take('phone'), { ok: true, used: 3, limit: 3, left: 0 });
  clock.now += 3600e3;
  const spent = l.take('phone');
  // 2026-12-05 11:00 Paris: the allowance comes back at midnight, 23:00 UTC.
  assert.deepEqual(spent, { ok: false, reason: 'daily', retryAt: Date.UTC(2026, 11, 5, 23, 0), waitMs: Date.UTC(2026, 11, 5, 23, 0) - clock.now, limit: 3 });
  clock.now = Date.UTC(2026, 11, 5, 23, 0);
  assert.equal(l.take('phone').ok, true, 'a new day in Paris, though still the same day in UTC');
  assert.equal(l.used('phone'), 1);
});

test('lookups: only counts are kept, past days are dropped, and a lookup that never went out is given back', () => {
  const { db, l, clock } = limits(5);
  l.take('phone');
  clock.now += 86400e3;
  l.take('phone');
  assert.deepEqual(db.prepare('SELECT * FROM lookup_counts').all().map((r) => ({ ...r })), [{ day: '2026-12-06', kind: 'phone', count: 1 }]);
  l.giveBack('phone');
  assert.equal(l.used('phone'), 0);
  assert.equal(l.take('phone').ok, true, 'the spacing restarts from the lookup before the one given back');
});

test('lookups: local days and midnights, across daylight saving changes', () => {
  assert.equal(localDay(Date.UTC(2026, 11, 5, 23, 30), 'Europe/Paris'), '2026-12-06');
  assert.equal(localDay(Date.UTC(2026, 11, 5, 23, 30), 'UTC'), '2026-12-05');
  // Paris goes to summer time on 2026-03-29: that day lasts 23 hours.
  assert.equal(nextLocalMidnight(Date.UTC(2026, 2, 28, 12, 0), 'Europe/Paris'), Date.UTC(2026, 2, 28, 23, 0));
  assert.equal(nextLocalMidnight(Date.UTC(2026, 2, 29, 12, 0), 'Europe/Paris'), Date.UTC(2026, 2, 29, 22, 0));
  assert.equal(nextLocalMidnight(Date.UTC(2026, 11, 31, 12, 0), 'America/New_York'), Date.UTC(2027, 0, 1, 5, 0));
});

test('lookups: after a rate-overlimit, none until the next local midnight, and for an hour at least', () => {
  const { l, clock } = limits(30);
  // 11:00 in Paris: stopped until midnight, 23:00 UTC.
  assert.equal(l.pauseUntilTomorrow(), Date.UTC(2026, 11, 5, 23, 0));
  assert.deepEqual(l.take('phone'), { ok: false, reason: 'paused', retryAt: Date.UTC(2026, 11, 5, 23, 0), waitMs: 13 * 3600e3, limit: 30 });
  assert.equal(l.used('phone'), 0);
  // 23:50 in Paris: midnight is too close, an hour is waited.
  const late = limits(30, Date.UTC(2026, 11, 5, 22, 50));
  assert.equal(late.l.pauseUntilTomorrow(), Date.UTC(2026, 11, 5, 23, 50));
  late.clock.now = Date.UTC(2026, 11, 5, 23, 50);
  assert.equal(late.l.take('phone').ok, true);
});
