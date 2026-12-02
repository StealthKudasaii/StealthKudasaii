import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { ComponentInteraction } from '../../bot/types';
import { cid } from '../../bot/types';
import { fail, fromEphemeralMessage, openModal, requireFeature } from '../../bot/reply';
import { brandEmbed, infoEmbed, successEmbed, warnEmbed } from '../../bot/ui/embeds';
import { getGuild } from '../../bot/client';
import { COLORS, SESSION_STATUS } from '../../config/constants';
import { getSetting } from '../../core/settings';
import { discordTs, formatDate, formatDuration } from '../../core/time';
import { sanitizeMentions, truncate } from '../../core/text';
import { audit } from '../audit/audit';
import { sessions, type TestSession } from '../community/testsessions';

/**
 * /massdm sessiontest : message privé aux participants d'une session de test
 * (par défaut ceux qui ont confirmé leur présence avec /rappel).
 */

const P = 'mdms';
const SEND_DELAY_MS = 1200;

export const SESSION_TARGETS = {
  confirmes: { label: 'Participants confirmés (✅)', short: 'confirmés' },
  inscrits: { label: 'Tous les inscrits', short: 'inscrits' },
  tous: { label: 'Inscrits + liste d’attente', short: 'inscrits et liste d’attente' },
} as const;
export type SessionTarget = keyof typeof SESSION_TARGETS;
export const isSessionTarget = (t: string): t is SessionTarget => Object.prototype.hasOwnProperty.call(SESSION_TARGETS, t);

/** Destinataires selon la cible choisie. */
export function sessionRecipients(sessionId: number, target: SessionTarget): string[] {
  return sessions
    .participants(sessionId)
    .filter((p) => (target === 'tous' ? true : p.status === 'registered' && (target === 'inscrits' || !!p.confirmed_at)))
    .map((p) => p.user_id);
}

export function renderSessionText(template: string, s: TestSession, user: { id: string; displayName: string }): string {
  return template
    .replace(/\{membre\}/gi, `<@${user.id}>`)
    .replace(/\{pseudo\}/gi, user.displayName)
    .replace(/\{session\}/gi, s.name)
    .replace(/\{date\}/gi, discordTs(s.starts_at, 'F'))
    .replace(/\{serveur\}/gi, getSetting('brand.name'));
}

export function sessionDmEmbed(s: TestSession, title: string, message: string, user: { id: string; displayName: string }) {
  return brandEmbed({
    title: renderSessionText(title, s, user),
    description: sanitizeMentions(renderSessionText(message, s, user)),
  }).addFields({ name: '🎮 Session', value: `**${s.name}** — ${discordTs(s.starts_at, 'F')} (${discordTs(s.starts_at, 'R')})${s.duration_minutes ? ` • ${formatDuration(s.duration_minutes * 6e4)}` : ''}` });
}

// ───────────── Brouillons (le texte ne tient pas dans un identifiant de bouton) ─────────────

interface Draft {
  sessionId: number;
  target: SessionTarget;
  title: string;
  message: string;
  authorId: string;
  expires: number;
  sending?: boolean;
}
const drafts = new Map<string, Draft>();

function saveDraft(d: Omit<Draft, 'expires'>, id?: string): string {
  const t = Date.now();
  for (const [k, v] of drafts) if (v.expires < t && !v.sending) drafts.delete(k);
  const key = id ?? crypto.randomBytes(6).toString('hex');
  drafts.set(key, { ...d, expires: t + 3600_000 });
  return key;
}

function composeModal(s: TestSession, target: SessionTarget, draftId?: string, d?: Draft) {
  const title = new TextInputBuilder().setCustomId('title').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(200).setValue(d?.title ?? `🎮 ${truncate(s.name, 150)}`);
  const msg = new TextInputBuilder()
    .setCustomId('message')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(3500)
    .setPlaceholder('Salut {pseudo} ! Rendez-vous {date} dans le vocal « Session de test ». Le lien du jeu : …');
  if (d?.message) msg.setValue(d.message);
  return new ModalBuilder()
    .setCustomId(draftId ? cid(P, 'compose', s.id, target, draftId) : cid(P, 'compose', s.id, target))
    .setTitle(truncate(`MP — ${s.name}`, 45))
    .addLabelComponents(
      new LabelBuilder().setLabel('Titre').setTextInputComponent(title),
      new LabelBuilder().setLabel('Message').setDescription('Variables : {pseudo} {membre} {session} {date} — emojis : :nom:').setTextInputComponent(msg),
    );
}

