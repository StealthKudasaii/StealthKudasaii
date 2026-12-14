import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection } from 'discord.js';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { __setClientForTests } from '../src/bot/client';
import { setResource } from '../src/core/resources';
import { setSetting } from '../src/core/settings';
import { orderedWaitlist, sessions, tickSessions } from '../src/modules/community/testsessions';
import { attendance, confirmTester, tickAttendance } from '../src/modules/community/testers';

const NEW = '900000000000000001';
const CONF = '900000000000000002';
const VOICE = '900000000000000003';
let members: Collection<string, any>;

function member(id: string, roles: string[], bot = false) {
  const cache = new Collection<string, unknown>(roles.map((r) => [r, { id: r }]));
  return {
    id,
    user: { bot },
    roles: {
      cache,
      add: async (r: string) => void cache.set(r, { id: r }),
      remove: async (r: string) => void cache.delete(r),
    },
    send: async () => undefined,
  };
}

beforeEach(() => {
  freshDb();
  setResource('channel:test_voice', 'channel', VOICE);
  setSetting('testers.newRoleId', NEW);
  setSetting('testers.confirmedRoleId', CONF);
  members = new Collection([
    ['n1', member('n1', [NEW])],
    ['n2', member('n2', [NEW])],
    ['old', member('old', [CONF])],
    ['bot', member('bot', [], true)],
  ]);
  const voice = { id: VOICE, type: ChannelType.GuildVoice, members: new Collection([['n1', members.get('n1')], ['old', members.get('old')], ['bot', members.get('bot')]]) };
  __setClientForTests({
    isReady: () => false,
    guilds: {
      cache: new Collection([
        [
          process.env.GUILD_ID!,
          { id: process.env.GUILD_ID!, channels: { cache: new Collection([[VOICE, voice]]) }, emojis: { cache: new Collection() }, members: { cache: members, fetch: async (u: string) => members.get(u) ?? Promise.reject(new Error('x')) } },
        ],
      ]),
    },
  });
});

function liveSession(minutesAgo = 30, duration = 60) {
  const id = sessions.create({ name: 'Raiton', description: '', starts_at: Date.now() - minutesAgo * 6e4, duration_minutes: duration, slots: 5, role_id: null, channel_id: '1', created_by: 's' });
  sessions.setStatus(id, 'live');
  return id;
}

test('présence mesurée dans le vocal de session, seulement pendant la session', () => {
  const id = liveSession();
  const t0 = Date.now();
  tickAttendance(t0);
  tickAttendance(t0 + 30_000);
  assert.equal(attendance.get(id, 'n1')!.seconds, 60);
  assert.equal(attendance.get(id, 'bot'), undefined, 'les bots ne comptent pas');
  assert.equal(attendance.get(id, 'n2'), undefined, 'absent du vocal');
  // Seuil de 10 min par défaut : pas encore « présent ».
  assert.deepEqual(attendance.attendees(id), []);
  attendance.add(id, ['n1'], 540);
  assert.deepEqual(attendance.attendees(id), ['n1']);
  // Marquage manuel prioritaire.
  attendance.setManual(id, 'n1', false);
  attendance.setManual(id, 'n2', true);
  assert.deepEqual(attendance.attendees(id), ['n2']);
  // Session non commencée : rien n'est compté.
  const later = sessions.create({ name: 'Plus tard', description: '', starts_at: Date.now() + 864e5, duration_minutes: 60, slots: 5, role_id: null, channel_id: '1', created_by: 's' });
  tickAttendance(t0 + 60_000);
  assert.equal(attendance.get(later, 'n1'), undefined);
});

test('confirmation : rôle confirmé ajouté, « Nouveau testeur » retiré', async () => {
  assert.equal(await confirmTester('n1', { name: 'Raiton' }), 'confirmed');
  const roles = members.get('n1').roles.cache;
  assert.ok(roles.has(CONF));
  assert.ok(!roles.has(NEW));
  assert.equal(await confirmTester('n1', null), 'already');
  assert.equal(await confirmTester('inconnu', null), 'not_member');
  setSetting('testers.confirmedRoleId', '');
  assert.equal(await confirmTester('n2', null), 'not_configured');
});

test('fin de session : les présents deviennent testeurs confirmés, pas les inscrits absents', async () => {
  const id = liveSession(70, 60); // terminée depuis 10 min
  db().prepare("INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, 'n2', 'registered', 1)").run(id);
  attendance.add(id, ['n1'], 900);
  await tickSessions();
  assert.equal(sessions.get(id)!.status, 'ended');
  assert.ok(members.get('n1').roles.cache.has(CONF), 'présent 15 min → confirmé');
  assert.ok(!members.get('n2').roles.cache.has(CONF), 'inscrit mais pas venu → reste nouveau');
  assert.ok(members.get('n2').roles.cache.has(NEW));
});

test('priorité aux nouveaux testeurs dans la liste d’attente', () => {
  const id = sessions.create({ name: 'P', description: '', starts_at: Date.now() + 864e5, duration_minutes: 60, slots: 1, role_id: null, channel_id: '1', created_by: 's', priority_new: true });
  const add = (u: string, status: string, t: number) => db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, ?, ?, ?)').run(id, u, status, t);
  add('x', 'registered', 1);
  add('old', 'waitlist', 2);
  add('n2', 'waitlist', 3);
  assert.deepEqual(orderedWaitlist(sessions.get(id)!).map((p) => p.user_id), ['n2', 'old']);
  db().prepare('UPDATE test_sessions SET priority_new = 0 WHERE id = ?').run(id);
  assert.deepEqual(orderedWaitlist(sessions.get(id)!).map((p) => p.user_id), ['old', 'n2'], 'sans priorité : ordre d’inscription');
});
