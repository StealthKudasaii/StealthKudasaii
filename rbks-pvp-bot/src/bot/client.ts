import { Client, GatewayIntentBits, Guild, Partials } from 'discord.js';
import { env } from '../config/env';

let client: Client | null = null;

export function createClient(): Client {
  client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers, // intent privilégié : arrivées/départs, rôles, statistiques
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent, // intent privilégié : contenu des messages pour les transcripts
      GatewayIntentBits.GuildModeration, // bannissements + journal d'audit (sanctions)
      GatewayIntentBits.GuildInvites, // suivi des invitations (qui a invité qui)
      GatewayIntentBits.GuildVoiceStates, // temps en vocal (défis /rbks recompenses)
      GatewayIntentBits.GuildMessageReactions, // réactions aux annonces (défis /rbks recompenses)
      GatewayIntentBits.GuildExpressions, // emojis du serveur à jour (« :nom: » dans les annonces)
    ],
    // Message/Reaction/User : réactions sur des annonces publiées avant le dernier démarrage du bot.
    partials: [Partials.GuildMember, Partials.Message, Partials.Reaction, Partials.User],
    allowedMentions: { parse: ['users'], repliedUser: false },
  });
  return client;
}

export function getClient(): Client {
  if (!client) throw new Error('Client Discord non initialisé');
  return client;
}

export function isBotReady(): boolean {
  return !!client?.isReady();
}

/** Le serveur RBKS PVP (le bot est conçu pour un serveur unique, défini par GUILD_ID). */
export function getGuild(): Guild {
  const guild = getClient().guilds.cache.get(env().GUILD_ID);
  if (!guild) throw new Error('Le bot n’est pas présent sur le serveur défini par GUILD_ID');
  return guild;
}

export function tryGetGuild(): Guild | null {
  try {
    return getGuild();
  } catch {
    return null;
  }
}

/** Réservé aux tests : injecte un faux client Discord. */
export function __setClientForTests(fake: unknown): void {
  client = fake as Client;
}

/**
 * Garantit une liste des membres à jour sans bloquer : le bot la tient déjà à jour en permanence
 * (intent « Server Members »). On ne redemande la liste complète à Discord que si elle semble incomplète,
 * et jamais plus de 5 secondes (Discord limite ces demandes et peut les faire attendre longtemps).
 */
export async function ensureMemberCache(guild: Guild, timeoutMs = 5000): Promise<void> {
  const cache = guild.members?.cache;
  if (cache && guild.memberCount && cache.size >= guild.memberCount) return;
  await Promise.race([guild.members.fetch().catch(() => undefined), new Promise((r) => setTimeout(r, timeoutMs))]);
}
