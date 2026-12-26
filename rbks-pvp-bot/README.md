# 🔥 RBKS PVP — Bot Discord officiel et panel web

Outil d’administration complet pour le serveur Discord de **RBKS PVP** (jeu Roblox inspiré de Naruto et Shinobi Striker) : configuration automatique du serveur, tickets, candidatures bêta-test, suivi du développement (versions, tâches, roadmap), annonces et patch notes, suggestions, bugs, sessions de test, sondages, notifications, statistiques, logs, et un **panel web** sécurisé par Discord OAuth2.

Tout se gère depuis Discord (commandes slash, boutons, menus, fenêtres) ou depuis le panel. Aucune opération courante ne demande de toucher au code.

---

## Sommaire

1. [Fonctionnalités](#fonctionnalités)
2. [Démarrage rapide](#démarrage-rapide)
3. [Commandes Discord](#commandes-discord)
4. [Architecture](#architecture)
5. [Limites de Discord et solutions retenues](#limites-de-discord-et-solutions-retenues)
6. [Sécurité](#sécurité)
7. [Guides détaillés](#guides-détaillés)

---

## Fonctionnalités

| Domaine | Ce que fait le bot |
|---|---|
| **/admin setup** | Crée les rôles (hiérarchie Fondateur → Bots + 5 rôles de notification), les catégories, les salons et leurs permissions. **Idempotent** : reconnaît l’existant (même renommé), corrige les permissions manquantes sans écraser les tiennes, affiche un **aperçu avant d’appliquer**. `/admin setup nettoyer` ne touche qu’aux éléments gérés par le bot, avec aperçu et confirmation. **Une fois le serveur installé, la structure est verrouillée** : `/admin setup` ne modifie plus rien sans `/admin setup deverrouiller`, et `/admin salon definir` branche une fonction du bot sur un salon existant sans toucher aux salons. |
| **Tickets** | Panneau avec bouton → choix du motif → formulaire → salon privé. Prise en charge, ajout de membres, notes internes invisibles du joueur, fermeture avec confirmation, **transcript HTML** archivé (logs + panel), suppression ou archivage du salon. Anti-spam : tickets ouverts max, délai entre ouvertures, limite globale. |
| **Candidatures bêta** | `/candidature creer` ouvre un **assistant** : infos, salons, rôles, paramètres, questions (réponse courte/longue, choix unique/multiple, nombre, pseudo Roblox, obligatoire ou non, texte indicatif, plage). Découpage automatique en **étapes** au-delà de 5 questions. Examen par le staff avec Accepter / Refuser (motif) / En attente / Note / Consulter, attribution du rôle, MP, historique. Formulaires multiples et indépendants. |
| **Développement** | `#release` : une fiche par version (fonctionnalités, statut, date, progression). `#to-do` : une fiche par tâche avec boutons *En cours / En test / Terminé / Reporter*. **Roadmap** : un message par catégorie, mis à jour sur place. |
| **Publications** | Patch notes (nouveautés, corrections, équilibrage, image, date), annonces, mises à jour, spoils, chacun dans son salon, avec mention facultative du rôle de notification. Modifiables après publication. |
| **Communauté** | Suggestions avec vote 👍/👎 (1 vote par membre), fil de discussion, statut et réponse du staff. Rapports de bug avec plateforme et **captures/vidéos jointes**, prise en charge, statut, notes internes, historique. Sessions de test avec inscription, places, **liste d’attente** et promotion automatique, rappel avant la session. Sondages (anonymes ou publics, choix multiples, durée, résultats en direct). |
| **MP groupés + clés d’accès** | `/publier mp creer` prépare un message privé pour tous les membres d’un rôle (ex. 🧪 Testeur), avec une **clé d’accès unique par membre** (`RBKS-XXXX-XXXX-XXXX`). Aperçu, envoi de test, confirmation, envoi progressif (anti-spam Discord), reprise automatique après redémarrage, relance des échecs, ajout des nouveaux membres du rôle sans changer les clés déjà données. Export des clés en **ModuleScript Roblox (.lua)**, CSV et JSON (Discord ou panel). Les membres retrouvent leur clé avec `/rbks cle`. |
| **Récompenses `/rbks recompenses`** | Les joueurs relient leur compte Roblox en collant une phrase dans la description de leur profil Roblox (**aucun nom de domaine nécessaire** ; connexion officielle Roblox OAuth possible plus tard avec un domaine HTTPS) et suivent leurs défis : invitations, bêta, sessions de test, bugs corrigés, suggestions retenues, boost, temps en vocal, messages, sondages, réactions aux annonces dans l’heure. Anti-abus (spam, vocal seul/sourd/AFK, une réaction par annonce). Récompenses livrées **en jeu** via Open Cloud (DataStore + notification des serveurs en ligne), script Roblox fourni (`deploy/roblox/RBKSRewards.server.lua`), défis et récompenses gérables depuis Discord avec `/admin recompenses config` (ajouter, modifier, activer, ordonner, supprimer) ou dans le panel. |
| **Bienvenue & invitations** | Message de bienvenue personnalisable dans #bienvenue (et en MP si souhaité) indiquant **qui a invité** le nouveau membre. `/rbks invitations` et `/rbks classement` : invitations comptées sans doublon (départs et retours gérés). |
| **Notifications** | Panneau où chaque membre choisit ses rôles de notification (annonces, mises à jour, patch notes, bêta, sessions). |
| **Stats & logs** | `/admin stats` et tableau de bord. Logs configurables (arrivées/départs, sanctions lues dans le journal d’audit, tickets, candidatures, roadmap, tâches, publications, administration), en base et dans un salon staff. |
| **Panel web** | Connexion Discord, tableau de bord, profil du bot (nom, avatar, statut, activité **appliqués via l’API Discord**), identité visuelle, salons, permissions par fonctionnalité, tickets, formulaires et candidatures, versions, tâches, roadmap, publications, suggestions, bugs, sessions, sondages, logs, sauvegardes. |

## Démarrage rapide

**Sous Windows : double-clique sur `lancer-bot.bat`.** Il vérifie Node.js, installe les dépendances, crée le fichier `.env` (secret de session généré automatiquement) et l’ouvre dans le Bloc-notes s’il manque des valeurs, compile, lance le bot et le panel, puis le redémarre automatiquement s’il s’arrête.

Autres systèmes — prérequis : **Node.js 22.13+** (ou Docker).

```bash
cd rbks-pvp-bot
npm install
cp .env.example .env      # puis remplis les valeurs (voir docs/DISCORD.md)
npm run invite            # affiche le lien d'invitation du bot
npm run build
npm start
```

Puis sur Discord : `/admin setup installer` → **Appliquer**. Le panel est sur l’adresse `PUBLIC_URL`.

En développement : `npm run dev` (rechargement automatique). Tests : `npm test`.

👉 Guide pas à pas : [docs/INSTALLATION.md](docs/INSTALLATION.md).

**Sur un VPS Linux** : `./deploy/install-vps.sh` installe le bot comme service et active la **mise à jour automatique à chaque push sur GitHub** (avec retour arrière si la nouvelle version échoue). **Sur un VPS Windows** : télécharge et lance [`INSTALLER-RBKS-PVP.bat`](https://github.com/StealthKudasaii/StealthKudasaii/raw/main/INSTALLER-RBKS-PVP.bat) (installe tout, demande le token, démarre le bot en arrière-plan avec mises à jour automatiques), ou à la main : `git clone` puis `lancer-bot.bat`, qui fait la même chose, et `deploy\windows\demarrage-auto.bat` pour le lancer avec Windows. Voir [docs/DEPLOIEMENT.md](docs/DEPLOIEMENT.md).

## Commandes Discord

Toutes les commandes vérifient les permissions **côté serveur**. `/help` n’affiche que ce que la personne peut utiliser.

Seulement **7 commandes** : tout le reste est en sous-commandes (tape `/session ` et Discord propose la suite).

| Commande | Pour qui | Sous-commandes |
|---|---|---|
| `/help` | tout le monde | aide adaptée à tes accès |
| `/rbks` | joueurs | `cle`, `recompenses`, `notifications`, `suggestion`, `bug`, `invitations`, `classement`, `info`, `ping` |
| `/session` | staff | `creer`, `modifier`, `liste`, `annuler`, `rappel`, `mp`, `panneau`, `testeurs roles/presence/statut/nouveaux` |
| `/candidature` | staff | `examiner`, `creer`, `modifier`, `ouvrir`, `fermer`, `liste`, `stats`, `supprimer` |
| `/publier` | staff | `annonce creer/modifier`, `patchnote creer/modifier`, `sondage creer/terminer/resultats`, `mp creer/ouvrir/liste/exporter`, `emojis` |
| `/dev` | équipe dev | `version creer/modifier/statut/liste/sync/supprimer`, `todo ajouter/modifier/statut/liste/retirer`, `roadmap voir/ajouter/modifier/statut/progression/publier/retirer`, `bugs liste/voir` |
| `/admin` | admins | `stats`, `sauvegarde maintenant/statut/restaurer`, `ticket fermer/prendre/ajouter/retirer/panneau`, `recompenses config/voir/resync/delier`, `salon definir/voir/reinitialiser`, `permissions voir/ajouter/retirer/reinitialiser`, `setup installer/panneaux/verrouiller/deverrouiller/nettoyer` |

## Sauvegardes sur Discord

Pour ne rien perdre si le PC ou le VPS disparaît :

1. Crée un salon **privé** (visible seulement par toi et le bot), par exemple `#sauvegardes`.
2. `/admin salon definir fonction:Sauvegardes salon:#sauvegardes` : une première sauvegarde part tout de suite.
3. Ensuite, une sauvegarde compressée part **chaque jour** (et au démarrage si la dernière a plus d’un jour). `/admin sauvegarde maintenant` en envoie une à la demande.

Les sessions de connexion au panel sont retirées du fichier ; le reste (clés, candidatures, réglages…) est confidentiel : le bot refuse un salon visible par @everyone.

**Restaurer** (Fondateur uniquement) : réinstalle le bot, puis clique sur **♻️ Restaurer** sous la sauvegarde voulue (ou `/admin sauvegarde restaurer fichier:`). Le bot vérifie le fichier, demande confirmation, garde une copie de la base actuelle dans `data/backups`, puis redémarre avec la sauvegarde.

## Architecture

**Choix techniques** : TypeScript, **discord.js 14** (composants de fenêtres modernes : listes, choix de salons/rôles, envoi de fichiers), **SQLite** intégré à Node.js (`node:sqlite` : persistant, transactionnel, zéro service à administrer, sauvegardes à chaud, **aucun module à compiler**, donc pas besoin de Visual Studio), **Express 5 + EJS** pour le panel (rendu serveur, aucun build front, fonctionne sans JavaScript), **zod** pour valider la configuration, **pino** pour les logs techniques.

Le bot et le panel tournent dans **le même processus** et partagent la même couche de services : une modification faite dans le panel passe par exactement le même code qu’une commande Discord, et le message Discord est mis à jour immédiatement.

```
rbks-pvp-bot/
├── src/
│   ├── index.ts                 # démarrage, arrêt propre
│   ├── config/                  # .env validé (zod), constantes, structure du serveur (/admin setup)
│   ├── core/                    # réglages, permissions, ressources gérées, dates, anti-abus, planificateur, sauvegardes
│   ├── db/                      # connexion SQLite, migrations versionnées, données initiales
│   ├── bot/                     # client, routage des interactions, réponses, embeds, panneaux, événements
│   ├── modules/
│   │   ├── setup/               # /admin setup (aperçu = application) et cleanup
│   │   ├── tickets/             # tickets + transcripts
│   │   ├── whitelist/           # formulaires, assistant, candidatures, examen
│   │   ├── dev/                 # versions, tâches, roadmap
│   │   ├── community/           # suggestions, bugs, sessions de test, sondages
│   │   ├── publications/        # patch notes et annonces
│   │   ├── notifications/       # rôles de notification
│   │   ├── general/             # aide, ping, infos, stats, permissions, règlement
│   │   ├── audit/               # journal (base + salon Discord)
│   │   └── stats/ botprofile.ts
│   ├── web/                     # serveur, OAuth2, sessions, CSRF, routes du panel
│   └── scripts/                 # invite, enregistrement des commandes, sauvegarde
├── web/views, web/public        # gabarits EJS, CSS, JS
├── test/                        # 36 tests (logique, base, composants Discord, panel HTTP)
├── docs/                        # guides
├── deploy/                      # install-vps.sh, update.sh (mise à jour automatique)
├── Dockerfile, docker-compose.yml, ecosystem.config.cjs
└── .env.example
```

Détails (schéma de base, flux, sécurité) : [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Limites de Discord et solutions retenues

| Limite Discord | Solution |
|---|---|
| Une fenêtre modale contient **5 champs maximum** | Les formulaires sont découpés en étapes ; un bouton « Continuer » ouvre la suivante, les réponses sont gardées 1 h en brouillon. |
| Une modale ne peut pas en ouvrir une autre | Après chaque étape, un message privé propose le bouton de l’étape suivante. |
| Intitulé d’une question : **45 caractères** max | Contrôlé à la saisie (Discord et panel), avec la description (100 caractères) pour les précisions. |
| Choix : **25 options** max par liste | 25 choix max par question, 25 questions max par formulaire, 25 motifs de ticket. |
| Message : **6 000 caractères** au total, champ : 1 024 | Textes tronqués proprement ; la réponse complète reste visible via « Consulter » et dans le panel. Roadmap : un message par catégorie. |
| `/admin setup` ne peut pas avoir de sous-commandes **et** être lancé seul | `/admin setup installer` et `/admin setup nettoyer`. Idem `/dev roadmap voir`. |
| Le bot ne peut pas donner une permission qu’il n’a pas | Il n’a pas Administrateur (sécurité) : `/admin setup` te demande d’activer Administrateur sur 👑 Fondateur à la main. |
| Le bot ne gère pas les rôles au-dessus du sien | Voulu : place Fondateur, Co-Fondateur et Administrateur au-dessus du bot. `/admin setup` le signale. |
| Nom du bot : **2 changements par heure** | Message clair dans le panel ; le surnom sur le serveur n’a pas cette limite. |
| Les liens des pièces jointes expirent | Les captures de bug et images d’annonces sont ré-envoyées par le bot dans le message. |
| Une interaction doit répondre en 3 s | Réponse différée pour les opérations longues, erreurs « interaction expirée » ignorées proprement. |

## Sécurité

- Secrets uniquement dans `.env` (jamais en base, jamais dans les logs : masquage automatique).
- Le bot est invité **sans Administrateur** ; le rôle Fondateur n’est **jamais attribué automatiquement** et ne peut pas être choisi comme rôle d’acceptation.
- Permissions **par fonctionnalité** (`/admin permissions` ou panel), vérifiées à chaque commande, bouton et page.
- Panel : OAuth2 avec paramètre `state`, scope `identify` uniquement, jeton Discord non conservé, session régénérée à la connexion, cookie `httpOnly`/`sameSite`/`secure` en HTTPS, **CSRF** sur chaque formulaire, en-têtes de sécurité (CSP), limitation de débit, **accès revérifié à chaque requête** à partir des rôles actuels.
- Anti-abus : limites par membre, délais, verrous et transitions atomiques en base (une candidature ou un ticket ne peut pas être traité deux fois), index unique contre les candidatures en double.
- Sauvegarde automatique quotidienne de la base (`data/backups`).

## Guides détaillés

- [Installation locale](docs/INSTALLATION.md)
- [Créer et configurer le bot Discord](docs/DISCORD.md)
- [Configurer OAuth2 pour le panel](docs/OAUTH2.md)
- [Déployer sur un serveur](docs/DEPLOIEMENT.md)
- [Architecture et base de données](docs/ARCHITECTURE.md)
