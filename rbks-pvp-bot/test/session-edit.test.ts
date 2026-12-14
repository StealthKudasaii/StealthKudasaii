import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { editSession, sessionPayload, sessions } from '../src/modules/community/testsessions';
import { boardPayload } from '../src/modules/community/sessionboard';

beforeEach(() => freshDb());

function makeSession(slots = 2) {
  const id = sessions.create({ name: 'Raiton', description: '', starts_at: Date.now() + 864e5, duration_minutes: 60, slots, role_id: null, channel_id: '1', created_by: 's' });
  const add = (u: string, status: string, t: number) => db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?)').run(id, u, status, t, status === 'registered' ? t : null);
  add('r1', 'registered', 1);
  add('r2', 'registered', 2);
  add('w1', 'waitlist', 3);
  add('w2', 'waitlist', 4);
  add('w3', 'waitlist', 5);
  return id;
}
const status = (id: number, u: string) => sessions.participant(id, u)?.status;
const opts = { actorId: 's', reason: null, notify: false };

test('ajouter des places : la liste d’attente avance dans l’ordre', async () => {
  const id = makeSession();
  const r = await editSession(id, { slots: 4 }, { ...opts, reason: 'Plus de serveurs disponibles' });
  assert.deepEqual(r.promoted, ['w1', 'w2']);
  assert.equal(status(id, 'w3'), 'waitlist');
  assert.equal(sessions.get(id)!.slots, 4);
  assert.match(r.changes[0], /Places : 2 → \*\*4\*\*/);
  assert.equal(sessions.get(id)!.update_note, 'Plus de serveurs disponibles');
});

test('retirer des places : les derniers inscrits repassent en tête de liste d’attente', async () => {
  const id = makeSession();
  const r = await editSession(id, { slots: 1 }, opts);
  assert.deepEqual(r.demoted, ['r2']);
  assert.equal(status(id, 'r1'), 'registered');
  assert.equal(status(id, 'r2'), 'waitlist');
  assert.equal(sessions.participant(id, 'r2')!.confirmed_at, null);
  const waitOrder = sessions.participants(id).filter((p) => p.status === 'waitlist').map((p) => p.user_id);
  assert.equal(waitOrder[0], 'r2', 'en tête de la liste d’attente');
});

test('nouvelle date : confirmations et rappel remis à zéro', async () => {
  const id = makeSession();
  db().prepare('UPDATE test_sessions SET reminder_sent = 1 WHERE id = ?').run(id);
  const newDate = Date.now() + 3 * 864e5;
  const r = await editSession(id, { starts_at: newDate }, opts);
  assert.match(r.changes[0], /^Date :/);
  const s = sessions.get(id)!;
  assert.equal(s.starts_at, newDate);
  assert.equal(s.reminder_sent, 0);
  assert.ok(sessions.participants(id).every((p) => p.confirmed_at === null));
});

test('cas refusés', async () => {
  const id = makeSession();
  await assert.rejects(editSession(id, {}, opts), /Aucune modification/);
  await assert.rejects(editSession(id, { slots: 2, name: 'Raiton' }, opts), /Aucune modification/, 'valeurs identiques');
  sessions.setStatus(id, 'live');
  await assert.rejects(editSession(id, { starts_at: Date.now() + 1e6 }, opts), /déjà commencé/);
  assert.equal((await editSession(id, { slots: 3 }, opts)).promoted.length, 1, 'places modifiables pendant la session');
  sessions.setStatus(id, 'ended');
  await assert.rejects(editSession(id, { slots: 5 }, opts), /terminée ou annulée/);
  await assert.rejects(editSession(9999, { slots: 5 }, opts), /introuvable/);
});

test('la raison s’affiche sur la session et dans le panneau', async () => {
  const id = makeSession();
  await editSession(id, { name: 'Raiton v2' }, { ...opts, reason: 'Report dû à un bug bloquant' });
  const s = sessions.get(id)!;
  const field = sessionPayload(s).embeds[0].data.fields!.find((f) => f.name === '📝 Mise à jour');
  assert.match(field!.value, /Report dû à un bug bloquant/);
  const board = boardPayload();
  assert.ok(board.embeds.some((e) => e.data.title?.includes('Raiton v2') && e.data.fields!.some((f) => f.value.includes('Report dû à un bug bloquant'))));
  board.embeds.forEach((e) => assert.doesNotThrow(() => e.toJSON()));
});
