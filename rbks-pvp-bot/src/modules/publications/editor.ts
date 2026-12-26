import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  DiscordAPIError,
  type EmbedBuilder,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import type { BotModule, ComponentInteraction } from '../../bot/types';
import { cid } from '../../bot/types';
import { deferEphemeral, ephemeral, explainDiscordError, fail, fromEphemeralMessage, openModal, requireFeature } from '../../bot/reply';
import { brandEmbed, embedLength, warnEmbed } from '../../bot/ui/embeds';
import { parseDate } from '../../core/time';
import { isHttpUrl, splitLines, truncate } from '../../core/text';
import { audit } from '../audit/audit';
import { pendingUploads, publicationMessages, publications, publishPublication, stashUpload, type Publication } from './index';
import { MAX_PARTS, PART_CONTENT_MAX, checkParsedPatchnote, parsePatchnoteText, parts, type ParsedPatchnote, type PublicationPart } from './parts';

/**
 * Éditeur de patch notes en plusieurs parties nommées, depuis Discord (réponses privées) :
 * titre + intro, puis « ➕ Ajouter une partie » autant de fois que nécessaire, aperçu, publication.
 * Un patch note trop long pour un message est réparti automatiquement sur plusieurs messages.
 */

const P = 'pubp';

/** Image jointe à la commande, gardée jusqu'à la publication (le lien d'une pièce jointe reste valable plusieurs heures). */
const draftUploads = new Map<number, { url: string; name: string }>();

/** Anciens patch notes (Nouveautés / Corrections / Équilibrage) : convertis en parties à la première modification. */
export function convertLegacy(p: Publication): void {
  if (!p.features.trim() && !p.fixes.trim() && !p.balance.trim()) return;
  const bullets = (s: string) => splitLines(s).map((l) => `• ${l}`).join('\n');
  const legacy = [
    ['✨ Nouveautés', p.features],
    ['🛠️ Corrections', p.fixes],
    ['⚖️ Équilibrage', p.balance],
  ].filter(([, v]) => v.trim());
  const existing = parts.list(p.id);
  parts.replaceAll(p.id, [...legacy.map(([title, v]) => ({ title, content: bullets(v) })), ...existing]);
  publications.update(p.id, { features: '', fixes: '', balance: '' });
}

const chars = (n: number) => `${n.toLocaleString('fr-FR')} car.`;
const len = (s: string) => chars(s.length);

export function editorPayload(p: Publication, notice?: string) {
  const list = parts.list(p.id);
  const msgs = publicationMessages(p);
  const total = msgs.flat().reduce((n, e) => n + embedLength(e), 0);
  const e = brandEmbed({
    title: truncate(`📝 Patch note ${p.version ?? ''} — ${p.title}`, 256),
    description:
      `${notice ? `${notice}\n\n` : ''}${p.message_id ? `📢 Publié dans <#${p.channel_id}> — clique sur **Mettre à jour** pour appliquer tes changements.` : '📄 **Brouillon** : rien n’est encore publié.'}\n\n` +
      `**Intro** : ${p.description ? truncate(p.description, 300) : '*(aucune)*'}`,
    timestamp: false,
  });
  e.addFields({
    name: `Parties (${list.length})`,
    value: truncate(list.map((x, n) => `**${n + 1}. ${x.title}** — ${len(x.content)}${x.image_url ? ' • 🖼️' : ''}`).join('\n') || 'Aucune partie : ajoute la première avec ➕.', 1024),
  });
  e.addFields({ name: 'Sur Discord', value: `${msgs.length} message(s), ${msgs.flat().length} bloc(s), ${chars(total)}`, inline: true });
  const rows: ActionRowBuilder<any>[] = [];
  if (list.length) {
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(cid(P, 'part', p.id))
          .setPlaceholder('✏️ Choisir une partie à modifier, déplacer ou supprimer…')
          .addOptions(list.slice(0, 25).map((x, n) => ({ label: truncate(`${n + 1}. ${x.title}`, 100), value: String(x.id), description: len(x.content) }))),
      ),
    );
  }
  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(cid(P, 'add', p.id)).setLabel('Ajouter une partie').setEmoji('➕').setStyle(ButtonStyle.Primary).setDisabled(list.length >= MAX_PARTS),
      new ButtonBuilder().setCustomId(cid(P, 'head', p.id)).setLabel('Titre & intro').setEmoji('📝').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(cid(P, 'preview', p.id)).setLabel('Aperçu').setEmoji('👁️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(cid(P, 'publish', p.id)).setLabel(p.message_id ? 'Mettre à jour' : 'Publier').setEmoji('📢').setStyle(ButtonStyle.Success),
    ),
  );
  if (!p.message_id) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(cid(P, 'drop', p.id)).setLabel('Supprimer le brouillon').setEmoji('🗑️').setStyle(ButtonStyle.Danger)));
  return { embeds: [e], components: rows };
}

