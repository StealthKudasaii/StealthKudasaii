import fs from 'node:fs';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { BotModule, ComponentInteraction } from '../../bot/types';
import { cid } from '../../bot/types';
import { deferEphemeral, ephemeral, explainDiscordError, fail } from '../../bot/reply';
import { brandEmbed, warnEmbed } from '../../bot/ui/embeds';
import { isSuperUser } from '../../core/permissions';
import { backupDatabase } from '../../core/backup';
import { discordTs } from '../../core/time';
import { getSetting } from '../../core/settings';
import { requestShutdown } from '../../core/lifecycle';
import { backupChannelId, commitRestore, pendingRestorePath, prepareRestore, uploadBackup, type BackupSummary } from '../../core/discordBackup';
import { audit } from '../audit/audit';

/** /admin sauvegarde : envoi des sauvegardes sur Discord et restauration en un clic. */

const MAX_DOWNLOAD = 30_000_000;

async function download(url: string): Promise<Buffer> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Téléchargement impossible (${r.status}).`);
  const len = Number(r.headers.get('content-length') ?? 0);
  if (len > MAX_DOWNLOAD) throw new Error('Fichier trop lourd.');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD) throw new Error('Fichier trop lourd.');
  return buf;
}

function confirmPayload(s: BackupSummary, source: string) {
  return {
    embeds: [
      warnEmbed(
        `Sauvegarde vérifiée (${source}) :\n• ${s.sessions} session(s) de test, ${s.publications} publication(s), ${s.applications} candidature(s), ${s.keys} envoi(s) de clé\n• Dernière activité : ${s.lastActivity ? discordTs(s.lastActivity, 'F') : 'inconnue'}\n\n` +
          '**Toutes les données actuelles du bot seront remplacées** par celles de la sauvegarde (une copie de la base actuelle est gardée sur l’ordinateur du bot). Le bot redémarre ensuite tout seul (environ 15 secondes).',
        'Restaurer cette sauvegarde ?',
      ),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(cid('bkp', 'ok')).setLabel('Oui, restaurer et redémarrer').setEmoji('♻️').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(cid('bkp', 'cancel')).setLabel('Annuler').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

async function startRestore(i: ComponentInteraction | Parameters<NonNullable<BotModule['commands']>[number]['execute']>[0], url: string, source: string) {
  if (!isSuperUser(i.member)) return fail(i, 'Seul le Fondateur peut restaurer une sauvegarde.');
  await deferEphemeral(i);
  try {
    const summary = prepareRestore(await download(url));
    return ephemeral(i, confirmPayload(summary, source));
  } catch (e) {
    return fail(i, `Restauration impossible : ${(e as Error).message || explainDiscordError(e)}`);
  }
}

async function handle(i: ComponentInteraction, action: string) {
  if (!i.isButton()) return;
  if (action === 'restore') {
    const att = i.message.attachments.find((a) => /\.sqlite(\.gz)?$/.test(a.name));
    if (!att) return fail(i, 'Ce message ne contient pas de sauvegarde.');
    return startRestore(i, att.url, `message du ${discordTs(i.message.createdTimestamp, 'f')}`);
  }
  if (!isSuperUser(i.member)) return fail(i, 'Seul le Fondateur peut restaurer une sauvegarde.');
  if (action === 'cancel') {
    fs.rmSync(`${pendingRestorePath()}.check`, { force: true });
    return i.update({ embeds: [brandEmbed({ title: 'Restauration annulée', timestamp: false })], components: [] });
  }
  if (action === 'ok') {
    try {
      await backupDatabase(); // filet de sécurité : la base actuelle reste dans data/backups
      commitRestore();
    } catch (e) {
      return fail(i, (e as Error).message);
    }
    await audit({ type: 'admin', action: 'backup_restore', actorId: i.user.id, message: `♻️ Restauration d’une sauvegarde demandée par <@${i.user.id}> : redémarrage du bot.`, color: COLORS.warning });
    await i.update({
      embeds: [brandEmbed({ title: '♻️ Restauration en cours', description: 'Le bot redémarre avec la sauvegarde. Il revient dans 15 secondes environ.\nSi tu l’as lancé à la main (lancer-bot.bat), relance-le.', timestamp: false })],
      components: [],
    });
    setTimeout(() => requestShutdown('restauration'), 1500);
  }
}

export const backupModule: BotModule = {
  name: 'backup',
  components: [{ prefix: 'bkp', handle: (i, action) => handle(i, action) }],
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('sauvegarde')
        .setDescription('Sauvegardes de la base envoyées sur Discord')
        .addSubcommand((s) => s.setName('maintenant').setDescription('Envoyer tout de suite une sauvegarde dans le salon des sauvegardes'))
        .addSubcommand((s) => s.setName('statut').setDescription('Où et quand partent les sauvegardes'))
        .addSubcommand((s) =>
          s
            .setName('restaurer')
            .setDescription('Restaurer une sauvegarde (fichier .sqlite.gz) : remplace toutes les données du bot')
            .addAttachmentOption((o) => o.setName('fichier').setDescription('Fichier de sauvegarde (.sqlite.gz)').setRequired(true)),
        ),
      category: '⚙️ Administration',
      help: [
        { usage: '/sauvegarde maintenant|statut', description: 'Sauvegardes sur Discord', feature: 'setup' },
        { usage: '/sauvegarde restaurer', description: 'Restaurer une sauvegarde (Fondateur)', feature: 'setup' },
      ],
      async execute(i) {
        const sub = i.options.getSubcommand();
        if (!isSuperUser(i.member)) return fail(i, 'Réservé au Fondateur : les sauvegardes contiennent toutes les données du bot.');
        if (sub === 'restaurer') {
          const att = i.options.getAttachment('fichier', true);
          if (!/\.(sqlite|gz)$/i.test(att.name)) return fail(i, 'Choisis un fichier de sauvegarde du bot (.sqlite.gz).');
          return startRestore(i, att.url, att.name);
        }
        if (sub === 'statut') {
          const id = backupChannelId();
          const last = getSetting('internal.lastDiscordBackup');
          return ephemeral(
            i,
            brandEmbed({
              title: '💾 Sauvegardes',
              description: id
                ? `Salon : <#${id}>\nUne sauvegarde par jour (et au démarrage si la dernière a plus d’un jour).\nDernière : ${last ? discordTs(last, 'F') : 'aucune pour le moment'}\n\nPour restaurer : bouton **♻️ Restaurer** sous une sauvegarde, ou \`/admin sauvegarde restaurer\`.`
                : 'Aucun salon de sauvegarde. Crée un salon **privé** (visible seulement par toi et le bot), puis `/admin salon definir fonction:Sauvegardes salon:#ton-salon`.',
            }),
          );
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await uploadBackup('manual', i.user.id).catch((e) => ({ ok: false, message: (e as Error).message }));
        return i.editReply({ embeds: [r.ok ? brandEmbed({ title: '✅ Sauvegarde envoyée', description: r.message, timestamp: false }) : warnEmbed(r.message)] });
      },
    },
  ],
};
