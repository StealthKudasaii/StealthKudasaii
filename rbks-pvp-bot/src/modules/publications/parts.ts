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

export interface ParsedPatchnote {
  title: string;
  intro: string;
  parts: { title: string; content: string }[];
}

/**
 * Patch note écrit dans un fichier texte :
 *   # Titre            (première ligne)
 *   texte d'intro…
 *   ## Nom de la partie
 *   contenu… (### Sous-titre → ligne en gras)
 */
export function parsePatchnoteText(text: string): ParsedPatchnote {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let title = '';
  const intro: string[] = [];
  const out: { title: string; lines: string[] }[] = [];
  for (const line of lines) {
    const h2 = /^##(?!#)\s*(.+?)\s*$/.exec(line);
    const h1 = /^#(?!#)\s*(.+?)\s*$/.exec(line);
    const h3 = /^###\s*(.+?)\s*$/.exec(line);
    if (h2) out.push({ title: h2[1], lines: [] });
    else if (h1 && !title && !out.length) title = h1[1];
    else if (!title && !out.length && line.trim() && !intro.length) title = line.trim();
    else {
      const l = h3 ? `**${h3[1]}**` : line;
      (out.length ? out[out.length - 1].lines : intro).push(l);
    }
  }
  const clean = (l: string[]) => l.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, intro: clean(intro), parts: out.map((p) => ({ title: p.title, content: clean(p.lines) })) };
}

/** Problèmes bloquants d'un patch note importé (limites de Discord et de l'éditeur). */
export function checkParsedPatchnote(p: ParsedPatchnote): string | null {
  if (!p.title) return 'Le fichier doit commencer par le titre (ligne « # Titre »).';
  if (p.title.length > 150) return 'Titre trop long (150 caractères maximum).';
  if (p.intro.length > 4000) return 'Intro trop longue (4 000 caractères maximum) : découpe-la avec une partie « ## … ».';
  if (!p.parts.length) return 'Aucune partie : chaque partie commence par une ligne « ## Nom de la partie ».';
  if (p.parts.length > MAX_PARTS) return `${p.parts.length} parties : ${MAX_PARTS} maximum.`;
  for (const x of p.parts) {
    if (x.title.length > 200) return `Nom de partie trop long : « ${x.title.slice(0, 60)}… » (200 caractères maximum).`;
    if (x.content.length > PART_CONTENT_MAX) return `La partie « ${x.title} » fait ${x.content.length} caractères (${PART_CONTENT_MAX} maximum) : coupe-la en deux parties « ## ».`;
  }
  return null;
}
