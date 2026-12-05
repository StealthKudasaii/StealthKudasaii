import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers';
import { embedLength } from '../src/bot/ui/embeds';
import { endPoll, parsePollOptions, pollComponents, pollEmbed, polls, winnersOf, __testing } from '../src/modules/community/polls';

beforeEach(() => freshDb());

const json = (x: { toJSON(): unknown }) => assert.doesNotThrow(() => x.toJSON());

function makePoll(opts: Partial<{ live: boolean; multi: boolean; max: number | null; anonymous: boolean }> = {}) {
  const parsed = parsePollOptions('⚡ Raiton rapide | Plus de vitesse\n💥 Raiton puissant | Plus de dégâts\n:fire: Fusion Katon');
  assert.ok(parsed.ok);
  return polls.create({
    question: 'Quelle refonte du Raiton ?',
    description: 'On hésite pour la V0.3 :zap:',
    options: parsed.options,
    meta: parsed.meta,
    multi: opts.multi ?? false,
    max_choices: opts.max ?? null,
    anonymous: opts.anonymous ?? true,
    live: opts.live ?? true,
    ends_at: null,
    created_by: 's',
    role_id: '700000000000000001',
    image_url: 'https://exemple.com/raiton.png',
  });
}

test('réponses : emoji, :nom:, description après « | », doublons, limites', () => {
  const r = parsePollOptions('- ⚡ Raiton rapide | Plus de vitesse\n\n:fire: Fusion Katon\nRaiton rapide\n🇫🇷 Option drapeau\n<:katon:123456789012345678> Custom | ok');
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.meta, [
    { label: 'Raiton rapide', description: 'Plus de vitesse', emoji: '⚡' },
    { label: 'Fusion Katon', description: '', emoji: '🔥' },
    { label: 'Option drapeau', description: '', emoji: '🇫🇷' },
    { label: 'Custom', description: 'ok', emoji: '<:katon:123456789012345678>' },
  ]);
  assert.equal(parsePollOptions('A').ok, false);
  assert.equal(parsePollOptions(`A\n${'x'.repeat(81)}`).ok, false);
  assert.equal(parsePollOptions(`A\nB | ${'x'.repeat(81)}`).ok, false);
  assert.equal(parsePollOptions(Array.from({ length: 21 }, (_, i) => `R${i}`).join('\n')).ok, false);
});

