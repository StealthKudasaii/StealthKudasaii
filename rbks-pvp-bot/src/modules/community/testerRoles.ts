import { tryGetGuild } from '../../bot/client';
import { roleId } from '../../core/resources';
import { getSetting } from '../../core/settings';
import { normalizeName } from '../../core/text';

/**
 * Rôles du parcours des testeurs, sans configuration obligatoire :
 *  - Testeur confirmé : rôle choisi avec /session testeurs roles, sinon le rôle 🧪 Testeur du serveur ;
 *  - Nouveau testeur : rôle choisi avec /session testeurs roles, sinon détecté par son nom
 *    (contient « testeur » et « nouveau »/« new »), par ex. « 🆕 Testeur nouveau ».
 */
export function confirmedTesterRoleId(): string | null {
  return getSetting('testers.confirmedRoleId') || roleId('tester') || null;
}

export function newTesterRoleId(): string | null {
  const set = getSetting('testers.newRoleId');
  if (set) return set;
  const roles = tryGetGuild()?.roles?.cache;
  if (!roles) return null;
  const confirmed = confirmedTesterRoleId();
  const found = roles.find((r) => {
    if (r.managed || r.id === confirmed) return false;
    const n = normalizeName(r.name);
    return (n.includes('testeur') || n.includes('tester')) && (n.includes('nouveau') || n.includes('nouvelle') || n.includes('new'));
  });
  return found?.id ?? null;
}

export const testerRoles = () => ({ newRole: newTesterRoleId(), confirmedRole: confirmedTesterRoleId() });
