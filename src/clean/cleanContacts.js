// src/clean/cleanContacts.js
// PARTIE 2 — Nettoyage, dédoublonnage & validation

require('dotenv').config();
const Database = require('better-sqlite3');

const DB_PATH = process.env.DATABASE_PATH || './db/prospection.sqlite';
const db = new Database(DB_PATH);
db.pragma('foreign_keys = ON');


// Listes de domaines et préfixes à rejeter

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'tempmail.com', 'yopmail.com',
  'throwam.com', 'maildrop.cc', 'trashmail.com', 'fakeinbox.com',
]);

const GENERIC_PREFIXES = new Set([
  'contact', 'info', 'direction', 'admin', 'support', 'hello', 'bonjour',
  'noreply', 'no-reply', 'postmaster', 'webmaster', 'rh', 'commercial',
  'accueil', 'service', 'secretariat', 'bureau',
]);


// Normalisation

function normalizeSiren(raw) {
  if (!raw || raw === '—') return null;
  const cleaned = String(raw).replace(/\s/g, '').replace(/[^0-9]/g, '');
  return cleaned.length === 9 ? cleaned : null;
}

function normalizeEmail(raw) {
  if (!raw) return null;
  return String(raw).trim().toLowerCase();
}

function normalizeSociete(raw) {
  if (!raw) return '';
  return String(raw)
    .trim()
    .replace(/\s+/g, ' ')
    // Title case simple
    .replace(/\b\w/g, (c) => c.toUpperCase());
}


// Validation email

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function validateEmail(email) {
  if (!email) return { valid: false, reason: 'Email vide' };

  if (!EMAIL_REGEX.test(email)) {
    return { valid: false, reason: `Syntaxe invalide : "${email}"` };
  }

  const [prefix, domain] = email.split('@');

  if (DISPOSABLE_DOMAINS.has(domain)) {
    return { valid: false, reason: `Domaine jetable : ${domain}` };
  }

  if (GENERIC_PREFIXES.has(prefix)) {
    return { valid: false, reason: `Adresse générique : ${prefix}@`, isGeneric: true };
  }

  const mxValid = mockMxCheck(domain);
  if (!mxValid) {
    return { valid: false, reason: `Pas d'enregistrement MX pour ${domain}` };
  }

  return { valid: true, isNominal: prefix.includes('.') || prefix.includes('-') };
}

function mockMxCheck(_domain) {
  return !['example.com', 'test.fr', 'localhost'].includes(_domain);
}


// Déterminer la source la plus fiable (sirene > pappers > scraping)

const SOURCE_PRIORITY = { sirene: 3, pappers: 2, scraping: 1 };
function bestSource(a, b) {
  return (SOURCE_PRIORITY[a] || 0) >= (SOURCE_PRIORITY[b] || 0) ? a : b;
}


// Pipeline de nettoyage principal

function cleanContacts() {
  const rawRows = db.prepare('SELECT * FROM raw_contacts ORDER BY raw_id').all();
  const report  = [];
  const kept    = new Map(); // clé: "SIREN|email_normalisé" 

  // Première passe : normalisation + validation individuelle
  const processed = rawRows.map((row) => {
    const sirenNorm  = normalizeSiren(row.siren);
    const emailNorm  = normalizeEmail(row.email);
    const societeNorm = normalizeSociete(row.societe);
    const emailCheck = validateEmail(emailNorm);

    return { ...row, sirenNorm, emailNorm, societeNorm, emailCheck };
  });

  // Deuxième passe : dédoublonnage par (SIREN, email normalisé)
  for (const row of processed) {
    const { raw_id, sirenNorm, emailNorm, societeNorm, emailCheck, source } = row;

    if (!sirenNorm) {
      report.push({ raw_id, action: 'rejected', reason: 'SIREN manquant ou invalide' });
      continue;
    }

    if (!emailCheck.valid && !emailCheck.isGeneric) {
      report.push({ raw_id, action: 'rejected', reason: emailCheck.reason });
      continue;
    }

    const key = `${sirenNorm}|${emailNorm}`;

    if (kept.has(key)) {
      const existing = kept.get(key);
      const winner = SOURCE_PRIORITY[source] > SOURCE_PRIORITY[existing.source] ? row : existing;
      kept.set(key, winner);
      report.push({
        raw_id,
        action: 'merged_into',
        reason: `Doublon strict (SIREN + email) — conservé depuis raw_id ${winner.raw_id}`,
        merged_into_raw_id: winner.raw_id,
      });
      continue;
    }

    kept.set(key, { ...row, sirenNorm, emailNorm, societeNorm });
    report.push({
      raw_id,
      action: emailCheck.valid ? 'kept' : 'kept_generic',
      reason: emailCheck.valid
        ? (emailCheck.isNominal ? 'Email nominatif valide' : 'Email valide')
        : `Générique conservé (seule adresse disponible pour SIREN ${sirenNorm})`,
    });
  }

  // Troisième passe : pour chaque SIREN, si on a à la fois générique ET nominatif → supprimer le générique
  const bySiren = new Map();
  for (const [key, row] of kept.entries()) {
    const { sirenNorm } = row;
    if (!bySiren.has(sirenNorm)) bySiren.set(sirenNorm, []);
    bySiren.get(sirenNorm).push({ key, row });
  }

  for (const [, entries] of bySiren.entries()) {
    const nominals  = entries.filter(e => e.row.emailCheck?.isNominal);
    const generics  = entries.filter(e => e.row.emailCheck?.isGeneric);

    if (nominals.length > 0 && generics.length > 0) {
      for (const g of generics) {
        kept.delete(g.key);
        const r = report.find(r => r.raw_id === g.row.raw_id);
        if (r) {
          r.action = 'rejected';
          r.reason = `Adresse générique supplantée par une adresse nominative (${nominals.map(n=>n.row.emailNorm).join(', ')})`;
        }
      }
    }
  }

  // Écriture en base des contacts propres
  const insertContact = db.prepare(`
    INSERT OR IGNORE INTO contacts (siren, email, societe, statut)
    VALUES (@siren, @email, @societe, 'new')
  `);
  const insertReport = db.prepare(`
    INSERT INTO clean_report (raw_id, action, reason, merged_into_raw_id)
    VALUES (@raw_id, @action, @reason, @merged_into_raw_id)
  `);

  const commitAll = db.transaction(() => {
    for (const [, row] of kept.entries()) {
      insertContact.run({ siren: row.sirenNorm, email: row.emailNorm, societe: row.societeNorm });
    }
    for (const r of report) {
      insertReport.run({ raw_id: r.raw_id, action: r.action, reason: r.reason, merged_into_raw_id: r.merged_into_raw_id || null });
    }
  });

  commitAll();

  return { total: rawRows.length, kept: kept.size, rejected: rawRows.length - kept.size, report };
}

// Affichage du rapport ligne par ligne

function printReport(result) {
  console.log(' RAPPORT DE NETTOYAGE');
  console.log(` Entrées     : ${result.total}`);
  console.log(` Retenues    : ${result.kept}`);
  console.log(` Rejetées    : ${result.rejected}`);

  const ICONS = { kept: 'kept', kept_generic: 'kept generic', merged_into: 'merged into', rejected: 'rejected' };
  for (const r of result.report) {
    const icon = ICONS[r.action] || '?';
    console.log(`  raw_id ${String(r.raw_id).padStart(2)} ${icon}  ${r.action.padEnd(12)} — ${r.reason}`);
  }

}

// CLI

if (require.main === module) {
  const result = cleanContacts();
  printReport(result);
}

module.exports = { cleanContacts, validateEmail, normalizeSiren };
