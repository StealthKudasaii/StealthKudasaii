import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection } from 'discord.js';
import { freshDb } from './helpers';
import { __setClientForTests } from '../src/bot/client';
import { setResource } from '../src/core/resources';
import { embedLength } from '../src/bot/ui/embeds';
import { publications, publicationEmbeds, publicationMessages, publishPublication } from '../src/modules/publications';
import { packMessages, parts, splitText } from '../src/modules/publications/parts';
import { convertLegacy, editorPayload } from '../src/modules/publications/editor';

const CH = '800000000000000001';
let sent: any[];
let deleted: string[];
let store: Map<string, any>;

function fakeMessage(id: string, payload: any, channel: any) {
  const m: any = {
    id,
    channel,
    embeds: payload.embeds,
    attachments: new Collection(),
    crosspostable: false,
    edit: async (p: any) => {
      m.embeds = p.embeds;
      m.edited = (m.edited ?? 0) + 1;
      return m;
    },
    delete: async () => {
      deleted.push(id);
      store.delete(id);
    },
  };
  return m;
}

beforeEach(() => {
  freshDb();
  sent = [];
  deleted = [];
  store = new Map();
  let n = 0;
  const channel: any = {
    id: CH,
    type: ChannelType.GuildText,
    isTextBased: () => true,
    send: async (p: any) => {
      const m = fakeMessage(`m${++n}`, p, channel);
      store.set(m.id, m);
      sent.push(p);
      return m;
    },
    messages: { fetch: async (id: string) => store.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 })) },
  };
  setResource('channel:patchnotes', 'channel', CH);
  __setClientForTests({
    isReady: () => false,
    guilds: { cache: new Collection([[process.env.GUILD_ID!, { id: process.env.GUILD_ID!, emojis: { cache: new Collection() }, roles: { cache: new Collection() }, channels: { fetch: async (id: string) => (id === CH ? channel : null) } }]]) },
  });
});

const newPatch = () =>
  publications.create({ kind: 'patchnote', version: 'V0.3', title: 'Raiton', description: 'Grosse mise à jour', features: '', fixes: '', balance: '', image_url: null, publish_date: Date.now(), ping: false }, '1');

test('découpe : texte coupé entre deux lignes, messages ≤ 10 embeds et ≤ 6 000 caractères', () => {
  const text = Array.from({ length: 300 }, (_, i) => `- ligne ${i} avec un peu de texte`).join('\n');
  const chunks = splitText(text, 3800);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((c) => c.length <= 3800 && !c.startsWith('\n')));
  assert.equal(chunks.join('\n'), text);
  const id = newPatch();
  for (let i = 0; i < 14; i++) parts.add(id, { title: `Partie ${i + 1}`, content: i === 3 ? text : `- contenu ${i}` });
  const msgs = publicationMessages(publications.get(id)!);
  assert.ok(msgs.length >= 2);
  for (const m of msgs) {
    assert.ok(m.length <= 10);
    assert.ok(m.reduce((s, e) => s + embedLength(e), 0) <= 6000);
    m.forEach((e) => e.toJSON());
  }
  const all = msgs.flat();
  assert.match(all[0].data.title!, /Patch note V0\.3 — Raiton/);
  assert.equal(all[0].data.footer, undefined, 'pied de page sur le dernier bloc seulement');
  assert.ok(all[all.length - 1].data.footer);
  assert.ok(all.some((e) => e.data.title === 'Partie 4 (suite)'));
  assert.equal(packMessages([]).length, 0);
});

test('publication sur plusieurs messages, puis mise à jour : messages modifiés, suite ajoutée ou supprimée', async () => {
  const id = newPatch();
  const big = Array.from({ length: 120 }, (_, i) => `- point ${i} : du texte pour remplir le patch note`).join('\n');
  parts.add(id, { title: '⚔️ Personnages', content: big });
  parts.add(id, { title: '🛠️ Corrections', content: big });
  let p = await publishPublication(id);
  const total = publicationMessages(p).length;
  assert.ok(total >= 2);
  assert.equal(sent.length, total);
  assert.equal(publications.extraMessages(p).length, total - 1);
  // Raccourci : une seule partie courte → la suite est supprimée, le premier message est modifié.
  parts.replaceAll(id, [{ title: '⚔️ Personnages', content: '- Kakashi' }]);
  p = await publishPublication(id);
  assert.equal(sent.length, total, 'aucun nouveau message');
  assert.equal(deleted.length, total - 1);
  assert.equal(publications.extraMessages(p).length, 0);
  assert.equal(store.get(p.message_id!).embeds[1].data.title, '⚔️ Personnages');
  // Rallongé : la suite est publiée sous le premier message.
  parts.add(id, { title: '🛠️ Corrections', content: big });
  p = await publishPublication(id);
  assert.ok(publications.extraMessages(p).length >= 1);
  assert.equal(sent.length, total + publications.extraMessages(p).length);
});

test('anciens patch notes convertis en parties ; éditeur valide', () => {
  const id = publications.create({ kind: 'patchnote', version: 'V0.1', title: 'Old', description: '', features: 'a\nb', fixes: 'c', balance: '', image_url: null, publish_date: Date.now(), ping: false }, '1');
  convertLegacy(publications.get(id)!);
  const p = publications.get(id)!;
  assert.equal(p.features, '');
  assert.deepEqual(parts.list(id).map((x) => [x.title, x.content]), [['✨ Nouveautés', '• a\n• b'], ['🛠️ Corrections', '• c']]);
  const payload = editorPayload(p);
  payload.embeds.forEach((e) => e.toJSON());
  payload.components.forEach((c) => c.toJSON());
  assert.match(payload.embeds[0].data.description!, /Brouillon/);
  assert.equal(publicationEmbeds(p).length, 3);
  // Ordre des parties
  const [a, b] = parts.list(id);
  parts.move(b.id, -1);
  assert.deepEqual(parts.list(id).map((x) => x.id), [b.id, a.id]);
});

test('import d’un patch note depuis un fichier (V0.44)', async () => {
  const fs = await import('node:fs');
  const { parsePatchnoteText, checkParsedPatchnote } = await import('../src/modules/publications/parts');
  const parsed = parsePatchnoteText(fs.readFileSync('patchnotes/V0.44.md', 'utf8'));
  assert.equal(parsed.title, '⚔️ À CHACUN SON STYLE');
  assert.match(parsed.intro, /^Jusqu'ici/);
  assert.equal(checkParsedPatchnote(parsed), null);
  assert.equal(parsed.parts[0].title, '🆕 AJOUTS — 🎒 Inventaire');
  assert.equal(parsed.parts.at(-1)!.title, '📌 NOTES');
  const id = newPatch();
  publications.update(id, { title: parsed.title, description: parsed.intro });
  parts.replaceAll(id, parsed.parts);
  const msgs = publicationMessages(publications.get(id)!);
  for (const m of msgs) {
    assert.ok(m.length <= 10);
    assert.ok(m.reduce((s, e) => s + embedLength(e), 0) <= 6000);
    m.forEach((e) => e.toJSON());
  }
  console.log(`# V0.44 : ${parsed.parts.length} parties, ${msgs.length} message(s)`);
  // Syntaxe minimale et erreurs lisibles
  assert.deepEqual(parsePatchnoteText('Titre simple\n\n## A\n### Sous\nx'), { title: 'Titre simple', intro: '', parts: [{ title: 'A', content: '**Sous**\nx' }] });
  assert.match(checkParsedPatchnote(parsePatchnoteText('# T\nintro'))!, /Aucune partie/);
});
