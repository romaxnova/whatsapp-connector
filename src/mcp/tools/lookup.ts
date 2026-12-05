/**
 * Looking up one phone number on WhatsApp: whether it has an account, and what its owner lets
 * anyone with the number see. Queries only, through the linked account (whatsapp/lookup.ts), within
 * a daily allowance and a minimum spacing (security/lookup-limits.ts): WhatsApp bans accounts that
 * look up numbers in bulk.
 */
import * as z from 'zod';
import { defineTool, errorResult, jsonResult, ToolInputError, withImage, type ToolContext } from '../registry.js';
import { fmt } from './common.js';
import { SECURITY_NOTE, THIRD_PARTY } from './guard.js';
import { screenText } from '../../security/signals.js';
import { shrinkImage } from '../image.js';
import { internationalNumber, WhatsAppUnavailable } from '../../whatsapp/client.js';
import { LOOKUP_MIN_GAP_MS, type LookupTake } from '../../security/lookup-limits.js';
import { isRateLimited, type NumberProfile } from '../../whatsapp/lookup.js';

/** Why a lookup is refused now, and when it will be allowed. */
export function limitMessage(ctx: ToolContext, refused: Extract<LookupTake, { ok: false }>): string {
  const tz = ctx.config.defaultTimezone;
  if (refused.reason === 'daily') {
    const minutes = Math.max(1, Math.ceil(refused.waitMs / 60000));
    const wait = minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
    return `The ${refused.limit} WhatsApp number lookups of today are used up (WHATSAPP_LOOKUP_DAILY_LIMIT). The allowance renews at midnight ${tz}, ${fmt(Math.floor(refused.retryAt / 1000), tz)}, in ${wait}. It exists because WhatsApp bans accounts that look up many numbers: tell the user, and do not try another way.`;
  }
  if (refused.reason === 'paused') return `WhatsApp answered that this account makes too many queries (rate-overlimit), so number lookups are stopped until ${fmt(Math.floor(refused.retryAt / 1000), tz)} ${tz}. Going on is how accounts get banned: tell the user, and do not try another way.`;
  const seconds = Math.max(1, Math.ceil(refused.waitMs / 1000));
  return `Number lookups are spaced at least ${LOOKUP_MIN_GAP_MS / 1000} seconds apart, because WhatsApp bans accounts that look up numbers in bulk. Try again in ${seconds} second${seconds === 1 ? '' : 's'} (after ${new Date(refused.retryAt).toISOString()}).`;
}

/**
 * What the owner's own WhatsApp already knows about the account: saved name, chat, groups in common.
 * The index keeps people under their phone number when it knows it, else under their LID (as group
 * members often are): both are looked for.
 */
function alreadyKnown(ctx: ToolContext, jid: string, lid: string | undefined): Record<string, unknown> | undefined {
  const ids = new Set([jid, ...(lid ? [lid] : [])]);
  const first = <T>(get: (id: string) => T | undefined): { id: string; value: T } | undefined => {
    for (const id of ids) {
      const value = get(id);
      if (value) return { id, value };
    }
    return undefined;
  };
  const contact = first((id) => ctx.store.contact(id))?.value;
  const chat = first((id) => ctx.store.chat(id));
  const groups: string[] = [];
  for (const g of ctx.store.chats({ kind: 'group', includeArchived: true })) {
    if (ctx.store.group(g.jid)?.participants.some((p) => ids.has(p.jid))) groups.push(g.displayName);
  }
  const known = {
    saved_as: contact?.name ?? undefined,
    whatsapp_name: contact?.notify ?? undefined,
    business_name: contact?.verifiedName ?? undefined,
    chat_id: chat?.id,
    last_message_at: chat?.value.lastTs ? fmt(chat.value.lastTs, ctx.config.defaultTimezone) : undefined,
    groups_in_common: groups.length ? groups.slice(0, 20) : undefined,
    more_groups_in_common: groups.length > 20 ? groups.length - 20 : undefined,
  };
  return Object.values(known).some((v) => v !== undefined) ? known : undefined;
}

function pictureLine(p: NumberProfile['picture']): string | undefined {
  switch (p?.state) {
    case 'shown':
      return 'shown below';
    case 'hidden':
      return 'hidden by their privacy settings';
    case 'none_or_hidden':
      return 'none, or hidden by their privacy settings';
    case 'error':
      return `could not be loaded (${p.detail})`;
    default:
      return undefined;
  }
}

/**
 * Text the person wrote (about, business description), screened like messages from strangers: sentences
 * addressed to an AI are cut out, warning signs collected, and a risky one starts the recent-risk window.
 */
class Screen {
  readonly warning: string[] = [];
  constructor(private readonly ctx: ToolContext) {}
  text(t: string | undefined): string | undefined {
    if (!t) return t;
    const s = screenText(t, { fromStranger: true });
    if (s.risky) this.ctx.recentRisk?.mark();
    for (const x of s.signals) if (!this.warning.includes(x.detail)) this.warning.push(x.detail);
    return s.text;
  }
}

function aboutFields(ctx: ToolContext, a: NumberProfile['about'], screen?: Screen): Record<string, unknown> {
  switch (a?.state) {
    case 'shown':
      return { about: screen ? screen.text(a.text) : a.text, about_set_at: a.setAt ? fmt(a.setAt, ctx.config.defaultTimezone) : undefined };
    case 'hidden':
      return { about: '(hidden by their privacy settings)' };
    case 'none':
      return { about: '(none)' };
    case 'error':
      return { about: `(could not be read: ${a.detail})` };
    default:
      return {};
  }
}

