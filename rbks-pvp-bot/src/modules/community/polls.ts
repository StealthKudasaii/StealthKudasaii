import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type EmbedBuilder,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import { db, parseJson } from '../../db';
import type { BotModule, ComponentInteraction } from '../../bot/types';
import { cid } from '../../bot/types';
import { deferEphemeral, ephemeral, fail, fromEphemeralMessage, openModal, requireFeature } from '../../bot/reply';
import { brandEmbed, embedLength, infoEmbed, warnEmbed } from '../../bot/ui/embeds';
import { fetchMessage, fetchTextChannel } from '../../bot/messages';
import { can } from '../../core/permissions';
import { withLock } from '../../core/guards';
import { replaceEmojis } from '../../core/emoji';
import { discordTs, formatDate, formatDuration, parseDuration } from '../../core/time';
import { isHttpUrl, progressBar, sanitizeMentions, truncate } from '../../core/text';
import { childLogger } from '../../core/logger';
import { audit } from '../audit/audit';
import { progress } from '../../core/progress';

/**
 * Sondages pour les décisions sur le jeu : question, contexte, image, réponses détaillées (emoji + description),
 * choix multiples limités, vote anonyme ou public, résultats en direct ou cachés jusqu'à la fin,
 * vote réservé à un rôle, aperçu avant publication et conclusion du staff à la clôture.
 */

const log = childLogger('polls');
export const MAX_OPTIONS = 20;
const LABEL_MAX = 80;
const OPTION_DESC_MAX = 80;
export const LETTERS = ['🇦', '🇧', '🇨', '🇩', '🇪', '🇫', '🇬', '🇭', '🇮', '🇯', '🇰', '🇱', '🇲', '🇳', '🇴', '🇵', '🇶', '🇷', '🇸', '🇹'];

export interface Poll {
  id: number;
  question: string;
  options: string;
  multi: number;
  anonymous: number;
  live_results: number;
  ends_at: number | null;
  channel_id: string | null;
  message_id: string | null;
  status: 'open' | 'closed';
  created_by: string | null;
  created_at: number;
  description: string;
  image_url: string | null;
  option_meta: string | null;
  role_id: string | null;
  max_choices: number | null;
  conclusion: string | null;
  closed_at: number | null;
}

export interface OptionMeta {
  label: string;
  description: string;
  emoji: string | null;
}

export const optionsOf = (p: Poll) => parseJson<string[]>(p.options, []);

/** Réponses détaillées (les anciens sondages n'ont que les libellés). */
export function metaOf(p: Poll): OptionMeta[] {
  const meta = parseJson<OptionMeta[] | null>(p.option_meta, null);
  return meta ?? optionsOf(p).map((label) => ({ label, description: '', emoji: null }));
}

export const optionEmoji = (m: OptionMeta, i: number) => m.emoji ?? LETTERS[i];

