import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { statusRouter, type ServerStatus } from './status.js';

const TOKEN = 'w'.repeat(40);

async function start(token: string | undefined, s: ServerStatus) {
  const app = express();
  app.use(statusRouter(token, () => s));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('status: off without a token; bearer token required; ok and state only', async () => {
  const off = await start(undefined, { ok: true, state: 'open' });
  try {
    assert.equal((await fetch(`${off.base}/status`)).status, 404);
  } finally {
    off.close();
  }
  const s = await start(TOKEN, { ok: false, state: 'logged_out', since: Date.parse('2026-12-25T08:00:00Z') });
  try {
    assert.equal((await fetch(`${s.base}/status`)).status, 401);
    assert.equal((await fetch(`${s.base}/status`, { headers: { authorization: `Bearer ${'x'.repeat(40)}` } })).status, 401);
    const res = await fetch(`${s.base}/status`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: false, state: 'logged_out', since: '2026-12-25T08:00:00.000Z' });
  } finally {
    s.close();
  }
});