function partPayload(p: Publication, part: PublicationPart, notice?: string) {
  const list = parts.list(p.id);
  const idx = list.findIndex((x) => x.id === part.id);
  const e = brandEmbed({
    title: truncate(`${idx + 1}. ${part.title}`, 256),
    description: `${notice ? `${notice}\n\n` : ''}${truncate(part.content || '*(vide)*', 3500)}`,
    timestamp: false,
  });
  if (part.image_url) e.setImage(part.image_url);
  return {
    embeds: [e],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(cid(P, 'pedit', p.id, part.id)).setLabel('Modifier').setEmoji('✏️').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(cid(P, 'up', p.id, part.id)).setLabel('Monter').setEmoji('⬆️').setStyle(ButtonStyle.Secondary).setDisabled(idx <= 0),
        new ButtonBuilder().setCustomId(cid(P, 'down', p.id, part.id)).setLabel('Descendre').setEmoji('⬇️').setStyle(ButtonStyle.Secondary).setDisabled(idx >= list.length - 1),
        new ButtonBuilder().setCustomId(cid(P, 'pdel', p.id, part.id)).setLabel('Supprimer').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(cid(P, 'back', p.id)).setLabel('Retour').setEmoji('↩️').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

const input = (id: string, style: TextInputStyle, required: boolean, max: number, value?: string | null, placeholder?: string) => {
  const t = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max);
  if (value) t.setValue(value.slice(0, max));
  if (placeholder) t.setPlaceholder(placeholder);
  return t;
};

function partModal(p: Publication, part?: PublicationPart) {
  return new ModalBuilder()
    .setCustomId(cid(P, 'psave', p.id, part?.id ?? 'new'))
    .setTitle(part ? 'Modifier la partie' : 'Nouvelle partie')
    .addLabelComponents(
      new LabelBuilder().setLabel('Nom de la partie').setDescription('Ex. « ⚔️ Nouveaux personnages », « 🛠️ Corrections »').setTextInputComponent(input('title', TextInputStyle.Short, true, 200, part?.title)),
      new LabelBuilder()
        .setLabel('Contenu')
        .setDescription('Texte libre : - pour une liste, **gras**, :emoji:…')
        .setTextInputComponent(input('content', TextInputStyle.Paragraph, true, PART_CONTENT_MAX, part?.content, '- Ajout de Kakashi\n- Nouveau mode de jeu…')),
      new LabelBuilder().setLabel('Image (URL, facultatif)').setTextInputComponent(input('image', TextInputStyle.Short, false, 500, part?.image_url, 'https://…')),
    );
}

function headModal(customId: string, p?: Publication) {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(p ? 'Titre & intro du patch note' : 'Nouveau patch note')
    .addLabelComponents(
      new LabelBuilder().setLabel('Titre').setTextInputComponent(input('title', TextInputStyle.Short, true, 150, p?.title, 'Mise à jour Raiton')),
      new LabelBuilder().setLabel('Intro (facultatif)').setDescription('Tu ajoutes ensuite autant de parties nommées que tu veux.').setTextInputComponent(input('description', TextInputStyle.Paragraph, false, 4000, p?.description)),
      ...(p ? [new LabelBuilder().setLabel('Version').setTextInputComponent(input('version', TextInputStyle.Short, true, 20, p.version))] : []),
    );
}

async function show(i: ComponentInteraction, payload: { embeds: EmbedBuilder[]; components: ActionRowBuilder<any>[] }) {
  if (fromEphemeralMessage(i) && (i.isMessageComponent() || (i.isModalSubmit() && i.isFromMessage()))) {
    if (i.deferred || i.replied) return i.editReply(payload);
    return i.update(payload);
  }
  if (i.deferred || i.replied) return i.editReply(payload);
  return i.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

const text = (i: ComponentInteraction, id: string) => {
  if (!i.isModalSubmit()) return '';
  try {
    return i.fields.getTextInputValue(id).trim();
  } catch {
    return '';
  }
};

async function handle(i: ComponentInteraction, action: string, args: string[]) {
  if (!(await requireFeature(i, 'publications.manage'))) return;

  // Création : fenêtre « titre + intro » envoyée par /publier patchnote creer.
  if (action === 'new') {
    if (!i.isModalSubmit()) return;
    const [version, dateRaw, ping, uploadKey] = args;
    const upload = uploadKey ? pendingUploads.get(uploadKey) : null;
    if (uploadKey && !upload) return fail(i, 'L’image a expiré (plus de 5 minutes). Relance la commande.');
    if (uploadKey) pendingUploads.delete(uploadKey);
    const id = publications.create(
      { kind: 'patchnote', version: decodeURIComponent(version), title: text(i, 'title'), description: text(i, 'description'), features: '', fixes: '', balance: '', image_url: null, publish_date: Number(dateRaw) || Date.now(), ping: ping === '1' },
      i.user.id,
    );
    if (upload) draftUploads.set(id, upload);
    return show(i, editorPayload(publications.get(id)!, '✅ Patch note créé. Ajoute maintenant tes parties avec ➕, puis **Publier**.'));
  }

  const p = publications.get(Number(args[0]));
  if (!p || p.kind !== 'patchnote') return fail(i, 'Ce patch note n’existe plus.');
  const part = args[1] && args[1] !== 'new' ? parts.get(Number(args[1])) : undefined;
  if (args[1] && args[1] !== 'new' && (!part || part.publication_id !== p.id)) return show(i, editorPayload(p, '⚠️ Cette partie n’existe plus.'));

  switch (action) {
    case 'back':
      return show(i, editorPayload(p));
    case 'add':
      if (parts.list(p.id).length >= MAX_PARTS) return fail(i, `${MAX_PARTS} parties maximum.`);
      return openModal(i, partModal(p));
    case 'head':
      return openModal(i, headModal(cid(P, 'hsave', p.id), p));
    case 'part':
      if (!i.isStringSelectMenu()) return;
      return show(i, partPayload(p, parts.get(Number(i.values[0]))!));
    case 'pedit':
      return openModal(i, partModal(p, part));
    case 'up':
    case 'down':
      parts.move(part!.id, action === 'up' ? -1 : 1);
      return show(i, partPayload(p, parts.get(part!.id)!));
    case 'pdel':
      return show(i, {
        embeds: [warnEmbed(`Supprimer la partie **${part!.title}** ?`, 'Confirmer')],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(cid(P, 'pdelok', p.id, part!.id)).setLabel('Supprimer').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(cid(P, 'back', p.id)).setLabel('Annuler').setStyle(ButtonStyle.Secondary),
          ),
        ],
      });
    case 'pdelok':
      parts.remove(part!.id);
      return show(i, editorPayload(p, `🗑️ Partie « ${part!.title} » supprimée.${p.message_id ? ' Clique sur **Mettre à jour** pour l’appliquer sur Discord.' : ''}`));
    case 'psave': {
      const title = text(i, 'title');
      const content = text(i, 'content');
      const image = text(i, 'image') || null;
      if (image && !isHttpUrl(image)) return fail(i, 'URL d’image invalide (elle doit commencer par https://).');
      if (part) parts.update(part.id, { title, content, image_url: image });
      else parts.add(p.id, { title, content, image_url: image });
      return show(i, editorPayload(p, `✅ Partie « ${truncate(title, 80)} » ${part ? 'modifiée' : 'ajoutée'}.${p.message_id ? ' Clique sur **Mettre à jour** pour l’appliquer sur Discord.' : ''}`));
    }
    case 'hsave':
      publications.update(p.id, { title: text(i, 'title'), description: text(i, 'description'), version: text(i, 'version') || p.version });
      return show(i, editorPayload(publications.get(p.id)!, '✅ Titre et intro enregistrés.'));
    case 'preview': {
      const msgs = publicationMessages(p);
      await i.reply({
        content: msgs.length > 1 ? `👁️ Aperçu du message 1 sur ${msgs.length} (la suite sera publiée juste en dessous).` : '👁️ Aperçu',
        embeds: msgs[0],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    case 'publish': {
      if (i.isMessageComponent()) await i.deferUpdate();
      else await deferEphemeral(i);
      const wasPublished = !!p.message_id;
      try {
        const done = await publishPublication(p.id, draftUploads.get(p.id) ?? null);
        draftUploads.delete(p.id);
        if (wasPublished) await audit({ type: 'publications', action: 'patchnote_edit', actorId: i.user.id, target: done.title, message: `Patch note modifié : « ${done.title} ».` });
        return show(i, editorPayload(done, `${wasPublished ? '✅ Patch note mis à jour' : '🎉 Patch note publié'} dans <#${done.channel_id}>.`));
      } catch (e) {
        return show(i, editorPayload(p, `⛔ ${e instanceof DiscordAPIError ? explainDiscordError(e) : (e as Error).message}`));
      }
    }
    case 'drop':
      if (p.message_id) return fail(i, 'Ce patch note est déjà publié.');
      publications.remove(p.id);
      draftUploads.delete(p.id);
      return show(i, { embeds: [brandEmbed({ title: '🗑️ Brouillon supprimé', color: COLORS.danger, timestamp: false })], components: [] });
  }
}

export const patchnoteModule: BotModule = {
  name: 'patchnotes',
  components: [{ prefix: P, handle }],
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('patchnote')
        .setDescription('Patch notes (salon #patch-note)')
        .addSubcommand((s) =>
          s
            .setName('create')
            .setDescription('Nouveau patch note (titre, intro, puis autant de parties que tu veux)')
            .addStringOption((o) => o.setName('version').setDescription('Numéro de version (ex. V0.2.1)').setRequired(true).setMaxLength(20))
            .addAttachmentOption((o) => o.setName('image').setDescription('Image facultative'))
            .addAttachmentOption((o) => o.setName('fichier').setDescription('Patch note tout prêt (.txt/.md : # Titre, puis ## Partie…)'))
            .addStringOption((o) => o.setName('date').setDescription('Date de publication (JJ/MM/AAAA, par défaut aujourd’hui)').setMaxLength(20))
            .addBooleanOption((o) => o.setName('notifier').setDescription('Mentionner le rôle « Patch notes » (par défaut : oui)')),
        )
        .addSubcommand((s) =>
          s
            .setName('edit')
            .setDescription('Modifier un patch note : titre, parties, ordre, image')
            .addStringOption((o) => o.setName('patchnote').setDescription('Patch note').setRequired(true).setAutocomplete(true))
            .addAttachmentOption((o) => o.setName('image').setDescription('Nouvelle image'))
            .addAttachmentOption((o) => o.setName('fichier').setDescription('Remplacer titre, intro et parties par ce fichier (.txt/.md)')),
        ),
      feature: 'publications.manage',
      category: '📢 Publications',
      help: [{ usage: '/patchnote create|edit', description: 'Patch notes en plusieurs parties nommées', feature: 'publications.manage' }],
      async autocomplete(i) {
        const q = String(i.options.getFocused());
        await i.respond(
          publications
            .search(['patchnote'], q)
            .map((x) => ({ name: truncate(`${x.message_id ? '📢' : '📄 brouillon'} ${x.version ? `${x.version} — ` : ''}${x.title}`, 100), value: String(x.id) })),
        );
      },
      async execute(i) {
        const att = i.options.getAttachment('image');
        if (att && !att.contentType?.startsWith('image/')) return fail(i, 'Le fichier doit être une image.');
        const file = i.options.getAttachment('fichier');
        let parsed: ParsedPatchnote | null = null;
        if (file) {
          if (!/\.(txt|md)$/i.test(file.name) || file.size > 200_000) return fail(i, 'Le fichier doit être un texte (.txt ou .md) de moins de 200 Ko.');
          await deferEphemeral(i);
          const r = await fetch(file.url).catch(() => null);
          if (!r?.ok) return fail(i, 'Impossible de lire le fichier, réessaie.');
          parsed = parsePatchnoteText(await r.text());
          const problem = checkParsedPatchnote(parsed);
          if (problem) return fail(i, problem);
        }
        if (i.options.getSubcommand() === 'edit') {
          const p = publications.get(Number(i.options.getString('patchnote', true)));
          if (!p || p.kind !== 'patchnote') return fail(i, 'Patch note introuvable : choisis-le dans la liste.');
          convertLegacy(p);
          if (parsed) {
            publications.update(p.id, { title: parsed.title, description: parsed.intro });
            parts.replaceAll(p.id, parsed.parts);
          }
          if (att) draftUploads.set(p.id, { url: att.url, name: att.name.replace(/[^\w.-]/g, '_') });
          const notes = [parsed ? `✅ Fichier importé : ${parsed.parts.length} partie(s).` : '', att ? '🖼️ Nouvelle image prise en compte.' : ''].filter(Boolean).join(' ');
          return ephemeral(i, editorPayload(publications.get(p.id)!, notes ? `${notes} Clique sur **Mettre à jour** pour l’appliquer sur Discord.` : undefined));
        }
        const dateRaw = i.options.getString('date');
        const date = dateRaw ? parseDate(dateRaw) : Date.now();
        if (!date) return fail(i, 'Date invalide (JJ/MM/AAAA).');
        if (parsed) {
          const id = publications.create(
            { kind: 'patchnote', version: i.options.getString('version', true), title: parsed.title, description: parsed.intro, features: '', fixes: '', balance: '', image_url: null, publish_date: date, ping: i.options.getBoolean('notifier') ?? true },
            i.user.id,
          );
          parts.replaceAll(id, parsed.parts);
          if (att) draftUploads.set(id, { url: att.url, name: att.name.replace(/[^\w.-]/g, '_') });
          return ephemeral(i, editorPayload(publications.get(id)!, `✅ ${parsed.parts.length} partie(s) importée(s). Clique sur **👁️ Aperçu** pour vérifier, puis **📢 Publier**.`));
        }
        const upload = stashUpload(i.user.id, att);
        const version = encodeURIComponent(i.options.getString('version', true));
        return openModal(i, headModal(cid(P, 'new', version, date, (i.options.getBoolean('notifier') ?? true) ? '1' : '0', upload)));
      },
    },
  ],
};