export const polls = {
  get: (id: number) => db().prepare('SELECT * FROM polls WHERE id = ?').get(id) as Poll | undefined,
  list: (limit = 50) => db().prepare('SELECT * FROM polls ORDER BY id DESC LIMIT ?').all(limit) as Poll[],
  open: () => db().prepare("SELECT * FROM polls WHERE status = 'open'").all() as Poll[],
  create(p: {
    question: string;
    options: string[];
    multi: boolean;
    anonymous: boolean;
    live: boolean;
    ends_at: number | null;
    created_by: string;
    description?: string;
    image_url?: string | null;
    meta?: OptionMeta[] | null;
    role_id?: string | null;
    max_choices?: number | null;
  }): number {
    return Number(
      db()
        .prepare(
          'INSERT INTO polls (question, options, multi, anonymous, live_results, ends_at, created_by, created_at, description, image_url, option_meta, role_id, max_choices) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          p.question,
          JSON.stringify(p.options),
          p.multi ? 1 : 0,
          p.anonymous ? 1 : 0,
          p.live ? 1 : 0,
          p.ends_at,
          p.created_by,
          Date.now(),
          p.description ?? '',
          p.image_url ?? null,
          p.meta ? JSON.stringify(p.meta) : null,
          p.role_id ?? null,
          p.max_choices ?? null,
        ).lastInsertRowid,
    );
  },
  setMessage: (id: number, ch: string, msg: string) => db().prepare('UPDATE polls SET channel_id = ?, message_id = ? WHERE id = ?').run(ch, msg, id),
  close: (id: number, conclusion: string | null = null) =>
    db().prepare("UPDATE polls SET status = 'closed', closed_at = ?, conclusion = COALESCE(?, conclusion) WHERE id = ? AND status = 'open'").run(Date.now(), conclusion, id).changes === 1,
  setConclusion: (id: number, conclusion: string | null) => db().prepare('UPDATE polls SET conclusion = ? WHERE id = ?').run(conclusion, id),
  results(id: number): { counts: number[]; voters: number } {
    const p = polls.get(id)!;
    const counts = optionsOf(p).map(() => 0);
    for (const r of db().prepare('SELECT option_index, COUNT(*) n FROM poll_votes WHERE poll_id = ? GROUP BY option_index').all(id) as { option_index: number; n: number }[]) {
      if (r.option_index < counts.length) counts[r.option_index] = r.n;
    }
    const voters = (db().prepare('SELECT COUNT(DISTINCT user_id) n FROM poll_votes WHERE poll_id = ?').get(id) as { n: number }).n;
    return { counts, voters };
  },
  votersByOption(id: number): Map<number, string[]> {
    const map = new Map<number, string[]>();
    for (const r of db().prepare('SELECT option_index, user_id FROM poll_votes WHERE poll_id = ? ORDER BY created_at').all(id) as { option_index: number; user_id: string }[]) {
      map.set(r.option_index, [...(map.get(r.option_index) ?? []), r.user_id]);
    }
    return map;
  },
  /** Remplace les choix du membre (transaction). */
  vote(id: number, userId: string, indexes: number[]): void {
    db().transaction(() => {
      db().prepare('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?').run(id, userId);
      const stmt = db().prepare('INSERT INTO poll_votes (poll_id, user_id, option_index, created_at) VALUES (?, ?, ?, ?)');
      for (const idx of indexes) stmt.run(id, userId, idx, Date.now());
    })();
  },
  myVotes: (id: number, userId: string) => (db().prepare('SELECT option_index FROM poll_votes WHERE poll_id = ? AND user_id = ?').all(id, userId) as { option_index: number }[]).map((r) => r.option_index),
};

// ───────────── Saisie des réponses ─────────────

const UNICODE_EMOJI = /^((?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]️?⃣)(?:️|‍\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*)\s*/u;
const CUSTOM_EMOJI = /^(<a?:\w{2,32}:\d{17,20}>)\s*/;

/**
 * Une réponse par ligne : « [emoji] Libellé | description facultative ».
 * L'emoji peut être tapé directement, ou écrit :nom: (emoji du serveur ou courant).
 */
export function parsePollOptions(raw: string): { ok: true; options: string[]; meta: OptionMeta[] } | { ok: false; error: string } {
  const meta: OptionMeta[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = replaceEmojis(rawLine.replace(/^\s*[-*•]\s*/, '').trim());
    if (!line) continue;
    let emoji: string | null = null;
    const m = line.match(CUSTOM_EMOJI) ?? line.match(UNICODE_EMOJI);
    if (m) {
      emoji = m[1];
      line = line.slice(m[0].length);
    }
    const [labelPart, ...rest] = line.split('|');
    const label = labelPart.trim();
    const description = rest.join('|').trim();
    if (!label) continue;
    if (label.length > LABEL_MAX) return { ok: false, error: `Réponse trop longue (« ${truncate(label, 30)} ») : ${LABEL_MAX} caractères maximum. Mets les détails après un « | ».` };
    if (description.length > OPTION_DESC_MAX) return { ok: false, error: `Description trop longue pour « ${truncate(label, 30)} » : ${OPTION_DESC_MAX} caractères maximum.` };
    if (meta.some((x) => x.label.toLowerCase() === label.toLowerCase())) continue;
    meta.push({ label, description, emoji });
  }
  if (meta.length < 2) return { ok: false, error: 'Indique au moins 2 réponses (une par ligne).' };
  if (meta.length > MAX_OPTIONS) return { ok: false, error: `${MAX_OPTIONS} réponses maximum.` };
  return { ok: true, options: meta.map((x) => x.label), meta };
}

// ───────────── Affichage ─────────────

