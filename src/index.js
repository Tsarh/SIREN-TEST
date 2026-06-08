// src/index.js
// Demo end-to-end : migration → seed → nettoyage → worker

require('dotenv').config();

async function main() {

  console.log('  Pipeline de prospection — JVN Lab  ');

  // 1. Migration
  console.log('── ÉTAPE 1 : Initialisation base de données');
  require('./db/migrate');

  // 2. Seed
  console.log('\n── ÉTAPE 2 : Import données brutes');
  require('./db/seed');

  // 3. Nettoyage & déduplication
  console.log('\n── ÉTAPE 3 : Nettoyage & déduplication');
  const { cleanContacts } = require('./clean/cleanContacts');
  const result = cleanContacts();

  const icons = { kept: 'kept', kept_generic: 'kept generic', merged_into: 'merged into', rejected: 'rejected' };
  for (const r of result.report) {
    console.log(`  raw_id ${String(r.raw_id).padStart(2)} ${icons[r.action] || '?'} ${r.action.padEnd(14)} ${r.reason}`);
  }
  console.log(`\n  Résumé : ${result.total} entrées → ${result.kept} retenues, ${result.rejected} rejetées`);

  // 4. Mise en file des contacts propres
  console.log('\n── ÉTAPE 4 : Mise en file (new → queued)');
  const Database = require('better-sqlite3');
  const db = new Database(process.env.DATABASE_PATH || './db/prospection.sqlite');
  const updated = db.prepare(`UPDATE contacts SET statut = 'queued' WHERE statut = 'new'`).run();
  console.log(`  ${updated.changes} contact(s) mis en file`);

  // 5. Worker d'envoi
  console.log('\n── ÉTAPE 5 : Worker d\'envoi');
  const { runWorker } = require('./workers/sendWorker');
  await runWorker();

  // 6. Simulation d'une réponse et d'un bounce
  console.log('\n── ÉTAPE 6 : Simulation réponse + bounce');
  const { processIncomingReply, processBounce } = require('./workers/sendWorker');

  // Récupère le message-id du premier envoi loggé
  const firstLog = db.prepare(`SELECT contact_id, message_id FROM send_log LIMIT 1`).get();
  if (firstLog) {
    processIncomingReply({
      messageId: '<reply-001@client.fr>',
      inReplyTo: firstLog.message_id,
      fromAddr:  'contact@acme-conseil.fr',
    });
    processBounce({ messageId: firstLog.message_id, bounceType: 'soft' });
  }

  // 7. État final
  console.log('\n── ÉTAT FINAL des contacts :');
  const final = db.prepare(`SELECT id, siren, email, statut FROM contacts`).all();
  for (const c of final) {
    console.log(`  [${c.id}] ${c.email.padEnd(35)} statut: ${c.statut}`);
  }


  console.log('  Demo terminée avec succès');

}

main().catch(console.error);
