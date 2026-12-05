/**
 * First messages wait for the owner, shortly after a risky read. While Claude read, in the last 30
 * minutes, a message that tried to steer it or asked for a code (RecentRisk, signals.ts), a send to
 * a chat the user's account never wrote to is not made: the tool call is kept here and the owner
 * gets a link to a page behind the admin password, where they tap Send or Refuse. Claude cannot
 * approve, so a message that talks Claude into writing to a stranger (prompt injection) still needs
 * the owner's own tap. The rest of the time, first messages go out like any other.
 *
 * The call's arguments and the summary shown on the page are encrypted at rest with a key derived
 * from TOKEN_ENCRYPTION_KEY; the link's token is stored only as its SHA-256 hash. Chats the owner
 * approved once are remembered (ids in clear, as the message index keeps them), so a second message
 * to them goes out at once.
 */
import { randomBytes } from 'node:crypto';
import { decryptBytes, deriveKey, encryptBytes, randomToken, sha256Hex } from '../crypto.js';
import type { Db } from '../db.js';
import { RecentRisk } from './signals.js';

/**
 * The recent-risk window (RecentRisk, shared by the connectors), which also tells when it ends, for the
 * admin page. One per server process, in memory only: a restart forgets it.
 */
export class RiskWindow extends RecentRisk {
  private endsAtMs = 0;

  constructor(
    private readonly spanMs = 30 * 60_000,
    private readonly clock: () => number = Date.now,
  ) {
    super(spanMs, clock);
  }

  override mark(): void {
    super.mark();
    this.endsAtMs = this.clock() + this.spanMs;
  }

  override clear(): void {
    super.clear();
    this.endsAtMs = 0;
  }

  /** When the current window ends (ms), or undefined when none is active. */
  endsAt(): number | undefined {
    return this.active() ? this.endsAtMs : undefined;
  }
}

export type ApprovalStatus = 'pending' | 'approved' | 'refused' | 'failed';

/** What the approval page shows: exactly what will happen. */
export interface ApprovalSummary {
  /** A message now, files, a voice note, or a message sent later. */
  action: 'message' | 'file' | 'voice' | 'scheduled';
  chatId: string;
  chatName: string;
  /** "+33…" for a person; absent for a group. */
  phone?: string;
  group?: boolean;
  /** The message, caption or words of the voice note. */
  text?: string;
  files?: { name: string; size: string }[];
  /** The message it replies to, shortened. */
  replyTo?: string;
  /** Scheduled messages: when it goes out (ms). */
  sendAt?: number;
  /** Voice notes: the tone or accent asked for. */
  delivery?: string;
}

export interface PendingApproval {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  summary: ApprovalSummary;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
}

/** How long an approval link works. */
export const APPROVAL_TTL_MS = 24 * 3600 * 1000;
/** Most requests waiting at once; the oldest are dropped. */
export const MAX_PENDING_APPROVALS = 50;

interface Row {
  id: string;
  tool: string;
  args_enc: Uint8Array;
  summary_enc: Uint8Array;
  created_at: number;
  expires_at: number;
  status: ApprovalStatus;
}

export class ApprovalStore {
  private readonly keys: Buffer[];

  constructor(
    private readonly db: Db,
    masterKeys: (Buffer | undefined)[],
    private readonly now: () => number = Date.now,
  ) {
    this.keys = masterKeys.filter((k): k is Buffer => Boolean(k)).map((k) => deriveKey(k, 'pending approvals v1'));
    db.exec(`CREATE TABLE IF NOT EXISTS pending_approvals (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      tool TEXT NOT NULL,
      args_enc BLOB NOT NULL,
      summary_enc BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pending_approvals_status ON pending_approvals (status, created_at);
    CREATE TABLE IF NOT EXISTS approved_recipients (
      chat_id TEXT PRIMARY KEY,
      approved_at INTEGER NOT NULL
    );`);
  }

  private open(r: Row): PendingApproval | undefined {
    try {
      return {
        id: r.id,
        tool: r.tool,
        args: JSON.parse(decryptBytes(r.args_enc, this.keys, `${r.id}:args`).toString('utf8')) as Record<string, unknown>,
        summary: JSON.parse(decryptBytes(r.summary_enc, this.keys, `${r.id}:summary`).toString('utf8')) as ApprovalSummary,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        status: r.status,
      };
    } catch {
      // The encryption key changed: the request can no longer be read, so it cannot be approved either.
      return undefined;
    }
  }