function rulesLine(p: { multi: number; max_choices: number | null; anonymous: number; live_results: number; role_id: string | null }, n: number): string {
  const parts = [
    p.multi ? `☑️ jusqu’à ${Math.min(p.max_choices ?? n, n)} choix` : '🔘 1 seul choix',
    p.anonymous ? '🔒 votes anonymes' : '👁️ votes publics',
    p.live_results ? '📊 résultats en direct' : '🙈 résultats à la fin',
  ];
  if (p.role_id) parts.push(`🔐 réservé à <@&${p.role_id}>`);
  return parts.join(' • ');
}

export function winnersOf(counts: number[]): number[] {
  const max = Math.max(0, ...counts);
  return max > 0 ? counts.map((c, i) => (c === max ? i : -1)).filter((i) => i >= 0) : [];
}

/** Embed du sondage (aussi utilisé pour l'aperçu, avec previewImage = URL réelle de l'image). */
export function pollEmbed(p: Poll, previewImage?: string | null): EmbedBuilder {
  const meta = metaOf(p);
  // Aperçu (sondage pas encore enregistré, id 0) : aucun vote.
  const { counts, voters } = p.id ? polls.results(p.id) : { counts: meta.map(() => 0), voters: 0 };
  const total = counts.reduce((a, b) => a + b, 0);
  const closed = p.status === 'closed';
  const visible = closed || !!p.live_results;
  const winners = closed ? winnersOf(counts) : [];
  const build = (withDescriptions: boolean) => {
    const e = brandEmbed({
      title: `📊 ${p.question}`,
      description: p.description ? sanitizeMentions(p.description) : undefined,
      color: closed ? (winners.length ? COLORS.success : COLORS.muted) : undefined,
      footerExtra: `Sondage n°${p.id}`,
    });
    meta.forEach((m, i) => {
      const pct = total ? Math.round((counts[i] / total) * 100) : 0;
      const lines: string[] = [];
      if (withDescriptions && m.description) lines.push(m.description);
      if (visible) lines.push(`\`${progressBar(pct, 12)}\` · **${counts[i]}** vote(s)`);
      e.addFields({ name: truncate(`${optionEmoji(m, i)} ${m.label}${winners.includes(i) ? ' 🏆' : ''}`, 256), value: truncate(lines.join('\n') || '​', 1024) });
    });
    e.addFields(
      { name: '👥 Participants', value: String(voters), inline: true },
      { name: closed ? '🏁 Terminé' : '⏳ Fin', value: closed ? (p.closed_at ? discordTs(p.closed_at, 'R') : 'oui') : p.ends_at ? `${discordTs(p.ends_at, 'R')}` : 'à la fermeture par le staff', inline: true },
      { name: '📋 Règles', value: rulesLine(p, meta.length) },
    );
    if (closed) {
      e.addFields({
        name: '🏆 Résultat',
        value: winners.length
          ? winners.length === 1
            ? `**${meta[winners[0]].label}** l’emporte avec ${counts[winners[0]]} vote(s) (${Math.round((counts[winners[0]] / total) * 100)} %).`
            : `Égalité entre ${winners.map((w) => `**${meta[w].label}**`).join(' et ')} (${counts[winners[0]]} vote(s) chacun).`
          : 'Aucun vote.',
      });
      if (p.conclusion) e.addFields({ name: '📌 Décision de l’équipe', value: truncate(p.conclusion, 1024) });
    }
    const img = previewImage ?? p.image_url;
    if (img) e.setImage(img);
    return e;
  };
  const e = build(true);
  return embedLength(e) > 5800 ? build(false) : e;
}

export function pollComponents(p: Poll): ActionRowBuilder<any>[] {
  const meta = metaOf(p);
  const closed = p.status === 'closed';
  const rows: ActionRowBuilder<any>[] = [];
  if (!closed) {
    const max = p.multi ? Math.min(p.max_choices ?? meta.length, meta.length) : 1;
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(cid('poll', 'vote', p.id))
          .setPlaceholder(max > 1 ? `🗳️ Choisis jusqu’à ${max} réponses` : '🗳️ Choisis ta réponse')
          .setMinValues(1)
          .setMaxValues(max)
          .addOptions(meta.map((m, i) => ({ label: truncate(m.label, 100), value: String(i), emoji: optionEmoji(m, i), description: m.description ? truncate(m.description, 100) : undefined }))),
      ),
    );
  }
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (!closed) row.addComponents(new ButtonBuilder().setCustomId(cid('poll', 'clear', p.id)).setLabel('Retirer mon vote').setStyle(ButtonStyle.Secondary));
  if (!p.anonymous && (closed || p.live_results)) row.addComponents(new ButtonBuilder().setCustomId(cid('poll', 'voters', p.id)).setLabel('Voir les votants').setEmoji('👥').setStyle(ButtonStyle.Secondary));
  if (!closed && !p.live_results) row.addComponents(new ButtonBuilder().setCustomId(cid('poll', 'staff', p.id)).setLabel('Résultats (staff)').setEmoji('📊').setStyle(ButtonStyle.Secondary));
  if (row.components.length) rows.push(row);
  return rows;
}

