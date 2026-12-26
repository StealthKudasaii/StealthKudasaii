import type { APIApplicationCommandOption, AutocompleteInteraction, ChatInputCommandInteraction, RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import type { Feature } from '../core/permissions';
import { requireFeature, fail } from './reply';
import type { SlashCommand } from './types';

/**
 * Commandes regroupées : chaque module garde sa propre commande « source » (code inchangé),
 * mais Discord ne voit que quelques commandes portail (/rbks, /session, /admin…) dont chaque
 * sous-commande est routée vers la commande source et sa sous-commande d'origine.
 */

/** [nouvelle sous-commande, commande source, sous-commande source, description (facultative)] */
export type LeafSpec = [name: string, source: string, sub?: string | null, description?: string];

export interface HubSpec {
  name: string;
  description: string;
  category: string;
  leaves?: LeafSpec[];
  groups?: { name: string; description: string; leaves: LeafSpec[] }[];
}

export const HUBS: HubSpec[] = [
  {
    name: 'rbks',
    description: 'Joueurs : ta clé, tes récompenses, notifications, invitations, suggestions, bugs',
    category: '🎮 Joueurs',
    leaves: [
      ['cle', 'macle', null, 'Retrouver tes clés d’accès au jeu (une par session de test)'],
      ['recompenses', 'rewards', null, 'Tes défis et récompenses en jeu (et relier ton compte Roblox)'],
      ['notifications', 'notifications'],
      ['suggestion', 'suggestion'],
      ['bug', 'bugreport'],
      ['invitations', 'invites', 'voir'],
      ['classement', 'invites', 'classement'],
      ['info', 'botinfo'],
      ['ping', 'ping'],
    ],
  },
  {
    name: 'session',
    description: 'Sessions de test : créer, modifier, rappels, MP avec clés, testeurs',
    category: '🎮 Sessions de test',
    leaves: [
      ['creer', 'testsession', 'create'],
      ['modifier', 'testsession', 'edit'],
      ['liste', 'testsession', 'list'],
      ['annuler', 'testsession', 'cancel'],
      ['rappel', 'rappel'],
      ['mp', 'massdm', 'sessiontest', 'MP (avec clé d’accès) aux participants d’une session'],
      ['panneau', 'testsession', 'panneau'],
    ],
    groups: [
      {
        name: 'testeurs',
        description: 'Nouveau testeur → Testeur confirmé',
        leaves: [
          ['roles', 'testeurs', 'roles'],
          ['presence', 'testeurs', 'presence'],
          ['statut', 'testeurs', 'statut'],
          ['nouveaux', 'testeurs', 'nouveaux'],
        ],
      },
    ],
  },
  {
    name: 'candidature',
    description: 'Formulaires de candidature (whitelist, bêta) et examen des réponses',
    category: '📋 Candidatures',
    leaves: [
      ['examiner', 'wlreview'],
      ['creer', 'wlcreate'],
      ['modifier', 'wledit'],
      ['ouvrir', 'wlopen'],
      ['fermer', 'wlclose'],
      ['liste', 'wllist'],
      ['stats', 'wlstats'],
      ['supprimer', 'wldelete'],
    ],
  },
  {
    name: 'publier',
    description: 'Annonces, patch notes, sondages, MP groupés et emojis',
    category: '📢 Publications',
    leaves: [['emojis', 'emojis']],
    groups: [
      { name: 'annonce', description: 'Annonces', leaves: [['creer', 'announcement', 'create'], ['modifier', 'announcement', 'edit']] },
      { name: 'patchnote', description: 'Patch notes', leaves: [['creer', 'patchnote', 'create'], ['modifier', 'patchnote', 'edit']] },
      { name: 'sondage', description: 'Sondages', leaves: [['creer', 'poll', 'create'], ['terminer', 'poll', 'end'], ['resultats', 'poll', 'resultats']] },
      {
        name: 'mp',
        description: 'Messages privés groupés avec clés d’accès',
        leaves: [['creer', 'massdm', 'create'], ['ouvrir', 'massdm', 'open'], ['liste', 'massdm', 'list'], ['exporter', 'massdm', 'export']],
      },
    ],
  },
  {
    name: 'dev',
    description: 'Développement : versions, tâches, roadmap, bugs',
    category: '🛠️ Développement',
    groups: [
      {
        name: 'version',
        description: 'Versions du jeu (#release)',
        leaves: [
          ['creer', 'release', 'create'],
          ['modifier', 'release', 'edit'],
          ['statut', 'release', 'status'],
          ['liste', 'release', 'list'],
          ['sync', 'release', 'sync'],
          ['supprimer', 'release', 'delete'],
        ],
      },
      {
        name: 'todo',
        description: 'Tâches (#to-do)',
        leaves: [['ajouter', 'todo', 'add'], ['modifier', 'todo', 'edit'], ['statut', 'todo', 'status'], ['liste', 'todo', 'list'], ['retirer', 'todo', 'remove']],
      },
      {
        name: 'roadmap',
        description: 'Roadmap',
        leaves: [
          ['voir', 'roadmap', 'view'],
          ['ajouter', 'roadmap', 'add'],
          ['modifier', 'roadmap', 'edit'],
          ['statut', 'roadmap', 'status'],
          ['progression', 'roadmap', 'progress'],
          ['publier', 'roadmap', 'publish'],
          ['retirer', 'roadmap', 'remove'],
        ],
      },
      { name: 'bugs', description: 'Bugs signalés', leaves: [['liste', 'bugs', 'list'], ['voir', 'bugs', 'view']] },
    ],
  },
  {
    name: 'admin',
    description: 'Administration : serveur, salons, permissions, récompenses, tickets, stats',
    category: '⚙️ Administration',
    leaves: [['stats', 'stats']],
    groups: [
      {
        name: 'ticket',
        description: 'Tickets',
        leaves: [['fermer', 'ticket', 'close'], ['prendre', 'ticket', 'claim'], ['ajouter', 'ticket', 'add'], ['retirer', 'ticket', 'remove'], ['panneau', 'ticket', 'panel']],
      },
      {
        name: 'recompenses',
        description: 'Défis, récompenses et comptes Roblox',
        leaves: [
          ['config', 'rewardsconfig', null, 'Ajouter, modifier, activer ou supprimer les défis et récompenses'],
          ['voir', 'rewardsadmin', 'voir'],
          ['resync', 'rewardsadmin', 'resync'],
          ['delier', 'rewardsadmin', 'delier'],
        ],
      },
      {
        name: 'sauvegarde',
        description: 'Sauvegardes de la base sur Discord',
        leaves: [['maintenant', 'sauvegarde', 'maintenant'], ['statut', 'sauvegarde', 'statut'], ['restaurer', 'sauvegarde', 'restaurer']],
      },
      { name: 'salon', description: 'Brancher une fonction du bot sur un salon', leaves: [['definir', 'salon', 'definir'], ['voir', 'salon', 'voir'], ['reinitialiser', 'salon', 'reinitialiser']] },
      {
        name: 'permissions',
        description: 'Qui a accès à quoi',
        leaves: [['voir', 'permissions', 'view'], ['ajouter', 'permissions', 'add'], ['retirer', 'permissions', 'remove'], ['reinitialiser', 'permissions', 'reset']],
      },
      {
        name: 'setup',
        description: 'Installation du serveur',
        leaves: [
          ['installer', 'setup', 'installer'],
          ['panneaux', 'setup', 'panneaux'],
          ['verrouiller', 'setup', 'verrouiller'],
          ['deverrouiller', 'setup', 'deverrouiller'],
          ['nettoyer', 'setup', 'cleanup'],
        ],
      },
    ],
  },
];

/** Commandes gardées telles quelles. */
export const STANDALONE = ['help'];

interface Leaf {
  path: string;
  source: SlashCommand;
  sub: string | null;
  feature?: Feature;
}

const SUB = 1;
const GROUP = 2;

/** Permission d'une sous-commande source (pour masquer ce qui n'est pas accessible dans /help). */
function leafFeature(src: SlashCommand, sub: string | null): Feature | undefined {
  if (src.feature) return src.feature;
  const name = src.data.name;
  const h = src.help.find((x) => {
    const [cmd, subs = ''] = x.usage.split(' ');
    return cmd === `/${name}` && (!sub || subs.split('|').includes(sub));
  });
  return h?.feature;
}

export function buildHubs(sources: Map<string, SlashCommand>): SlashCommand[] {
  const used = new Set<string>();
  const out: SlashCommand[] = [];

  for (const hub of HUBS) {
    const leaves = new Map<string, Leaf>();
    const help: SlashCommand['help'] = [];

    const leafJson = (spec: LeafSpec, group: string | null): APIApplicationCommandOption => {
      const [name, srcName, sub = null, description] = spec;
      const src = sources.get(srcName);
      if (!src) throw new Error(`Commande source inconnue : /${srcName}`);
      const json = src.data.toJSON();
      let options: APIApplicationCommandOption[];
      let desc: string;
      if (sub) {
        const o = (json.options ?? []).find((x) => x.type === SUB && x.name === sub) as { description: string; options?: APIApplicationCommandOption[] } | undefined;
        if (!o) throw new Error(`Sous-commande inconnue : /${srcName} ${sub}`);
        options = o.options ?? [];
        desc = o.description;
        used.add(`${srcName} ${sub}`);
      } else {
        if ((json.options ?? []).some((x) => x.type === SUB || x.type === GROUP)) throw new Error(`/${srcName} a des sous-commandes : précise laquelle`);
        options = json.options ?? [];
        desc = json.description;
        used.add(srcName);
      }
      const key = group ? `${group} ${name}` : name;
      if (leaves.has(key)) throw new Error(`Doublon /${hub.name} ${key}`);
      const feature = leafFeature(src, sub);
      leaves.set(key, { path: `/${hub.name} ${key}`, source: src, sub, feature });
      help.push({ usage: `/${hub.name} ${key}`, description: description ?? desc, feature });
      return { type: SUB, name, description: description ?? desc, options } as APIApplicationCommandOption;
    };

    const options: APIApplicationCommandOption[] = [
      ...(hub.leaves ?? []).map((l) => leafJson(l, null)),
      ...(hub.groups ?? []).map((g) => ({ type: GROUP, name: g.name, description: g.description, options: g.leaves.map((l) => leafJson(l, g.name)) }) as APIApplicationCommandOption),
    ];
    const json: RESTPostAPIChatInputApplicationCommandsJSONBody = { name: hub.name, description: hub.description, contexts: [0], options };

    const resolve = (i: ChatInputCommandInteraction<'cached'> | AutocompleteInteraction<'cached'>): Leaf | undefined => {
      const group = i.options.getSubcommandGroup(false);
      const sub = i.options.getSubcommand(false);
      const leaf = leaves.get(group ? `${group} ${sub}` : String(sub));
      if (leaf) {
        // La commande source lit sa propre sous-commande : on lui présente l'interaction comme avant le regroupement.
        const o = i.options as unknown as { _group: string | null; _subcommand: string | null };
        o._group = null;
        o._subcommand = leaf.sub;
      }
      return leaf;
    };

    out.push({
      data: { name: hub.name, toJSON: () => json },
      category: hub.category,
      help,
      async execute(i) {
        const leaf = resolve(i);
        if (!leaf) return fail(i, 'Sous-commande inconnue (mise à jour en cours ?).');
        if (leaf.source.feature && !(await requireFeature(i, leaf.source.feature))) return;
        return leaf.source.execute(i);
      },
      async autocomplete(i) {
        const leaf = resolve(i);
        if (leaf?.source.autocomplete) return leaf.source.autocomplete(i);
        return i.respond([]);
      },
    });
  }

  for (const name of STANDALONE) {
    const src = sources.get(name);
    if (!src) throw new Error(`Commande inconnue : /${name}`);
    used.add(name);
    out.push(src);
  }

  // Toute commande source doit rester accessible quelque part.
  for (const [name, src] of sources) {
    const subs = (src.data.toJSON().options ?? []).filter((x) => x.type === SUB).map((x) => x.name);
    const missing = subs.length ? subs.filter((s) => !used.has(`${name} ${s}`)).map((s) => `/${name} ${s}`) : used.has(name) ? [] : [`/${name}`];
    if (missing.length) throw new Error(`Commandes non regroupées : ${missing.join(', ')}`);
  }
  return out;
}

/** Ancien chemin (« /massdm open ») → nouveau (« /publier mp ouvrir »), pour les textes et la doc. */
export function legacyPaths(): Map<string, string> {
  const map = new Map<string, string>();
  const add = (spec: LeafSpec, prefix: string) => {
    const [name, src, sub] = spec;
    map.set(sub ? `/${src} ${sub}` : `/${src}`, `${prefix} ${name}`);
  };
  for (const hub of HUBS) {
    for (const l of hub.leaves ?? []) add(l, `/${hub.name}`);
    for (const g of hub.groups ?? []) for (const l of g.leaves) add(l, `/${hub.name} ${g.name}`);
  }
  return map;
}
