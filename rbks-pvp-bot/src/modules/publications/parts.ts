import type { EmbedBuilder } from 'discord.js';
import { db } from '../../db';
import { brandEmbed, embedLength } from '../../bot/ui/embeds';

/**
 * Parties nommées d'une publication (patch notes longs) : chaque partie devient un embed,
 * coupé en « (suite) » si elle dépasse la limite d'un embed. Les embeds sont ensuite répartis
 * sur autant de messages que nécessaire (10 embeds et 6 000 caractères maximum par message).
 */

export interface PublicationPart {
  id: number;
  publication_id: number;
  position: number;
  title: string;
  content: string;
  image_url: string | null;
}

export const MAX_PARTS = 25;
export const PART_CONTENT_MAX = 4000;

export const parts = {
  list: (publicationId: number) => db().prepare('SELECT * FROM publication_parts WHERE publication_id = ? ORDER BY position, id').all(publicationId) as PublicationPart[],
  get: (id: number) => db().prepare('SELECT * FROM publication_parts WHERE id = ?').get(id) as PublicationPart | undefined,
  add(publicationId: number, p: { title: string; content: string; image_url?: string | null }): number {
    const pos = (db().prepare('SELECT COALESCE(MAX(position), 0) + 1 n FROM publication_parts WHERE publication_id = ?').get(publicationId) as { n: number }).n;
    return Number(
      db().prepare('INSERT INTO publication_parts (publication_id, position, title, content, image_url) VALUES (?, ?, ?, ?, ?)').run(publicationId, pos, p.title, p.content, p.image_url ?? null).lastInsertRowid,
    );
  },
  update(id: number, p: { title: string; content: string; image_url?: string | null }): void {
    db().prepare('UPDATE publication_parts SET title = ?, content = ?, image_url = ? WHERE id = ?').run(p.title, p.content, p.image_url ?? null, id);
  },
  remove(id: number): void {
    db().prepare('DELETE FROM publication_parts WHERE id = ?').run(id);
  },
  /** Déplace une partie d'un cran (-1 = vers le haut). */
  move(id: number, dir: -1 | 1): void {
    const part = parts.get(id);
    if (!part) return;
    const list = parts.list(part.publication_id);
    const idx = list.findIndex((x) => x.id === id);
    const other = list[idx + dir];
    if (!other) return;
    db().transaction(() => {
      list.forEach((x, n) => db().prepare('UPDATE publication_parts SET position = ? WHERE id = ?').run(n + 1, x.id));
      db().prepare('UPDATE publication_parts SET position = ? WHERE id = ?').run(idx + 1 + dir, id);
      db().prepare('UPDATE publication_parts SET position = ? WHERE id = ?').run(idx + 1, other.id);
    })();
  },
  /** Remplace toutes les parties (panel web). */
  replaceAll(publicationId: number, list: { title: string; content: string; image_url?: string | null }[]): void {
    db().transaction(() => {
      db().prepare('DELETE FROM publication_parts WHERE publication_id = ?').run(publicationId);
      for (const p of list) parts.add(publicationId, p);
    })();
  },
};

/** Coupe un texte en morceaux ≤ max, de préférence entre deux lignes. */
export function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** Embeds des parties (sans pied de page : il est placé sur le dernier embed de la publication). */
export function partEmbeds(list: PublicationPart[], color?: number): EmbedBuilder[] {
  const out: EmbedBuilder[] = [];
  for (const p of list) {
    // 4 096 caractères max par embed ; on garde de la marge pour les emojis :nom: remplacés.
    const chunks = splitText(p.content, 3800);
    if (!chunks.length) chunks.push('');
    chunks.forEach((c, n) => {
      const e = brandEmbed({ title: n ? `${p.title} (suite)` : p.title, description: c || undefined, timestamp: false, color });
      e.setFooter(null);
      if (p.image_url && n === chunks.length - 1) e.setImage(p.image_url);
      out.push(e);
    });
  }
  return out;
}

/** Répartit des embeds en messages : 10 embeds et 6 000 caractères maximum par message. */
export function packMessages(embeds: EmbedBuilder[]): EmbedBuilder[][] {
  const out: EmbedBuilder[][] = [];
  let cur: EmbedBuilder[] = [];
  let len = 0;
  for (const e of embeds) {
    const l = embedLength(e);
    if (cur.length && (cur.length >= 10 || len + l > 5900)) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(e);
    len += l;
  }
  if (cur.length) out.push(cur);
  return out;
}