export function pollPayload(p: Poll) {
  return { embeds: [pollEmbed(p)], components: pollComponents(p), allowedMentions: { parse: [] as [] } };
}

export async function refreshPoll(id: number): Promise<void> {
  const p = polls.get(id);
  if (!p?.message_id) return;
  const msg = await fetchMessage(p.channel_id, p.message_id);
  await msg?.edit(pollPayload(p)).catch((e) => log.warn({ err: e }, 'Mise à jour sondage impossible'));
}

export interface CreatePollInput {
  question: string;
  options: string[];
  meta?: OptionMeta[] | null;
  description?: string;
  multi: boolean;
  maxChoices?: number | null;
  anonymous: boolean;
  live: boolean;
  durationMs: number | null;
  channelId: string;
  createdBy: string;
  roleId?: string | null;
  mentionRoleId?: string | null;
  imageUrl?: string | null;
  /** Fichier joint à la commande : renvoyé par le bot (les liens des pièces jointes expirent). */
  imageFile?: { url: string; name: string } | null;
}

export async function createPoll(input: CreatePollInput): Promise<Poll> {
  const ch = await fetchTextChannel(input.channelId);
  if (!ch) throw new Error('Salon introuvable ou inaccessible pour le bot.');
  const id = polls.create({
    question: input.question,
    options: input.options,
    meta: input.meta ?? null,
    description: input.description ?? '',
    multi: input.multi,
    max_choices: input.multi ? (input.maxChoices ?? null) : null,
    anonymous: input.anonymous,
    live: input.live,
    ends_at: input.durationMs ? Date.now() + input.durationMs : null,
    created_by: input.createdBy,
    role_id: input.roleId ?? null,
    image_url: input.imageFile ? `attachment://${input.imageFile.name}` : (input.imageUrl ?? null),
  });
  const p = polls.get(id)!;
  const msg = await ch.send({
    ...pollPayload(p),
    content: input.mentionRoleId ? `<@&${input.mentionRoleId}>` : undefined,
    allowedMentions: { roles: input.mentionRoleId ? [input.mentionRoleId] : [] },
    files: input.imageFile ? [new AttachmentBuilder(input.imageFile.url, { name: input.imageFile.name })] : [],
  });
  polls.setMessage(id, ch.id, msg.id);
  await audit({ type: 'community', action: 'poll_create', actorId: input.createdBy, target: `Sondage n°${id}`, message: `Sondage créé : « ${input.question} » dans <#${ch.id}>.` });
  return polls.get(id)!;
}

/** Clôture (ou ajout/modification de la conclusion d'un sondage déjà terminé). */
export async function endPoll(id: number, actorId: string | null, conclusion: string | null = null): Promise<boolean> {
  const p = polls.get(id);
  if (!p) return false;
  if (p.status === 'closed') {
    if (!conclusion) return false;
    polls.setConclusion(id, conclusion);
  } else if (!polls.close(id, conclusion)) return false;
  await refreshPoll(id);
  const after = polls.get(id)!;
  const { counts } = polls.results(id);
  const w = winnersOf(counts);
  await audit({
    type: 'community',
    action: 'poll_end',
    actorId,
    target: `Sondage n°${id}`,
    message: `Sondage terminé : « ${after.question} » → ${w.length ? w.map((i) => metaOf(after)[i].label).join(' / ') : 'aucun vote'}${after.conclusion ? `. Décision : ${after.conclusion}` : ''}.`,
  });
  return true;
}

