// src/db/migrate.js
// Crée le schéma SQLite du pipeline de prospection

require('dotenv').config();
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DATABASE_PATH || './db/prospection.sqlite';
const dir = path.dirname(DB_PATH);
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

const db = new Database(DB_PATH);

// Active WAL pour meilleures perfs en concurrence
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  -- Données brutes issues de la collecte (jamais modifiées)
  CREATE TABLE IF NOT EXISTS raw_contacts (
    raw_id    INTEGER PRIMARY KEY,
    siren     TEXT,
    email     TEXT,
    societe   TEXT,
    source    TEXT,
    imported_at DATETIME DEFAULT (datetime('now'))
  );

  -- Contacts propres et dédupliqués, prêts au pipeline d'envoi
  CREATE TABLE IF NOT EXISTS contacts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    siren       TEXT NOT NULL,          -- clé métier principale
    email       TEXT NOT NULL,
    societe     TEXT NOT NULL,
    -- Enrichissement Sirene
    denomination_officielle TEXT,
    etat_administratif      TEXT,       -- 'A' actif, 'C' cessé
    enriched_at             DATETIME,
    -- Statut pipeline : new → queued → sending → sent → followup_1 → followup_2 → replied|bounced|stopped
    statut      TEXT NOT NULL DEFAULT 'new',
    -- Dates clés pour le worker de relance
    sent_at       DATETIME,
    followup_1_at DATETIME,
    followup_2_at DATETIME,
    replied_at    DATETIME,
    -- Clé d'idempotence : empêche double-envoi si le worker est relancé
    idempotency_key TEXT UNIQUE,
    -- Audit
    created_at  DATETIME DEFAULT (datetime('now')),
    updated_at  DATETIME DEFAULT (datetime('now'))
  );

  -- Index sur SIREN (clé de déduplication) et sur le statut (requêtes worker)
  CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_siren_email ON contacts(siren, email);
  CREATE INDEX IF NOT EXISTS idx_contacts_statut ON contacts(statut);
  CREATE INDEX IF NOT EXISTS idx_contacts_sent_at ON contacts(sent_at);

  -- Journal de tous les envois (audit + déduplication)
  CREATE TABLE IF NOT EXISTS send_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    contact_id  INTEGER NOT NULL REFERENCES contacts(id),
    step        TEXT NOT NULL,   -- 'initial' | 'followup_1' | 'followup_2'
    message_id  TEXT,            -- Message-ID SMTP pour matching In-Reply-To
    status      TEXT NOT NULL,   -- 'sent' | 'bounced_soft' | 'bounced_hard' | 'error'
    error_msg   TEXT,
    sent_at     DATETIME DEFAULT (datetime('now')),
    UNIQUE(contact_id, step)     -- idempotence par (contact, étape)
  );

  -- Réponses reçues (IMAP ou webhook)
  CREATE TABLE IF NOT EXISTS replies (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    contact_id  INTEGER REFERENCES contacts(id),
    message_id  TEXT,
    in_reply_to TEXT,
    from_addr   TEXT,
    received_at DATETIME DEFAULT (datetime('now'))
  );

  -- Rapport de nettoyage
  CREATE TABLE IF NOT EXISTS clean_report (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    raw_id    INTEGER,
    action    TEXT,   -- 'kept' | 'merged_into' | 'rejected'
    reason    TEXT,
    merged_into_raw_id INTEGER,
    created_at DATETIME DEFAULT (datetime('now'))
  );
`);

console.log('Migration SQLite réussie :', DB_PATH);
module.exports = db;
