import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, type GuildTextBasedChannel } from 'discord.js';
import { env } from '../config/env';
import { loadSqlite } from '../db';
import { backupDatabase } from './backup';
import { getSetting, setSetting } from './settings';
import { childLogger } from './logger';
import { fetchTextChannel } from '../bot/messages';
import { tryGetGuild } from '../bot/client';
import { brandEmbed } from '../bot/ui/embeds';
import { COLORS } from '../config/constants';

/**
 * Sauvegardes envoyées sur Discord : chaque jour, une copie compressée de la base part dans un salon privé.
 * Si le PC ou le VPS disparaît, il suffit de réinstaller le bot et de cliquer sur « Restaurer » sous la sauvegarde.
 */

const log = childLogger('discord-backup');

/** Discord refuse les fichiers de plus de 10 Mo sur un serveur sans boost : on garde de la marge. */
export const MAX_UPLOAD = 9_500_000;
export const DISCORD_BACKUP_EVERY = 24 * 3600_000;
/** Tables jamais envoyées : sessions de connexion au panel (des cookies valides). */
const STRIPPED_TABLES = ['web_sessions'];

export const backupChannelId = (): string | null => getSetting('channels.overrides')['backups'] ?? null;

/** Le salon doit être privé : @everyone ne doit pas pouvoir le voir. */
export function backupChannelProblem(ch: { type: ChannelType; permissionsFor?: unknown; guild?: { roles: { everyone: unknown } } } | null): string | null {
  if (!ch) return 'Salon introuvable.';
  if (ch.type !== ChannelType.GuildText) return 'Choisis un salon textuel.';
  const everyone = ch.guild?.roles.everyone;
  const perms = typeof ch.permissionsFor === 'function' && everyone ? (ch.permissionsFor as (r: unknown) => { has(p: bigint): boolean } | null)(everyone) : null;
  if (!perms || perms.has(PermissionFlagsBits.ViewChannel)) return 'Ce salon est visible par tout le monde. Les sauvegardes contiennent les clés d’accès et les candidatures : choisis un salon que seuls le Fondateur (et le bot) peuvent voir.';
  return null;
}

/** Copie de la base sans les données de connexion au panel, compressée (gzip). */
export async function makeBackupArchive(): Promise<{ file: string; size: number; rawSize: number }> {
  const local = await backupDatabase();
  const tmp = `${local}.share`;
  fs.copyFileSync(local, tmp);
  try {
    const { DatabaseSync } = loadSqlite();
    const d = new DatabaseSync(tmp);
    try {
      for (const t of STRIPPED_TABLES) d.exec(`DELETE FROM ${t}`);
      d.exec('VACUUM');
    } finally {
      d.close();
    }
    const raw = fs.readFileSync(tmp);
    const gz = zlib.gzipSync(raw, { level: 9 });
    const file = `${local.replace(/\.sqlite$/, '')}.sqlite.gz`;
    fs.writeFileSync(file, gz);
    return { file, size: gz.length, rawSize: raw.length };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Envoie une sauvegarde dans le salon des sauvegardes. Retourne un message d'erreur lisible, ou null si tout va bien. */
export async function uploadBackup(trigger: 'auto' | 'manual', actorId: string | null = null): Promise<{ ok: boolean; message: string }> {
  const id = backupChannelId();
  if (!id) return { ok: false, message: 'Aucun salon de sauvegarde : choisis-en un avec `/admin salon definir fonction:Sauvegardes`.' };
  const ch = (await fetchTextChannel(id)) as GuildTextBasedChannel | null;
  const problem = backupChannelProblem(ch as never);
  if (problem) return { ok: false, message: problem };
  const archive = await makeBackupArchive();
  const mb = (n: number) => `${(n / 1e6).toFixed(n < 1e6 ? 2 : 1)} Mo`;
  if (archive.size > MAX_UPLOAD) {
    await ch!.send({ embeds: [brandEmbed({ title: '⚠️ Sauvegarde trop lourde pour Discord', description: `La sauvegarde fait ${mb(archive.size)} (limite ${mb(MAX_UPLOAD)}). Elle reste sur l’ordinateur du bot : \`${archive.file}\`.`, color: COLORS.warning })] });
    return { ok: false, message: `Sauvegarde trop lourde pour Discord (${mb(archive.size)}).` };
  }
  const name = path.basename(archive.file);
  const msg = await ch!.send({
    embeds: [
      brandEmbed({
        title: trigger === 'auto' ? '💾 Sauvegarde automatique' : '💾 Sauvegarde manuelle',
        description:
          `Base complète du bot (sessions, clés, candidatures, patch notes, réglages…) : ${mb(archive.size)} compressée.${actorId ? `\nDemandée par <@${actorId}>.` : ''}\n\n` +
          '**En cas de perte du PC ou du VPS** : réinstalle le bot, puis clique sur **♻️ Restaurer** sous cette sauvegarde.\n🔒 Fichier confidentiel : ne le partage pas.',
      }),
    ],
    files: [{ attachment: archive.file, name }],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId('bkp:restore').setLabel('Restaurer').setEmoji('♻️').setStyle(ButtonStyle.Danger))],
    allowedMentions: { parse: [] },
  });
  setSetting('internal.lastDiscordBackup', Date.now());
  log.info({ message: msg.id, size: archive.size }, 'Sauvegarde envoyée sur Discord');
  return { ok: true, message: `Sauvegarde envoyée dans <#${ch!.id}> (${mb(archive.size)}).` };
}

