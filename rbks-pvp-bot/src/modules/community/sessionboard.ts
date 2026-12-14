import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  type EmbedBuilder,
  type GuildMember,
} from 'discord.js';
import { COLORS, SESSION_STATUS } from '../../config/constants';
import type { BotModule, ComponentInteraction } from '../../bot/types';
import { cid } from '../../bot/types';
import { ephemeral, fail, fromEphemeralMessage } from '../../bot/reply';
import { brandEmbed, infoEmbed } from '../../bot/ui/embeds';
import { upsertMessage } from '../../bot/messages';
import { roleId } from '../../core/resources';
import { getSetting, setSetting } from '../../core/settings';
import { debounce, rateLimit } from '../../core/guards';
import { discordTs, formatDate, formatDuration } from '../../core/time';
import { truncate } from '../../core/text';
import { childLogger } from '../../core/logger';
import { myKeysEmbed } from '../massdm/massdm.service';
import { recipients } from '../massdm/massdm.repo';
import { onSessionsChanged, refreshSession, sessionBoardChannelId, setBoardPublisher, sessionPayload, sessions, toggle, type TestSession } from './testsessions';

/**
 * Panneau permanent des sessions de test : un seul message, toujours à jour, dans le salon dédié.
 * Inscription, désinscription, confirmation et notifications se font depuis ce message (réponses privées),
 * sans publier d'autres messages dans les salons.
 */

const log = childLogger('sessionboard');
const P = 'tsb';
const MAX_SESSION_EMBEDS = 9; // + l'en-tête = 10 embeds, le maximum par message Discord

function visibleSessions(): TestSession[] {
  return sessions.upcoming(); // programmées et en cours, par date
}

function places(s: TestSession) {
  const parts = sessions.participants(s.id);
  const registered = parts.filter((p) => p.status === 'registered');
  return { registered: registered.length, confirmed: registered.filter((p) => p.confirmed_at).length, waitlist: parts.length - registered.length, left: Math.max(0, s.slots - registered.length) };
}

function sessionEmbed(s: TestSession): EmbedBuilder {
  const st = SESSION_STATUS[s.status];
  const n = places(s);
  const e = brandEmbed({
    title: `${s.status === 'live' ? '🔴' : '🎮'} ${s.name}`,
    description: s.description ? truncate(s.description, 300) : undefined,
    color: s.status === 'live' ? COLORS.danger : n.left === 0 ? COLORS.warning : COLORS.info,
    timestamp: false,
  }).addFields(
    { name: 'Date', value: `${discordTs(s.starts_at, 'F')}\n${discordTs(s.starts_at, 'R')}`, inline: true },
    { name: 'Places', value: n.left > 0 ? `**${n.left}** restante(s) sur ${s.slots}` : `Complet (${s.slots})${n.waitlist ? ` • ${n.waitlist} en attente` : ' • liste d’attente ouverte'}`, inline: true },
    { name: 'Statut', value: `${st.emoji} ${st.label}`, inline: true },
  );
  const extra: string[] = [];
  if (s.duration_minutes) extra.push(`⏱️ ${formatDuration(s.duration_minutes * 6e4)}`);
  if (s.role_id) extra.push(`🔒 réservée à <@&${s.role_id}>`);
  if (s.priority_new) extra.push('⭐ priorité aux nouveaux testeurs');
  extra.push(`👥 ${n.registered} inscrit(s)${n.confirmed ? ` • ✅ ${n.confirmed} confirmé(s)` : ''}`);
  e.addFields({ name: '​', value: extra.join(' • ') });
  if (s.update_note) e.addFields({ name: '📝 Mise à jour', value: truncate(`${s.update_note}${s.updated_at ? ` (${discordTs(s.updated_at, 'R')})` : ''}`, 300) });
  return e.setFooter({ text: `Session n°${s.id}` });
}

