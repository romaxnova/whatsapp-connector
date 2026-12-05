/**
 * Looking a phone number up on WhatsApp through the linked account: whether the number has
 * WhatsApp, and what its owner shows to anyone who has the number (profile picture, about text,
 * business profile), as far as their privacy settings allow. The same queries WhatsApp Web makes
 * when a number is typed in a new chat, before anything is written.
 *
 * Only queries go out: nothing is sent to the number (no message, receipt or presence), no chat or
 * contact is created, and nothing about the number is kept. Baileys itself, when it asks for a
 * profile picture, looks up the number's LID (WhatsApp's other id for an account) and saves the pair
 * in the session's key store; that entry is removed again when it was not there before.
 */
import { jidDecode, jidNormalizedUser, type WASocket } from 'baileys';

/** The part of the connection a lookup uses: queries only, nothing that sends. */
export type LookupSocket = Pick<WASocket, 'onWhatsApp' | 'profilePictureUrl' | 'fetchStatus' | 'getBusinessProfile' | 'authState'>;

/** Largest profile picture downloaded (WhatsApp's are 640×640 JPEGs of 30–150 KB). */
export const MAX_PICTURE_BYTES = 2 * 1024 * 1024;

export type PictureResult =
  | { state: 'shown'; data: Buffer; mimeType: string }
  /** WhatsApp answers the same when there is no picture and, for some settings, when it is hidden. */
  | { state: 'none_or_hidden' }
  | { state: 'hidden' }
  | { state: 'error'; detail: string };

export type AboutResult = { state: 'shown'; text: string; setAt?: number } | { state: 'none' } | { state: 'hidden' } | { state: 'error'; detail: string };

export interface BusinessProfile {
  description?: string;
  category?: string;
  email?: string;
  websites?: string[];
  address?: string;
  /** Zone of the opening hours, when the business set some. */
  hoursTimezone?: string;
}

export interface NumberProfile {
  /** Digits, country code first. */
  phone: string;
  onWhatsApp: boolean;
  jid?: string;
  /** The account's LID, when known. */
  lid?: string;
  picture?: PictureResult;
  about?: AboutResult;
  /** Set for business accounts. */
  business?: BusinessProfile;
  /** Why the business profile could not be read, if it could not. */
  businessError?: string;
  /** Set when the LID Baileys saved during the lookup could not be removed again (logged, not shown). */
  cleanupError?: string;
  /** WhatsApp answered rate-overlimit (429) to one of the queries. */
  rateLimited?: boolean;
}

/** WhatsApp's error code on a refused query (401 not-authorized, 404 item-not-found), if any. */
function errorCode(err: unknown): number | undefined {
  const data = (err as { data?: unknown })?.data;
  if (typeof data === 'number' && Number.isFinite(data)) return data;
  const msg = err instanceof Error ? err.message : String(err);
  if (/not-authorized/i.test(msg)) return 401;
  if (/item-not-found/i.test(msg)) return 404;
  return undefined;
}

/** WhatsApp's answer to an account that queries too much (rate-overlimit, 429). */
export function isRateLimited(err: unknown): boolean {
  return errorCode(err) === 429 || /rate-overlimit/i.test(err instanceof Error ? err.message : String(err));
}

function short(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 160);
}

/**
 * Downloads a profile picture from WhatsApp's servers. The address WhatsApp gives works for a few
 * minutes only, so the picture is fetched now; anything but an https address on WhatsApp's own
 * hosts is refused.
 */
export async function downloadPicture(url: string, fetchImpl: typeof fetch = fetch): Promise<{ data: Buffer; mimeType: string }> {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !/(^|\.)(whatsapp\.net|whatsapp\.com|fbcdn\.net)$/i.test(u.hostname)) throw new Error(`unexpected picture host ${u.hostname}`);
  const res = await fetchImpl(u, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!res.ok) throw new Error(`picture download failed (HTTP ${res.status})`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_PICTURE_BYTES) throw new Error('picture too large');
  // Read in chunks and stopped past the limit (leaving the loop cancels the download): a missing or
  // wrong length header cannot fill memory.
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_PICTURE_BYTES) throw new Error('picture too large');
    chunks.push(Buffer.from(chunk));
  }
  const data = Buffer.concat(chunks);
  if (!data.length) throw new Error('empty picture');
  return { data, mimeType: res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg' };
}