/** Tâche planifiée : une sauvegarde par jour (et dès le démarrage si la dernière date de plus d'un jour). */
export async function tickDiscordBackup(now = Date.now()): Promise<void> {
  if (!backupChannelId() || !tryGetGuild()) return;
  if (now - getSetting('internal.lastDiscordBackup') < DISCORD_BACKUP_EVERY) return;
  // Marqué tout de suite : un échec ne relance pas l'envoi toutes les 30 secondes (nouvel essai dans une heure).
  setSetting('internal.lastDiscordBackup', now - DISCORD_BACKUP_EVERY + 3600_000);
  const r = await uploadBackup('auto').catch((e) => ({ ok: false, message: String((e as Error).message) }));
  if (!r.ok) log.warn({ reason: r.message }, 'Sauvegarde Discord non envoyée');
}

// ───────────── Restauration ─────────────

export const pendingRestorePath = () => path.resolve(env().DATA_DIR, 'restore-pending.sqlite');

export interface BackupSummary {
  migrations: number;
  sessions: number;
  publications: number;
  applications: number;
  keys: number;
  lastActivity: number | null;
}

/** Vérifie un fichier de sauvegarde (gzip ou non) et l'écrit à côté de la base, prêt à être appliqué. */
export function prepareRestore(data: Buffer, target = `${pendingRestorePath()}.check`): BackupSummary {
  let raw = data;
  if (raw[0] === 0x1f && raw[1] === 0x8b) raw = zlib.gunzipSync(raw, { maxOutputLength: 500_000_000 });
  if (raw.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') throw new Error('Ce fichier n’est pas une sauvegarde du bot.');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, raw);
  const { DatabaseSync } = loadSqlite();
  const d = new DatabaseSync(target, { readOnly: true });
  try {
    const ok = (d.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    if (ok !== 'ok') throw new Error('Sauvegarde abîmée (vérification SQLite échouée).');
    const tables = new Set((d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    if (!tables.has('schema_migrations') || !tables.has('settings')) throw new Error('Ce fichier n’est pas une sauvegarde du bot RBKS PVP.');
    const count = (t: string) => (tables.has(t) ? (d.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n : 0);
    const last = tables.has('audit_logs') ? ((d.prepare('SELECT MAX(created_at) t FROM audit_logs').get() as { t: number | null }).t ?? null) : null;
    const summary = { migrations: count('schema_migrations'), sessions: count('test_sessions'), publications: count('publications'), applications: count('applications'), keys: count('dm_recipients'), lastActivity: last };
    d.close();
    return summary;
  } catch (e) {
    try {
      d.close();
    } catch {
      /* déjà fermée */
    }
    fs.rmSync(target, { force: true });
    throw e;
  }
}

/** Valide la restauration préparée : elle sera appliquée au prochain démarrage. */
export function commitRestore(): void {
  const check = `${pendingRestorePath()}.check`;
  if (!fs.existsSync(check)) throw new Error('Aucune restauration préparée (elle a peut-être expiré) : recommence.');
  fs.renameSync(check, pendingRestorePath());
}

/** Au démarrage, avant d'ouvrir la base : remplace la base par la sauvegarde validée, en gardant l'ancienne de côté. */
export function applyPendingRestore(dbFile: string): boolean {
  const pending = pendingRestorePath();
  if (!fs.existsSync(pending) || dbFile === ':memory:') return false;
  const dir = path.resolve(env().DATA_DIR, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(dbFile)) {
    const keep = path.join(dir, `avant-restauration-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
    fs.renameSync(dbFile, keep);
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(dbFile + ext)) fs.renameSync(dbFile + ext, keep + ext);
    log.warn({ keep }, 'Ancienne base mise de côté avant restauration');
  }
  fs.mkdirSync(path.dirname(path.resolve(dbFile)), { recursive: true });
  fs.renameSync(pending, dbFile);
  log.warn('Sauvegarde restaurée');
  return true;
}
