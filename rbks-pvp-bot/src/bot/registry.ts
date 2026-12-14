import type { BotModule, ComponentHandler, SlashCommand } from './types';

const commands = new Map<string, SlashCommand>();
const components = new Map<string, ComponentHandler>();
const modules: BotModule[] = [];

export function registerModules(list: BotModule[]): void {
  for (const m of list) {
    modules.push(m);
    for (const c of m.commands ?? []) {
      if (commands.has(c.data.name)) throw new Error(`Commande en double : ${c.data.name}`);
      commands.set(c.data.name, c);
    }
    for (const h of m.components ?? []) {
      if (components.has(h.prefix)) throw new Error(`Préfixe de composant en double : ${h.prefix}`);
      components.set(h.prefix, h);
    }
  }
}

/** Commandes visibles sur Discord (regroupées, voir hubs.ts). Les commandes des modules en sont les sources. */
let published: Map<string, SlashCommand> | null = null;
export function publishCommands(list: SlashCommand[]): void {
  published = new Map(list.map((c) => [c.data.name, c]));
}
export const sourceCommands = () => commands;
export const getCommand = (name: string) => (published ?? commands).get(name);
export const getComponentHandler = (prefix: string) => components.get(prefix);
export const allCommands = () => [...(published ?? commands).values()];
export const allModules = () => modules;

/** Boutons autorisés en message privé (ex. confirmation de présence). Le reste du bot ne fonctionne que sur le serveur. */
export type DmButtonHandler = (i: import('discord.js').ButtonInteraction, action: string, args: string[]) => Promise<unknown>;
const dmHandlers = new Map<string, DmButtonHandler>();
export function registerDmButton(prefix: string, fn: DmButtonHandler): void {
  dmHandlers.set(prefix, fn);
}
export const getDmButtonHandler = (prefix: string) => dmHandlers.get(prefix);
