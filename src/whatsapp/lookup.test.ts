import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downloadPicture, isRateLimited, lookupNumber, type LookupSocket } from './lookup.js';
import { makePng } from '../test-fixtures.js';

const JID = '33612345678@s.whatsapp.net';
const PIC_URL = 'https://pps.whatsapp.net/v/t61/123_n.jpg?oh=abc&oe=def';

/** A WhatsApp error answer as Baileys throws it (Boom with WhatsApp's code in data). */
function refused(code: number, text: string): Error {
  return Object.assign(new Error(text), { data: code });
}

/**
 * The query methods of a linked socket, recording each call. Nothing else exists on it: a lookup
 * that tried to send a message, a receipt or a presence would fail here.
 */
function fakeSock(o: { exists?: boolean; picture?: () => Promise<string | undefined>; status?: unknown; business?: unknown; lidSavedByPicture?: string; savedLids?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const keys = new Map<string, string>(Object.entries(o.savedLids ?? {}));
  const sock = {
    onWhatsApp: async (...phones: string[]) => {
      calls.push(`onWhatsApp ${phones.join(',')}`);
      return o.exists === false ? [] : [{ jid: JID, exists: true }];
    },
    profilePictureUrl: async (jid: string, type: string) => {
      calls.push(`profilePictureUrl ${jid} ${type}`);
      // What Baileys does on the way: it resolves the number's LID and saves the pair.
      if (o.lidSavedByPicture) {
        keys.set('33612345678', o.lidSavedByPicture);
        keys.set(`${o.lidSavedByPicture}_reverse`, '33612345678');
      }
      return o.picture ? o.picture() : PIC_URL;
    },
    fetchStatus: async (jid: string) => {
      calls.push(`fetchStatus ${jid}`);
      return o.status === undefined ? [{ id: jid, status: { status: 'Disponible', setAt: new Date(1_764_000_000_000) } }] : (o.status as never);
    },
    getBusinessProfile: async (jid: string) => {
      calls.push(`getBusinessProfile ${jid}`);
      return o.business as never;
    },
    authState: {
      keys: {
        get: async (_type: string, ids: string[]) => Object.fromEntries(ids.filter((id) => keys.has(id)).map((id) => [id, keys.get(id)])),
        set: async (data: Record<string, Record<string, string | null>>) => {
          for (const [id, v] of Object.entries(data['lid-mapping'] ?? {})) {
            if (v === null) keys.delete(id);
            else keys.set(id, v);
          }
        },
      },
    },
  };
  return { sock: sock as unknown as LookupSocket, calls, keys };
}

const png = makePng(8, 8);
const fetchPng = (async (url: string | URL) => {
  assert.equal(String(url), PIC_URL);
  return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
}) as typeof fetch;

test('lookup: a number on WhatsApp gives its picture, about and business profile, with queries only', async () => {
  const { sock, calls } = fakeSock({ business: { description: 'Agence immobilière', category: 'Real Estate', email: 'contact@agence.test', website: ['https://agence.test'], address: '12 rue de la Paix, Paris', business_hours: { timezone: 'Europe/Paris' } } });
  const p = await lookupNumber(sock, '33612345678', { fetchImpl: fetchPng });
  assert.equal(p.onWhatsApp, true);
  assert.equal(p.jid, JID);
  assert.deepEqual(p.picture, { state: 'shown', data: png, mimeType: 'image/png' });
  assert.deepEqual(p.about, { state: 'shown', text: 'Disponible', setAt: 1_764_000_000 });
  assert.deepEqual(p.business, { description: 'Agence immobilière', category: 'Real Estate', email: 'contact@agence.test', websites: ['https://agence.test'], address: '12 rue de la Paix, Paris', hoursTimezone: 'Europe/Paris' });
  assert.deepEqual(calls, ['onWhatsApp 33612345678', `profilePictureUrl ${JID} image`, `fetchStatus ${JID}`, `getBusinessProfile ${JID}`]);
});

test('lookup: a number without WhatsApp stops after the first query', async () => {
  const { sock, calls } = fakeSock({ exists: false });
  assert.deepEqual(await lookupNumber(sock, '+33 6 12 34 56 78'), { phone: '33612345678', onWhatsApp: false });
  assert.deepEqual(calls, ['onWhatsApp 33612345678']);
});

test('lookup: privacy settings are reported as such, never as errors', async () => {
  const hidden = fakeSock({ picture: async () => Promise.reject(refused(401, 'not-authorized')), status: [{ id: JID, status: { status: '', setAt: new Date(0) } }] });
  const p = await lookupNumber(hidden.sock, '33612345678', { fetchImpl: fetchPng });
  assert.deepEqual(p.picture, { state: 'hidden' });
  assert.deepEqual(p.about, { state: 'hidden' });
  assert.equal(p.business, undefined);

  const none = fakeSock({ picture: async () => Promise.reject(refused(404, 'item-not-found')), status: [{ id: JID, status: { status: null, setAt: new Date(0) } }] });
  const q = await lookupNumber(none.sock, '33612345678', { fetchImpl: fetchPng });
  assert.deepEqual(q.picture, { state: 'none_or_hidden' });
  assert.deepEqual(q.about, { state: 'none' });
});

test('lookup: the LID Baileys saves while asking for the picture is removed again; one known before stays', async () => {
  const fresh = fakeSock({ lidSavedByPicture: '987654321' });
  const p = await lookupNumber(fresh.sock, '33612345678', { fetchImpl: fetchPng });
  assert.equal(p.lid, '987654321@lid', 'reported');
  assert.equal(fresh.keys.size, 0, 'not kept');

  const known = fakeSock({ savedLids: { '33612345678': '555', '555_reverse': '33612345678' } });
  const q = await lookupNumber(known.sock, '33612345678', { fetchImpl: fetchPng });
  assert.equal(q.lid, '555@lid');
  assert.equal(known.keys.get('33612345678'), '555', 'a mapping the account already had is left alone');

  // Removed even when a query fails half-way.
  const failing = fakeSock({ lidSavedByPicture: '42' });
  (failing.sock as unknown as { fetchStatus: () => Promise<never> }).fetchStatus = async () => {
    throw new Error('Connection Closed');
  };
  const r = await lookupNumber(failing.sock, '33612345678', { fetchImpl: fetchPng });
  assert.deepEqual(r.about, { state: 'error', detail: 'Connection Closed' });
  assert.equal(failing.keys.size, 0);
});

test('lookup: pictures come only from WhatsApp\'s own hosts, small enough', async () => {
  let fetched = 0;
  const counting = (async () => (fetched++, new Response(png, { status: 200 }))) as typeof fetch;
  await assert.rejects(downloadPicture('https://evil.example/pic.jpg', counting), /unexpected picture host/);
  await assert.rejects(downloadPicture('http://pps.whatsapp.net/pic.jpg', counting), /unexpected picture host/);
  assert.equal(fetched, 0);
  const big = (async () => new Response(Buffer.alloc(3 * 1024 * 1024), { status: 200 })) as typeof fetch;
  await assert.rejects(downloadPicture(PIC_URL, big), /too large/);
  const { sock } = fakeSock({ picture: async () => 'https://evil.example/pic.jpg' });
  const p = await lookupNumber(sock, '33612345678', { fetchImpl: counting });
  assert.equal(p.picture?.state, 'error');
  assert.equal(fetched, 0);
});

test('lookup: a rate-overlimit from WhatsApp stops the lookup at once, and still removes the saved LID', async () => {
  const limited = fakeSock({ lidSavedByPicture: '42' });
  (limited.sock as unknown as { fetchStatus: () => Promise<never> }).fetchStatus = async () => {
    limited.calls.push('fetchStatus');
    throw refused(429, 'rate-overlimit');
  };
  const p = await lookupNumber(limited.sock, '33612345678', { fetchImpl: fetchPng });
  assert.equal(p.rateLimited, true);
  assert.equal(p.about, undefined);
  assert.equal(p.picture?.state, 'shown', 'what was read before is kept');
  assert.ok(!limited.calls.some((c) => c.startsWith('getBusinessProfile')), 'no further query');
  assert.equal(limited.keys.size, 0);

  // On the first query: nothing is known, the error goes up for the tool to stop lookups.
  const first = fakeSock();
  (first.sock as unknown as { onWhatsApp: () => Promise<never> }).onWhatsApp = async () => {
    throw refused(429, 'rate-overlimit');
  };
  await assert.rejects(lookupNumber(first.sock, '33612345678'), (e: unknown) => isRateLimited(e));
  assert.equal(isRateLimited(refused(401, 'not-authorized')), false);
});

test('lookup: a picture download is cut off past the size limit, whatever the headers say', async () => {
  let sent = 0;
  const endless = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          sent += 64 * 1024;
          c.enqueue(new Uint8Array(64 * 1024));
        },
      }),
      { status: 200, headers: { 'content-type': 'image/jpeg' } },
    )) as typeof fetch;
  await assert.rejects(downloadPicture(PIC_URL, endless), /too large/);
  assert.ok(sent < 3 * 1024 * 1024, `stopped early (${sent} bytes)`);
});