export function boardPayload() {
  const list = visibleSessions();
  const open = list.filter((s) => s.status === 'scheduled');
  const header = brandEmbed({
    title: '🎮 Sessions de test RBKS PVP',
    description: list.length
      ? `**${list.length}** session(s) prévue(s).\n\n📝 **S’inscrire / se désinscrire** : choisis la session dans le menu ci-dessous.\n🔔 **Être prévenu** : reçois une notification à chaque nouvelle session.`
      : `**Aucune session de test n’est prévue pour le moment.**\n\nClique sur 🔔 **Être prévenu** pour recevoir une notification dès qu’une session est annoncée.`,
  }).setFooter({ text: 'Mis à jour automatiquement' });
  const embeds: EmbedBuilder[] = [header, ...list.slice(0, MAX_SESSION_EMBEDS).map(sessionEmbed)];
  if (list.length > MAX_SESSION_EMBEDS) header.setDescription(`${header.data.description}\n\n*${list.length - MAX_SESSION_EMBEDS} autre(s) session(s) plus lointaine(s) visibles dans le menu.*`);
  const rows: ActionRowBuilder<any>[] = [];
  if (open.length) {
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(cid(P, 'pick'))
          .setPlaceholder('📝 Choisis une session pour t’inscrire ou te désinscrire…')
          .addOptions(
            open.slice(0, 25).map((s) => {
              const n = places(s);
              return { label: truncate(s.name, 100), value: String(s.id), emoji: '🎮', description: truncate(`${formatDate(s.starts_at)} • ${n.left > 0 ? `${n.left} place(s)` : 'complet, liste d’attente'}`, 100) };
            }),
          ),
      ),
    );
  }
  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(cid(P, 'mine')).setLabel('Mes inscriptions').setEmoji('📋').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(cid(P, 'notif')).setLabel('Être prévenu').setEmoji('🔔').setStyle(ButtonStyle.Secondary),
    ),
  );
  return { embeds, components: rows, allowedMentions: { parse: [] as [] } };
}

/** Publie ou met à jour le panneau (jamais de doublon). Retourne null si aucun salon n'est configuré. */
export async function publishBoard(): Promise<{ channelId: string; messageId: string } | null> {
  const target = sessionBoardChannelId();
  if (!target) return null;
  const panels = getSetting('panels');
  const loc = await upsertMessage(target, panels.sessions ?? {}, boardPayload());
  setSetting('panels', { ...getSetting('panels'), sessions: loc });
  return loc;
}

export function scheduleBoardRefresh(): void {
  if (!sessionBoardChannelId()) return;
  debounce('sessionboard', 2000, () => publishBoard(), (e) => log.warn({ err: e }, 'Mise à jour du panneau des sessions impossible'));
}

onSessionsChanged(scheduleBoardRefresh);
setBoardPublisher(publishBoard);

// ───────────── Réponses privées ─────────────

function detailPayload(s: TestSession, member: GuildMember, notice?: string) {
  const base = sessionPayload(s).embeds;
  const p = sessions.participant(s.id, member.id);
  const status = !p ? 'Tu n’es pas inscrit(e).' : p.status === 'waitlist' ? '⏳ Tu es sur la **liste d’attente**.' : p.confirmed_at ? '✅ Tu es inscrit(e) et ta présence est **confirmée**.' : '📝 Tu es **inscrit(e)**.';
  const info = infoEmbed(`${notice ? `${notice}\n\n` : ''}${status}`);
  const open = s.status === 'scheduled';
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (!p) row.addComponents(new ButtonBuilder().setCustomId(cid(P, 'join', s.id)).setLabel(places(s).left > 0 ? 'S’inscrire' : 'Rejoindre la liste d’attente').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(!open));
  else {
    if (p.status === 'registered' && !p.confirmed_at) row.addComponents(new ButtonBuilder().setCustomId(cid(P, 'confirm', s.id)).setLabel('Je confirme ma présence').setEmoji('👍').setStyle(ButtonStyle.Success).setDisabled(!open));
    row.addComponents(new ButtonBuilder().setCustomId(cid(P, 'leave', s.id)).setLabel('Se désinscrire').setEmoji('❌').setStyle(ButtonStyle.Danger).setDisabled(!open));
  }
  return { embeds: [...base, info], components: [row] };
}

