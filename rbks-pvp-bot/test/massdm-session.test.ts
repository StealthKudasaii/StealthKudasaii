import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { freshDb } from './helpers';
import { db } from '../src/db';
import { __setClientForTests } from '../src/bot/client';
import { commandsJson } from '../src/bot';
import { sourceCommands } from '../src/bot/registry';
import { embedLength } from '../src/bot/ui/embeds';
import { sessions } from '../src/modules/community/testsessions';
import { campaigns, recipients, KEY_RE } from '../src/modules/massdm/massdm.repo';
import { dmEmbed, refreshRecipients, runCampaign } from '../src/modules/massdm/massdm.service';
import { sessionRecipients } from '../src/modules/massdm/session';

const received: string[] = [];

function setup() {
  freshDb();
  received.length = 0;
  const id = sessions.create({ name: 'Session Raiton', description: '', starts_at: Date.UTC(2026, 11, 20, 17, 0), duration_minutes: 90, slots: 3, role_id: null, channel_id: '1', created_by: 's' });
  const add = (u: string, status: string, confirmed: number | null, t: number) =>
    db().prepare('INSERT INTO test_session_participants (session_id, user_id, status, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?)').run(id, u, status, t, confirmed);
  add('ok1', 'registered', 1, 1);
  add('ok2', 'registered', 2, 2);
  add('pending', 'registered', null, 3);
  add('wait', 'waitlist', null, 4);
  const member = (uid: string, dmOpen = true) => ({
    id: uid,
    displayName: uid,
    user: { tag: `${uid}#0`, bot: false },
    send: async () => {
      if (!dmOpen) throw new Error('Cannot send messages to this user');
      received.push(uid);
    },
  });
  const members = new Collection<string, ReturnType<typeof member>>([
    ['ok1', member('ok1')],
    ['ok2', member('ok2', false)],
    ['pending', member('pending')],
    ['wait', member('wait')],
  ]);
  const guild = {
    id: process.env.GUILD_ID!,
    roles: { cache: new Collection() },
    emojis: { cache: new Collection() },
    members: { cache: members, fetch: async (u: string) => members.get(u) ?? Promise.reject(new Error('Unknown Member')) },
  };
  __setClientForTests({ isReady: () => false, guilds: { cache: new Collection([[process.env.GUILD_ID!, guild]]) } });
  return { sessionId: id, guild };
}

beforeEach(() => setup());

test('destinataires selon la cible', () => {
  const s = sessions.list()[0];
  assert.deepEqual(sessionRecipients(s.id, 'confirmes'), ['ok1', 'ok2']);
  assert.deepEqual(sessionRecipients(s.id, 'inscrits'), ['ok1', 'ok2', 'pending']);
  assert.deepEqual(sessionRecipients(s.id, 'tous'), ['ok1', 'ok2', 'pending', 'wait']);
});

test('un envoi de session est un vrai lot : destinataires, clés, nouveaux confirmés', async () => {
  const s = sessions.list()[0];
  const id = campaigns.create({ name: campaigns.uniqueName(s.name), roleId: null, withKeys: true, createdBy: 'f', sessionId: s.id, sessionTarget: 'confirmes' });
  assert.equal(campaigns.get(id)!.name, 'Session Raiton');
  assert.equal(campaigns.uniqueName(s.name), 'Session Raiton (2)', 'nom libre si déjà pris');
  let r = await refreshRecipients(id);
  assert.equal(r.added, 2);
  assert.deepEqual(recipients.list(id).map((x) => x.user_id), ['ok1', 'ok2']);
  assert.ok(recipients.list(id).every((x) => KEY_RE.test(x.access_key!)), 'chaque participant a sa clé');
  // « pending » confirme plus tard : « Ajouter les nouveaux participants » l'ajoute sans toucher aux autres clés.
  const before = recipients.list(id).map((x) => x.access_key);
  sessions.confirm(s.id, 'pending');
  r = await refreshRecipients(id);
  assert.equal(r.added, 1);
  assert.deepEqual(recipients.list(id).slice(0, 2).map((x) => x.access_key), before);
});

test('message : variables de session, rappel de la session et clé', () => {
  const s = sessions.list()[0];
  const id = campaigns.create({ name: 'x', roleId: null, withKeys: true, createdBy: 'f', sessionId: s.id, sessionTarget: 'confirmes' });
  campaigns.setMessage(id, '🎮 {session} :fire:', 'Salut {pseudo}, rendez-vous {date} pour {session} ! Ta clé : {cle}');
  const e = dmEmbed(campaigns.get(id)!, { userId: 'ok1', displayName: 'Naruto', key: 'RBKS-AAAA-BBBB-CCCC', roblox: null });
  assert.equal(e.data.title, '🎮 Session Raiton 🔥');
  assert.equal(e.data.description, `Salut Naruto, rendez-vous <t:${Math.floor(s.starts_at / 1000)}:F> pour Session Raiton ! Ta clé : \`RBKS-AAAA-BBBB-CCCC\``);
  assert.ok(e.data.fields!.some((f) => f.name === '🎮 Session'));
  assert.ok(e.data.fields!.some((f) => f.value.includes('RBKS-AAAA-BBBB-CCCC')));
  assert.doesNotThrow(() => e.toJSON());
});

test('envoi enregistré : reçus et échecs visibles dans le lot', async () => {
  const s = sessions.list()[0];
  const id = campaigns.create({ name: 'x', roleId: null, withKeys: false, createdBy: 'f', sessionId: s.id, sessionTarget: 'confirmes' });
  campaigns.setMessage(id, 'T', 'M');
  await refreshRecipients(id);
  const counts = await runCampaign(id);
  assert.deepEqual(received, ['ok1']);
  assert.deepEqual(counts, { total: 2, pending: 0, sent: 1, failed: 1 });
  assert.equal(campaigns.get(id)!.status, 'done');
  assert.equal(recipients.list(id).find((x) => x.user_id === 'ok2')!.error, 'Cannot send messages to this user');
});

test('/massdm open et /massdm list affichent le lot de session', async () => {
  const s = sessions.list()[0];
  commandsJson();
  const id = campaigns.create({ name: 'Session Raiton', roleId: null, withKeys: true, createdBy: 'f', sessionId: s.id, sessionTarget: 'confirmes' });
  campaigns.setMessage(id, '🎮 {session}', 'Rendez-vous {date}');
  const run = async (sub: string) => {
    let payload: any = null;
    const i: any = {
      options: { getSubcommand: () => sub, getString: () => 'Session Raiton' },
      user: { id: 'f' },
      member: { displayName: 'Fondateur' },
      guild: (await import('../src/bot/client')).getGuild(),
      deferred: false,
      replied: false,
      deferReply: async () => (i.deferred = true),
      editReply: async (p: any) => (payload = p),
      reply: async (p: any) => (payload = p),
    };
    await sourceCommands().get('massdm')!.execute(i);
    return payload;
  };
  const open = await run('open');
  assert.match(open.embeds[0].data.description, /participants confirmés de la session « Session Raiton »/);
  assert.ok(open.embeds.reduce((n: number, e: any) => n + embedLength(e), 0) <= 6000);
  open.embeds.forEach((e: any) => e.toJSON());
  open.components.forEach((c: any) => c.toJSON());
  assert.equal(campaigns.counts(id).total, 2, 'ouvrir le lot ajoute les participants confirmés');
  const list = await run('list');
  const embed = list.embeds ? list.embeds[0] : list;
  assert.ok(embed.data.fields.some((f: any) => f.name.startsWith('Session Raiton') && f.value.includes('🎮')));
});