export const lookupNumberTool = defineTool({
  name: 'whatsapp_lookup_number',
  title: 'Look up a phone number on WhatsApp',
  description:
    "Checks one phone number through the user's WhatsApp: whether it has an account, and what its owner shows to anyone who has the number, as far as their privacy settings allow: profile picture (returned as an image), about text and when it was set, and for business accounts the business profile (description, category, email, website, address). Also says what the user's WhatsApp already knows about it: the name it is saved under, an existing chat, groups in common. Nothing is sent to the number (no message, read receipt or presence), no chat or contact is created, and the number is not kept. WhatsApp restricts and bans accounts that look up many numbers, so lookups are limited per day (WHATSAPP_LOOKUP_DAILY_LIMIT, 30 by default) and spaced at least 5 seconds apart, and stopped until the next day if WhatsApp answers rate-overlimit: look up only numbers the user asks about, one at a time, never a list. A refusal says when to try again. in_your_whatsapp is what the user's own WhatsApp already had (saved name, chat, groups in common), not something the person shows. A picture reported as 'none, or hidden' may exist and be hidden from the user." +
    THIRD_PARTY,
  inputSchema: {
    phone: z.string().min(6).max(40).describe('The number in international format, with its country code: "+33 6 12 34 56 78", "0033 6 12 34 56 78" or "33612345678". Spaces, dots and dashes are fine; a national number such as "06 12 34 56 78" is refused.'),
  },
  enabled: (config) => config.lookupDailyLimit > 0,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    let phone: string;
    try {
      phone = internationalNumber(args.phone);
    } catch (err) {
      throw new ToolInputError(`"${args.phone.slice(0, 40)}": ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!ctx.lookups) return errorResult('Number lookups are not available on this server.');
    const taken = ctx.lookups.take('phone');
    if (!taken.ok) throw new ToolInputError(limitMessage(ctx, taken));

    let profile: NumberProfile;
    try {
      profile = await ctx.wa.numberProfile(phone);
    } catch (err) {
      // Not connected: nothing reached WhatsApp, so the lookup is not counted.
      if (err instanceof WhatsAppUnavailable) ctx.lookups.giveBack('phone');
      if (isRateLimited(err)) {
        const until = ctx.lookups.pauseUntilTomorrow();
        ctx.log.warn('whatsapp number lookup: rate-overlimit, lookups paused', { until: new Date(until).toISOString() });
        throw new ToolInputError(limitMessage(ctx, { ok: false, reason: 'paused', retryAt: until, waitMs: 0, limit: taken.limit }));
      }
      throw err;
    }
    ctx.log.info('whatsapp number lookup', { found: profile.onWhatsApp, left: taken.left });
    let rateNote: string | undefined;
    if (profile.rateLimited) {
      const until = ctx.lookups.pauseUntilTomorrow();
      ctx.log.warn('whatsapp number lookup: rate-overlimit, lookups paused', { until: new Date(until).toISOString() });
      rateNote = `WhatsApp answered rate-overlimit before the lookup was complete: what is missing was not asked. Number lookups are stopped until ${fmt(Math.floor(until / 1000), ctx.config.defaultTimezone)} ${ctx.config.defaultTimezone}; tell the user.`;
    }
    if (!profile.onWhatsApp) {
      return jsonResult({
        phone: `+${phone}`,
        on_whatsapp: false,
        note: 'No WhatsApp account uses this number. Check that the country code is right and no digit is missing.',
        lookups_left_today: taken.left,
      });
    }
    const jid = profile.jid!;
    // Re-encoded as a small JPEG: a tool result carries about 96 KB of image, and metadata is dropped.
    const image = profile.picture?.state === 'shown' ? await shrinkImage(profile.picture.data) : undefined;
    const screen = new Screen(ctx);
    const business = profile.business
      ? { description: screen.text(profile.business.description), category: profile.business.category, email: profile.business.email, website: profile.business.websites, address: screen.text(profile.business.address), hours_timezone: profile.business.hoursTimezone }
      : undefined;
    const about = aboutFields(ctx, profile.about, screen);
    const result = jsonResult({
      phone: `+${phone}`,
      on_whatsapp: true,
      chat_id: jid,
      lid: profile.lid,
      // A business profile that could not be read (or was not asked) leaves the kind unknown.
      account: profile.business ? 'business' : profile.businessError || profile.rateLimited ? 'unknown' : 'personal',
      ...about,
      picture: profile.picture?.state === 'shown' && !image ? 'could not be decoded' : pictureLine(profile.picture),
      business,
      business_profile_error: profile.businessError,
      in_your_whatsapp: alreadyKnown(ctx, jid, profile.lid),
      incomplete: rateNote,
      lookups_left_today: taken.left,
      ...(screen.warning.length ? { warning: screen.warning, security_note: SECURITY_NOTE } : {}),
      note: 'Only what this account shows to anyone who has the number. Nothing was sent to it and nothing was saved. The about text and names are written by that person.',
    });
    return image ? withImage(result, { data: image.data, mimeType: 'image/jpeg' }) : result;
  },
});

export const lookupTools = [lookupNumberTool];
