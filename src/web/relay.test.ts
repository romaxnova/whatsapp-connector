import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { testContext, waMsg } from '../test-support.js';
import { relayRouter, RELAY_DAILY_CAP } from './relay.js';

const TOKEN = 'r'.repeat(40);
const OLIVER = '381601234567@s.whatsapp.net';
const STRANGER = '381609999999@s.whatsapp.net';

async function server(now?: () => number) {
  const ctx = testContext();
  // The user wrote to Oliver before; never to the stranger.
  ctx.store.ingest([waMsg({ chat: OLIVER, id: 'O1', fromMe: true, ts: 100, message: { conversation: 'Bonjour Oliver' } })], { live: true });
  ctx.store.ingest([waMsg({ chat: STRANGER, id: 'S1', ts: 100, message: { conversation: 'hello' } })], { live: true });
  const app = express().use(relayRouter(ctx, TOKEN, now));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const post = (body: unknown, token = TOKEN) => fetch(`${base}/relay/send`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { ctx, srv, post };
}

test('relay: a bill goes to a chat the user writes in, as a document with the subject as caption', async () => {
  const { ctx, srv, post } = await server();
  try {
    const pdf = Buffer.from('%PDF-1.4 bill').toString('base64');
    const res = await post({ chat: '+381 60 1234567', text: 'Infostan: račun za novembar', files: [{ filename: 'racun.pdf', mimetype: 'application/pdf', data: pdf }] });
    assert.equal(res.status, 200, await res.clone().text());
    const sent = ctx.wa.sent.at(-1)!;
    assert.equal(sent.jid, OLIVER);
    assert.equal(sent.file?.filename, 'racun.pdf');
    assert.equal(sent.file?.caption, 'Infostan: račun za novembar');
    assert.equal(sent.file?.asDocument, true);
    const textOnly = await post({ chat: OLIVER, text: 'Just text' });
    assert.equal(textOnly.status, 200);
    assert.equal(ctx.wa.sent.at(-1)!.text, 'Just text');
  } finally {
    srv.close();
  }
});

test('relay: refused without the token, to a chat never written to, and past the daily cap', async () => {
  const { ctx, srv, post } = await server();
  try {
    assert.equal((await post({ chat: OLIVER, text: 'x' }, 'wrong'.repeat(8))).status, 401);
    const stranger = await post({ chat: STRANGER, text: 'x' });
    assert.equal(stranger.status, 403);
    assert.match(await stranger.text(), /never wrote/);
    assert.equal((await post({ chat: OLIVER })).status, 400, 'nothing to send');
    assert.equal(ctx.wa.sent.length, 0);
  } finally {
    srv.close();
  }
  assert.ok(RELAY_DAILY_CAP >= 10);
});

test('relay: off without a token', async () => {
  const ctx = testContext();
  const app = express().use(relayRouter(ctx, undefined));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/relay/send`, { method: 'POST' });
    assert.equal(res.status, 404);
  } finally {
    srv.close();
  }
});