function previewPayload(draftId: string, d: Draft, viewer: { id: string; displayName: string }, notice?: string) {
  const s = sessions.get(d.sessionId)!;
  const n = sessionRecipients(s.id, d.target).length;
  const info = brandEmbed({
    title: `📨 MP aux participants — ${s.name}`,
    description: `${notice ? `${notice}\n\n` : ''}Destinataires : **${SESSION_TARGETS[d.target].label}** → **${n} membre(s)**.\nSession : ${discordTs(s.starts_at, 'F')} • ${SESSION_STATUS[s.status].emoji} ${SESSION_STATUS[s.status].label}`,
    timestamp: false,
  });
  const preview = sessionDmEmbed(s, d.title, d.message, viewer).setAuthor({ name: 'Aperçu du message privé (exemple avec ton pseudo)' });
  return {
    embeds: [info, preview],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(cid(P, 'send', draftId)).setLabel(`Envoyer à ${n}`).setEmoji('📨').setStyle(ButtonStyle.Success).setDisabled(n === 0),
        new ButtonBuilder().setCustomId(cid(P, 'test', draftId)).setLabel('M’envoyer un test').setEmoji('🧪').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(cid(P, 'edit', draftId)).setLabel('Modifier').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(cid(P, 'cancel', draftId)).setLabel('Annuler').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

export interface SessionDmReport {
  sent: number;
  failed: { userId: string; reason: string }[];
}

export async function sendSessionDm(d: Draft, onProgress?: (done: number, total: number) => unknown): Promise<SessionDmReport> {
  const s = sessions.get(d.sessionId);
  if (!s) throw new Error('Session introuvable.');
  const targets = sessionRecipients(s.id, d.target);
  const guild = getGuild();
  const report: SessionDmReport = { sent: 0, failed: [] };
  let done = 0;
  for (const userId of targets) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) report.failed.push({ userId, reason: 'a quitté le serveur' });
    else {
      try {
        await member.send({ embeds: [sessionDmEmbed(s, d.title, d.message, { id: member.id, displayName: member.displayName })] });
        report.sent++;
      } catch (e) {
        report.failed.push({ userId, reason: e instanceof DiscordAPIError && e.code === 50007 ? 'MP fermés' : 'erreur Discord' });
      }
    }
    if (++done % 5 === 0) await Promise.resolve(onProgress?.(done, targets.length)).catch(() => undefined);
    if (done < targets.length) await new Promise((r) => setTimeout(r, SEND_DELAY_MS));
  }
  return report;
}

// ───────────── Commande et boutons ─────────────

export async function startSessionDm(i: ChatInputCommandInteraction<'cached'>) {
  const s = sessions.get(i.options.getInteger('session', true));
  if (!s) return fail(i, 'Session introuvable : choisis-la dans la liste.');
  const target = (i.options.getString('cible') ?? 'confirmes') as SessionTarget;
  if (!isSessionTarget(target)) return fail(i, 'Cible inconnue.');
  const n = sessionRecipients(s.id, target).length;
  if (!n) {
    return fail(
      i,
      target === 'confirmes'
        ? 'Personne n’a encore confirmé sa présence pour cette session. Envoie d’abord `/rappel`, ou choisis la cible « Tous les inscrits ».'
        : 'Aucun participant pour cette session.',
    );
  }
  return openModal(i, composeModal(s, target));
}

