import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection } from 'discord.js';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { __setClientForTests } from '../src/bot/client';
import { embedLength } from '../src/bot/ui/embeds';
import { createSession, onSessionsChanged, sessionBoardChannelId, sessions } from '../src/modules/community/testsessions';
import { boardPayload, __testing } from '../src/modules/community/sessionboard';
import { campaigns, recipients } from '../src/modules/massdm/massdm.repo';
import { myKeysEmbed } from '../src/modules/massdm/massdm.service';

const BOARD = '800000000000000001';
beforeEach(() => {
  freshDb();
  const channels = new Collection<string, { id: string; name: string; type: ChannelType }>([
    [BOARD, { id: BOARD, name: '🎮・session-test', type: ChannelType.GuildText }],
    ['v', { id: 'v', name: 'Session de test', type: ChannelType.GuildVoice }],
    ['a', { id: 'a', name: 'annonces', type: ChannelType.GuildText }],
  ]);
  __setClientForTests({ isReady: () => false, guilds: { cache: new Collection([[process.env.GUILD_ID!, { id: process.env.GUILD_ID!, channels: { cache: channels }, emojis: { cache: new Collection() } }]]) } });
});

const json = (x: { toJSON(): unknown }) => assert.doesNotThrow(() => x.toJSON());
const total = (embeds: { data: unknown }[]) => embeds.reduce((n, e) => n + embedLength(e as never), 0);

test('salon du panneau détecté (seul salon textuel « session »), ou choisi', () => {
  assert.equal(sessionBoardChannelId(), BOARD, 'le salon vocal « Session de test » est ignoré');
});

test('panneau vide : « aucune session », boutons clé / inscriptions / notifications', () => {
  const p = boardPayload();
  assert.equal(p.embeds.length, 1);
  assert.match(p.embeds[0].data.description!, /Aucune session de test/);
  assert.equal(p.components.length, 1);
  p.embeds.forEach(json);
  p.components.forEach(json);
});

test('panneau avec 12 sessions : dans les limites de Discord', () => {
  for (let k = 0; k < 12; k++) {
    sessions.create({ name: `Session ${k} avec un nom un peu long pour tester les limites`, description: 'x'.repeat(1500), starts_at: Date.now() + (k + 1) * 864e5, duration_minutes: 90, slots: 10, role_id: '700000000000000001', channel_id: BOARD, created_by: 's' });
  }
  const p = boardPayload();
  assert.equal(p.embeds.length, 10, 'en-tête + 9 sessions');
  assert.ok(total(p.embeds) <= 6000, `taille ${total(p.embeds)}`);
  assert.equal(p.components.length, 2, 'menu + boutons');
  p.embeds.forEach(json);
  p.components.forEach(json);
  assert.match(p.embeds[0].data.description!, /3 autre\(s\) session\(s\)/);
});

test('créer une session en mode panneau ne publie aucun message séparé', async () => {
  let changed = 0;
  onSessionsChanged(() => changed++);
  const s = await createSession({ name: 'Raiton', description: '', starts_at: Date.now() + 864e5, duration_minutes: 60, slots: 2, role_id: null, channel_id: null, created_by: 's', ping: false });
  assert.equal(s.channel_id, BOARD);
  assert.equal(s.message_id, null);
  assert.ok(changed >= 1, 'le panneau est prévenu');
});

test('réponse privée : boutons selon la situation du joueur', () => {
  const id = sessions.create({ name: 'Raiton', description: '', starts_at: Date.now() + 864e5, duration_minutes: 60, slots: 2, role_id: null, channel_id: BOARD, created_by: 's' });
  const member = { id: 'u1' } as never;
  const labels = () => (__testing.detailPayload(sessions.get(id)!, member).components[0].toJSON() as { components: { label: string }[] }).components.map((c) => c.label);
  assert.deepEqual(labels(), ['S’inscrire']);
  db().prepare("INSERT INTO test_session_participants (session_id, user_id, status, created_at) VALUES (?, 'u1', 'registered', 1)").run(id);
  assert.deepEqual(labels(), ['Je confirme ma présence', 'Se désinscrire']);
  sessions.confirm(id, 'u1');
  assert.deepEqual(labels(), ['Se désinscrire']);
  const p = __testing.detailPayload(sessions.get(id)!, member, 'ok');
  p.embeds.forEach(json);
});

test('bouton « Ma clé d’accès »', () => {
  assert.match(myKeysEmbed('u1').data.description!, /pas encore de clé/);
  const c = campaigns.create({ name: 'beta', roleId: '1', withKeys: true, createdBy: 's' });
  campaigns.setMessage(c, 'Accès bêta', 'm');
  recipients.addMissing(campaigns.get(c)!, [{ id: 'u1', tag: 'u1' }]);
  const e = myKeysEmbed('u1');
  assert.ok(e.data.fields![0].value.includes(recipients.list(c)[0].access_key!));
});