/** Tâche planifiée : ferme les sondages arrivés à échéance (y compris pendant un arrêt du bot). */
export async function tickPolls(): Promise<void> {
  for (const p of polls.open()) if (p.ends_at && p.ends_at <= Date.now()) await endPoll(p.id, null).catch((e) => log.warn({ err: e }, 'Clôture sondage impossible'));
}

function resultsEmbed(p: Poll, withVoters: boolean): EmbedBuilder {
  const meta = metaOf(p);
  const { counts, voters } = polls.results(p.id);
  const total = counts.reduce((a, b) => a + b, 0);
  const by = withVoters ? polls.votersByOption(p.id) : new Map<number, string[]>();
  const e = brandEmbed({ title: `📊 Résultats — ${truncate(p.question, 200)}`, description: `${voters} participant(s)${p.status === 'open' ? ' • sondage en cours' : ''}`, timestamp: false });
  meta.forEach((m, i) => {
    const pct = total ? Math.round((counts[i] / total) * 100) : 0;
    e.addFields({
      name: truncate(`${optionEmoji(m, i)} ${m.label} — ${counts[i]} vote(s) (${pct} %)`, 256),
      value: withVoters ? truncate((by.get(i) ?? []).map((u) => `<@${u}>`).join(' ') || '—', 1024) : `\`${progressBar(pct, 12)}\``,
    });
  });
  return e;
}

// ───────────── Brouillons (aperçu avant publication) ─────────────

interface Draft {
  authorId: string;
  channelId: string;
  durationMs: number | null;
  multi: boolean;
  maxChoices: number | null;
  anonymous: boolean;
  live: boolean;
  roleId: string | null;
  mentionRoleId: string | null;
  imageFile: { url: string; name: string } | null;
  question: string;
  description: string;
  optionsRaw: string;
  imageUrl: string;
  expires: number;
}
const drafts = new Map<string, Draft>();

function newDraft(d: Omit<Draft, 'expires' | 'question' | 'description' | 'optionsRaw' | 'imageUrl'>): string {
  const t = Date.now();
  for (const [k, v] of drafts) if (v.expires < t) drafts.delete(k);
  const id = crypto.randomBytes(6).toString('hex');
  drafts.set(id, { ...d, question: '', description: '', optionsRaw: '', imageUrl: '', expires: t + 3600_000 });
  return id;
}

function composeModal(draftId: string, d: Draft) {
  const input = (id: string, style: TextInputStyle, required: boolean, max: number, value: string, placeholder: string) => {
    const t = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max).setPlaceholder(placeholder);
    if (value) t.setValue(value);
    return t;
  };
  const modal = new ModalBuilder()
    .setCustomId(cid('poll', 'compose', draftId))
    .setTitle('Nouveau sondage')
    .addLabelComponents(
      new LabelBuilder().setLabel('Question').setTextInputComponent(input('question', TextInputStyle.Short, true, 200, d.question, 'Quelle refonte du Raiton préférez-vous ?')),
      new LabelBuilder()
        .setLabel('Contexte (facultatif)')
        .setDescription('Explique la décision : détails, enjeux… Emojis : :nom:')
        .setTextInputComponent(input('description', TextInputStyle.Paragraph, false, 1000, d.description, 'On hésite entre deux versions du Raiton pour la V0.3…')),
      new LabelBuilder()
        .setLabel('Réponses (une par ligne)')
        .setDescription('Format : [emoji] Réponse | détails (facultatifs) — 2 à 20')
        .setTextInputComponent(input('options', TextInputStyle.Paragraph, true, 3000, d.optionsRaw, '⚡ Raiton rapide | Plus de vitesse\n💥 Raiton puissant | Plus de dégâts')),
    );
  if (!d.imageFile) {
    modal.addLabelComponents(new LabelBuilder().setLabel('Image (lien, facultatif)').setTextInputComponent(input('image', TextInputStyle.Short, false, 500, d.imageUrl, 'https://…')));
  }
  return modal;
}

/** Faux sondage non enregistré, pour l'aperçu. */
function draftPoll(d: Draft, meta: OptionMeta[]): Poll {
  return {
    id: 0,
    question: d.question,
    options: JSON.stringify(meta.map((m) => m.label)),
    multi: d.multi ? 1 : 0,
    anonymous: d.anonymous ? 1 : 0,
    live_results: d.live ? 1 : 0,
    ends_at: d.durationMs ? Date.now() + d.durationMs : null,
    channel_id: d.channelId,
    message_id: null,
    status: 'open',
    created_by: d.authorId,
    created_at: Date.now(),
    description: d.description,
    image_url: d.imageFile ? null : d.imageUrl || null,
    option_meta: JSON.stringify(meta),
    role_id: d.roleId,
    max_choices: d.maxChoices,
    conclusion: null,
    closed_at: null,
  };
}