export async function sessionAutocomplete(i: AutocompleteInteraction<'cached'>) {
  const q = String(i.options.getFocused()).toLowerCase();
  await i.respond(
    sessions
      .list(50)
      .filter((s) => s.status !== 'cancelled' && `${s.id} ${s.name}`.toLowerCase().includes(q))
      .slice(0, 25)
      .map((s) => {
        const parts = sessions.participants(s.id).filter((p) => p.status === 'registered');
        const ok = parts.filter((p) => p.confirmed_at).length;
        return { name: truncate(`n°${s.id} — ${s.name} (${formatDate(s.starts_at)}) • ${ok} confirmé(s) / ${parts.length} inscrit(s)`, 100), value: s.id };
      }),
  );
}

export async function handleSessionDm(i: ComponentInteraction, action: string, args: string[]) {
  if (!(await requireFeature(i, 'massdm.manage'))) return;
  const viewer = { id: i.user.id, displayName: i.member.displayName };

  if (action === 'compose') {
    if (!i.isModalSubmit()) return;
    const [sessionIdRaw, targetRaw, existingId] = args;
    const s = sessions.get(Number(sessionIdRaw));
    if (!s || !isSessionTarget(targetRaw)) return fail(i, 'Session introuvable.');
    const id = saveDraft(
      { sessionId: s.id, target: targetRaw, title: i.fields.getTextInputValue('title').trim(), message: i.fields.getTextInputValue('message').trim(), authorId: i.user.id },
      existingId && drafts.has(existingId) ? existingId : undefined,
    );
    const payload = previewPayload(id, drafts.get(id)!, viewer, existingId ? '✏️ Message modifié.' : 'Vérifie l’aperçu, fais un test si besoin, puis envoie.');
    if (fromEphemeralMessage(i) && i.isFromMessage()) return i.update(payload);
    return i.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }

  const draftId = args[0];
  const d = drafts.get(draftId);
  if (!d) {
    if (i.isMessageComponent()) return i.update({ embeds: [warnEmbed('Ce brouillon a expiré (1 heure). Relance `/massdm sessiontest`.')], components: [] });
    return fail(i, 'Brouillon expiré.');
  }
  const s = sessions.get(d.sessionId);
  if (!s) return fail(i, 'Session introuvable.');

  switch (action) {
    case 'edit':
      return openModal(i, composeModal(s, d.target, draftId, d));
    case 'cancel':
      drafts.delete(draftId);
      return i.isMessageComponent() ? i.update({ embeds: [infoEmbed('Envoi annulé.')], components: [] }) : undefined;
    case 'test': {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const ok = await i.user
        .send({ embeds: [sessionDmEmbed(s, d.title, d.message, viewer)] })
        .then(() => true)
        .catch(() => false);
      return i.editReply({ embeds: [ok ? successEmbed('Message de test envoyé dans tes MP.') : warnEmbed('Impossible de t’envoyer le test : tes messages privés sont fermés.')] });
    }
    case 'send': {
      if (!i.isButton()) return;
      if (d.sending) return fail(i, 'Envoi déjà en cours.');
      d.sending = true;
      const total = sessionRecipients(s.id, d.target).length;
      await i.update({ embeds: [infoEmbed(`📨 Envoi en cours… 0 / ${total}`)], components: [] });
      try {
        const report = await sendSessionDm(d, (done, n) => i.editReply({ embeds: [infoEmbed(`📨 Envoi en cours… ${done} / ${n}`)] }));
        await audit({
          type: 'community',
          action: 'session_massdm',
          actorId: i.user.id,
          target: `Session n°${s.id}`,
          message: `MP groupé aux participants (${SESSION_TARGETS[d.target].short}) de « ${s.name} » : ${report.sent} envoyé(s), ${report.failed.length} échec(s).`,
        });
        return i.editReply({
          embeds: [
            brandEmbed({
              title: `✅ MP envoyés — ${s.name}`,
              description:
                `📬 Reçus : **${report.sent}**` +
                (report.failed.length ? `\n❌ Échecs : **${report.failed.length}**\n${truncate(report.failed.map((f) => `<@${f.userId}> (${f.reason})`).join('\n'), 3000)}` : ''),
              color: report.failed.length ? COLORS.warning : COLORS.success,
            }),
          ],
        });
      } finally {
        drafts.delete(draftId);
      }
    }
  }
}

export const __testing = { saveDraft, drafts, previewPayload, composeModal };
