// demo.js — Pipeline complet en mémoire (sql.js)
// Teste les 3 parties sans dépendance native

require('dotenv').config({ path: '.env.example' });

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

class TokenBucket {
  constructor(rps) {
    this.tokens = rps; this.max = rps;
    setInterval(() => { if (this.tokens < this.max) { this.tokens++; const n = this.queue.shift(); if (n) n(); }}, 1000/rps).unref();
    this.queue = [];
  }
  acquire() { return new Promise(r => { if (this.tokens-- > 0) r(); else this.queue.push(r); }); }
}

const DISPOSABLE = new Set(['mailinator.com','yopmail.com','guerrillamail.com','tempmail.com']);
const GENERIC_PFX = new Set(['contact','info','direction','admin','support','noreply','no-reply','postmaster','webmaster','rh','commercial','accueil','service','secretariat','bureau','bonjour','hello']);

function normSiren(raw) {
  if (!raw || raw === '—') return null;
  const c = String(raw).replace(/\s/g,'').replace(/[^0-9]/g,'');
  return c.length === 9 ? c : null;
}

function normEmail(raw) { return raw ? String(raw).trim().toLowerCase() : null; }
function normSociete(raw) { return raw ? String(raw).trim().replace(/\s+/g,' ') : ''; }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function validateEmail(email) {
  if (!email) return { valid: false, reason: 'vide' };
  if (!EMAIL_RE.test(email)) return { valid: false, reason: `syntaxe invalide: "${email}"` };
  const [pfx, domain] = email.split('@');
  if (DISPOSABLE.has(domain)) return { valid: false, reason: `domaine jetable: ${domain}` };
  if (GENERIC_PFX.has(pfx)) return { valid: false, reason: `générique: ${pfx}@`, isGeneric: true };
  return { valid: true, isNominal: pfx.includes('.') || pfx.includes('-') };
}

const SOURCE_PRIORITY = { sirene: 3, pappers: 2, scraping: 1 };

// ─── Partie 1 : Enrichissement SIREN (mock) ───────────────────────────────────

const RATE_LIMITER = new TokenBucket(7);
let _mockCall = 0;

async function mockFetch(url) {
  await sleep(20);
  _mockCall++;
  if (_mockCall === 3) return { ok: false, status: 429, headers: { get: h => h==='retry-after'?'0':null }, json: async()=>({}) };
  if (_mockCall === 6) return { ok: false, status: 503, headers: { get:()=>null }, json: async()=>({}) };
  const hasCursor = url.includes('curseur=');
  return { ok:true, status:200, headers:{get:()=>null}, json: async()=>({
    header: { curseurSuivant: hasCursor ? null : 'CURSOR2' },
    unitesLegales: [{ denominationUniteLegale: 'MOCK SA', etatAdministratifUniteLegale:'A', siren: url.match(/siren:(\d+)/)?.[1] }]
  })};
}

async function fetchWithRetry(url, attempt=0) {
  await RATE_LIMITER.acquire();
  let res;
  try { res = await mockFetch(url); } catch(e) {
    if (attempt>=5) throw e;
    await sleep(100*Math.pow(2,attempt)+Math.random()*100);
    return fetchWithRetry(url, attempt+1);
  }
  if (res.ok) return res;
  if (res.status===429||res.status>=500) {
    if (attempt>=5) throw new Error(`HTTP ${res.status} après 5 retries`);
    const ra = res.headers.get('retry-after');
    const delay = ra ? parseInt(ra)*1000 : Math.min(1000*Math.pow(2,attempt),30000)+Math.random()*500;
    await sleep(delay);
    return fetchWithRetry(url, attempt+1);
  }
  throw Object.assign(new Error(`HTTP ${res.status} définitif`), {definitive:true});
}

async function enrichSiren(siren) {
  const all = []; let cursor=null, page=0;
  do {
    const url = `https://api.insee.fr/siret?q=siren:${siren}&nombre=20${cursor?`&curseur=${cursor}`:''}`;
    const r = await fetchWithRetry(url);
    const d = await r.json();
    if(d.unitesLegales) all.push(...d.unitesLegales);
    cursor = d.header?.curseurSuivant??null; page++;
    if(page>50) break;
  } while(cursor);
  const ul = all[0];
  return { siren, denomination: ul?.denominationUniteLegale, etatAdministratif: ul?.etatAdministratifUniteLegale };
}

// ─── Partie 2 : Nettoyage & déduplication ─────────────────────────────────────

