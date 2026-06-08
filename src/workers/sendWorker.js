// src/workers/sendWorker.js
// PARTIE 3 — Moteur d'envoi & de relance

require('dotenv').config();
const Database  = require('better-sqlite3');

const DB_PATH       = process.env.DATABASE_PATH    || './db/prospection.sqlite';
const FOLLOWUP_1_D  = Number(process.env.FOLLOWUP_1_DAYS) || 3;
const FOLLOWUP_2_D  = Number(process.env.FOLLOWUP_2_DAYS) || 7;

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');


// Reprise après crash : reset des contacts bloqués en "sending"
function recoverStaleContacts() {

  const stale = db.prepare(`SELECT id, statut FROM contacts WHERE statut = 'sending'`).all();
  if (!stale.length) return;

  const reset = db.prepare(`UPDATE contacts SET statut = @prev WHERE id = @id`);
  const fix = db.transaction(() => {
    for (const c of stale) {

      const sent = db.prepare(`SELECT step FROM send_log WHERE contact_id = ? ORDER BY sent_at DESC LIMIT 1`).get(c.id);
      const prev = sent ? nextStatut(sent.step) : 'queued';
      reset.run({ id: c.id, prev });
      console.warn(`Crash recovery: contact ${c.id} → statut reset à "${prev}"`);
    }
  });
  fix();
}

function nextStatut(step) {
  const map = { initial: 'sent', followup_1: 'followup_1', followup_2: 'followup_2' };
  return map[step] || 'sent';
}


// Requête worker : qui doit recevoir quoi maintenant ?
function getCandidates() {
  const now = new Date().toISOString();
  return db.prepare(`
    SELECT id, siren, email, societe, statut, sent_at, followup_1_at
    FROM contacts
    WHERE (
      -- Premier envoi
      statut = 'queued'
    ) OR (
      -- Relance J+3
      statut = 'sent'
      AND sent_at IS NOT NULL
      AND datetime(sent_at, '+${FOLLOWUP_1_D} days') <= '${now}'
    ) OR (
      -- Relance J+7
      statut = 'followup_1'
      AND followup_1_at IS NOT NULL
      AND datetime(followup_1_at, '+${FOLLOWUP_2_D - FOLLOWUP_1_D} days') <= '${now}'
    )
    ORDER BY id
  `).all();
}


