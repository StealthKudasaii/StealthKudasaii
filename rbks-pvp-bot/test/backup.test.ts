import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ChannelType, Collection, PermissionFlagsBits } from 'discord.js';
import { freshDb } from './helpers';
import { db, initDb, closeDb } from '../src/db';
import { __setClientForTests } from '../src/bot/client';
import { getSetting, setSetting, clearSettingsCache } from '../src/core/settings';
import { applyPendingRestore, backupChannelProblem, commitRestore, makeBackupArchive, pendingRestorePath, prepareRestore, tickDiscordBackup, uploadBackup } from '../src/core/discordBackup';

const CH = '700000000000000001';
let sent: any[];
let visibleToEveryone = false;

beforeEach(() => {
  freshDb();
  sent = [];
  visibleToEveryone = false;
  const everyone = { id: process.env.GUILD_ID };
  const channel: any = {
    id: CH,
    type: ChannelType.GuildText,
    isTextBased: () => true,
    guild: { roles: { everyone } },
    permissionsFor: (r: unknown) => (r === everyone ? { has: (p: bigint) => p === PermissionFlagsBits.ViewChannel && visibleToEveryone } : null),
    send: async (p: any) => (sent.push(p), { id: 'm1' }),
  };
  __setClientForTests({
    isReady: () => false,
    guilds: { cache: new Collection([[process.env.GUILD_ID!, { id: process.env.GUILD_ID!, emojis: { cache: new Collection() }, channels: { fetch: async (id: string) => (id === CH ? channel : null) } }]]) },
  });
});

test('archive : base compressée, sans les sessions du panel', async () => {
  db().prepare('INSERT INTO web_sessions (sid, sess, expires) VALUES (?, ?, ?)').run('secret-sid', '{}', Date.now() + 1e6);
  setSetting('brand.name', 'RBKS TEST');
  const a = await makeBackupArchive();
  assert.ok(a.file.endsWith('.sqlite.gz'));
  const raw = zlib.gunzipSync(fs.readFileSync(a.file));
  const tmp = path.join(path.dirname(a.file), 'verif.sqlite');
  fs.writeFileSync(tmp, raw);
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(tmp, { readOnly: true });
  assert.equal((d.prepare('SELECT COUNT(*) n FROM web_sessions').get() as any).n, 0, 'cookies du panel retirés');
  assert.match(String((d.prepare("SELECT value FROM settings WHERE key = 'brand.name'").get() as any).value), /RBKS TEST/);
  d.close();
  fs.rmSync(tmp);
});

test('envoi sur Discord : salon privé obligatoire, sauvegarde quotidienne', async () => {
  assert.match((await uploadBackup('manual')).message, /Aucun salon/);
  setSetting('channels.overrides', { backups: CH });
  visibleToEveryone = true;
  assert.match((await uploadBackup('manual')).message, /visible par tout le monde/);
  assert.equal(sent.length, 0);
  visibleToEveryone = false;
  const r = await uploadBackup('manual', '42');
  assert.ok(r.ok, r.message);
  assert.equal(sent.length, 1);
  assert.match(sent[0].files[0].name, /\.sqlite\.gz$/);
  assert.equal(sent[0].components[0].toJSON().components[0].custom_id, 'bkp:restore');
  // Tâche planifiée : rien avant 24 h, puis un envoi.
  await tickDiscordBackup();
  assert.equal(sent.length, 1);
  await tickDiscordBackup(Date.now() + 25 * 3600_000);
  assert.equal(sent.length, 2);
  assert.equal(backupChannelProblem(null), 'Salon introuvable.');
});

test('restauration : vérification du fichier, puis remplacement de la base au démarrage', async () => {
  setSetting('brand.name', 'Ancienne base');
  db().prepare("INSERT INTO test_sessions (name, description, starts_at, slots, created_at) VALUES ('Raiton', '', 1, 5, 1)").run();
  const archive = fs.readFileSync((await makeBackupArchive()).file);
  assert.throws(() => prepareRestore(Buffer.from('pas une base')), /pas une sauvegarde/);
  const summary = prepareRestore(archive);
  assert.equal(summary.sessions, 1);
  commitRestore();
  assert.ok(fs.existsSync(pendingRestorePath()));
  // Simule un redémarrage avec une base fichier différente.
  const dbFile = path.join(process.env.DATA_DIR!, 'restore-test.sqlite');
  closeDb();
  clearSettingsCache();
  initDb(dbFile);
  setSetting('brand.name', 'Nouvelle base vide');
  closeDb();
  clearSettingsCache();
  assert.ok(applyPendingRestore(dbFile));
  assert.ok(!fs.existsSync(pendingRestorePath()));
  initDb(dbFile);
  assert.equal(getSetting('brand.name'), 'Ancienne base');
  assert.equal((db().prepare('SELECT COUNT(*) n FROM test_sessions').get() as any).n, 1);
  assert.ok(fs.readdirSync(path.join(process.env.DATA_DIR!, 'backups')).some((f) => f.startsWith('avant-restauration-')), 'ancienne base gardée');
  closeDb();
  assert.equal(applyPendingRestore(dbFile), false, 'rien à faire sans restauration en attente');
});
