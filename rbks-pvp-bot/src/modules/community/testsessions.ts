import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { COLORS, SESSION_STATUS } from '../../config/constants';
import { db } from '../../db';
import type { BotModule, ComponentInteraction, SlashCommand } from '../../bot/types';
import { registerDmButton } from '../../bot/registry';
import { cid } from '../../bot/types';
import { deferEphemeral, ephemeral, fail, requireFeature } from '../../bot/reply';
import { brandEmbed, warnEmbed } from '../../bot/ui/embeds';
import { fetchMessage, fetchTextChannel, upsertMessage } from '../../bot/messages';
import { getGuild, tryGetGuild } from '../../bot/client';
import { channelId } from '../../core/resources';
import { getSetting, setSetting } from '../../core/settings';
import { withLock } from '../../core/guards';
import { discordTs, formatDate, formatDuration, parseDate } from '../../core/time';
import { normalizeName, truncate } from '../../core/text';
import { childLogger } from '../../core/logger';
import { audit } from '../audit/audit';
import { progress } from '../../core/progress';
import { notificationRoleId } from '../notifications';
import { newTesterRoleId } from './testerRoles';

const log = childLogger('testsessions');

export interface TestSession {
  id: number;
  name: string;
  description: string;
  starts_at: number;
  duration_minutes: number | null;
  slots: number;
  role_id: string | null;
  channel_id: string | null;
  message_id: string | null;
  status: 'scheduled' | 'live' | 'ended' | 'cancelled';
  reminder_sent: number;
  created_by: string | null;
  created_at: number;
  update_note: string | null;
  updated_at: number | null;
  priority_new: number;
}

interface Participant {
  user_id: string;
  status: 'registered' | 'waitlist';
  created_at: number;
  confirmed_at: number | null;
  reminded_at: number | null;
}

/** Nouveau testeur = a le rôle « Nouveau testeur » (configuré ou détecté par son nom). */
export function isNewTester(userId: string): boolean {
  const role = newTesterRoleId();
  return !!role && !!tryGetGuild()?.members.cache.get(userId)?.roles.cache.has(role);
}

/** Liste d'attente dans l'ordre de passage : les nouveaux testeurs d'abord si la session leur donne la priorité. */
export function orderedWaitlist(s: Pick<TestSession, 'id' | 'priority_new'>): Participant[] {
  const list = sessions.participants(s.id).filter((p) => p.status === 'waitlist');
  if (!s.priority_new) return list;
  return [...list.filter((p) => isNewTester(p.user_id)), ...list.filter((p) => !isNewTester(p.user_id))];
}

