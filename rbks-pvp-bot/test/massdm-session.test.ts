import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { __setClientForTests } from '../src/bot/client';
import { sessions } from '../src/modules/community/testsessions';
import { renderSessionText, sendSessionDm, sessionRecipients, __testing } from '../src/modules/massdm/session';

beforeEach(() => freshDb());

function makeSession() {
  const id = sessions.create({ name: 'Session Raiton', description: '', starts_at: Date.UTC(2026, 11, 20, 17, 0), duration_minutes: 90, slots: 3, role_id: null, channel_id: '1', created_by: 's' });
  const add = (u: string, status: string, confirmed: number | null, t: number) =>
    db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?)').run(id, u, status, t, confirmed);
  add('ok1', 'registered', 1, 1);
  add('ok2', 'registered', 2, 2);
  add('pending', 'registered', null, 3);
  add('wait', 'waitlist', null, 4);
  return id;
}

test('destinataires selon la cible', () => {
  const id = makeSession();
  assert.deepEqual(sessionRecipients(id, 'confirmes'), ['ok1', 'ok2']);
  assert.deepEqual(sessionRecipients(id, 'inscrits'), ['ok1', 'ok2', 'pending']);
  assert.deepEqual(sessionRecipients(id, 'tous'), ['ok1', 'ok2', 'pending', 'wait']);
});

test('variables du message', () => {
  const s = sessions.get(makeSession())!;
  assert.equal(
    renderSessionText('Salut {pseudo} ({membre}) : {session} le {date} sur {serveur}', s, { id: '42', displayName: 'Naruto' }),
    `Salut Naruto (<@42>) : Session Raiton le <t:${Math.floor(s.starts_at / 1000)}:F> sur RBKS PVP`,
  );
});

test('fenêtre et aperçu valides pour Discord', () => {
  const s = sessions.get(makeSession())!;
  assert.doesNotThrow(() => __testing.composeModal(s, 'confirmes').toJSON());
  const id = __testing.saveDraft({ sessionId: s.id, target: 'confirmes', title: '🎮 :fire: Ce soir', message: 'Rendez-vous {date} !', authorId: 'a' });
  const p = __testing.previewPayload(id, __testing.drafts.get(id)!, { id: 'a', displayName: 'Staff' });
  p.embeds.forEach((e) => assert.doesNotThrow(() => e.toJSON()));
  p.components.forEach((c) => assert.doesNotThrow(() => c.toJSON()));
  assert.equal(p.embeds[1].data.title, '🎮 🔥 Ce soir');
  assert.doesNotThrow(() => __testing.composeModal(s, 'tous', id, __testing.drafts.get(id)).toJSON());
});

test('envoi : seuls les confirmés reçoivent, échecs signalés', async () => {
  const id = makeSession();
  const received: string[] = [];
  const member = (uid: string, dmOpen = true) => ({
    id: uid,
    displayName: uid,
    send: async () => {
      if (!dmOpen) throw new Error('Cannot send messages to this user');
      received.push(uid);
    },
  });
  const members = new Collection<string, ReturnType<typeof member>>([
    ['ok1', member('ok1')],
    ['ok2', member('ok2', false)],
    ['pending', member('pending')],
  ]);
  __setClientForTests({
    guilds: { cache: new Collection([[process.env.GUILD_ID!, { id: process.env.GUILD_ID!, members: { fetch: async (u: string) => members.get(u) ?? Promise.reject(new Error('Unknown Member')) } }]]) },
  });
  db().prepare("UPDATE test_session_participants SET confirmed_at = 5 WHERE user_id = 'wait'").run(); // liste d'attente : jamais « confirmé »
  db().prepare("INSERT INTO test_session_participants (session_id, user_id, status, created_at, confirmed_at) VALUES (?, 'gone', 'registered', 9, 9)").run(id);
  const report = await sendSessionDm({ sessionId: id, target: 'confirmes', title: 'T', message: 'M', authorId: 'a', expires: 0 });
  assert.deepEqual(received, ['ok1']);
  assert.equal(report.sent, 1);
  assert.deepEqual(report.failed.map((f) => f.userId).sort(), ['gone', 'ok2']);
});
