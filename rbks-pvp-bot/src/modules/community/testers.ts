import { SlashCommandBuilder, type AutocompleteInteraction, type Role } from 'discord.js';
import { COLORS } from '../../config/constants';
import { db } from '../../db';
import type { BotModule } from '../../bot/types';
import { deferEphemeral, ephemeral, fail } from '../../bot/reply';
import { brandEmbed } from '../../bot/ui/embeds';
import { tryGetGuild } from '../../bot/client';
import { setSetting } from '../../core/settings';
import { discordTs, formatDate } from '../../core/time';
import { truncate } from '../../core/text';
import { childLogger } from '../../core/logger';
import { audit } from '../audit/audit';
import { onSessionEnded, sessions, type TestSession } from './testsessions';
import { testerRoles } from './testerRoles';

export { testerRoles };

/**
 * Parcours des testeurs : candidature acceptée → 🆕 Nouveau testeur → session de test terminée → ✅ Testeur confirmé.
 * À la fin d'une session, tous les inscrits (hors liste d'attente) sont confirmés, sauf ceux que le staff
 * a marqués absents avec /session testeurs presence. Le staff peut aussi marquer présent quelqu'un de non inscrit.
 */

const log = childLogger('testers');

// ───────────── Présence ─────────────

/** Présent = inscrit (pas en liste d'attente) et pas marqué absent, ou marqué présent à la main. */
const PRESENT_SQL = `(
  a.manual = 1 OR (
    (a.manual IS NULL OR a.manual <> 0)
    AND EXISTS (SELECT 1 FROM test_session_participants p WHERE p.session_id = a.session_id AND p.user_id = a.user_id AND p.status = 'registered')
  )
)`;

export const attendance = {
  /** Marquage manuel : true = présent, false = absent, null = automatique (inscrit = présent). */
  setManual(sessionId: number, userId: string, present: boolean | null): void {
    db()
      .prepare('INSERT INTO session_attendance (session_id, user_id, seconds, manual) VALUES (?, ?, 0, ?) ON CONFLICT(session_id, user_id) DO UPDATE SET manual = excluded.manual')
      .run(sessionId, userId, present === null ? null : present ? 1 : 0);
  },
  get(sessionId: number, userId: string): { manual: number | null } | undefined {
    return db().prepare('SELECT manual FROM session_attendance WHERE session_id = ? AND user_id = ?').get(sessionId, userId) as { manual: number | null } | undefined;
  },
  /** Présents d'une session. */
  attendees(sessionId: number): string[] {
    return (
      db()
        .prepare(
          `SELECT a.user_id FROM (
             SELECT x.session_id, x.user_id, sa.manual FROM (
               SELECT session_id, user_id FROM test_session_participants WHERE session_id = ?
               UNION SELECT session_id, user_id FROM session_attendance WHERE session_id = ?
             ) x LEFT JOIN session_attendance sa ON sa.session_id = x.session_id AND sa.user_id = x.user_id
           ) a WHERE ${PRESENT_SQL}`,
        )
        .all(sessionId, sessionId) as { user_id: string }[]
    ).map((r) => r.user_id);
  },
  /** Sessions terminées auxquelles le membre a participé. */
  attendedSessions(userId: string): { session_id: number; manual: number | null }[] {
    return db()
      .prepare(
        `SELECT a.session_id, a.manual FROM (
           SELECT x.session_id, x.user_id, sa.manual FROM (
             SELECT session_id, user_id FROM test_session_participants WHERE user_id = ?
             UNION SELECT session_id, user_id FROM session_attendance WHERE user_id = ?
           ) x LEFT JOIN session_attendance sa ON sa.session_id = x.session_id AND sa.user_id = x.user_id
         ) a JOIN test_sessions s ON s.id = a.session_id
         WHERE s.status = 'ended' AND ${PRESENT_SQL} ORDER BY s.starts_at DESC`,
      )
      .all(userId, userId) as { session_id: number; manual: number | null }[];
  },
};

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

