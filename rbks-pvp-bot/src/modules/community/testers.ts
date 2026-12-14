import { ChannelType, SlashCommandBuilder, type AutocompleteInteraction, type Role } from 'discord.js';
import { COLORS } from '../../config/constants';
import { db } from '../../db';
import type { BotModule } from '../../bot/types';
import { deferEphemeral, ephemeral, fail } from '../../bot/reply';
import { brandEmbed } from '../../bot/ui/embeds';
import { tryGetGuild } from '../../bot/client';
import { channelId, roleId } from '../../core/resources';
import { getSetting, setSetting } from '../../core/settings';
import { discordTs, formatDate } from '../../core/time';
import { truncate } from '../../core/text';
import { childLogger } from '../../core/logger';
import { audit } from '../audit/audit';
import { onSessionEnded, sessions, type TestSession } from './testsessions';

/**
 * Parcours des testeurs : candidature acceptée → 🆕 Nouveau testeur → présent à une session de test → ✅ Testeur confirmé.
 * La présence est mesurée par le temps passé dans le vocal de la session pendant qu'elle a lieu
 * (ou marquée à la main par le staff). S'inscrire ne suffit pas.
 */

const log = childLogger('testers');

export const testerRoles = () => ({ newRole: getSetting('testers.newRoleId') || null, confirmedRole: getSetting('testers.confirmedRoleId') || null });
const minSeconds = () => getSetting('testers.minAttendanceMinutes') * 60;

// ───────────── Présence ─────────────

export const attendance = {
  add(sessionId: number, userIds: string[], seconds: number): void {
    const stmt = db().prepare(
      'INSERT INTO session_attendance (session_id, user_id, seconds) VALUES (?, ?, ?) ON CONFLICT(session_id, user_id) DO UPDATE SET seconds = seconds + excluded.seconds',
    );
    db().transaction(() => userIds.forEach((u) => stmt.run(sessionId, u, seconds)))();
  },
  /** Marquage manuel : true = présent, false = absent (prioritaire sur le temps mesuré), null = automatique. */
  setManual(sessionId: number, userId: string, present: boolean | null): void {
    db()
      .prepare('INSERT INTO session_attendance (session_id, user_id, seconds, manual) VALUES (?, ?, 0, ?) ON CONFLICT(session_id, user_id) DO UPDATE SET manual = excluded.manual')
      .run(sessionId, userId, present === null ? null : present ? 1 : 0);
  },
  get(sessionId: number, userId: string): { seconds: number; manual: number | null } | undefined {
    return db().prepare('SELECT seconds, manual FROM session_attendance WHERE session_id = ? AND user_id = ?').get(sessionId, userId) as { seconds: number; manual: number | null } | undefined;
  },
  /** Présents « valables » d'une session : marqués présents, ou assez de temps dans le vocal (sauf marqués absents). */
  attendees(sessionId: number): string[] {
    return (
      db()
        .prepare('SELECT user_id FROM session_attendance WHERE session_id = ? AND (manual = 1 OR (manual IS NULL AND seconds >= ?))')
        .all(sessionId, minSeconds()) as { user_id: string }[]
    ).map((r) => r.user_id);
  },
  /** Sessions terminées auxquelles le membre a réellement participé. */
  attendedSessions(userId: string): { session_id: number; seconds: number; manual: number | null }[] {
    return db()
      .prepare(
        `SELECT a.session_id, a.seconds, a.manual FROM session_attendance a JOIN test_sessions s ON s.id = a.session_id
         WHERE a.user_id = ? AND s.status = 'ended' AND (a.manual = 1 OR (a.manual IS NULL AND a.seconds >= ?)) ORDER BY s.starts_at DESC`,
      )
      .all(userId, minSeconds()) as { session_id: number; seconds: number; manual: number | null }[];
  },
};

let lastTick = 0;

/** Tâche planifiée (toutes les 30 s) : compte le temps passé dans le vocal de session pendant les sessions en cours. */
export function tickAttendance(now = Date.now()): void {
  const elapsed = lastTick ? Math.min(90, Math.max(0, Math.round((now - lastTick) / 1000))) : 30;
  lastTick = now;
  const live = sessions.upcoming().filter((s) => s.status === 'live');
  if (!live.length || !elapsed) return;
  const guild = tryGetGuild();
  const voice = channelId('test_voice');
  const ch = voice ? guild?.channels.cache.get(voice) : undefined;
  if (!ch || (ch.type !== ChannelType.GuildVoice && ch.type !== ChannelType.GuildStageVoice)) return;
  const present = [...ch.members.values()].filter((m) => !m.user.bot).map((m) => m.id);
  if (!present.length) return;
  for (const s of live) attendance.add(s.id, present, elapsed);
}

