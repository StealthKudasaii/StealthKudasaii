import type { AutocompleteInteraction } from 'discord.js';
import { discordTs, formatDate } from '../../core/time';
import { truncate } from '../../core/text';
import { sessions, type TestSession } from '../community/testsessions';

/** Lots /publier mp qui ciblent les participants d'une session de test (/session mp). */

export const SESSION_TARGETS = {
  confirmes: { label: 'Participants confirmés (✅)', short: 'participants confirmés' },
  inscrits: { label: 'Tous les inscrits', short: 'inscrits' },
  tous: { label: 'Inscrits + liste d’attente', short: 'inscrits et liste d’attente' },
} as const;
export type SessionTarget = keyof typeof SESSION_TARGETS;
export const isSessionTarget = (t: string | null | undefined): t is SessionTarget => !!t && Object.prototype.hasOwnProperty.call(SESSION_TARGETS, t);

/** Destinataires selon la cible : confirmés via /session rappel, tous les inscrits, ou inscrits + liste d'attente. */
export function sessionRecipients(sessionId: number, target: SessionTarget): string[] {
  return sessions
    .participants(sessionId)
    .filter((p) => (target === 'tous' ? true : p.status === 'registered' && (target === 'inscrits' || !!p.confirmed_at)))
    .map((p) => p.user_id);
}

/** Variables propres aux sessions : {session} et {date}. */
export function renderSessionVars(text: string, s: TestSession): string {
  return text.replace(/\{session\}/gi, s.name).replace(/\{date\}/gi, discordTs(s.starts_at, 'F'));
}

export function sessionLabel(sessionId: number | null, target: string | null): string {
  const s = sessionId ? sessions.get(sessionId) : undefined;
  const t = isSessionTarget(target) ? SESSION_TARGETS[target].short : 'participants';
  return s ? `${t} de la session « ${s.name} » (${formatDate(s.starts_at)})` : `${t} d’une session supprimée`;
}

export async function sessionAutocomplete(i: AutocompleteInteraction<'cached'>) {
  const q = String(i.options.getFocused()).toLowerCase();
  await i.respond(
    sessions
      .list(50)
      .filter((s) => s.status !== 'cancelled' && `${s.id} ${s.name}`.toLowerCase().includes(q))
      .slice(0, 25)
      .map((s) => {
        const parts = sessions.participants(s.id).filter((p) => p.status === 'registered');
        const ok = parts.filter((p) => p.confirmed_at).length;
        return { name: truncate(`n°${s.id} — ${s.name} (${formatDate(s.starts_at)}) • ${ok} confirmé(s) / ${parts.length} inscrit(s)`, 100), value: s.id };
      }),
  );
}
