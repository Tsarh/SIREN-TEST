// src/db/seed.js
// Insère les 10 lignes brutes du CSV fourni dans raw_contacts

require('dotenv').config();
const Database = require('better-sqlite3');

const DB_PATH = process.env.DATABASE_PATH || './db/prospection.sqlite';
const db = new Database(DB_PATH);

const RAW_DATA = [
  { raw_id: 1,  siren: '552 081 317', email: 'Contact@ACME-Conseil.fr',       societe: 'ACME Conseil',       source: 'scraping' },
  { raw_id: 2,  siren: '552081317',   email: 'contact@acme-conseil.fr',        societe: 'Acme Conseil SARL',  source: 'pappers'  },
  { raw_id: 3,  siren: '443 061 841', email: 'j.martin@formapro.fr',           societe: 'FormaPro',           source: 'scraping' },
  { raw_id: 4,  siren: '443 061 841', email: 'info@formapro.fr',               societe: 'FORMAPRO',           source: 'scraping' },
  { raw_id: 5,  siren: null,          email: 'claire.dubois@@vinexpert.fr',    societe: 'Vinexpert',          source: 'scraping' },
  { raw_id: 6,  siren: '812 998 002', email: 'nope',                           societe: 'BTP Solutions',      source: 'scraping' },
  { raw_id: 7,  siren: '812 998 002', email: 'p.durand@btp-solutions.fr',      societe: 'BTP Solutions',      source: 'pappers'  },
  { raw_id: 8,  siren: '327 911 044', email: 'test@mailinator.com',            societe: 'QuickWin',           source: 'scraping' },
  { raw_id: 9,  siren: '327 911 044', email: 'DIRECTION@quickwin.fr',          societe: 'Quick Win',          source: 'sirene'   },
  { raw_id: 10, siren: '552 081 317', email: 'contact@acme-conseil.fr',        societe: 'ACME Conseil',       source: 'sirene'   },
];

const insert = db.prepare(`
  INSERT OR IGNORE INTO raw_contacts (raw_id, siren, email, societe, source)
  VALUES (@raw_id, @siren, @email, @societe, @source)
`);

const insertMany = db.transaction((rows) => {
  for (const row of rows) insert.run(row);
});

insertMany(RAW_DATA);
console.log(`${RAW_DATA.length} lignes brutes insérées dans raw_contacts`);