async function picture(sock: LookupSocket, jid: string, fetchImpl: typeof fetch): Promise<PictureResult> {
  let url: string | undefined;
  try {
    url = await sock.profilePictureUrl(jid, 'image', 15_000);
  } catch (err) {
    const code = errorCode(err);
    if (isRateLimited(err)) throw err;
    if (code === 401) return { state: 'hidden' };
    if (code === 404) return { state: 'none_or_hidden' };
    return { state: 'error', detail: short(err) };
  }
  if (!url) return { state: 'none_or_hidden' };
  try {
    return { state: 'shown', ...(await downloadPicture(url, fetchImpl)) };
  } catch (err) {
    return { state: 'error', detail: short(err) };
  }
}

async function about(sock: LookupSocket, jid: string): Promise<AboutResult> {
  try {
    const [entry] = (await sock.fetchStatus(jid)) ?? [];
    const s = (entry as { status?: { status?: string | null; setAt?: Date } } | undefined)?.status;
    // Baileys: '' when WhatsApp answered 401 (hidden by privacy settings), null when there is none.
    if (!s || s.status === null || s.status === undefined) return { state: 'none' };
    if (s.status === '') return { state: 'hidden' };
    const setAt = s.setAt instanceof Date && s.setAt.getTime() > 0 ? Math.floor(s.setAt.getTime() / 1000) : undefined;
    return { state: 'shown', text: s.status, ...(setAt ? { setAt } : {}) };
  } catch (err) {
    if (isRateLimited(err)) throw err;
    return errorCode(err) === 401 ? { state: 'hidden' } : { state: 'error', detail: short(err) };
  }
}

async function business(sock: LookupSocket, jid: string): Promise<{ business?: BusinessProfile; businessError?: string }> {
  try {
    const b = await sock.getBusinessProfile(jid);
    if (!b) return {};
    return {
      business: {
        description: b.description || undefined,
        category: b.category || undefined,
        email: b.email || undefined,
        websites: b.website?.filter(Boolean).length ? b.website.filter(Boolean) : undefined,
        address: b.address || undefined,
        hoursTimezone: b.business_hours?.timezone || undefined,
      },
    };
  } catch (err) {
    if (isRateLimited(err)) throw err;
    // Personal accounts have no business profile: WhatsApp may say so with 404.
    return errorCode(err) === 404 ? {} : { businessError: short(err) };
  }
}

/** The LID Baileys has saved for a phone number user, if any. */
async function savedLid(sock: LookupSocket, pnUser: string): Promise<string | undefined> {
  try {
    return (await sock.authState.keys.get('lid-mapping', [pnUser]))[pnUser] || undefined;
  } catch {
    return undefined;
  }
}

/** Looks up one number (digits, country code first). */
export async function lookupNumber(sock: LookupSocket, phone: string, opts: { fetchImpl?: typeof fetch } = {}): Promise<NumberProfile> {
  const digits = phone.replace(/\D/g, '');
  const [hit] = (await sock.onWhatsApp(digits)) ?? [];
  if (!hit?.exists || !hit.jid) return { phone: digits, onWhatsApp: false };
  const jid = jidNormalizedUser(hit.jid);
  const pnUser = jidDecode(jid)?.user;
  const lidBefore = pnUser ? await savedLid(sock, pnUser) : undefined;
  let lidUser = lidBefore;
  const out: NumberProfile = { phone: digits, onWhatsApp: true, jid };
  try {
    // One after the other, as WhatsApp's own apps do: never a burst of parallel queries. A
    // rate-overlimit stops the lookup there: no further query is made.
    out.picture = await picture(sock, jid, opts.fetchImpl ?? fetch);
    out.about = await about(sock, jid);
    Object.assign(out, await business(sock, jid));
  } catch (err) {
    if (!isRateLimited(err)) throw err;
    out.rateLimited = true;
  } finally {
    if (pnUser && !lidBefore) {
      // Not kept: the pair Baileys saved while asking for the picture is removed again.
      lidUser = await savedLid(sock, pnUser);
      try {
        if (lidUser) await sock.authState.keys.set({ 'lid-mapping': { [pnUser]: null, [`${lidUser}_reverse`]: null } });
      } catch (err) {
        out.cleanupError = short(err);
      }
    }
  }
  if (lidUser) out.lid = `${lidUser}@lid`;
  return out;
}