// ───────────── Commande /session testeurs ─────────────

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
            .setDescription('Voir (ou changer) les rôles « Nouveau testeur » et « Testeur confirmé »')
            .addRoleOption((o) => o.setName('nouveau').setDescription('Rôle Nouveau testeur (par défaut : détecté par son nom)'))
            .addRoleOption((o) => o.setName('confirme').setDescription('Rôle Testeur confirmé (par défaut : le rôle 🧪 Testeur)')),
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
        { usage: '/testeurs roles [nouveau] [confirme]', description: 'Nouveau testeur → Testeur confirmé après une session', feature: 'testsessions.manage' },
        { usage: '/testeurs presence|statut|nouveaux', description: 'Présences, parcours d’un membre, nouveaux testeurs à intégrer', feature: 'testsessions.manage' },
      ],
      autocomplete: sessionAutocomplete,
      async execute(i) {
        const sub = i.options.getSubcommand();
        const me = i.guild.members.me!;

        if (sub === 'roles') {
          const nouveau = i.options.getRole('nouveau');
          const confirme = i.options.getRole('confirme');
          if (nouveau && confirme && nouveau.id === confirme.id) return fail(i, 'Choisis deux rôles différents.');
          for (const r of [nouveau, confirme]) {
            const err = r ? checkRole(r as Role, me, i.guild.id) : null;
            if (err) return fail(i, err);
          }
          await deferEphemeral(i);
          if (nouveau) setSetting('testers.newRoleId', nouveau.id);
          if (confirme) setSetting('testers.confirmedRoleId', confirme.id);
          const { newRole, confirmedRole } = testerRoles();
          // Rattrapage : les nouveaux testeurs déjà venus à une session terminée sont confirmés tout de suite.
          let retro = 0;
          const newRoleObj = newRole ? i.guild.roles.cache.get(newRole) : undefined;
          if (newRoleObj && confirmedRole) {
            for (const m of newRoleObj.members.values()) {
              if (attendance.attendedSessions(m.id).length && (await confirmTester(m.id, null, i.user.id)) === 'confirmed') retro++;
            }
          }
          if (nouveau || confirme) await audit({ type: 'admin', action: 'testers_roles', actorId: i.user.id, message: `Parcours testeurs : nouveau = ${newRole ? `<@&${newRole}>` : '—'}, confirmé = ${confirmedRole ? `<@&${confirmedRole}>` : '—'}.` });
          return ephemeral(
            i,
            brandEmbed({
              title: '🧪 Parcours des testeurs',
              description:
                `🆕 Nouveau testeur : ${newRole ? `<@&${newRole}>` : '⚠️ introuvable — crée un rôle dont le nom contient « nouveau » et « testeur » (ex. « 🆕 Testeur nouveau »), sous le rôle du bot.'}\n` +
                `✅ Testeur confirmé : ${confirmedRole ? `<@&${confirmedRole}>` : '⚠️ introuvable — le rôle 🧪 Testeur n’existe pas ; choisis-en un avec `confirme`.'}\n\n` +
                `• Candidature acceptée (formulaire qui donne ${confirmedRole ? `<@&${confirmedRole}>` : 'le rôle Testeur'}) → reçoit ${newRole ? `<@&${newRole}>` : 'le rôle Nouveau testeur'}.\n` +
                '• Fin d’une session de test → tous les **inscrits** (pas la liste d’attente) deviennent Testeur confirmé.\n' +
                '• Inscrit mais pas venu ? `/session testeurs presence present:False` avant la fin de la session.' +
                (retro ? `\n\n🎉 ${retro} testeur(s) déjà venus à une session confirmé(s).` : '') +
                '\n\nAstuce : `/session creer priorite_nouveaux:True mention:@Nouveau testeur` pour cibler les nouveaux.',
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
              out === 'confirmed' ? `\n🎉 <@${user.id}> est maintenant Testeur confirmé.` : out === 'already' ? '\nDéjà testeur confirmé.' : out === 'not_configured' ? '\n⚠️ Rôle Testeur confirmé introuvable : vérifie `/session testeurs roles`.' : '\n⚠️ Rôle non attribué (membre parti ou rôle au-dessus du bot).';
          } else if (present) extra = '\nIl sera confirmé automatiquement à la fin de la session.';
          else if (s.status !== 'ended') extra = '\nIl ne sera pas confirmé à la fin de la session.';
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
                  return `🎮 ${s.name} — ${discordTs(s.starts_at, 'D')} • ${a.manual === 1 ? 'marqué présent' : 'inscrit'}`;
                }).join('\n') || 'Aucune pour le moment.',
                1024,
              ),
            },
            { name: 'Inscriptions à venir', value: truncate(upcoming.map(({ s, p }) => `📅 ${s.name} — ${discordTs(s.starts_at, 'F')} • ${p!.status === 'waitlist' ? 'liste d’attente' : p!.confirmed_at ? 'confirmé' : 'inscrit'}`).join('\n') || '—', 1024) },
          );
          return ephemeral(i, e);
        }

        // nouveaux
        if (!newRole) return fail(i, 'Rôle « Nouveau testeur » introuvable : crée un rôle dont le nom contient « nouveau » et « testeur », ou choisis-le avec `/session testeurs roles`.');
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