// ───────────── Confirmation ─────────────

export type ConfirmOutcome = 'confirmed' | 'already' | 'not_configured' | 'not_member' | 'role_error';

/** Donne « Testeur confirmé » et retire « Nouveau testeur ». */
export async function confirmTester(userId: string, s: Pick<TestSession, 'name'> | null, actorId: string | null = null): Promise<ConfirmOutcome> {
  const { newRole, confirmedRole } = testerRoles();
  if (!confirmedRole) return 'not_configured';
  const guild = tryGetGuild();
  const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  if (!member) return 'not_member';
  const hasConfirmed = member.roles.cache.has(confirmedRole);
  const hasNew = !!newRole && member.roles.cache.has(newRole);
  if (hasConfirmed && !hasNew) return 'already';
  try {
    if (!hasConfirmed) await member.roles.add(confirmedRole, `Présent à une session de test${s ? ` (${s.name})` : ''}`);
    if (hasNew) await member.roles.remove(newRole!, 'Devenu testeur confirmé');
  } catch (e) {
    log.warn({ err: e, userId }, 'Rôle testeur confirmé non attribué');
    return 'role_error';
  }
  if (!hasConfirmed) {
    await member
      .send({ embeds: [brandEmbed({ title: '🎉 Tu es Testeur confirmé !', description: `Merci d’avoir participé${s ? ` à la session **${s.name}**` : ' à une session de test'}. Tu as maintenant le rôle <@&${confirmedRole}>. À la prochaine session ! ⚔️`, color: COLORS.success })] })
      .catch(() => undefined);
    await audit({ type: 'community', action: 'tester_confirmed', actorId, target: `<@${userId}>`, message: `✅ <@${userId}> est maintenant Testeur confirmé${s ? ` (présent à « ${s.name} »)` : ''}.`, color: COLORS.success });
  }
  return 'confirmed';
}

/** Fin de session : tous les présents deviennent testeurs confirmés. */
export async function confirmAttendees(s: TestSession): Promise<string[]> {
  const done: string[] = [];
  for (const userId of attendance.attendees(s.id)) if ((await confirmTester(userId, s)) === 'confirmed') done.push(userId);
  if (done.length) log.info({ session: s.id, count: done.length }, 'Nouveaux testeurs confirmés');
  return done;
}

onSessionEnded(async (s) => {
  if (testerRoles().confirmedRole) await confirmAttendees(s);
});

// ───────────── Commande /testeurs ─────────────

function checkRole(role: Role, me: { roles: { highest: { position: number } } }, guildId: string): string | null {
  if (role.id === guildId) return '@everyone ne peut pas être utilisé.';
  if (role.managed) return `${role.name} est géré par une intégration.`;
  if (role.position >= me.roles.highest.position) return `${role.name} est au-dessus du rôle du bot : il ne pourra pas l’attribuer. Place le rôle du bot au-dessus.`;
  return null;
}

async function sessionAutocomplete(i: AutocompleteInteraction<'cached'>) {
  const q = String(i.options.getFocused()).toLowerCase();
  await i.respond(
    sessions
      .list(50)
      .filter((s) => s.status !== 'cancelled' && `${s.id} ${s.name}`.toLowerCase().includes(q))
      .slice(0, 25)
      .map((s) => ({ name: truncate(`n°${s.id} — ${s.name} (${formatDate(s.starts_at)}) • ${s.status === 'ended' ? 'terminée' : s.status === 'live' ? 'en cours' : 'à venir'}`, 100), value: s.id })),
  );
}

