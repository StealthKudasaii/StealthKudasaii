import crypto from 'node:crypto';
import { db } from '../../db';

export interface Campaign {
  id: number;
  name: string;
  title: string;
  message: string;
  role_id: string;
  with_keys: number;
  status: 'draft' | 'sending' | 'done';
  created_by: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** Lot ciblant les participants d'une session de test (role_id est alors vide). */
  session_id: number | null;
  session_target: string | null;
}

export interface Recipient {
  campaign_id: number;
  user_id: string;
  user_tag: string | null;
  access_key: string | null;
  status: 'pending' | 'sent' | 'failed';
  error: string | null;
  sent_at: number | null;
  created_at: number;
}

export interface CampaignCounts {
  total: number;
  pending: number;
  sent: number;
  failed: number;
}

/** Alphabet sans caractères ambigus (pas de 0/O, 1/I/L) : facile à recopier dans le jeu. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Clé d'accès au format RBKS-XXXX-XXXX-XXXX (≈ 59 bits d'aléatoire cryptographique). */
export function generateKey(): string {
  const groups: string[] = [];
  for (let g = 0; g < 3; g++) {
    let s = '';
    for (let i = 0; i < 4; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
    groups.push(s);
  }
  return `RBKS-${groups.join('-')}`;
}

/** Nouvelle clé jamais utilisée (ni dans un lot, ni pour une session). */
export function newUniqueKey(): string {
  for (let i = 0; i < 10; i++) {
    const k = generateKey();
    if (!db().prepare('SELECT 1 FROM dm_recipients WHERE access_key = ?').get(k) && !db().prepare('SELECT 1 FROM session_keys WHERE access_key = ?').get(k)) return k;
  }
  throw new Error('Génération de clé impossible');
}

export interface SessionKey {
  session_id: number;
  user_id: string;
  access_key: string;
  created_at: number;
}

/** Clés de session : une par personne et par session, créée la première fois qu'on en a besoin, puis toujours la même. */
export const sessionKeys = {
  get(sessionId: number, userId: string): SessionKey | undefined {
    return db().prepare('SELECT * FROM session_keys WHERE session_id = ? AND user_id = ?').get(sessionId, userId) as SessionKey | undefined;
  },
  getOrCreate(sessionId: number, userId: string): string {
    const existing = sessionKeys.get(sessionId, userId);
    if (existing) return existing.access_key;
    const key = newUniqueKey();
    db().prepare('INSERT INTO session_keys (session_id, user_id, access_key, created_at) VALUES (?, ?, ?, ?)').run(sessionId, userId, key, Date.now());
    return key;
  },
  forSession(sessionId: number): SessionKey[] {
    return db().prepare('SELECT * FROM session_keys WHERE session_id = ? ORDER BY created_at, user_id').all(sessionId) as SessionKey[];
  },
  forUser(userId: string): SessionKey[] {
    return db().prepare('SELECT * FROM session_keys WHERE user_id = ? ORDER BY created_at DESC').all(userId) as SessionKey[];
  },
};

export const KEY_RE = /^RBKS-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

export const campaigns = {
  list(): Campaign[] {
    return db().prepare('SELECT * FROM dm_campaigns ORDER BY id DESC').all() as Campaign[];
  },
  get(id: number): Campaign | undefined {
    return db().prepare('SELECT * FROM dm_campaigns WHERE id = ?').get(id) as Campaign | undefined;
  },
  byName(name: string): Campaign | undefined {
    return db().prepare('SELECT * FROM dm_campaigns WHERE name = ?').get(name) as Campaign | undefined;
  },
  search(q: string): Campaign[] {
    return db().prepare('SELECT * FROM dm_campaigns WHERE name LIKE ? ORDER BY id DESC LIMIT 25').all(`%${q}%`) as Campaign[];
  },
  create(c: { name: string; roleId: string | null; withKeys: boolean; createdBy: string; sessionId?: number | null; sessionTarget?: string | null }): number {
    return Number(
      db()
        .prepare('INSERT INTO dm_campaigns (name, role_id, with_keys, created_by, created_at, session_id, session_target) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(c.name, c.roleId ?? '', c.withKeys ? 1 : 0, c.createdBy, Date.now(), c.sessionId ?? null, c.sessionTarget ?? null).lastInsertRowid,
    );
  },
  /** Nom libre : « base », sinon « base (2) », « base (3) »… */
  uniqueName(base: string): string {
    const clean = base.trim().slice(0, 40) || 'Envoi';
    if (!campaigns.byName(clean)) return clean;
    for (let n = 2; n < 1000; n++) {
      const name = `${clean.slice(0, 34)} (${n})`;
      if (!campaigns.byName(name)) return name;
    }
    return `${clean.slice(0, 30)} ${Date.now()}`;
  },
  setMessage(id: number, title: string, message: string): void {
    db().prepare('UPDATE dm_campaigns SET title = ?, message = ? WHERE id = ?').run(title, message, id);
  },
  setStatus(id: number, status: Campaign['status']): void {
    const t = Date.now();
    if (status === 'sending') db().prepare('UPDATE dm_campaigns SET status = ?, started_at = COALESCE(started_at, ?), finished_at = NULL WHERE id = ?').run(status, t, id);
    else if (status === 'done') db().prepare('UPDATE dm_campaigns SET status = ?, finished_at = ? WHERE id = ?').run(status, t, id);
    else db().prepare('UPDATE dm_campaigns SET status = ? WHERE id = ?').run(status, id);
  },
  remove(id: number): void {
    db().prepare('DELETE FROM dm_campaigns WHERE id = ?').run(id);
  },
  counts(id: number): CampaignCounts {
    const rows = db().prepare('SELECT status, COUNT(*) n FROM dm_recipients WHERE campaign_id = ? GROUP BY status').all(id) as { status: Recipient['status']; n: number }[];
    const c: CampaignCounts = { total: 0, pending: 0, sent: 0, failed: 0 };
    for (const r of rows) {
      c[r.status] = r.n;
      c.total += r.n;
    }
    return c;
  },
};

export const recipients = {
  list(campaignId: number): Recipient[] {
    return db().prepare('SELECT * FROM dm_recipients WHERE campaign_id = ? ORDER BY created_at, user_id').all(campaignId) as Recipient[];
  },
  pending(campaignId: number): Recipient[] {
    return db().prepare("SELECT * FROM dm_recipients WHERE campaign_id = ? AND status = 'pending' ORDER BY created_at, user_id").all(campaignId) as Recipient[];
  },
  /**
   * Ajoute les membres absents du lot (avec une clé unique si le lot en distribue).
   * Les membres déjà présents gardent leur clé : relancer ne change jamais une clé déjà donnée.
   */
  addMissing(campaign: Campaign, members: { id: string; tag: string }[]): number {
    const existing = new Set(recipients.list(campaign.id).map((r) => r.user_id));
    const insert = db().prepare('INSERT INTO dm_recipients (campaign_id, user_id, user_tag, access_key, created_at) VALUES (?, ?, ?, ?, ?)');
    let added = 0;
    db().transaction(() => {
      for (const m of members) {
        if (existing.has(m.id)) continue;
        // Lot de session : la clé de la personne pour cette session (identique dans tous les lots de la session).
        const key = !campaign.with_keys ? null : campaign.session_id ? sessionKeys.getOrCreate(campaign.session_id, m.id) : newUniqueKey();
        insert.run(campaign.id, m.id, m.tag, key, Date.now());
        added++;
      }
    })();
    return added;
  },
  markSent(campaignId: number, userId: string): void {
    db().prepare("UPDATE dm_recipients SET status = 'sent', error = NULL, sent_at = ? WHERE campaign_id = ? AND user_id = ?").run(Date.now(), campaignId, userId);
  },
  markFailed(campaignId: number, userId: string, error: string): void {
    db().prepare("UPDATE dm_recipients SET status = 'failed', error = ? WHERE campaign_id = ? AND user_id = ?").run(error, campaignId, userId);
  },
  retryFailed(campaignId: number): number {
    return db().prepare("UPDATE dm_recipients SET status = 'pending', error = NULL WHERE campaign_id = ? AND status = 'failed'").run(campaignId).changes;
  },
  /**
   * Clés réellement reçues par un membre (MP envoyé), une par session de test (ou par lot hors session),
   * la plus récente d'abord.
   */
  sentKeysForUser(userId: string): { access_key: string; session_id: number | null; campaign_name: string; campaign_title: string; sent_at: number }[] {
    return db()
      .prepare(
        `SELECT r.access_key, c.session_id, c.name campaign_name, c.title campaign_title, MAX(r.sent_at) sent_at
         FROM dm_recipients r JOIN dm_campaigns c ON c.id = r.campaign_id
         WHERE r.user_id = ? AND r.status = 'sent' AND r.access_key IS NOT NULL
         GROUP BY COALESCE('s' || c.session_id, 'c' || c.id) ORDER BY sent_at DESC`,
      )
      .all(userId) as { access_key: string; session_id: number | null; campaign_name: string; campaign_title: string; sent_at: number }[];
  },
  /** Destinataires avec clé de tous les lots d'une session (une ligne par personne, « reçu » si au moins un MP est parti). */
  sessionKeyRows(sessionId: number): Recipient[] {
    return db()
      .prepare(
        `SELECT r.campaign_id, r.user_id, MAX(r.user_tag) user_tag, r.access_key,
                CASE WHEN SUM(r.status = 'sent') > 0 THEN 'sent' WHEN SUM(r.status = 'pending') > 0 THEN 'pending' ELSE 'failed' END status,
                MAX(r.error) error, MAX(r.sent_at) sent_at, MIN(r.created_at) created_at
         FROM dm_recipients r JOIN dm_campaigns c ON c.id = r.campaign_id
         WHERE c.session_id = ? AND r.access_key IS NOT NULL GROUP BY r.user_id ORDER BY MIN(r.created_at), r.user_id`,
      )
      .all(sessionId) as Recipient[];
  },
  /** Clés des lots hors session (les clés de session sont dans sessionKeys). */
  keysForUser(userId: string): (Recipient & { campaign_name: string; campaign_title: string })[] {
    return db()
      .prepare(
        'SELECT r.*, c.name campaign_name, c.title campaign_title FROM dm_recipients r JOIN dm_campaigns c ON c.id = r.campaign_id WHERE r.user_id = ? AND r.access_key IS NOT NULL AND c.session_id IS NULL ORDER BY r.created_at DESC',
      )
      .all(userId) as (Recipient & { campaign_name: string; campaign_title: string })[];
  },
  /** Pseudo Roblox donné dans la dernière candidature acceptée du membre (si elle existe). */
  robloxOf(userId: string): string | null {
    const row = db()
      .prepare("SELECT roblox_username FROM applications WHERE user_id = ? AND status = 'accepted' AND roblox_username IS NOT NULL ORDER BY decided_at DESC LIMIT 1")
      .get(userId) as { roblox_username: string } | undefined;
    return row?.roblox_username ?? null;
  },
};