async function show(i: ComponentInteraction, payload: { embeds: EmbedBuilder[]; components: ActionRowBuilder<any>[] }) {
  if (i.isMessageComponent() && fromEphemeralMessage(i)) return i.update(payload);
  return ephemeral(i, payload);
}

async function handle(i: ComponentInteraction, action: string, args: string[]) {
  if (!rateLimit(`tsb:${i.user.id}`, 8, 15_000)) return fail(i, 'Doucement ! Réessaie dans quelques secondes.');
  switch (action) {
    case 'key': // ancien bouton (retiré du panneau)
      return ephemeral(i, myKeysEmbed(i.user.id));
    case 'mine': {
      const mine = visibleSessions()
        .map((s) => ({ s, p: sessions.participant(s.id, i.user.id) }))
        .filter((x) => x.p);
      const keys = new Map(recipients.sentKeysForUser(i.user.id).filter((k) => k.session_id).map((k) => [k.session_id, k.access_key]));
      const e = brandEmbed({
        title: '📋 Mes sessions de test',
        description: mine.length
          ? mine.map(({ s, p }) => `🎮 **${s.name}** — ${discordTs(s.starts_at, 'F')}\n> ${p!.status === 'waitlist' ? '⏳ liste d’attente' : p!.confirmed_at ? '✅ présence confirmée' : '📝 inscrit(e)'}${keys.has(s.id) ? `\n> 🔑 Ta clé pour cette session : \`${keys.get(s.id)}\`` : ''}`).join('\n\n')
          : 'Tu n’es inscrit(e) à aucune session à venir. Choisis une session dans le menu du panneau pour t’inscrire.',
        timestamp: false,
      });
      return ephemeral(i, e);
    }
    case 'notif': {
      const r = roleId('notif_sessions');
      const role = r ? i.guild.roles.cache.get(r) : undefined;
      if (!role) return fail(i, 'Le rôle de notification des sessions n’est pas configuré.');
      if (role.position >= i.guild.members.me!.roles.highest.position) return fail(i, 'Le bot ne peut pas gérer ce rôle (il est au-dessus du sien). Préviens le staff.');
      const has = i.member.roles.cache.has(role.id);
      await (has ? i.member.roles.remove(role, 'Panneau des sessions') : i.member.roles.add(role, 'Panneau des sessions'));
      return ephemeral(i, infoEmbed(has ? '🔕 Tu ne seras plus prévenu(e) des nouvelles sessions de test.' : '🔔 Tu seras prévenu(e) à chaque nouvelle session de test.'));
    }
    case 'pick': {
      if (!i.isStringSelectMenu()) return;
      const s = sessions.get(Number(i.values[0]));
      if (!s) return fail(i, 'Cette session n’existe plus.');
      return show(i, detailPayload(s, i.member));
    }
  }

  const s = sessions.get(Number(args[0]));
  if (!s) return fail(i, 'Cette session n’existe plus.');
  if (s.status !== 'scheduled') return show(i, detailPayload(s, i.member, 'Les inscriptions sont closes pour cette session.'));
  switch (action) {
    case 'join': {
      if (s.role_id && !i.member.roles.cache.has(s.role_id)) return show(i, detailPayload(s, i.member, `🔒 Cette session est réservée au rôle <@&${s.role_id}>.`));
      const msg = await toggle(s, i.user.id, true);
      await refreshSession(s.id).catch(() => undefined);
      return show(i, detailPayload(sessions.get(s.id)!, i.member, msg));
    }
    case 'leave': {
      const msg = await toggle(s, i.user.id, false);
      await refreshSession(s.id).catch(() => undefined);
      return show(i, detailPayload(sessions.get(s.id)!, i.member, msg));
    }
    case 'confirm': {
      const ok = sessions.confirm(s.id, i.user.id);
      await refreshSession(s.id).catch(() => undefined);
      return show(i, detailPayload(sessions.get(s.id)!, i.member, ok ? '✅ Merci, ta présence est confirmée !' : 'Rien à confirmer.'));
    }
  }
}

export const sessionBoardModule: BotModule = {
  name: 'sessionboard',
  components: [{ prefix: P, handle }],
};

export const __testing = { detailPayload };