export const testersModule: BotModule = {
  name: 'testers',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('testeurs')
        .setDescription('Parcours des testeurs : nouveau testeur → testeur confirmé après une session')
        .addSubcommand((s) =>
          s
            .setName('roles')
            .setDescription('Choisir les rôles « Nouveau testeur » et « Testeur confirmé »')
            .addRoleOption((o) => o.setName('nouveau').setDescription('Rôle donné à l’acceptation de la candidature').setRequired(true))
            .addRoleOption((o) => o.setName('confirme').setDescription('Rôle donné après la première session de test').setRequired(true))
            .addIntegerOption((o) => o.setName('presence_min').setDescription('Minutes dans le vocal de session pour compter comme présent (par défaut 10)').setMinValue(1).setMaxValue(240))
            .addBooleanOption((o) => o.setName('formulaires').setDescription('Les candidatures acceptées donnent « Nouveau testeur » (par défaut : oui)')),
        )
        .addSubcommand((s) =>
          s
            .setName('presence')
            .setDescription('Marquer à la main un membre présent (ou absent) à une session')
            .addIntegerOption((o) => o.setName('session').setDescription('Session').setRequired(true).setAutocomplete(true))
            .addUserOption((o) => o.setName('membre').setDescription('Membre').setRequired(true))
            .addBooleanOption((o) => o.setName('present').setDescription('Présent (par défaut : oui)')),
        )
        .addSubcommand((s) => s.setName('statut').setDescription('Parcours d’un membre : rôle, sessions faites').addUserOption((o) => o.setName('membre').setDescription('Membre').setRequired(true)))
        .addSubcommand((s) => s.setName('nouveaux').setDescription('Liste des nouveaux testeurs qui n’ont pas encore fait de session')),
      feature: 'testsessions.manage',
      category: '💬 Communauté',
      help: [
        { usage: '/testeurs roles <nouveau> <confirme>', description: 'Nouveau testeur → Testeur confirmé après une session', feature: 'testsessions.manage' },
        { usage: '/testeurs presence|statut|nouveaux', description: 'Présences, parcours d’un membre, nouveaux testeurs à intégrer', feature: 'testsessions.manage' },
      ],
      autocomplete: sessionAutocomplete,
      async execute(i) {
        const sub = i.options.getSubcommand();
        const me = i.guild.members.me!;

        if (sub === 'roles') {
          const nouveau = i.options.getRole('nouveau', true);
          const confirme = i.options.getRole('confirme', true);
          if (nouveau.id === confirme.id) return fail(i, 'Choisis deux rôles différents.');
          for (const r of [nouveau, confirme]) {
            const err = checkRole(r as Role, me, i.guild.id);
            if (err) return fail(i, err);
          }
          await deferEphemeral(i);
          setSetting('testers.newRoleId', nouveau.id);
          setSetting('testers.confirmedRoleId', confirme.id);
          const min = i.options.getInteger('presence_min');
          if (min) setSetting('testers.minAttendanceMinutes', min);
          let forms = 0;
          if (i.options.getBoolean('formulaires') ?? true) {
            // Les formulaires qui donnaient le rôle testeur donnent maintenant « Nouveau testeur ».
            const old = [roleId('tester'), confirme.id].filter((x): x is string => !!x);
            forms = old.length
              ? db().prepare(`UPDATE forms SET accepted_role_id = ? WHERE accepted_role_id IN (${old.map(() => '?').join(',')})`).run(nouveau.id, ...old).changes
              : 0;
          }
          // Rattrapage : les nouveaux testeurs déjà présents à une session terminée sont confirmés tout de suite.
          let retro = 0;
          for (const m of nouveau.members.values()) {
            if (attendance.attendedSessions(m.id).length && (await confirmTester(m.id, null, i.user.id)) === 'confirmed') retro++;
          }
          await audit({ type: 'admin', action: 'testers_roles', actorId: i.user.id, message: `Parcours testeurs : nouveau = <@&${nouveau.id}>, confirmé = <@&${confirme.id}>, présence min. ${getSetting('testers.minAttendanceMinutes')} min.` });
          return ephemeral(
            i,
            brandEmbed({
              title: '🧪 Parcours des testeurs configuré',
              description:
                `🆕 Candidature acceptée → <@&${nouveau.id}>\n✅ Présent à une session de test → <@&${confirme.id}> (et retrait de <@&${nouveau.id}>)\n\n` +
                `**Présence** : au moins **${getSetting('testers.minAttendanceMinutes')} min** dans ${channelId('test_voice') ? `<#${channelId('test_voice')}>` : 'le vocal de session (à choisir avec `/salon`)'} pendant la session, ou marquée avec \`/testeurs presence\`.\n` +
                `📋 ${forms} formulaire(s) de candidature mis à jour.${retro ? `\n🎉 ${retro} testeur(s) déjà venus à une session confirmé(s).` : ''}\n\n` +
                'Astuce : `/testsession create priorite_nouveaux:True mention:@Nouveau testeur` pour cibler les nouveaux.',
            }),
          );
        }

        if (sub === 'presence') {
          const s = sessions.get(i.options.getInteger('session', true));
          if (!s) return fail(i, 'Session introuvable.');
          const user = i.options.getUser('membre', true);
          const present = i.options.getBoolean('present') ?? true;
          attendance.setManual(s.id, user.id, present);
          await deferEphemeral(i);
          let extra = '';
          if (present && s.status === 'ended') {
            const out = await confirmTester(user.id, s, i.user.id);
            extra =
              out === 'confirmed' ? `\n🎉 <@${user.id}> est maintenant Testeur confirmé.` : out === 'already' ? '\nDéjà testeur confirmé.' : out === 'not_configured' ? '\n⚠️ Configure d’abord les rôles avec `/testeurs roles`.' : '\n⚠️ Rôle non attribué (membre parti ou rôle au-dessus du bot).';
          } else if (present) extra = '\nIl sera confirmé automatiquement à la fin de la session.';
          await audit({ type: 'community', action: 'session_attendance', actorId: i.user.id, target: `Session n°${s.id}`, message: `<@${user.id}> marqué ${present ? 'présent' : 'absent'} à « ${s.name} ».` });
          return ephemeral(i, `<@${user.id}> marqué **${present ? 'présent' : 'absent'}** à « ${s.name} ».${extra}`);
        }

        const { newRole, confirmedRole } = testerRoles();
        if (sub === 'statut') {
          const user = i.options.getUser('membre', true);
          const member = await i.guild.members.fetch(user.id).catch(() => null);
          const attended = attendance.attendedSessions(user.id);
          const status = !member
            ? 'N’est plus sur le serveur'
            : confirmedRole && member.roles.cache.has(confirmedRole)
              ? `✅ Testeur confirmé (<@&${confirmedRole}>)`
              : newRole && member.roles.cache.has(newRole)
                ? `🆕 Nouveau testeur (<@&${newRole}>) — doit encore participer à une session`
                : 'Pas encore testeur';
          const upcoming = sessions
            .upcoming()
            .map((s) => ({ s, p: sessions.participant(s.id, user.id) }))
            .filter((x) => x.p);
          const e = brandEmbed({ title: `🧪 Parcours de ${user.username}`, description: status }).addFields(
            {
              name: `Sessions faites (${attended.length})`,
              value: truncate(
                attended.map((a) => {
                  const s = sessions.get(a.session_id)!;
                  return `🎮 ${s.name} — ${discordTs(s.starts_at, 'D')} • ${a.manual === 1 ? 'marqué présent' : `${Math.round(a.seconds / 60)} min en vocal`}`;
                }).join('\n') || 'Aucune pour le moment.',
                1024,
              ),
            },
            { name: 'Inscriptions à venir', value: truncate(upcoming.map(({ s, p }) => `📅 ${s.name} — ${discordTs(s.starts_at, 'F')} • ${p!.status === 'waitlist' ? 'liste d’attente' : p!.confirmed_at ? 'confirmé' : 'inscrit'}`).join('\n') || '—', 1024) },
          );
          return ephemeral(i, e);
        }

        // nouveaux
        if (!newRole) return fail(i, 'Configure d’abord les rôles avec `/testeurs roles`.');
        const role = i.guild.roles.cache.get(newRole);
        if (!role) return fail(i, 'Le rôle « Nouveau testeur » configuré n’existe plus.');
        const list = [...role.members.values()].filter((m) => !m.user.bot);
        const registeredUpcoming = new Set(sessions.upcoming().flatMap((s) => sessions.participants(s.id).map((p) => p.user_id)));
        const e = brandEmbed({
          title: `🆕 Nouveaux testeurs (${list.length})`,
          description: list.length
            ? `Ils doivent encore participer à une session de test pour devenir <@&${confirmedRole ?? ''}>.\n📅 = déjà inscrit à une session à venir.\n\n${truncate(
                list
                  .sort((a, b) => (a.joinedTimestamp ?? 0) - (b.joinedTimestamp ?? 0))
                  .map((m) => `${registeredUpcoming.has(m.id) ? '📅' : '•'} <@${m.id}>`)
                  .join('\n'),
                3500,
              )}`
            : 'Aucun nouveau testeur en attente : tout le monde a fait sa première session. 🎉',
        });
        return ephemeral(i, e);
      },
    },
  ],
};