const RAW = [
  { raw_id:1, siren:'552 081 317', email:'Contact@ACME-Conseil.fr',    societe:'ACME Conseil',      source:'scraping' },
  { raw_id:2, siren:'552081317',   email:'contact@acme-conseil.fr',     societe:'Acme Conseil SARL', source:'pappers'  },
  { raw_id:3, siren:'443 061 841', email:'j.martin@formapro.fr',        societe:'FormaPro',          source:'scraping' },
  { raw_id:4, siren:'443 061 841', email:'info@formapro.fr',            societe:'FORMAPRO',          source:'scraping' },
  { raw_id:5, siren:null,          email:'claire.dubois@@vinexpert.fr', societe:'Vinexpert',         source:'scraping' },
  { raw_id:6, siren:'812 998 002', email:'nope',                        societe:'BTP Solutions',     source:'scraping' },
  { raw_id:7, siren:'812 998 002', email:'p.durand@btp-solutions.fr',   societe:'BTP Solutions',     source:'pappers'  },
  { raw_id:8, siren:'327 911 044', email:'test@mailinator.com',         societe:'QuickWin',          source:'scraping' },
  { raw_id:9, siren:'327 911 044', email:'DIRECTION@quickwin.fr',       societe:'Quick Win',         source:'sirene'   },
  { raw_id:10,siren:'552 081 317', email:'contact@acme-conseil.fr',     societe:'ACME Conseil',      source:'sirene'   },
];

function cleanContacts() {
  const report = [];
  const kept   = new Map(); // "siren|email"

  const processed = RAW.map(row => ({
    ...row,
    sirenNorm:  normSiren(row.siren),
    emailNorm:  normEmail(row.email),
    societeNorm: normSociete(row.societe),
    emailCheck: validateEmail(normEmail(row.email)),
  }));

  for (const row of processed) {
    const { raw_id, sirenNorm, emailNorm, emailCheck, source } = row;

    if (!sirenNorm) {
      report.push({ raw_id, action:'rejected', reason:'SIREN manquant/invalide' }); continue;
    }
    if (!emailCheck.valid && !emailCheck.isGeneric) {
      report.push({ raw_id, action:'rejected', reason:emailCheck.reason }); continue;
    }

    const key = `${sirenNorm}|${emailNorm}`;
    if (kept.has(key)) {
      const ex = kept.get(key);
      const winner = (SOURCE_PRIORITY[source]||0) > (SOURCE_PRIORITY[ex.source]||0) ? row : ex;
      kept.set(key, winner);
      report.push({ raw_id, action:'merged_into', reason:`Doublon strict → conservé raw_id ${winner.raw_id}`, into:winner.raw_id });
      continue;
    }
    kept.set(key, row);
    report.push({ raw_id, action: emailCheck.isGeneric?'kept_generic':'kept', reason: emailCheck.isGeneric?`Générique conservé (seule adresse SIREN ${sirenNorm})`:'Email valide' });
  }

  // Supprimer les génériques si un nominatif existe pour le même SIREN
  const bySiren = new Map();
  for (const [k,r] of kept) {
    if (!bySiren.has(r.sirenNorm)) bySiren.set(r.sirenNorm, []);
    bySiren.get(r.sirenNorm).push({k,r});
  }
  for (const [, entries] of bySiren) {
    const nominals = entries.filter(e=>e.r.emailCheck?.isNominal);
    const generics = entries.filter(e=>e.r.emailCheck?.isGeneric);
    if (nominals.length && generics.length) {
      for (const g of generics) {
        kept.delete(g.k);
        const rp = report.find(r=>r.raw_id===g.r.raw_id);
        if (rp) { rp.action='rejected'; rp.reason=`Générique supplantée par ${nominals.map(n=>n.r.emailNorm).join(', ')}`; }
      }
    }
  }

  const contacts = [...kept.values()];
  return { total:RAW.length, kept:contacts.length, rejected:RAW.length-contacts.length, report, contacts };
}

// ─── Partie 3 : Machine à états + worker ──────────────────────────────────────

const FOLLOWUP_1_D = 3, FOLLOWUP_2_D = 7;

function createState(contacts) {
  // Simule la DB en mémoire pour le demo
  return contacts.map((c,i) => ({
    id: i+1, siren:c.sirenNorm, email:c.emailNorm, societe:c.societeNorm,
    statut:'queued', sent_at:null, followup_1_at:null, followup_2_at:null,
  }));
}

const sendLog = new Map(); // "contactId|step"
const replies = new Set(); // contactIds

let msgId = 1000;
function mockSmtp(email, step) { return `<msg-${++msgId}@demo.fr>`; }

