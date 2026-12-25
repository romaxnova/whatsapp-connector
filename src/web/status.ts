/**
 * GET /status: whether this server's own link works, for the owner's watchdog (the Google connector
 * checks it every few minutes and emails the owner when it stays broken). Off unless WATCH_TOKEN is set;
 * a bearer token compared in constant time. The answer says only ok and a state name, nothing about the
 * account.
 */
import { Router, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';

export interface ServerStatus {
  ok: boolean;
  /** A short state name, e.g. open, reconnecting, logged_out. */
  state: string;
  /** Since when (Unix ms) the state holds, when known. */
  since?: number;
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function statusRouter(token: string | undefined, status: () => ServerStatus): Router {
  const r = Router();
  if (!token) return r;
  r.get('/status', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const auth = req.headers.authorization ?? '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!given || !tokenMatches(given, token)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const s = status();
    res.json({ ok: s.ok, state: s.state, ...(s.since ? { since: new Date(s.since).toISOString() } : {}) });
  });
  return r;
}
