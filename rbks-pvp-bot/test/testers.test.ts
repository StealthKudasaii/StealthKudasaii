import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { __setClientForTests } from '../src/bot/client';
import { setResource } from '../src/core/resources';
import { setSetting } from '../src/core/settings';
import { orderedWaitlist, sessions, tickSessions } from '../src/modules/community/testsessions';
import { attendance, confirmTester } from '../src/modules/community/testers';
import { testerRoles } from '../src/modules/community/testerRoles';

const NEW = '900000000000000001';
const CONF = '900000000000000002';
const TESTER = '900000000000000004';
const MANAGED = '900000000000000005';
let members: Collection<string, any>;
let roles: Collection<string, any>;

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
  setSetting('testers.newRoleId', NEW);
  setSetting('testers.confirmedRoleId', CONF);
  members = new Collection([
    ['n1', member('n1', [NEW])],
    ['n2', member('n2', [NEW])],
    ['old', member('old', [CONF])],
    ['bot', member('bot', [], true)],
  ]);
  roles = new Collection<string, any>([
    [MANAGED, { id: MANAGED, name: 'Nouveau Testeur Bot', managed: true }],
    [TESTER, { id: TESTER, name: '🧪 Testeur', managed: false }],
  ]);
  __setClientForTests({
    isReady: () => false,
    guilds: {
      cache: new Collection([
        [
          process.env.GUILD_ID!,
          { id: process.env.GUILD_ID!, roles: { cache: roles }, channels: { cache: new Collection() }, emojis: { cache: new Collection() }, members: { cache: members, fetch: async (u: string) => members.get(u) ?? Promise.reject(new Error('x')) } },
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

test('rôles par défaut : 🧪 Testeur = confirmé, « nouveau testeur » détecté par son nom', () => {
  setSetting('testers.newRoleId', '');
  setSetting('testers.confirmedRoleId', '');
  setResource('role:tester', 'role', TESTER);
  assert.deepEqual(testerRoles(), { newRole: null, confirmedRole: TESTER }, 'rôle géré ignoré, pas encore de rôle nouveau');
  roles.set(NEW, { id: NEW, name: '🆕 Testeur nouveau', managed: false });
  assert.deepEqual(testerRoles(), { newRole: NEW, confirmedRole: TESTER });
  setSetting('testers.confirmedRoleId', CONF);
  assert.equal(testerRoles().confirmedRole, CONF, 'le choix explicite reste prioritaire');
});

test('présence : inscrits = présents, sauf marqués absents ; liste d’attente exclue', () => {
  const id = liveSession();
  const add = (u: string, status: string) => db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, ?, ?, 1)').run(id, u, status);
  add('n1', 'registered');
  add('n2', 'registered');
  add('w', 'waitlist');
  assert.deepEqual(attendance.attendees(id).sort(), ['n1', 'n2']);
  attendance.setManual(id, 'n2', false);
  attendance.setManual(id, 'w', true);
  attendance.setManual(id, 'extra', true);
  assert.deepEqual(attendance.attendees(id).sort(), ['extra', 'n1', 'w']);
  attendance.setManual(id, 'n2', null);
  assert.ok(attendance.attendees(id).includes('n2'), 'retour en automatique');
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

test('fin de session : les inscrits deviennent testeurs confirmés, sauf absents et liste d’attente', async () => {
  const id = liveSession(70, 60); // terminée depuis 10 min
  const add = (u: string, status: string) => db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, ?, ?, 1)').run(id, u, status);
  add('n1', 'registered');
  add('n2', 'registered');
  members.set('n3', members.get('n2') && { ...members.get('n2'), id: 'n3', roles: { ...members.get('n2').roles, cache: new Collection([[NEW, { id: NEW }]]) } });
  add('n3', 'waitlist');
  attendance.setManual(id, 'n2', false);
  await tickSessions();
  assert.equal(sessions.get(id)!.status, 'ended');
  assert.ok(members.get('n1').roles.cache.has(CONF), 'inscrit → confirmé');
  assert.ok(!members.get('n1').roles.cache.has(NEW), 'rôle nouveau retiré');
  assert.ok(!members.get('n2').roles.cache.has(CONF), 'marqué absent → reste nouveau');
  assert.ok(members.get('n2').roles.cache.has(NEW));
  assert.ok(!members.get('n3').roles.cache.has(CONF), 'liste d’attente → reste nouveau');
  assert.equal(attendance.attendedSessions('n1').length, 1);
  assert.equal(attendance.attendedSessions('n2').length, 0);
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

test('candidature acceptée : un formulaire « Testeur » donne le rôle Nouveau testeur', async () => {
  const { forms, applications } = await import('../src/modules/whitelist/forms.repo');
  const { decide } = await import('../src/modules/whitelist/forms.service');
  setSetting('testers.newRoleId', '');
  setSetting('testers.confirmedRoleId', '');
  setResource('role:tester', 'role', TESTER);
  roles.set(NEW, { id: NEW, name: 'Nouveau testeur', managed: false, position: 1 });
  roles.get(TESTER).position = 2;
  const guild = (await import('../src/bot/client')).tryGetGuild() as any;
  guild.members.me = { roles: { highest: { position: 10 } } };
  members.set('cand', member('cand', []));
  const given: string[] = [];
  members.get('cand').roles.add = async (r: any) => void given.push(r.id ?? r);
  const f = forms.create({ name: 'beta', title: 'Bêta', description: '', button_label: 'Go', banner_url: null, review_channel_id: null, accepted_role_id: TESTER, created_by: '1' });
  const a = applications.create({ formId: f, userId: 'cand', userTag: 'cand', answers: [], roblox: null, robloxId: null });
  const r = await decide(a, 's', 'accepted', null, false);
  assert.ok(r.ok);
  assert.deepEqual(given, [NEW]);
});