// Envoi avec machine à états — cœur de l'idempotence et de la course critique
function processContact(contact) {
  const step = statutToStep(contact.statut);

  const reserved = db.transaction(() => {
    // Vérifie qu'aucune réponse n'est arrivée entre-temps (course critique)
    const reply = db.prepare(`SELECT id FROM replies WHERE contact_id = ?`).get(contact.id);
    if (reply) {
      db.prepare(`UPDATE contacts SET statut = 'replied', replied_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(contact.id);
      console.log(`Contact ${contact.id} a répondu — skip relance`);
      return false; // ne pas envoyer
    }

    // Vérifie qu'on n'a pas déjà envoyé cette étape (idempotence)
    const alreadySent = db.prepare(`SELECT id FROM send_log WHERE contact_id = ? AND step = ?`).get(contact.id, step);
    if (alreadySent) {
      console.log(`Contact ${contact.id} étape "${step}" déjà traitée — skip`);
      return false;
    }


    db.prepare(`UPDATE contacts SET statut = 'sending', updated_at = datetime('now') WHERE id = ? AND statut != 'sending'`).run(contact.id);
    return true;
  })();

  if (!reserved) return;

  let sendResult;
  try {
    sendResult = mockSmtpSend(contact, step);
    console.log(`Envoyé à ${contact.email} (étape: ${step}, message-id: ${sendResult.messageId})`);
  } catch (err) {

    db.prepare(`UPDATE contacts SET statut = @prev, updated_at = datetime('now') WHERE id = @id`)
      .run({ id: contact.id, prev: contact.statut });
    console.error(`Échec envoi contact ${contact.id} : ${err.message}`);
    return;
  }

  const finalize = db.transaction(() => {
    const newStatut = stepToNextStatut(step);
    const dateField = stepToDateField(step);

    db.prepare(`
      UPDATE contacts
      SET statut = ?, ${dateField} = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(newStatut, contact.id);

    db.prepare(`
      INSERT OR IGNORE INTO send_log (contact_id, step, message_id, status)
      VALUES (?, ?, ?, 'sent')
    `).run(contact.id, step, sendResult.messageId);
  });

  finalize();
}


// Détection de réponse — IMAP / webhook
function processIncomingReply({ messageId, inReplyTo, fromAddr }) {
  // Recherche du contact original via Message-ID ou adresse email
  const contact = inReplyTo
    ? db.prepare(`SELECT c.id FROM contacts c JOIN send_log sl ON sl.contact_id = c.id WHERE sl.message_id = ?`).get(inReplyTo)
    : db.prepare(`SELECT id FROM contacts WHERE email = ? COLLATE NOCASE LIMIT 1`).get(fromAddr);

  if (!contact) {
    console.warn(`Réponse reçue sans contact correspondant (from: ${fromAddr})`);
    return;
  }

  db.transaction(() => {
    db.prepare(`INSERT INTO replies (contact_id, message_id, in_reply_to, from_addr) VALUES (?, ?, ?, ?)`)
      .run(contact.id, messageId, inReplyTo, fromAddr);

    db.prepare(`UPDATE contacts SET statut = 'replied', replied_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND statut NOT IN ('replied','stopped')`)
      .run(contact.id);
  })();

  console.log(`Réponse enregistrée pour contact ${contact.id}`);
}


// Gestion des bounces
function processBounce({ messageId, bounceType }) {
  const log = db.prepare(`SELECT contact_id FROM send_log WHERE message_id = ?`).get(messageId);
  if (!log) return;

  if (bounceType === 'hard') {

    db.prepare(`UPDATE contacts SET statut = 'bounced', updated_at = datetime('now') WHERE id = ?`).run(log.contact_id);
    db.prepare(`UPDATE send_log SET status = 'bounced_hard' WHERE message_id = ?`).run(messageId);
    console.log(`Hard bounce — contact ${log.contact_id} arrêté définitivement`);
  } else {
    // Soft bounce → on note mais on ne bloque pas
    db.prepare(`UPDATE send_log SET status = 'bounced_soft' WHERE message_id = ?`).run(messageId);
    console.log(`Soft bounce — contact ${log.contact_id} (sera retenté)`);
  }
}


// Helpers de mapping statut ↔ step
function statutToStep(statut) {
  const map = { queued: 'initial', sent: 'followup_1', followup_1: 'followup_2' };
  return map[statut] || 'initial';
}

function stepToNextStatut(step) {
  const map = { initial: 'sent', followup_1: 'followup_1', followup_2: 'followup_2' };
  return map[step] || 'sent';
}

function stepToDateField(step) {
  const map = { initial: 'sent_at', followup_1: 'followup_1_at', followup_2: 'followup_2_at' };
  return map[step] || 'sent_at';
}


// Mock SMTP
let msgCounter = 1000;
function mockSmtpSend(_contact, _step) {
  return { messageId: `<msg-${++msgCounter}@votredomaine.fr>` };
}


// Boucle worker principale — toutes les 5 minutes via cron ou n8n
async function runWorker() {
  console.log('\nWorker démarré :', new Date().toISOString());

  recoverStaleContacts();

  const candidates = getCandidates();
  console.log(`${candidates.length} contact(s) à traiter`);

  for (const contact of candidates) {
    processContact(contact);
  }

  console.log('Worker terminé :', new Date().toISOString());
}

// CLI demo

if (require.main === module) {
  runWorker().catch(console.error);
}

module.exports = { runWorker, processIncomingReply, processBounce, recoverStaleContacts };
