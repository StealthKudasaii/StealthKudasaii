import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { replaceEmojis } from '../src/core/emoji';
import { brandEmbed } from '../src/bot/ui/embeds';
import { getDmButtonHandler } from '../src/bot/registry';
import { handleReminderAnswer, reminderPayload, sessions } from '../src/modules/community/testsessions';

beforeEach(() => freshDb());

test('emojis : :nom: remplacé (serveur puis courants), sans toucher aux heures ni aux emojis déjà écrits', () => {
  const custom = new Map([['katon', '<:katon:111>'], ['raiton', '<a:raiton:222>']]);
  assert.equal(replaceEmojis('Mise à jour :katon: et :RAITON: :fire:', custom), 'Mise à jour <:katon:111> et <a:raiton:222> 🔥');
  assert.equal(replaceEmojis('Rendez-vous à 12:30:45', custom), 'Rendez-vous à 12:30:45');
  assert.equal(replaceEmojis('Déjà : <:katon:111> <a:raiton:222>', custom), 'Déjà : <:katon:111> <a:raiton:222>');
  assert.equal(replaceEmojis(':inconnu: reste tel quel', custom), ':inconnu: reste tel quel');
  assert.equal(replaceEmojis('Ratio 3:2 ok', custom), 'Ratio 3:2 ok');
  assert.equal(replaceEmojis(':fire::zap:', custom), '🔥⚡');
});

test('les embeds du bot convertissent les emojis automatiquement', () => {
  const e = brandEmbed({ title: ':rocket: Patch', description: 'Nouveau :crossed_swords: combat' });
  assert.equal(e.data.title, '🚀 Patch');
  assert.equal(e.data.description, 'Nouveau ⚔️ combat');
});

function makeSession(slots = 2) {
  const id = sessions.create({ name: 'Test Raiton', description: '', starts_at: Date.now() + 864e5, duration_minutes: 60, slots, role_id: null, channel_id: '1', created_by: 's' });
  const add = (u: string, status: 'registered' | 'waitlist', t: number) =>
    db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, ?, ?, ?)').run(id, u, status, t);
  add('a', 'registered', 1);
  add('b', 'registered', 2);
  add('w1', 'waitlist', 3);
  add('w2', 'waitlist', 4);
  return id;
}

test('/rappel : « je serai là » confirme, « je ne peux plus » libère la place pour la liste d’attente', async () => {
  const id = makeSession();
  let r = await handleReminderAnswer('a', id, 'yes');
  assert.ok(r.ok);
  assert.ok(sessions.participant(id, 'a')!.confirmed_at);
  r = await handleReminderAnswer('b', id, 'no');
  assert.ok(r.ok && /désinscrit/.test(r.text));
  assert.equal(sessions.participant(id, 'b'), undefined);
  assert.equal(sessions.participant(id, 'w1')!.status, 'registered', 'premier de la liste d’attente promu');
  assert.equal(sessions.participant(id, 'w2')!.status, 'waitlist');
  // Réponses impossibles
  assert.equal((await handleReminderAnswer('b', id, 'yes')).ok, false, 'plus inscrit');
  assert.equal((await handleReminderAnswer('w2', id, 'yes')).ok, false, 'liste d’attente : rien à confirmer');
  sessions.setStatus(id, 'cancelled');
  assert.equal((await handleReminderAnswer('a', id, 'no')).ok, false, 'session annulée');
  assert.equal((await handleReminderAnswer('a', 9999, 'yes')).ok, false);
});

test('/rappel : message privé valide et boutons acceptés en MP', () => {
  const s = sessions.get(makeSession())!;
  const p = reminderPayload(s, 'Petit rappel :fire:');
  p.embeds.forEach((e) => assert.doesNotThrow(() => e.toJSON()));
  p.components.forEach((c) => assert.doesNotThrow(() => c.toJSON()));
  assert.ok(p.embeds[0].data.description!.startsWith('Petit rappel 🔥'));
  assert.ok(getDmButtonHandler('tsdm'), 'les boutons de confirmation fonctionnent en message privé');
  assert.equal(getDmButtonHandler('ticket'), undefined, 'les autres boutons restent réservés au serveur');
});

test('/emojis reste dans les limites de Discord même avec 300 emojis', async () => {
  const { Collection } = await import('discord.js');
  const { commandsJson } = await import('../src/bot');
  const { sourceCommands } = await import('../src/bot/registry');
  const { embedLength } = await import('../src/bot/ui/embeds');
  commandsJson();
  const emojis = new Collection(Array.from({ length: 300 }, (_, k) => [String(1e17 + k), { id: String(1e17 + k), name: `emoji_tres_long_${k}`, animated: k % 2 === 0, available: true }] as const));
  let payload: any = null;
  await sourceCommands().get('emojis')!.execute({ guild: { emojis: { cache: emojis } }, reply: async (p: unknown) => (payload = p) } as never);
  const e = payload.embeds[0];
  assert.doesNotThrow(() => e.toJSON());
  assert.ok(embedLength(e) <= 6000, `taille ${embedLength(e)}`);
});
