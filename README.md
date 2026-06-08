# Pipeline de Prospection Automatisée — JVN Lab

## Stack technique
- **Node.js 18+** (ES2022, modules CommonJS)
- **SQLite via better-sqlite3** — synchrone, zéro dépendance réseau, transactions ACID
- **n8n** — orchestration (voir section dédiée)
- **nodemailer** — envoi SMTP

## Lancer le projet

```bash
cp .env.example .env
# Remplir les vraies valeurs dans .env
npm install
node src/index.js        # demo end-to-end
# ou étape par étape :
npm run setup            # migrations
npm run seed             # données brutes
npm run clean            # nettoyage + dédup
npm run worker           # envoi + relances
```

---

## Partie 1 — Question écrite : scraping vs API officielle ?

**Deux critères qui font basculer vers l'API officielle :**

1. **Fiabilité des données** : l'API Sirene est la source de vérité légale (raison sociale officielle, état administratif A/C). Le scraping peut rater des redirections, du JS dynamique, ou retourner des données périmées.
2. **Stabilité à long terme** : une API versionnée a un contrat d'interface. Le scraping casse à chaque refonte du site cible.

**Risques principaux :**
- *API officielle* : quotas stricts (7 req/s INSEE), downtime possible, clé API à gérer.
- *Scraping* : fragilité structurelle (changements HTML), risques légaux (CGU), détection et blocage IP.

---

## Partie 2 — Décisions de nettoyage ligne par ligne

| raw_id | Action | Justification |
|--------|--------|---------------|
| 1  | Fusionné → raw_id 10 | Même SIREN 552081317 + email normalisé identique. Source sirene prioritaire. |
| 2  | Fusionné → raw_id 10 | Idem SIREN + email. |
| 3  | Conservé | Email nominatif j.martin@ valide. SIREN 443061841. |
| 4  | Rejeté | Email générique info@ supplantée par l'adresse nominative (raw_id 3). |
| 5  | Rejeté | Syntaxe invalide (double @@) + SIREN manquant. |
| 6  | Rejeté | Email "nope" invalide syntaxiquement. |
| 7  | Conservé | Email nominatif p.durand@ valide. SIREN 812998002 (source pappers). |
| 8  | Rejeté | Domaine jetable mailinator.com. |
| 9  | Conservé (générique) | direction@ générique mais seule adresse valide pour SIREN 327911044. |
| 10 | Conservé (gagnant fusion) | Source sirene, SIREN 552081317, email contact@ — mais ici c'est la seule adresse de ce SIREN après dédup. |

**Clé d'unicité choisie : SIREN normalisé + email normalisé**
- SIREN seul → trop large : on perdrait des contacts légitimes multi-interlocuteurs (lignes 3/4).
- Email seul → insuffisant : laisse passer les doublons SIREN (lignes 1/2/10).
- La combinaison des deux est le bon équilibre.

**Stratégie multi-emails par SIREN :**
- Si un SIREN a plusieurs emails : on garde TOUS les emails nominatifs, on écarte les génériques si un nominatif existe.
- Si un SIREN n'a qu'une adresse générique : on la garde (mieux que rien, avec flag `isGeneric`).

---

## Partie 3 — Machine à états

```
new ──► queued ──► sending ──► sent ──► followup_1 ──► followup_2 ──► replied
                                  └──────────────────────────────────► bounced
                                  └──────────────────────────────────► stopped
```

### Idempotence
- Statut intermédiaire `sending` : dès qu'un worker prend en charge un contact, il passe à `sending`. Un deuxième worker voit ce statut et skip.
- Clé `UNIQUE(contact_id, step)` dans `send_log` : même si deux workers arrivent simultanément, le second échoue sur la contrainte unique et ne renverra pas.

### Course critique (réponse pendant la relance)
- Le passage à `sending` et la vérification "pas de reply" se font dans **la même transaction SQLite**. Impossible qu'une réponse arrive entre les deux lectures.

### Reprise après crash
- Au démarrage, `recoverStaleContacts()` cherche les contacts en `sending`. Si un `send_log 'sent'` existe → l'envoi a réussi, on avance le statut. Sinon → on recule au statut précédent pour retenter.

---

## Partie 4 — Architecture, conformité & déliverabilité

### Déliverabilité (3 mesures J+1)
1. **DNS** : SPF (`v=spf1 include:votreprestataire.com ~all`), DKIM (clé 2048 bits), DMARC (`p=quarantine`).
2. **Warm-up** : 50 mails/jour → 100 → 200 → palier progressif sur 4 semaines. Ne jamais envoyer en masse dès le départ.
3. **Bounce management** : hard bounce → suppression immédiate ; taux de plainte > 0,1 % → pause automatique.

### RGPD — Prospection B2B en France
- **Base légale** : intérêt légitime (article 6.1.f RGPD) — valable pour les professionnels sur des sujets liés à leur activité.
- **Obligatoire dans chaque mail** : identité de l'expéditeur, lien de désinscription (opt-out), objet en lien avec l'activité professionnelle.
- **Adresse générique (contact@)** : représente la personne morale → moindre risque vie privée.
- **Adresse nominative (prenom.nom@)** : donnée personnelle → mentionne explicitement le droit d'accès/suppression, conserver un log de consentement, ne pas utiliser pour du marketing non lié à la fonction.

### Orchestration — Pourquoi n8n ?
- **Choix : n8n** (self-hosted).
- Avantages vs Make : open-source, code Node.js natif dans les nœuds, pas de limite de "ops", CRON natif, gestion des credentials chiffrée.
- Avantages vs cron script : UI visuelle pour les non-devs, retry natif, logs d'exécution, webhooks IMAP/bounce faciles à brancher.
- **Limite à l'échelle** : n8n est mono-instance par défaut. Au-delà de ~50 000 contacts/jour ou pour 3 marques en parallèle intensif, il faut passer sur une queue dédiée (BullMQ + Redis) et des workers horizontaux.

### n8n Workflow (description)
```
[CRON every 5min]
    → [Node: recoverStaleContacts()]
    → [Node: getCandidates()]
    → [SplitInBatches: 50]
    → [Node: processContact()]
    → [IF bounce] → [Node: processBounce()]
    → [IF reply]  → [Node: processIncomingReply()]
```

### Observabilité — 3 indicateurs pour 3h du matin
1. **`send_log` lag** : `SELECT COUNT(*) FROM send_log WHERE sent_at > datetime('now', '-10 minutes')` → 0 = le worker ne tourne plus.
2. **Taux d'erreur SMTP** : `SELECT status, COUNT(*) FROM send_log GROUP BY status` → ratio `error/sent` > 5% = problème côté SMTP.
3. **Contacts bloqués en `sending`** : `SELECT COUNT(*) FROM contacts WHERE statut = 'sending' AND updated_at < datetime('now', '-15 minutes')` → > 0 = crash non récupéré.

---

## Ce que j'aurais fait avec plus de temps

- Remplacer SQLite par **PostgreSQL** avec `SELECT ... FOR UPDATE SKIP LOCKED` pour le multi-worker horizontal.
- Ajouter un vrai client **IMAP** (imap-simple) pour la détection de réponses.
- Ajouter la **vérification MX réelle** (dns.promises.resolveMx).
- **Tests unitaires** (Jest) sur : normalizeSiren, validateEmail, la machine à états.
- **Interface n8n exportée** (JSON du workflow) pour import en un clic.
- Dashboard d'observabilité simple en HTML/SQLite avec taux d'ouverture (pixel tracking).