function previewPayload(draftId: string, d: Draft, meta: OptionMeta[]) {
  const fake = draftPoll(d, meta);
  const e = pollEmbed(fake, d.imageFile?.url ?? null);
  e.setFooter({ text: 'Aperçu — pas encore publié' });
  const info = infoEmbed(
    `Sera publié dans <#${d.channelId}>${d.mentionRoleId ? ` avec une mention de <@&${d.mentionRoleId}>` : ''}.\n${d.durationMs ? `Fin automatique dans ${formatDuration(d.durationMs)}.` : 'Pas de fin automatique : termine-le avec `/publier sondage terminer`.'}`,
    'Aperçu du sondage',
  );
  return {
    embeds: [info, e],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(cid('poll', 'publish', draftId)).setLabel('Publier').setEmoji('📢').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(cid('poll', 'edit', draftId)).setLabel('Modifier').setEmoji('✏️').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(cid('poll', 'cancel', draftId)).setLabel('Annuler').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

async function respond(i: ComponentInteraction, payload: { embeds: EmbedBuilder[]; components: ActionRowBuilder<any>[] }) {
  if (fromEphemeralMessage(i) && (i.isMessageComponent() || (i.isModalSubmit() && i.isFromMessage()))) return i.update(payload);
  return i.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function handleDraft(i: ComponentInteraction, action: string, draftId: string) {
  if (!(await requireFeature(i, 'polls.manage'))) return;
  const d = drafts.get(draftId);
  if (!d) {
    if (i.isMessageComponent()) return i.update({ embeds: [warnEmbed('Ce brouillon a expiré (1 heure). Relance `/publier sondage creer`.')], components: [] });
    return fail(i, 'Brouillon expiré : relance /publier sondage creer.');
  }
  switch (action) {
    case 'edit':
      return openModal(i, composeModal(draftId, d));
    case 'cancel':
      drafts.delete(draftId);
      return i.isMessageComponent() ? i.update({ embeds: [infoEmbed('Sondage annulé.')], components: [] }) : undefined;
    case 'compose': {
      if (!i.isModalSubmit()) return;
      const get = (k: string) => {
        try {
          return i.fields.getTextInputValue(k).trim();
        } catch {
          return '';
        }
      };
      d.question = get('question');
      d.description = get('description');
      d.optionsRaw = get('options');
      if (!d.imageFile) d.imageUrl = get('image');
      const parsed = parsePollOptions(d.optionsRaw);
      const fix = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(cid('poll', 'edit', draftId)).setLabel('Corriger').setEmoji('✏️').setStyle(ButtonStyle.Primary));
      if (!parsed.ok) return respond(i, { embeds: [warnEmbed(parsed.error, 'Sondage à corriger')], components: [fix] });
      if (d.imageUrl && !isHttpUrl(d.imageUrl)) return respond(i, { embeds: [warnEmbed('Le lien de l’image doit commencer par https://', 'Sondage à corriger')], components: [fix] });
      return respond(i, previewPayload(draftId, d, parsed.meta));
    }
    case 'publish': {
      if (!i.isButton()) return;
      const parsed = parsePollOptions(d.optionsRaw);
      if (!parsed.ok) return fail(i, parsed.error);
      await i.update({ embeds: [infoEmbed('Publication…')], components: [] });
      try {
        const p = await createPoll({
          question: sanitizeMentions(d.question),
          description: d.description,
          options: parsed.options,
          meta: parsed.meta,
          multi: d.multi,
          maxChoices: d.maxChoices,
          anonymous: d.anonymous,
          live: d.live,
          durationMs: d.durationMs,
          channelId: d.channelId,
          createdBy: i.user.id,
          roleId: d.roleId,
          mentionRoleId: d.mentionRoleId,
          imageUrl: d.imageUrl || null,
          imageFile: d.imageFile,
        });
        drafts.delete(draftId);
        return i.editReply({ embeds: [infoEmbed(`Sondage **n°${p.id}** publié dans <#${p.channel_id}>.\nPour le clôturer avec une conclusion : \`/publier sondage terminer sondage:${p.id} conclusion:…\``, '📢 Publié')] });
      } catch (e) {
        return i.editReply({ embeds: [warnEmbed((e as Error).message, 'Publication impossible')], components: [previewPayload(draftId, d, parsed.meta).components[0]] });
      }
    }
  }
}

// ───────────── Votes et boutons ─────────────

async function handle(i: ComponentInteraction, action: string, args: string[]) {
  if (['compose', 'edit', 'cancel', 'publish'].includes(action)) return handleDraft(i, action, args[0]);
  const p = polls.get(Number(args[0]));
  if (!p) return fail(i, 'Sondage introuvable.');
  const meta = metaOf(p);
  switch (action) {
    case 'voters':
      if (p.anonymous) return fail(i, 'Ce sondage est anonyme.');
      if (p.status === 'open' && !p.live_results && !can(i.member, 'polls.manage')) return fail(i, 'Les résultats sont révélés à la fin du sondage.');
      return ephemeral(i, resultsEmbed(p, true));
    case 'staff':
      if (!(await requireFeature(i, 'polls.manage'))) return;
      return ephemeral(i, resultsEmbed(p, !p.anonymous));
  }
  if (p.status !== 'open' || (p.ends_at && p.ends_at <= Date.now())) return fail(i, 'Ce sondage est terminé.');
  if (p.role_id && !i.member.roles.cache.has(p.role_id)) return fail(i, `Ce sondage est réservé au rôle <@&${p.role_id}>.`);
  if (action === 'vote' && i.isStringSelectMenu()) {
    const max = p.multi ? Math.min(p.max_choices ?? meta.length, meta.length) : 1;
    const indexes = [...new Set(i.values.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n < meta.length);
    if (!indexes.length || indexes.length > max) return fail(i, 'Choix invalide.');
    await withLock(`poll:${p.id}`, async () => polls.vote(p.id, i.user.id, indexes));
    progress(i.user.id);
    await i.update(pollPayload(polls.get(p.id)!));
    return ephemeral(i, infoEmbed(`Vote enregistré : ${indexes.map((x) => `${optionEmoji(meta[x], x)} ${meta[x].label}`).join(', ')}\nTu peux changer d’avis jusqu’à la fin du sondage.`));
  }
  if (action === 'clear' && i.isButton()) {
    if (!polls.myVotes(p.id, i.user.id).length) return fail(i, 'Tu n’as pas encore voté.');
    polls.vote(p.id, i.user.id, []);
    await i.update(pollPayload(polls.get(p.id)!));
    return ephemeral(i, infoEmbed('Ton vote a été retiré.'));
  }
}

async function pollAutocomplete(i: AutocompleteInteraction<'cached'>) {
  const q = String(i.options.getFocused()).toLowerCase();
  await i.respond(
    polls
      .list(50)
      .filter((p) => `${p.id} ${p.question}`.toLowerCase().includes(q))
      .slice(0, 25)
      .map((p) => ({ name: truncate(`n°${p.id} ${p.status === 'open' ? '🟢' : '🏁'} ${p.question} (${formatDate(p.created_at, false)})`, 100), value: p.id })),
  );
}

export const pollsModule: BotModule = {
  name: 'polls',
  components: [{ prefix: 'poll', handle }],
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('poll')
        .setDescription('Sondages (décisions sur le jeu)')
        .addSubcommand((s) =>
          s
            .setName('create')
            .setDescription('Créer un sondage : question, contexte, image, réponses détaillées (aperçu avant publication)')
            .addStringOption((o) => o.setName('duree').setDescription('Durée (ex. 30m, 2h, 3j). Vide = fermeture manuelle').setMaxLength(10))
            .addBooleanOption((o) => o.setName('choix_multiples').setDescription('Autoriser plusieurs réponses'))
            .addIntegerOption((o) => o.setName('max_choix').setDescription('Nombre maximum de réponses (avec choix multiples)').setMinValue(2).setMaxValue(MAX_OPTIONS))
            .addBooleanOption((o) => o.setName('anonyme').setDescription('Votes anonymes (par défaut : oui)'))
            .addStringOption((o) =>
              o
                .setName('resultats')
                .setDescription('Quand afficher les résultats (par défaut : en direct)')
                .addChoices({ name: '📊 En direct', value: 'direct' }, { name: '🙈 Seulement à la fin (évite d’influencer le vote)', value: 'fin' }),
            )
            .addRoleOption((o) => o.setName('reserve_a').setDescription('Seuls les membres de ce rôle peuvent voter (ex. 🧪 Testeur)'))
            .addRoleOption((o) => o.setName('mention').setDescription('Rôle à mentionner à la publication'))
            .addAttachmentOption((o) => o.setName('image').setDescription('Image (capture, concept art…)'))
            .addChannelOption((o) => o.setName('salon').setDescription('Salon de publication (par défaut : ici)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
        )
        .addSubcommand((s) =>
          s
            .setName('end')
            .setDescription('Terminer un sondage (ou modifier sa conclusion)')
            .addIntegerOption((o) => o.setName('sondage').setDescription('Sondage').setRequired(true).setAutocomplete(true))
            .addStringOption((o) => o.setName('conclusion').setDescription('Décision de l’équipe, affichée sous les résultats').setMaxLength(1000)),
        )
        .addSubcommand((s) =>
          s
            .setName('resultats')
            .setDescription('Voir les résultats détaillés en privé (même s’ils sont cachés)')
            .addIntegerOption((o) => o.setName('sondage').setDescription('Sondage').setRequired(true).setAutocomplete(true)),
        ),
      feature: 'polls.manage',
      category: '💬 Communauté',
      help: [
        { usage: '/poll create', description: 'Sondage complet : contexte, image, réponses détaillées, vote réservé, résultats cachés…', feature: 'polls.manage' },
        { usage: '/poll end <sondage> [conclusion]', description: 'Clôturer avec la décision de l’équipe', feature: 'polls.manage' },
        { usage: '/poll resultats <sondage>', description: 'Résultats détaillés en privé', feature: 'polls.manage' },
      ],
      autocomplete: pollAutocomplete,
      async execute(i) {
        const sub = i.options.getSubcommand();
        if (sub === 'end') {
          const p = polls.get(i.options.getInteger('sondage', true));
          if (!p) return fail(i, 'Sondage introuvable.');
          const conclusion = i.options.getString('conclusion')?.trim() || null;
          if (p.status === 'closed' && !conclusion) return fail(i, 'Ce sondage est déjà terminé. Ajoute une conclusion pour la modifier.');
          await deferEphemeral(i);
          await endPoll(p.id, i.user.id, conclusion);
          return ephemeral(i, p.status === 'closed' ? 'Conclusion mise à jour sous les résultats.' : 'Sondage terminé, résultats affichés.');
        }
        if (sub === 'resultats') {
          const p = polls.get(i.options.getInteger('sondage', true));
          if (!p) return fail(i, 'Sondage introuvable.');
          return ephemeral(i, resultsEmbed(p, !p.anonymous));
        }
        const durRaw = i.options.getString('duree');
        const duration = durRaw ? parseDuration(durRaw) : null;
        if (durRaw && !duration) return fail(i, 'Durée invalide. Exemples : 30m, 2h, 1h30, 3j.');
        if (duration && duration > 60 * 864e5) return fail(i, '60 jours maximum.');
        const att = i.options.getAttachment('image');
        if (att && !att.contentType?.startsWith('image/')) return fail(i, 'Le fichier doit être une image.');
        const multi = i.options.getBoolean('choix_multiples') ?? false;
        const draftId = newDraft({
          authorId: i.user.id,
          channelId: i.options.getChannel('salon')?.id ?? i.channelId,
          durationMs: duration,
          multi,
          maxChoices: multi ? i.options.getInteger('max_choix') : null,
          anonymous: i.options.getBoolean('anonyme') ?? true,
          live: (i.options.getString('resultats') ?? 'direct') === 'direct',
          roleId: i.options.getRole('reserve_a')?.id ?? null,
          mentionRoleId: i.options.getRole('mention')?.id ?? null,
          imageFile: att ? { url: att.url, name: att.name.replace(/[^\w.-]/g, '_') } : null,
        });
        return openModal(i, composeModal(draftId, drafts.get(draftId)!));
      },
    },
  ],
};

export const __testing = { composeModal, previewPayload, newDraft, drafts, draftPoll, resultsEmbed };
