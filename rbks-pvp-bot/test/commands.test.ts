import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandsJson } from '../src/bot';
import { allCommands, getCommand, sourceCommands } from '../src/bot/registry';
import { CommandInteractionOptionResolver } from 'discord.js';

test('toutes les commandes slash sont valides pour Discord', () => {
  const json = commandsJson(); // toJSON() valide noms, descriptions et options
  assert.deepEqual(json.map((c) => c.name).sort(), ['admin', 'candidature', 'dev', 'help', 'publier', 'rbks', 'session'], 'commandes regroupées');
  const names = new Set<string>();
  for (const c of json) {
    assert.match(c.name, /^[a-z0-9_-]{1,32}$/);
    assert.ok(!names.has(c.name), `doublon ${c.name}`);
    names.add(c.name);
    assert.ok(c.description.length <= 100);
    assert.ok((c.options ?? []).length <= 25);
    for (const o of (c.options ?? []) as any[]) {
      assert.ok(o.description.length >= 1 && o.description.length <= 100, `${c.name} ${o.name}`);
      if (o.type === 2) assert.ok(o.options.length <= 25);
    }
  }
  // Chaque commande documente son usage pour /help.
  for (const c of allCommands()) assert.ok(c.help.length > 0, c.data.name);
});

test('une sous-commande regroupée arrive à la commande d’origine avec sa sous-commande d’origine', async () => {
  commandsJson();
  const src = sourceCommands().get('invites')!;
  const original = src.execute;
  let seen: { sub: string | null; group: string | null; user: string | undefined } | null = null;
  src.execute = async (i) => void (seen = { sub: i.options.getSubcommand(false), group: i.options.getSubcommandGroup(false), user: i.options.getUser('membre')?.id });
  try {
    const user = { id: '42' };
    const options = new CommandInteractionOptionResolver({} as never, [{ type: 1, name: 'invitations', options: [{ type: 6, name: 'membre', value: '42', user } as never] }] as never, { users: new Map([['42', user]]) } as never);
    await getCommand('rbks')!.execute({ options } as never);
    assert.deepEqual(seen, { sub: 'voir', group: null, user: '42' });
    // Groupe : /admin ticket fermer → /ticket close
    const setup = sourceCommands().get('ticket')!;
    const orig2 = setup.execute;
    let sub2: string | null = null;
    setup.execute = async (i) => void (sub2 = i.options.getSubcommand());
    const o2 = new CommandInteractionOptionResolver({} as never, [{ type: 2, name: 'ticket', options: [{ type: 1, name: 'fermer', options: [] }] }] as never, {} as never);
    try {
      await getCommand('admin')!.execute({ options: o2 } as never);
    } finally {
      setup.execute = orig2;
    }
    assert.equal(sub2, 'close');
  } finally {
    src.execute = original;
  }
});

test('/help : vue d’ensemble et détail par catégorie restent dans les limites de Discord', async () => {
  (await import('./helpers')).freshDb();
  commandsJson();
  const { embedLength } = await import('../src/bot/ui/embeds');
  const help = getCommand('help')!;
  const member = { id: '1', permissions: { has: () => true }, roles: { cache: new Map() }, guild: { ownerId: '1' } };
  let payload: any = null;
  await help.execute({ member, reply: async (p: any) => (payload = p), deferred: false, replied: false } as never);
  const overview = payload.embeds[0];
  assert.ok(embedLength(overview) <= 6000);
  for (const f of overview.data.fields) assert.ok(f.value.length <= 1024);
  const cats = payload.components[0].components[0].options.map((o: any) => o.value).filter((v: string) => v !== '*');
  assert.ok(cats.length >= 6, 'toutes les catégories visibles pour le fondateur');
});