  /** Keeps a tool call for the owner to approve. The token goes only into the link given back; only its hash is stored. */
  hold(tool: string, args: Record<string, unknown>, summary: ApprovalSummary): { id: string; token: string; expiresAt: number } {
    this.purge();
    const waiting = (this.db.prepare("SELECT COUNT(*) AS n FROM pending_approvals WHERE status = 'pending'").get() as { n: number }).n;
    if (waiting >= MAX_PENDING_APPROVALS) {
      this.db.prepare("DELETE FROM pending_approvals WHERE id IN (SELECT id FROM pending_approvals WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT ?)").run(waiting - MAX_PENDING_APPROVALS + 1);
    }
    const id = `apr_${randomBytes(9).toString('base64url')}`;
    const token = randomToken(32);
    const at = this.now();
    const key = this.keys[0]!;
    this.db
      .prepare("INSERT INTO pending_approvals (id, token_hash, tool, args_enc, summary_enc, created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')")
      .run(id, sha256Hex(token), tool, encryptBytes(Buffer.from(JSON.stringify(args)), key, `${id}:args`), encryptBytes(Buffer.from(JSON.stringify(summary)), key, `${id}:summary`), at, at + APPROVAL_TTL_MS);
    return { id, token, expiresAt: at + APPROVAL_TTL_MS };
  }

  byToken(token: string): PendingApproval | undefined {
    const r = this.db.prepare('SELECT * FROM pending_approvals WHERE token_hash = ?').get(sha256Hex(token)) as Row | undefined;
    return r ? this.open(r) : undefined;
  }

  get(id: string): PendingApproval | undefined {
    const r = this.db.prepare('SELECT * FROM pending_approvals WHERE id = ?').get(id) as Row | undefined;
    return r ? this.open(r) : undefined;
  }

  /** Requests still waiting, newest first. */
  pending(): PendingApproval[] {
    const rows = this.db.prepare("SELECT * FROM pending_approvals WHERE status = 'pending' AND expires_at > ? ORDER BY created_at DESC").all(this.now()) as unknown as Row[];
    return rows.map((r) => this.open(r)).filter((p): p is PendingApproval => Boolean(p));
  }

  isExpired(p: PendingApproval): boolean {
    return p.expiresAt <= this.now();
  }

  /** Takes a waiting request for sending, once: false when it was already answered or has expired. */
  claim(id: string): boolean {
    return Number(this.db.prepare("UPDATE pending_approvals SET status = 'approved' WHERE id = ? AND status = 'pending' AND expires_at > ?").run(id, this.now()).changes) === 1;
  }

  /** The approved call did not go through. */
  markFailed(id: string): void {
    this.db.prepare("UPDATE pending_approvals SET status = 'failed' WHERE id = ?").run(id);
  }

  /** Refuses a waiting request: false when it was already answered or has expired. */
  refuse(id: string): boolean {
    return Number(this.db.prepare("UPDATE pending_approvals SET status = 'refused' WHERE id = ? AND status = 'pending' AND expires_at > ?").run(id, this.now()).changes) === 1;
  }

  approveRecipient(chatId: string): void {
    this.db.prepare('INSERT INTO approved_recipients (chat_id, approved_at) VALUES (?, ?) ON CONFLICT(chat_id) DO NOTHING').run(chatId, this.now());
  }

  isApprovedRecipient(chatId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM approved_recipients WHERE chat_id = ?').get(chatId));
  }

  /** Chats the owner approved a first message to, most recent first. */
  approvedRecipients(): { chatId: string; approvedAt: number }[] {
    const rows = this.db.prepare('SELECT chat_id, approved_at FROM approved_recipients ORDER BY approved_at DESC').all() as { chat_id: string; approved_at: number }[];
    return rows.map((r) => ({ chatId: r.chat_id, approvedAt: r.approved_at }));
  }

  removeRecipient(chatId: string): boolean {
    return Number(this.db.prepare('DELETE FROM approved_recipients WHERE chat_id = ?').run(chatId).changes) > 0;
  }

  /** Forgets requests past their 24 hours, answered or not (hourly housekeeping, and before each new one). */
  purge(): number {
    return Number(this.db.prepare('DELETE FROM pending_approvals WHERE expires_at <= ?').run(this.now()).changes);
  }

  clear(): void {
    this.db.exec('DELETE FROM pending_approvals');
    this.db.exec('DELETE FROM approved_recipients');
  }
}
