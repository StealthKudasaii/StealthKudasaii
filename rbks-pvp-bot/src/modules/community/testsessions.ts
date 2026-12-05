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
}

interface Participant {
  user_id: string;
  status: 'registered' | 'waitlist';
  created_at: number;
  confirmed_at: number | null;
  reminded_at: number | null;
}

export const sessions = {
  get: (id: number) => db().prepare('SELECT * FROM test_sessions WHERE id = ?').get(id) as TestSession | undefined,
  list(limit = 50): TestSession[] {
    return db().prepare('SELECT * FROM test_sessions ORDER BY starts_at DESC LIMIT ?').all(limit) as TestSession[];
  },
  upcoming(): TestSession[] {
    return db().prepare("SELECT * FROM test_sessions WHERE status IN ('scheduled','live') ORDER BY starts_at").all() as TestSession[];
  },
  create(s: { name: string; description: string; starts_at: number; duration_minutes: number | null; slots: number; role_id: string | null; channel_id: string | null; created_by: string }): number {
    return Number(
      db()
        .prepare('INSERT INTO test_sessions (name, description, starts_at, duration_minutes, slots, role_id, channel_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(s.name, s.description, s.starts_at, s.duration_minutes, s.slots, s.role_id, s.channel_id, s.created_by, Date.now()).lastInsertRowid,
    );
  },
  setMessage: (id: number, ch: string, msg: string) => db().prepare('UPDATE test_sessions SET channel_id = ?, message_id = ? WHERE id = ?').run(ch, msg, id),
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
  const waitlist = parts.filter((p) => p.status === 'waitlist');
  const st = SESSION_STATUS[s.status];
  const e = brandEmbed({ title: `🎮 ${s.name}`, description: s.description || undefined, color: s.status === 'scheduled' ? COLORS.info : st.color, footerExtra: `Session n°${s.id}` }).addFields(
    { name: 'Date', value: `${discordTs(s.starts_at, 'F')}\n${discordTs(s.starts_at, 'R')}`, inline: true },
    { name: 'Durée', value: s.duration_minutes ? formatDuration(s.duration_minutes * 6e4) : '—', inline: true },
    { name: 'Statut', value: `${st.emoji} ${st.label}`, inline: true },
    { name: 'Places', value: `${registered.length} / ${s.slots} (${Math.max(0, s.slots - registered.length)} restante(s))`, inline: true },
    { name: 'Accès', value: s.role_id ? `<@&${s.role_id}>` : 'Tout le monde', inline: true },
    { name: '​', value: '​', inline: true },
    {
      name: `Inscrits (${registered.length})${registered.some((p) => p.confirmed_at) ? ` — ✅ ${registered.filter((p) => p.confirmed_at).length} confirmé(s)` : ''}`,
      value: truncate(registered.map((p, i) => `${i + 1}. <@${p.user_id}>${p.confirmed_at ? ' ✅' : p.reminded_at ? ' ⏳' : ''}`).join('\n') || '—', 1024),
    },
  );
  if (waitlist.length) e.addFields({ name: `Liste d’attente (${waitlist.length})`, value: truncate(waitlist.map((p, i) => `${i + 1}. <@${p.user_id}>`).join('\n'), 1024) });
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

export function sessionsChanged(): void {
  for (const fn of changeListeners) {
    try {
      fn();
    } catch {
      /* sans effet sur l'appelant */
    }
  }
}

/** Salon du panneau : choisi avec /testsession panneau ou /salon, sinon un seul salon textuel dont le nom contient « session ». */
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
export async function createSession(input: { name: string; description: string; starts_at: number; duration_minutes: number | null; slots: number; role_id: string | null; channel_id: string | null; created_by: string; ping: boolean }): Promise<TestSession> {
  const board = input.channel_id ? null : sessionBoardChannelId();
  const target = input.channel_id ?? board ?? channelId('testers');
  if (!target) throw new Error('Aucun salon pour les sessions : configure le panneau avec /testsession panneau.');
  const id = sessions.create({ ...input, channel_id: target });
  const s = sessions.get(id)!;
  const pingRole = input.ping ? notificationRoleId('sessions') : null;
  if (board) {
    // Mention brève (le panneau, modifié, ne peut pas notifier), supprimée au bout de 2 h pour ne pas encombrer le salon.
    if (pingRole) {
      const ch = await fetchTextChannel(board);
      const msg = await ch
        ?.send({ content: `<@&${pingRole}> 🎮 Nouvelle session de test : **${s.name}** — ${discordTs(s.starts_at, 'F')}. Inscris-toi avec le panneau ci-dessus !`, allowedMentions: { roles: [pingRole] } })
        .catch(() => null);
      if (msg) setTimeout(() => void msg.delete().catch(() => undefined), 2 * 3600_000).unref?.();
    }
    sessionsChanged();
  } else {
    const loc = await upsertMessage(target, {}, { ...sessionPayload(s), content: pingRole ? `<@&${pingRole}>` : undefined, allowedMentions: { roles: pingRole ? [pingRole] : [] } });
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
      const next = db().prepare("SELECT user_id FROM test_session_participants WHERE session_id = ? AND status = 'waitlist' ORDER BY created_at LIMIT 1").get(s.id) as { user_id: string } | undefined;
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
      }
    } catch (e) {
      log.warn({ err: e, session: s.id }, 'Traitement de session impossible');
    }
  }
}

// ───────────── /rappel : confirmation de présence en MP ─────────────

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
    await audit({ type: 'community', action: 'session_reminder', actorId: i.user.id, target: `Session n°${s.id}`, message: `/rappel « ${s.name} » : ${report.sent} MP envoyé(s), ${report.failed.length} échec(s).` });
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
            .addBooleanOption((o) => o.setName('notifier').setDescription('Mentionner le rôle « Sessions de test »')),
        )
        .addSubcommand((s) => s.setName('list').setDescription('Sessions à venir'))
        .addSubcommand((s) =>
          s
            .setName('panneau')
            .setDescription('Publier le panneau permanent des sessions (inscriptions, clé, notifications)')
            .addChannelOption((o) => o.setName('salon').setDescription('Salon du panneau (à choisir la première fois)').addChannelTypes(ChannelType.GuildText)),
        )
        .addSubcommand((s) => s.setName('cancel').setDescription('Annuler une session').addIntegerOption((o) => o.setName('id').setDescription('Numéro de la session').setRequired(true).setMinValue(1))),
      feature: 'testsessions.manage',
      category: '💬 Communauté',
      help: [{ usage: '/testsession create|list|cancel|panneau', description: 'Organiser des sessions de test (panneau permanent avec /testsession panneau)', feature: 'testsessions.manage' }],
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
          if (!sessionBoardChannelId()) return fail(i, 'Choisis le salon du panneau : `/testsession panneau salon:#ton-salon`.');
          await deferEphemeral(i);
          const loc = await boardPublisher?.();
          if (!loc) return fail(i, 'Publication impossible (le bot peut-il écrire dans ce salon ?).');
          await audit({ type: 'community', action: 'session_board', actorId: i.user.id, message: `Panneau des sessions de test publié dans <#${loc.channelId}>.` });
          return ephemeral(i, `Panneau des sessions publié dans <#${loc.channelId}>. Il se met à jour tout seul : les nouvelles sessions y apparaissent sans autre message.`);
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
        });
        return ephemeral(i, s.message_id ? `Session **n°${s.id}** publiée dans <#${s.channel_id}>.` : `Session **n°${s.id}** ajoutée au panneau des sessions <#${s.channel_id}>.`);
      },
    },
  ],
};
