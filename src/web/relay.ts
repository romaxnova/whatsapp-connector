/**
 * Relay for the owner's other servers: G-Spot Assistant's forwarding rules ("bills from this sender go to
 * this WhatsApp chat") hand their text and files here. Narrow by construction:
 * - a long random bearer token (RELAY_TOKEN), compared in constant time; off when not set;
 * - only to chats this account already wrote in (or the user's own chat): never a first message;
 * - a few files of limited size per call, a few calls a minute, a daily cap.
 *
 * POST /relay/send  { chat, text?, files?: [{ filename, mimetype, data (base64) }] }  →  { sent, message_ids }
 */
import { timingSafeEqual } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { ToolContext } from '../mcp/registry.js';
import { knownChat } from '../mcp/tools/guard.js';

export const MAX_RELAY_FILES = 5;
export const MAX_RELAY_BYTES = 20 * 1024 * 1024;
export const RELAY_DAILY_CAP = 100;

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max) : '');

export function relayRouter(ctx: ToolContext, token: string | undefined, now: () => number = Date.now): Router {
  const r = Router();
  if (!token) return r;
  const limiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
  let day = '';
  let sentToday = 0;
  r.post('/relay/send', limiter, express.json({ limit: '30mb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const auth = req.headers.authorization ?? '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!given || !tokenMatches(given, token)) {
      ctx.log.warn('relay refused: bad token');
      return res.status(401).json({ error: 'unauthorized' });
    }
    const body = (req.body ?? {}) as { chat?: unknown; text?: unknown; files?: unknown };
    const chatIn = clean(body.chat, 80);
    const text = clean(body.text, 4000);
    const filesIn = Array.isArray(body.files) ? body.files : [];
    if (!chatIn) return res.status(400).json({ error: 'Say which chat (a phone number with country code, or a chat id).' });
    if (!text && !filesIn.length) return res.status(400).json({ error: 'Nothing to send.' });
    if (filesIn.length > MAX_RELAY_FILES) return res.status(400).json({ error: `At most ${MAX_RELAY_FILES} files per call.` });
    const files = [];
    let total = 0;
    for (const f of filesIn as Array<Record<string, unknown>>) {
      const data = typeof f['data'] === 'string' ? Buffer.from(f['data'], 'base64') : Buffer.alloc(0);
      if (!data.length) return res.status(400).json({ error: 'A file is empty.' });
      total += data.length;
      files.push({ data, filename: clean(f['filename'], 120) || 'file', mimetype: clean(f['mimetype'], 100) || 'application/octet-stream' });
    }
    if (total > MAX_RELAY_BYTES) return res.status(413).json({ error: 'The files are too big (20 MB at most).' });

    const digits = chatIn.replace(/[\s().+-]/g, '');
    const jid = /^\d{6,15}$/.test(digits) ? `${digits}@s.whatsapp.net` : chatIn;
    const chat = ctx.store.canonical(jid);
    // Never a first message: the account must have written in this chat before.
    if (!knownChat(ctx, chat)) {
      ctx.log.warn('relay refused: chat never written to');
      return res.status(403).json({ error: 'This account never wrote in that chat: the relay only sends to chats the user already writes in. Send them a first message from the phone.' });
    }
    if (ctx.wa.status().state !== 'open') return res.status(503).json({ error: 'WhatsApp is not connected right now; try again later.' });
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      sentToday = 0;
    }
    if (sentToday >= RELAY_DAILY_CAP) return res.status(429).json({ error: `The relay sent ${RELAY_DAILY_CAP} messages today: it stops until tomorrow.` });
    sentToday++;
    try {
      const ids: string[] = [];
      if (!files.length) ids.push(await ctx.wa.sendText(chat, text));
      for (const [i, f] of files.entries()) {
        ids.push(await ctx.wa.sendFile(chat, { ...f, asDocument: !/^image\/(jpeg|png|webp)$/i.test(f.mimetype), ...(i === 0 && text ? { caption: text } : {}) }));
      }
      ctx.log.info('relay sent', { files: files.length, text: Boolean(text) });
      res.json({ sent: true, message_ids: ids });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.warn('relay send failed', { error: message.slice(0, 200) });
      res.status(502).json({ error: message.slice(0, 300) });
    }
  });
  return r;
}