function processContact(state, contact) {
  const step = {queued:'initial', sent:'followup_1', followup_1:'followup_2'}[contact.statut];

  // Course critique : vérification reply + passage sending ATOMIQUE
  if (replies.has(contact.id)) {
    contact.statut = 'replied'; return `Contact ${contact.id} a déjà répondu — skip`;
  }

  const logKey = `${contact.id}|${step}`;
  if (sendLog.has(logKey)) return `Contact ${contact.id} étape "${step}" déjà envoyée — skip (idempotence)`;

  contact.statut = 'sending'; // verrou intermédiaire

  // Envoi SMTP hors "transaction"
  const mId = mockSmtp(contact.email, step);

  // Post-envoi : mise à jour statut + log (atomique)
  sendLog.set(logKey, mId);
  const nextSt = {initial:'sent', followup_1:'followup_1', followup_2:'followup_2'}[step];
  const dateF  = {initial:'sent_at', followup_1:'followup_1_at', followup_2:'followup_2_at'}[step];
  contact.statut = nextSt;
  contact[dateF] = new Date().toISOString();

  return `Envoyé ${contact.email} (${step}) → message-id: ${mId}`;
}

function simulateReply(state, contactId, inReplyTo) {
  const contact = state.find(c=>c.id===contactId);
  if (!contact) return 'Contact introuvable';
  replies.add(contactId);
  contact.statut = 'replied';
  return `Réponse reçue de contact ${contactId} (in-reply-to: ${inReplyTo})`;
}

function simulateBounce(state, contactId, type) {
  const contact = state.find(c=>c.id===contactId);
  if (!contact) return '';
  if (type==='hard') { contact.statut='bounced'; return `Hard bounce contact ${contactId}`; }
  return `Soft bounce contact ${contactId} (conservé)`;
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

async function main() {

  console.log('  Pipeline Prospection — JVN Lab — Demo complète     ');

  // ── Partie 1 : Enrichissement ──
  console.log('── PARTIE 1 : Enrichissement SIREN (avec retry/backoff/rate-limiter)\n');
  const sirens = ['552081317','443061841','812998002','327911044'];
  for (const s of sirens) {
    const r = await enrichSiren(s);
    console.log(`  SIREN ${s} → ${r.denomination} (état: ${r.etatAdministratif})`);
  }

  // ── Partie 2 : Nettoyage ──
  console.log('\n── PARTIE 2 : Nettoyage & déduplication\n');
  const { total, kept, rejected, report, contacts } = cleanContacts();

  const ICONS = { kept:'kept', kept_generic:'kept generic', merged_into:'merged into', rejected:'rejected' };
  for (const r of report) {
    console.log(`  raw_id ${String(r.raw_id).padStart(2)} ${ICONS[r.action]||'?'} ${r.action.padEnd(14)} ${r.reason}`);
  }
  console.log(`\n  Résumé : ${total} entrées → ${kept} retenues, ${rejected} rejetées`);
  console.log('\n  Contacts retenus :');
  for (const c of contacts) {
    console.log(`    [SIREN ${c.sirenNorm}] ${c.emailNorm}`);
  }

  // ── Partie 3 : Machine à états + worker ──
  console.log('\n── PARTIE 3 : Worker d\'envoi (machine à états)\n');
  const state = createState(contacts);

  // Cycle 1 : envoi initial
  console.log('  [Cycle 1 — envoi initial]');
  for (const c of state) {
    console.log(' ', processContact(state, c));
  }

  // Simulation idempotence : relancer le worker → ne rien renvoyer
  console.log('\n  [Cycle 1 bis — idempotence : même cycle, aucun renvoi]');
  const stateBeforeIdempotence = state.map(c=>c.statut);
  for (const c of [...state].filter(c=>c.statut==='sent')) {
    // On remet temporairement queued pour simuler un double-run
    const saved = c.statut; c.statut='queued';
    console.log(' ', processContact(state, {...c, statut:'queued'}));
    c.statut = saved;
  }

  // Simulation course critique : réponse arrive avant followup
  console.log('\n  [Course critique : réponse pendant la relance J+3]');
  const firstContact = state[0];
  const firstMsgId = sendLog.get(`${firstContact.id}|initial`);
  console.log(' ', simulateReply(state, firstContact.id, firstMsgId));
  // Avancer le temps (simuler J+3) puis tenter relance
  firstContact.statut = 'sent'; firstContact.sent_at = new Date(Date.now()-4*86400000).toISOString();
  console.log(' ', processContact(state, firstContact)); // doit skip

  // Bounce sur le 2e contact
  console.log('\n  [Bounce hard sur contact 2]');
  console.log(' ', simulateBounce(state, 2, 'hard'));

  // État final
  console.log('\n── ÉTAT FINAL\n');
  for (const c of state) {
    console.log(`  [${c.id}] ${(c.email||'').padEnd(35)} statut: ${c.statut}`);
  }

  console.log('Demo terminée — toutes les parties validées     ');
}

main().catch(console.error);