test('résultats en direct ou cachés jusqu’à la fin', () => {
  const live = polls.get(makePoll({ live: true }))!;
  polls.vote(live.id, 'u1', [0]);
  let e = pollEmbed(polls.get(live.id)!);
  assert.equal(e.data.title, '📊 Quelle refonte du Raiton ?');
  assert.equal(e.data.description, 'On hésite pour la V0.3 ⚡');
  assert.equal(e.data.image!.url, 'https://exemple.com/raiton.png');
  assert.match(e.data.fields![0].value, /Plus de vitesse\n`▰+/);
  const hidden = polls.get(makePoll({ live: false }))!;
  polls.vote(hidden.id, 'u1', [0]);
  e = pollEmbed(polls.get(hidden.id)!);
  assert.ok(!e.data.fields!.some((f) => f.value.includes('vote(s)')), 'aucun résultat visible');
  assert.match(e.data.fields!.find((f) => f.name === '📋 Règles')!.value, /résultats à la fin/);
  const labels = pollComponents(polls.get(hidden.id)!)[1].toJSON().components.map((c: any) => c.label);
  assert.ok(labels.includes('Résultats (staff)'));
});

test('clôture : gagnant, égalité, conclusion de l’équipe', async () => {
  const id = makePoll();
  polls.vote(id, 'u1', [1]);
  polls.vote(id, 'u2', [1]);
  polls.vote(id, 'u3', [0]);
  assert.equal(await endPoll(id, 's', 'On part sur le Raiton puissant pour la V0.3.'), true);
  let e = pollEmbed(polls.get(id)!);
  assert.ok(e.data.fields![1].name.endsWith('🏆'));
  assert.match(e.data.fields!.find((f) => f.name === '🏆 Résultat')!.value, /Raiton puissant\*\* l’emporte avec 2 vote\(s\) \(67 %\)/);
  assert.equal(e.data.fields!.find((f) => f.name === '📌 Décision de l’équipe')!.value, 'On part sur le Raiton puissant pour la V0.3.');
  assert.equal(pollComponents(polls.get(id)!).length, 0, 'plus de vote possible (sondage anonyme : pas de bouton votants)');
  assert.equal(await endPoll(id, 's'), false, 'déjà terminé sans nouvelle conclusion');
  assert.equal(await endPoll(id, 's', 'Finalement : fusion.'), true, 'conclusion modifiable après coup');
  assert.equal(polls.get(id)!.conclusion, 'Finalement : fusion.');
  assert.deepEqual(winnersOf([2, 2, 0]), [0, 1]);
  assert.deepEqual(winnersOf([0, 0]), []);
  const tie = makePoll();
  polls.vote(tie, 'a', [0]);
  polls.vote(tie, 'b', [2]);
  await endPoll(tie, 's');
  e = pollEmbed(polls.get(tie)!);
  assert.match(e.data.fields!.find((f) => f.name === '🏆 Résultat')!.value, /Égalité/);
});

test('choix multiples limités et vote réservé affiché', () => {
  const id = makePoll({ multi: true, max: 2, anonymous: false });
  const select = pollComponents(polls.get(id)!)[0].toJSON().components[0] as any;
  assert.equal(select.max_values, 2);
  assert.equal(select.options[0].description, 'Plus de vitesse');
  assert.match(pollEmbed(polls.get(id)!).data.fields!.find((f) => f.name === '📋 Règles')!.value, /jusqu’à 2 choix.*votes publics.*réservé à <@&700000000000000001>/);
});

test('20 réponses détaillées + contexte : dans les limites de Discord', () => {
  const raw = Array.from({ length: 20 }, (_, i) => `🔥 Réponse numéro ${i} assez longue pour remplir | ${'d'.repeat(80)}`).join('\n');
  const parsed = parsePollOptions(raw);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const id = polls.create({ question: 'Q'.repeat(200), description: 'c'.repeat(1000), options: parsed.options, meta: parsed.meta, multi: true, anonymous: false, live: true, ends_at: Date.now() + 1e6, created_by: 's' });
  for (let u = 0; u < 30; u++) polls.vote(id, `u${u}`, [u % 20]);
  const e = pollEmbed(polls.get(id)!);
  json(e);
  assert.ok(embedLength(e) <= 6000, `taille ${embedLength(e)}`);
  pollComponents(polls.get(id)!).forEach(json);
});

test('aperçu avant publication et fenêtre de saisie valides', () => {
  const draftId = __testing.newDraft({ authorId: 's', channelId: '1', durationMs: 7200_000, multi: false, maxChoices: null, anonymous: true, live: false, roleId: null, mentionRoleId: '9', imageFile: null });
  const d = __testing.drafts.get(draftId)!;
  json(__testing.composeModal(draftId, d));
  d.question = 'Q ?';
  d.optionsRaw = 'A | a\nB';
  const parsed = parsePollOptions(d.optionsRaw);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const p = __testing.previewPayload(draftId, d, parsed.meta);
  p.embeds.forEach(json);
  p.components.forEach(json);
  assert.match(p.embeds[0].data.description!, /mention de <@&9>/);
  const withFile = __testing.newDraft({ authorId: 's', channelId: '1', durationMs: null, multi: false, maxChoices: null, anonymous: true, live: true, roleId: null, mentionRoleId: null, imageFile: { url: 'https://cdn.discordapp.com/x.png', name: 'x.png' } });
  const m = __testing.composeModal(withFile, __testing.drafts.get(withFile)!).toJSON() as { components: unknown[] };
  assert.equal(m.components.length, 3, 'pas de champ « lien d’image » quand un fichier est joint');
});