export const sessions = {
  get: (id: number) => db().prepare('SELECT * FROM test_sessions WHERE id = ?').get(id) as TestSession | undefined,
  list(limit = 50): TestSession[] {
    return db().prepare('SELECT * FROM test_sessions ORDER BY starts_at DESC LIMIT ?').all(limit) as TestSession[];
  },
  upcoming(): TestSession[] {
    return db().prepare("SELECT * FROM test_sessions WHERE status IN ('scheduled','live') ORDER BY starts_at").all() as TestSession[];
  },
  create(s: { name: string; description: string; starts_at: number; duration_minutes: number | null; slots: number; role_id: string | null; channel_id: string | null; created_by: string; priority_new?: boolean }): number {
    return Number(
      db()
        .prepare('INSERT INTO test_sessions (name, description, starts_at, duration_minutes, slots, role_id, channel_id, created_by, created_at, priority_new) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(s.name, s.description, s.starts_at, s.duration_minutes, s.slots, s.role_id, s.channel_id, s.created_by, Date.now(), s.priority_new ? 1 : 0).lastInsertRowid,
    );
  },
  setMessage: (id: number, ch: string, msg: string) => db().prepare('UPDATE test_sessions SET channel_id = ?, message_id = ? WHERE id = ?').run(ch, msg, id),
  /** Modifie les champs indiqués (colonnes autorisées uniquement). */
  update(id: number, patch: Partial<Pick<TestSession, 'name' | 'description' | 'starts_at' | 'duration_minutes' | 'slots' | 'role_id' | 'update_note' | 'reminder_sent' | 'priority_new'>>): void {
    const allowed = new Set(['name', 'description', 'starts_at', 'duration_minutes', 'slots', 'role_id', 'update_note', 'reminder_sent', 'priority_new']);
    const entries = Object.entries(patch).filter(([k, v]) => v !== undefined && allowed.has(k));
    if (!entries.length) return;
    db()
      .prepare(`UPDATE test_sessions SET ${entries.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...(entries.map(([, v]) => v) as never[]), Date.now(), id);
  },
  setStatus: (id: number, status: TestSession['status']) => db().prepare('UPDATE test_sessions SET status = ? WHERE id = ?').run(status, id),
  markReminded: (id: number) => db().prepare('UPDATE test_sessions SET reminder_sent = 1 WHERE id = ?').run(id),
  participants: (id: number) => db().prepare('SELECT user_id, status, created_at, confirmed_at, reminded_at FROM test_session_participants WHERE session_id = ? ORDER BY created_at').all(id) as Participant[],
  count: () => (db().prepare('SELECT COUNT(*) n FROM test_sessions').get() as { n: number }).n,
  markParticipantReminded: (id: number, userId: string) => db().prepare('UPDATE test_session_participants SET reminded_at = ? WHERE session_id = ? AND user_id = ?').run(Date.now(), id, userId),
  /** Confirmation de présence (inscrits uniquement). */
  confirm: (id: number, userId: string) =>
    db().prepare("UPDATE test_session_participants SET confirmed_at = ? WHERE session_id = ? AND user_id = ? AND status = 'registered'").run(Date.now(), id, userId).changes === 1,
  participant: (id: number, userId: string) =>
    db().prepare('SELECT user_id, status, created_at, confirmed_at, reminded_at FROM test_session_participants WHERE session_id = ? AND user_id = ?').get(id, userId) as Participant | undefined,
};

export function sessionPayload(s: TestSession) {
  const parts = sessions.participants(s.id);
  const registered = parts.filter((p) => p.status === 'registered');
  const waitlist = orderedWaitlist(s);
  const st = SESSION_STATUS[s.status];
  const e = brandEmbed({ title: `🎮 ${s.name}`, description: s.description || undefined, color: s.status === 'scheduled' ? COLORS.info : st.color, footerExtra: `Session n°${s.id}` }).addFields(
    { name: 'Date', value: `${discordTs(s.starts_at, 'F')}\n${discordTs(s.starts_at, 'R')}`, inline: true },
    { name: 'Durée', value: s.duration_minutes ? formatDuration(s.duration_minutes * 6e4) : '—', inline: true },
    { name: 'Statut', value: `${st.emoji} ${st.label}`, inline: true },
    { name: 'Places', value: `${registered.length} / ${s.slots} (${Math.max(0, s.slots - registered.length)} restante(s))`, inline: true },
    { name: 'Accès', value: `${s.role_id ? `<@&${s.role_id}>` : 'Tout le monde'}${s.priority_new ? '\n⭐ Priorité aux nouveaux testeurs' : ''}`, inline: true },
    { name: '​', value: '​', inline: true },
    {
      name: `Inscrits (${registered.length})${registered.some((p) => p.confirmed_at) ? ` — ✅ ${registered.filter((p) => p.confirmed_at).length} confirmé(s)` : ''}`,
      value: truncate(registered.map((p, i) => `${i + 1}. <@${p.user_id}>${p.confirmed_at ? ' ✅' : p.reminded_at ? ' ⏳' : ''}`).join('\n') || '—', 1024),
    },
  );
  if (waitlist.length) e.addFields({ name: `Liste d’attente (${waitlist.length})`, value: truncate(waitlist.map((p, i) => `${i + 1}. <@${p.user_id}>`).join('\n'), 1024) });
  if (s.update_note) e.addFields({ name: '📝 Mise à jour', value: truncate(`${s.update_note}${s.updated_at ? ` (${discordTs(s.updated_at, 'R')})` : ''}`, 1024) });
  const open = s.status === 'scheduled';
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(cid('ts', 'join', s.id)).setLabel(registered.length >= s.slots ? 'Liste d’attente' : 'S’inscrire').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(!open),
    new ButtonBuilder().setCustomId(cid('ts', 'leave', s.id)).setLabel('Se désinscrire').setEmoji('❌').setStyle(ButtonStyle.Secondary).setDisabled(!open),
  );
  return { embeds: [e], components: [row] };
}

// ───────────── Panneau des sessions (un message permanent, mis à jour) ─────────────

const changeListeners: (() => void)[] = [];
/** Le panneau des sessions s'abonne ici : chaque inscription, annulation ou changement d'état le met à jour. */
export function onSessionsChanged(fn: () => void): void {
  changeListeners.push(fn);
}
/** Publication immédiate du panneau (fournie par le module du panneau, pour éviter une dépendance circulaire). */
let boardPublisher: (() => Promise<{ channelId: string; messageId: string } | null>) | null = null;
export function setBoardPublisher(fn: typeof boardPublisher): void {
  boardPublisher = fn;
}

const endedListeners: ((s: TestSession) => Promise<void> | void)[] = [];
/** Appelé quand une session passe à « terminée » (confirmation des nouveaux testeurs présents). */
export function onSessionEnded(fn: (s: TestSession) => Promise<void> | void): void {
  endedListeners.push(fn);
}

export function sessionsChanged(): void {
  for (const fn of changeListeners) {
    try {
      fn();
    } catch {
      /* sans effet sur l'appelant */
    }
  }
}

/** Salon du panneau : choisi avec /session panneau ou /admin salon, sinon un seul salon textuel dont le nom contient « session ». */
export function sessionBoardChannelId(): string | null {
  const configured = getSetting('channels.overrides')['sessions'];
  if (configured) return configured;
  const guild = tryGetGuild();
  if (!guild) return null;
  const found = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildText && normalizeName(c.name).includes('session'));
  return found.length === 1 ? found[0].id : null;
}

export async function refreshSession(id: number): Promise<void> {
  sessionsChanged();
  const s = sessions.get(id);
  if (!s?.message_id) return;
  const msg = await fetchMessage(s.channel_id, s.message_id);
  await msg?.edit({ ...sessionPayload(s), allowedMentions: { parse: [] } }).catch((e) => log.warn({ err: e }, 'Mise à jour session impossible'));
}

/**
 * channel_id null = mode panneau : la session apparaît uniquement dans le panneau des sessions (aucun message séparé).
 * Un salon précis = ancien fonctionnement (un message par session).
 */
export async function createSession(input: { name: string; description: string; starts_at: number; duration_minutes: number | null; slots: number; role_id: string | null; channel_id: string | null; created_by: string; ping: boolean; priority_new?: boolean; mention_role_id?: string | null }): Promise<TestSession> {
  const board = input.channel_id ? null : sessionBoardChannelId();
  const target = input.channel_id ?? board ?? channelId('testers');
  if (!target) throw new Error('Aucun salon pour les sessions : configure le panneau avec /session panneau.');
  const id = sessions.create({ ...input, channel_id: target });
  const s = sessions.get(id)!;
  const pingRoles = [...new Set([input.ping ? notificationRoleId('sessions') : null, input.mention_role_id ?? null].filter((x): x is string => !!x))];
  const pingRole = pingRoles.length ? pingRoles.map((r) => `<@&${r}>`).join(' ') : null;
  if (board) {
    // Mention brève (le panneau, modifié, ne peut pas notifier), supprimée au bout de 2 h pour ne pas encombrer le salon.
    if (pingRole) {
      const ch = await fetchTextChannel(board);
      const msg = await ch
        ?.send({ content: `${pingRole} 🎮 Nouvelle session de test : **${s.name}** — ${discordTs(s.starts_at, 'F')}${s.priority_new ? ' (⭐ priorité aux nouveaux testeurs)' : ''}. Inscris-toi avec le panneau ci-dessus !`, allowedMentions: { roles: pingRoles } })
        .catch(() => null);
      if (msg) setTimeout(() => void msg.delete().catch(() => undefined), 2 * 3600_000).unref?.();
    }
    sessionsChanged();
  } else {
    const loc = await upsertMessage(target, {}, { ...sessionPayload(s), content: pingRole ?? undefined, allowedMentions: { roles: pingRoles } });
    sessions.setMessage(id, loc.channelId, loc.messageId);
    sessionsChanged();
  }
  await audit({ type: 'community', action: 'session_create', actorId: input.created_by, target: `Session n°${id}`, message: `Session de test « ${s.name} » planifiée le ${discordTs(s.starts_at, 'F')}.` });
  return sessions.get(id)!;
}

export async function cancelSession(id: number, actorId: string): Promise<void> {
  const s = sessions.get(id);
  if (!s || s.status === 'cancelled' || s.status === 'ended') return;
  sessions.setStatus(id, 'cancelled');
  await refreshSession(id);
  const guild = getGuild();
  for (const p of sessions.participants(id)) {
    const m = await guild.members.fetch(p.user_id).catch(() => null);
    await m?.send({ embeds: [warnEmbed(`La session de test **${s.name}** prévue ${discordTs(s.starts_at, 'F')} est annulée.`)] }).catch(() => undefined);
  }
  await audit({ type: 'community', action: 'session_cancel', actorId, target: `Session n°${id}`, message: `Session de test « ${s.name} » annulée.` });
}

// ───────────── Modification d'une session (/session modifier) ─────────────

export interface SessionEdit {
  name?: string;
  description?: string;
  starts_at?: number;
  duration_minutes?: number | null;
  slots?: number;
  role_id?: string | null;
  priority_new?: number;
}

export interface SessionEditResult {
  changes: string[];
  promoted: string[];
  demoted: string[];
  notified: number;
  failed: string[];
}

/**
 * Applique les modifications, rééquilibre les places (liste d'attente ↔ inscrits), remet les confirmations
 * à zéro si la date change, met à jour le panneau et prévient les participants en MP.
 */
export async function editSession(id: number, edit: SessionEdit, opts: { actorId: string; reason: string | null; notify: boolean }): Promise<SessionEditResult> {
  return withLock(`ts:${id}`, async () => {
    const s = sessions.get(id);
    if (!s) throw new Error('Session introuvable.');
    if (s.status === 'ended' || s.status === 'cancelled') throw new Error('Cette session est terminée ou annulée : elle ne peut plus être modifiée.');
    if (edit.starts_at !== undefined && s.status === 'live') throw new Error('La session a déjà commencé : sa date ne peut plus changer.');

    const changes: string[] = [];
    if (edit.name !== undefined && edit.name !== s.name) changes.push(`Nom : ${s.name} → **${edit.name}**`);
    if (edit.starts_at !== undefined && edit.starts_at !== s.starts_at) changes.push(`Date : ${discordTs(s.starts_at, 'F')} → **${discordTs(edit.starts_at, 'F')}**`);
    if (edit.slots !== undefined && edit.slots !== s.slots) changes.push(`Places : ${s.slots} → **${edit.slots}**`);
    if (edit.duration_minutes !== undefined && edit.duration_minutes !== s.duration_minutes) {
      const f = (m: number | null) => (m ? formatDuration(m * 6e4) : 'non précisée');
      changes.push(`Durée : ${f(s.duration_minutes)} → **${f(edit.duration_minutes)}**`);
    }
    if (edit.role_id !== undefined && edit.role_id !== s.role_id) changes.push(`Accès : ${s.role_id ? `<@&${s.role_id}>` : 'tout le monde'} → **${edit.role_id ? `<@&${edit.role_id}>` : 'tout le monde'}**`);
    if (edit.description !== undefined && edit.description !== s.description) changes.push('Description mise à jour');
    if (edit.priority_new !== undefined && edit.priority_new !== s.priority_new) changes.push(edit.priority_new ? '⭐ Priorité aux nouveaux testeurs **activée**' : 'Priorité aux nouveaux testeurs désactivée');
    if (!changes.length && !opts.reason) throw new Error('Aucune modification : indique au moins un champ à changer, ou une raison.');

    const dateChanged = edit.starts_at !== undefined && edit.starts_at !== s.starts_at;
    sessions.update(id, {
      ...edit,
      update_note: opts.reason ?? (changes.length ? s.update_note : null),
      ...(dateChanged ? { reminder_sent: 0 } : {}),
    });
    // Nouvelle date : on redemande à chacun s'il est disponible.
    if (dateChanged) db().prepare('UPDATE test_session_participants SET confirmed_at = NULL, reminded_at = NULL WHERE session_id = ?').run(id);

    // Rééquilibrage des places : la liste d'attente avance, ou les derniers inscrits y repassent en tête.
    const promoted: string[] = [];
    const demoted: string[] = [];
    const after = sessions.get(id)!;
    const registered = sessions.participants(id).filter((p) => p.status === 'registered');
    if (registered.length > after.slots) {
      for (const p of registered.slice(after.slots).reverse()) {
        db().prepare("UPDATE test_session_participants SET status = 'waitlist', confirmed_at = NULL WHERE session_id = ? AND user_id = ?").run(id, p.user_id);
        demoted.push(p.user_id);
      }
    } else {
      const free = after.slots - registered.length;
      for (const p of orderedWaitlist(after).slice(0, free)) {
        db().prepare("UPDATE test_session_participants SET status = 'registered' WHERE session_id = ? AND user_id = ?").run(id, p.user_id);
        promoted.push(p.user_id);
      }
    }
    await refreshSession(id);

    // Messages privés : chacun reçoit ce qui le concerne.
    const result: SessionEditResult = { changes, promoted, demoted, notified: 0, failed: [] };
    const fresh = sessions.get(id)!;
    const guild = tryGetGuild();
    const summary = `${changes.length ? changes.map((c) => `• ${c}`).join('\n') : ''}${opts.reason ? `\n\n📝 **Raison :** ${opts.reason}` : ''}`.trim();
    const targets = sessions.participants(id);
    for (const p of targets) {
      const isPromoted = promoted.includes(p.user_id);
      const isDemoted = demoted.includes(p.user_id);
      if (!opts.notify && !isPromoted && !isDemoted) continue;
      const member = guild ? await guild.members.fetch(p.user_id).catch(() => null) : null;
      if (!member) {
        result.failed.push(p.user_id);
        continue;
      }
      let payload;
      if (isPromoted) {
        payload = { embeds: [brandEmbed({ title: '🎮 Une place s’est libérée !', description: `Le nombre de places de **${fresh.name}** a augmenté : tu passes de la liste d’attente aux **inscrits** (${discordTs(fresh.starts_at, 'F')}).${summary ? `\n\n${summary}` : ''}` })] };
      } else if (isDemoted) {
        payload = { embeds: [warnEmbed(`Le nombre de places de **${fresh.name}** a été réduit : tu repasses en **tête de la liste d’attente**. Tu seras prévenu(e) si une place se libère.${summary ? `\n\n${summary}` : ''}`, 'Session de test modifiée')] };
      } else if (dateChanged && p.status === 'registered') {
        // Nouvelle date : demande de confirmation avec les boutons « Je serai là / Je ne peux plus ».
        payload = reminderPayload(fresh, `🛠️ **La session a été modifiée.**\n${summary}`);
      } else {
        payload = { embeds: [brandEmbed({ title: `🛠️ Session de test modifiée : ${fresh.name}`, description: `${summary}\n\n📅 ${discordTs(fresh.starts_at, 'F')} (${discordTs(fresh.starts_at, 'R')})` })] };
      }
      const ok = await member.send(payload).then(() => true).catch(() => false);
      if (ok) result.notified++;
      else result.failed.push(p.user_id);
      await new Promise((r) => setTimeout(r, REMINDER_DELAY_MS));
    }
    await audit({
      type: 'community',
      action: 'session_edit',
      actorId: opts.actorId,
      target: `Session n°${id}`,
      message: `Session « ${fresh.name} » modifiée : ${changes.join(' ; ') || 'raison ajoutée'}${opts.reason ? ` — raison : ${opts.reason}` : ''}.`,
    });
    return result;
  });
}

/** Inscription/désinscription atomique, avec promotion automatique de la liste d'attente. */
export async function toggle(s: TestSession, userId: string, join: boolean): Promise<string> {
  return withLock(`ts:${s.id}`, async () => {
    const existing = db().prepare('SELECT status FROM test_session_participants WHERE session_id = ? AND user_id = ?').get(s.id, userId) as { status: string } | undefined;
    if (join) {
      if (existing) return existing.status === 'registered' ? 'Tu es déjà inscrit(e).' : 'Tu es déjà sur la liste d’attente.';
      const count = sessions.participants(s.id).filter((p) => p.status === 'registered').length;
      const status = count >= s.slots ? 'waitlist' : 'registered';
      db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, ?, ?, ?)').run(s.id, userId, status, Date.now());
      return status === 'registered' ? `✅ Inscription confirmée pour **${s.name}** (${discordTs(s.starts_at, 'F')}). Tu recevras un rappel.` : '⏳ La session est complète : tu es sur la liste d’attente. Tu seras prévenu(e) si une place se libère.';
    }
    if (!existing) return 'Tu n’es pas inscrit(e) à cette session.';
    db().prepare('DELETE FROM test_session_participants WHERE session_id = ? AND user_id = ?').run(s.id, userId);
    if (existing.status === 'registered') {
      const next = orderedWaitlist(s)[0];
      if (next) {
        db().prepare("UPDATE test_session_participants SET status = 'registered' WHERE session_id = ? AND user_id = ?").run(s.id, next.user_id);
        const m = await tryGetGuild()?.members.fetch(next.user_id).catch(() => null);
        await m?.send({ embeds: [brandEmbed({ title: '🎮 Une place s’est libérée !', description: `Tu es maintenant inscrit(e) à la session **${s.name}** (${discordTs(s.starts_at, 'F')}).` })] }).catch(() => undefined);
      }
    }
    return 'Tu es désinscrit(e).';
  });
}

/** Tâche planifiée : rappels, passage en direct puis fin des sessions. */
export async function tickSessions(): Promise<void> {
  const now = Date.now();
  const reminder = getSetting('testsessions.reminderMinutes') * 6e4;
  for (const s of sessions.upcoming()) {
    try {
      if (s.status === 'scheduled' && !s.reminder_sent && s.starts_at - reminder <= now && s.starts_at > now - 5 * 6e4) {
        sessions.markReminded(s.id);
        const parts = sessions.participants(s.id).filter((p) => p.status === 'registered');
        const guild = getGuild();
        for (const p of parts) {
          const m = await guild.members.fetch(p.user_id).catch(() => null);
          await m
            ?.send({ embeds: [brandEmbed({ title: '⏰ Rappel : session de test', description: `**${s.name}** commence ${discordTs(s.starts_at, 'R')}.${channelId('test_voice') ? `\nRejoins le salon vocal <#${channelId('test_voice')}>.` : ''}` })] })
            .catch(() => undefined);
        }
        const ch = await fetchTextChannel(s.channel_id);
        // En mode panneau (pas de message de session), le rappel passe uniquement en MP : pas de message dans le salon.
        if (ch && parts.length && s.message_id) await ch.send({ content: `⏰ **${s.name}** commence ${discordTs(s.starts_at, 'R')} ! ${parts.map((p) => `<@${p.user_id}>`).join(' ')}`.slice(0, 2000), allowedMentions: { users: parts.map((p) => p.user_id) } });
      }
      if (s.status === 'scheduled' && s.starts_at <= now) {
        sessions.setStatus(s.id, 'live');
        await refreshSession(s.id);
      } else if (s.status === 'live' && now >= s.starts_at + (s.duration_minutes ?? 120) * 6e4) {
        sessions.setStatus(s.id, 'ended');
        progress(...sessions.participants(s.id).filter((x) => x.status === 'registered').map((x) => x.user_id));
        await refreshSession(s.id);
        for (const fn of endedListeners) await Promise.resolve(fn(sessions.get(s.id)!)).catch((e) => log.warn({ err: e }, 'Traitement de fin de session impossible'));
      }
    } catch (e) {
      log.warn({ err: e, session: s.id }, 'Traitement de session impossible');
    }
  }
}

// ───────────── /session rappel : confirmation de présence en MP ─────────────

export const REMINDER_DELAY_MS = 1000;

export function reminderPayload(s: TestSession, customMessage?: string | null) {
  const e = brandEmbed({
    title: `🎮 Session de test : ${s.name}`,
    description:
      (customMessage ? `${customMessage}\n\n` : '') +
      `Tu es inscrit(e) à la session **${s.name}** prévue ${discordTs(s.starts_at, 'F')} (${discordTs(s.starts_at, 'R')}).\n\n**Es-tu toujours disponible ?** Si tu ne peux plus venir, clique sur « Je ne peux plus » : ta place sera donnée à la personne suivante sur la liste d’attente.`,
  });
  return {
    embeds: [e],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(cid('tsdm', 'yes', s.id)).setLabel('Je serai là').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(cid('tsdm', 'no', s.id)).setLabel('Je ne peux plus').setEmoji('❌').setStyle(ButtonStyle.Danger),
      ),
    ],
  };
}

export interface ReminderReport {
  sent: number;
  failed: string[];
  alreadyConfirmed: number;
}

/** Envoie la demande de confirmation aux inscrits (par défaut : seulement ceux qui n'ont pas encore confirmé). */
export async function sendReminders(s: TestSession, opts: { message?: string | null; includeConfirmed?: boolean; onProgress?: (done: number, total: number) => unknown } = {}): Promise<ReminderReport> {
  const registered = sessions.participants(s.id).filter((p) => p.status === 'registered');
  const targets = registered.filter((p) => opts.includeConfirmed || !p.confirmed_at);
  const report: ReminderReport = { sent: 0, failed: [], alreadyConfirmed: registered.length - targets.length };
  const guild = getGuild();
  let done = 0;
  for (const p of targets) {
    const member = await guild.members.fetch(p.user_id).catch(() => null);
    const ok = member ? await member.send(reminderPayload(s, opts.message)).then(() => true).catch(() => false) : false;
    if (ok) {
      report.sent++;
      sessions.markParticipantReminded(s.id, p.user_id);
    } else report.failed.push(p.user_id);
    if (++done % 5 === 0) await Promise.resolve(opts.onProgress?.(done, targets.length)).catch(() => undefined);
    if (done < targets.length) await new Promise((r) => setTimeout(r, REMINDER_DELAY_MS));
  }
  await refreshSession(s.id).catch(() => undefined);
  return report;
}

/** Réponse du joueur, depuis ses messages privés. */
export async function handleReminderAnswer(userId: string, sessionId: number, answer: 'yes' | 'no'): Promise<{ text: string; ok: boolean }> {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false, text: 'Cette session n’existe plus.' };
  if (s.status !== 'scheduled') return { ok: false, text: `La session **${s.name}** n’est plus ouverte (${SESSION_STATUS[s.status].label.toLowerCase()}).` };
  const p = sessions.participant(s.id, userId);
  if (!p) return { ok: false, text: `Tu n’es plus inscrit(e) à la session **${s.name}**.` };
  if (answer === 'yes') {
    if (p.status !== 'registered') return { ok: false, text: 'Tu es sur la liste d’attente : tu seras prévenu(e) si une place se libère.' };
    sessions.confirm(s.id, userId);
    await refreshSession(s.id).catch(() => undefined);
    return { ok: true, text: `✅ Merci ! Ta présence à **${s.name}** est confirmée (${discordTs(s.starts_at, 'F')}). Tu recevras un rappel juste avant.` };
  }
  await toggle(s, userId, false);
  await refreshSession(s.id).catch(() => undefined);
  await audit({ type: 'community', action: 'session_decline', actorId: userId, target: `Session n°${s.id}`, message: `<@${userId}> ne peut plus venir à « ${s.name} » : place libérée.` });
  return { ok: true, text: `C’est noté : tu es désinscrit(e) de **${s.name}** et ta place a été donnée à la liste d’attente. Merci d’avoir prévenu !` };
}

registerDmButton('tsdm', async (i, action, args) => {
  if (action !== 'yes' && action !== 'no') return;
  const res = await handleReminderAnswer(i.user.id, Number(args[0]), action);
  await i.update({ embeds: [...i.message.embeds.slice(0, 1).map((e) => EmbedBuilder.from(e)), brandEmbed({ description: res.text, color: res.ok ? (action === 'yes' ? COLORS.success : COLORS.muted) : COLORS.warning, timestamp: false })], components: [] });
});

const rappelCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('rappel')
    .setDescription('Demander en MP aux inscrits d’une session de test s’ils sont toujours disponibles')
    .addIntegerOption((o) => o.setName('session').setDescription('Session de test').setRequired(true).setAutocomplete(true))
    .addStringOption((o) => o.setName('message').setDescription('Message en plus (facultatif)').setMaxLength(1000))
    .addBooleanOption((o) => o.setName('tous').setDescription('Renvoyer aussi à ceux qui ont déjà confirmé (par défaut : non)')),
  feature: 'testsessions.manage',
  category: '💬 Communauté',
  help: [{ usage: '/rappel <session> [message]', description: 'Demander aux inscrits de confirmer leur présence (MP avec boutons)', feature: 'testsessions.manage' }],
  async autocomplete(i) {
    const q = String(i.options.getFocused()).toLowerCase();
    await i.respond(
      sessions
        .upcoming()
        .filter((s) => s.status === 'scheduled' && (`${s.id} ${s.name}`.toLowerCase().includes(q)))
        .slice(0, 25)
        .map((s) => {
          const n = sessions.participants(s.id).filter((p) => p.status === 'registered').length;
          return { name: truncate(`n°${s.id} — ${s.name} (${formatDate(s.starts_at)}, ${n} inscrit(s))`, 100), value: s.id };
        }),
    );
  },
  async execute(i) {
    const s = sessions.get(i.options.getInteger('session', true));
    if (!s) return fail(i, 'Session introuvable.');
    if (s.status !== 'scheduled') return fail(i, 'Cette session n’est plus ouverte.');
    const registered = sessions.participants(s.id).filter((p) => p.status === 'registered');
    if (!registered.length) return fail(i, 'Personne n’est inscrit à cette session.');
    await deferEphemeral(i);
    const report = await sendReminders(s, {
      message: i.options.getString('message'),
      includeConfirmed: i.options.getBoolean('tous') ?? false,
      onProgress: (done, total) => i.editReply({ embeds: [brandEmbed({ description: `📨 Envoi des rappels… ${done}/${total}`, timestamp: false })] }),
    });
    await audit({ type: 'community', action: 'session_reminder', actorId: i.user.id, target: `Session n°${s.id}`, message: `/session rappel « ${s.name} » : ${report.sent} MP envoyé(s), ${report.failed.length} échec(s).` });
    const e = brandEmbed({
      title: `📨 Rappels envoyés — ${s.name}`,
      description:
        `✅ **${report.sent}** message(s) envoyé(s)` +
        (report.alreadyConfirmed ? `\n👍 ${report.alreadyConfirmed} inscrit(s) avaient déjà confirmé (non relancés)` : '') +
        (report.failed.length ? `\n❌ **${report.failed.length}** MP impossible(s) (messages privés fermés) : ${truncate(report.failed.map((u) => `<@${u}>`).join(', '), 1500)}` : '') +
        '\n\nLes réponses s’affichent sur le message de la session : ✅ confirmé, ⏳ en attente de réponse. Ceux qui se désistent libèrent automatiquement leur place.',
      color: report.failed.length ? COLORS.warning : COLORS.success,
    });
    return i.editReply({ embeds: [e] });
  },
};

export const testSessionsModule: BotModule = {
  name: 'testsessions',
  components: [
    {
      prefix: 'ts',
      async handle(i: ComponentInteraction, action, args) {
        const s = sessions.get(Number(args[0]));
        if (!s) return fail(i, 'Session introuvable.');
        if (action === 'cancelok') {
          if (!(await requireFeature(i, 'testsessions.manage')) || !i.isButton()) return;
          await i.update({ embeds: [warnEmbed('Annulation…')], components: [] });
          await cancelSession(s.id, i.user.id);
          return i.editReply({ embeds: [warnEmbed(`Session « ${s.name} » annulée, participants prévenus.`)] });
        }
        if (s.status !== 'scheduled') return fail(i, 'Les inscriptions sont closes pour cette session.');
        if (action === 'join' && s.role_id && !i.member.roles.cache.has(s.role_id)) return fail(i, `Cette session est réservée au rôle <@&${s.role_id}>.`);
        const msg = await toggle(s, i.user.id, action === 'join');
        await refreshSession(s.id);
        return ephemeral(i, brandEmbed({ description: msg, timestamp: false }));
      },
    },
  ],
  commands: [
    rappelCommand,
    {
      data: new SlashCommandBuilder()
        .setName('testsession')
        .setDescription('Sessions de test')
        .addSubcommand((s) =>
          s
            .setName('create')
            .setDescription('Planifier une session de test')
            .addStringOption((o) => o.setName('nom').setDescription('Nom de la session').setRequired(true).setMaxLength(100))
            .addStringOption((o) => o.setName('date').setDescription('Date et heure (JJ/MM/AAAA HH:MM)').setRequired(true).setMaxLength(20))
            .addIntegerOption((o) => o.setName('places').setDescription('Nombre de places').setRequired(true).setMinValue(1).setMaxValue(500))
            .addStringOption((o) => o.setName('description').setDescription('Description').setMaxLength(1500))
            .addIntegerOption((o) => o.setName('duree').setDescription('Durée en minutes').setMinValue(5).setMaxValue(1440))
            .addRoleOption((o) => o.setName('role').setDescription('Rôle autorisé à s’inscrire (ex. 🧪 Testeur)'))
            .addChannelOption((o) => o.setName('salon').setDescription('Message séparé dans ce salon (par défaut : uniquement dans le panneau des sessions)').addChannelTypes(ChannelType.GuildText))
            .addBooleanOption((o) => o.setName('notifier').setDescription('Mentionner le rôle « Sessions de test »'))
            .addRoleOption((o) => o.setName('mention').setDescription('Mentionner aussi ce rôle (ex. @Nouveau testeur)'))
            .addBooleanOption((o) => o.setName('priorite_nouveaux').setDescription('Liste d’attente : les nouveaux testeurs passent devant')),
        )
        .addSubcommand((s) => s.setName('list').setDescription('Sessions à venir'))
        .addSubcommand((s) =>
          s
            .setName('panneau')
            .setDescription('Publier le panneau permanent des sessions (inscriptions, clé, notifications)')
            .addChannelOption((o) => o.setName('salon').setDescription('Salon du panneau (à choisir la première fois)').addChannelTypes(ChannelType.GuildText)),
        )
        .addSubcommand((s) => s.setName('cancel').setDescription('Annuler une session').addIntegerOption((o) => o.setName('id').setDescription('Session').setRequired(true).setMinValue(1).setAutocomplete(true)))
        .addSubcommand((s) =>
          s
            .setName('edit')
            .setDescription('Modifier une session (places, date, durée…) et prévenir les participants')
            .addIntegerOption((o) => o.setName('session').setDescription('Session à modifier').setRequired(true).setAutocomplete(true))
            .addIntegerOption((o) => o.setName('places').setDescription('Nouveau nombre de places').setMinValue(1).setMaxValue(500))
            .addStringOption((o) => o.setName('date').setDescription('Nouvelle date et heure (JJ/MM/AAAA HH:MM)').setMaxLength(20))
            .addIntegerOption((o) => o.setName('duree').setDescription('Nouvelle durée en minutes').setMinValue(5).setMaxValue(1440))
            .addStringOption((o) => o.setName('nom').setDescription('Nouveau nom').setMaxLength(100))
            .addStringOption((o) => o.setName('description').setDescription('Nouvelle description').setMaxLength(1500))
            .addRoleOption((o) => o.setName('role').setDescription('Réserver la session à ce rôle'))
            .addBooleanOption((o) => o.setName('ouvrir_a_tous').setDescription('Retirer la restriction de rôle'))
            .addBooleanOption((o) => o.setName('priorite_nouveaux').setDescription('Liste d’attente : les nouveaux testeurs passent devant'))
            .addStringOption((o) => o.setName('raison').setDescription('Raison du changement (affichée sur la session et dans les MP)').setMaxLength(300))
            .addBooleanOption((o) => o.setName('notifier').setDescription('Prévenir les participants en MP (par défaut : oui)')),
        ),
      feature: 'testsessions.manage',
      category: '💬 Communauté',
      help: [
        { usage: '/testsession create|list|cancel|panneau', description: 'Organiser des sessions de test (panneau permanent avec /session panneau)', feature: 'testsessions.manage' },
        { usage: '/testsession edit <session> [places] [date] [duree] [raison]…', description: 'Modifier une session et prévenir les participants', feature: 'testsessions.manage' },
      ],
      async autocomplete(i) {
        const q = String(i.options.getFocused()).toLowerCase();
        await i.respond(
          sessions
            .upcoming()
            .filter((s) => `${s.id} ${s.name}`.toLowerCase().includes(q))
            .slice(0, 25)
            .map((s) => {
              const n = sessions.participants(s.id).filter((p) => p.status === 'registered').length;
              return { name: truncate(`n°${s.id} — ${s.name} (${formatDate(s.starts_at)}) • ${n}/${s.slots} inscrits`, 100), value: s.id };
            }),
        );
      },
      async execute(i) {
        const sub = i.options.getSubcommand();
        if (sub === 'list') {
          const list = sessions.upcoming();
          const e = brandEmbed({ title: '🎮 Sessions de test à venir', description: list.length ? undefined : 'Aucune session planifiée.' });
          for (const s of list.slice(0, 20)) {
            const n = sessions.participants(s.id).filter((p) => p.status === 'registered').length;
            e.addFields({ name: `n°${s.id} — ${s.name}`, value: `${discordTs(s.starts_at, 'F')} • ${n}/${s.slots} inscrits • ${SESSION_STATUS[s.status].label}` });
          }
          return ephemeral(i, e);
        }
        if (sub === 'panneau') {
          const ch = i.options.getChannel('salon');
          if (ch) setSetting('channels.overrides', { ...getSetting('channels.overrides'), sessions: ch.id });
          if (!sessionBoardChannelId()) return fail(i, 'Choisis le salon du panneau : `/session panneau salon:#ton-salon`.');
          await deferEphemeral(i);
          const loc = await boardPublisher?.();
          if (!loc) return fail(i, 'Publication impossible (le bot peut-il écrire dans ce salon ?).');
          await audit({ type: 'community', action: 'session_board', actorId: i.user.id, message: `Panneau des sessions de test publié dans <#${loc.channelId}>.` });
          return ephemeral(i, `Panneau des sessions publié dans <#${loc.channelId}>. Il se met à jour tout seul : les nouvelles sessions y apparaissent sans autre message.`);
        }
        if (sub === 'edit') {
          const s = sessions.get(i.options.getInteger('session', true));
          if (!s) return fail(i, 'Session introuvable : choisis-la dans la liste.');
          const edit: SessionEdit = {};
          const dateRaw = i.options.getString('date');
          if (dateRaw) {
            const d = parseDate(dateRaw);
            if (!d) return fail(i, 'Date invalide. Format attendu : JJ/MM/AAAA HH:MM');
            if (d < Date.now()) return fail(i, 'La nouvelle date est déjà passée.');
            edit.starts_at = d;
          }
          const places = i.options.getInteger('places');
          if (places !== null) edit.slots = places;
          const duree = i.options.getInteger('duree');
          if (duree !== null) edit.duration_minutes = duree;
          const nom = i.options.getString('nom')?.trim();
          if (nom) edit.name = nom;
          const desc = i.options.getString('description');
          if (desc !== null) edit.description = desc.trim();
          const role = i.options.getRole('role');
          if (role) edit.role_id = role.id;
          else if (i.options.getBoolean('ouvrir_a_tous')) edit.role_id = null;
          const prio = i.options.getBoolean('priorite_nouveaux');
          if (prio !== null) edit.priority_new = prio ? 1 : 0;
          await deferEphemeral(i);
          let res: SessionEditResult;
          try {
            res = await editSession(s.id, edit, { actorId: i.user.id, reason: i.options.getString('raison')?.trim() || null, notify: i.options.getBoolean('notifier') ?? true });
          } catch (e) {
            return fail(i, (e as Error).message);
          }
          const e = brandEmbed({
            title: `🛠️ Session modifiée — ${sessions.get(s.id)!.name}`,
            description:
              (res.changes.length ? res.changes.map((c) => `• ${c}`).join('\n') : '• Raison ajoutée') +
              (res.promoted.length ? `\n\n⬆️ Passés de la liste d’attente aux inscrits : ${res.promoted.map((u) => `<@${u}>`).join(', ')}` : '') +
              (res.demoted.length ? `\n\n⬇️ Repassés en liste d’attente (places réduites) : ${res.demoted.map((u) => `<@${u}>`).join(', ')}` : '') +
              (edit.starts_at !== undefined ? '\n\n📅 Nouvelle date : les confirmations ont été remises à zéro, les inscrits ont reçu les boutons « Je serai là / Je ne peux plus ».' : '') +
              `\n\n📨 ${res.notified} participant(s) prévenu(s) en MP${res.failed.length ? `, ${res.failed.length} injoignable(s) (MP fermés ou partis)` : ''}.`,
            color: COLORS.success,
          });
          return ephemeral(i, e);
        }
        if (sub === 'cancel') {
          const s = sessions.get(i.options.getInteger('id', true));
          if (!s) return fail(i, 'Session introuvable.');
          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(cid('ts', 'cancelok', s.id)).setLabel('Annuler la session').setStyle(ButtonStyle.Danger));
          return ephemeral(i, { embeds: [warnEmbed(`Annuler **${s.name}** ? Les inscrits seront prévenus en MP.`)], components: [row] });
        }
        const startsAt = parseDate(i.options.getString('date', true));
        if (!startsAt) return fail(i, 'Date invalide. Format attendu : JJ/MM/AAAA HH:MM');
        if (startsAt < Date.now()) return fail(i, 'La date est déjà passée.');
        const channel = i.options.getChannel('salon')?.id ?? (sessionBoardChannelId() ? null : (channelId('testers') ?? i.channelId));
        await deferEphemeral(i);
        const s = await createSession({
          name: i.options.getString('nom', true),
          description: i.options.getString('description') ?? '',
          starts_at: startsAt,
          duration_minutes: i.options.getInteger('duree'),
          slots: i.options.getInteger('places', true),
          role_id: i.options.getRole('role')?.id ?? null,
          channel_id: channel,
          created_by: i.user.id,
          ping: i.options.getBoolean('notifier') ?? false,
          mention_role_id: i.options.getRole('mention')?.id ?? null,
          priority_new: i.options.getBoolean('priorite_nouveaux') ?? false,
        });
        return ephemeral(i, s.message_id ? `Session **n°${s.id}** publiée dans <#${s.channel_id}>.` : `Session **n°${s.id}** ajoutée au panneau des sessions <#${s.channel_id}>.`);
      },
    },
  ],
};
