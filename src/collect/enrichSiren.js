// src/collect/enrichSiren.js
// PARTIE 1 — Collecte & enrichissement via API Sirene (INSEE)

require('dotenv').config();

const SIRENE_API_URL  = process.env.SIRENE_API_URL  || 'https://api.insee.fr/entreprises/sirene/V3';
const SIRENE_API_KEY  = process.env.SIRENE_API_KEY  || 'mock_key';
const RATE_LIMIT_RPS  = Number(process.env.SIRENE_RATE_LIMIT_RPS) || 7; // 7 req/s quota INSEE
const MAX_RETRIES     = Number(process.env.MAX_RETRIES) || 5;


// Rate limiter global — garantit ≤ RATE_LIMIT_RPS en parallèle

class TokenBucket {
  constructor(ratePerSecond) {
    this.tokens    = ratePerSecond;
    this.max       = ratePerSecond;
    this.interval  = 1000 / ratePerSecond; 
    this.lastFill  = Date.now();
    this.queue     = [];
    setInterval(() => this._fill(), this.interval).unref();
  }

  _fill() {
    this.lastFill = Date.now();
    if (this.tokens < this.max) {
      this.tokens++;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  /** Attend un jeton disponible avant de continuer */
  acquire() {
    return new Promise((resolve) => {
      if (this.tokens > 0) {
        this.tokens--;
        resolve();
      } else {
        this.queue.push(resolve);
      }
    });
  }
}

const rateLimiter = new TokenBucket(RATE_LIMIT_RPS);


// Classification des erreurs HTTP

function isTransientError(status) {

  return status === 429 || (status >= 500 && status < 600);
}

function isDefinitiveError(status) {

  return status === 400 || status === 401 || status === 403 || status === 404;
}


// Backoff exponentiel avec jitter + respect de l'en-tête Retry-After

function computeDelay(attempt, retryAfterHeader) {
  if (retryAfterHeader) {

    const seconds = parseInt(retryAfterHeader, 10);
    if (!isNaN(seconds)) return seconds * 1000;
    const date = new Date(retryAfterHeader);
    if (!isNaN(date)) return Math.max(0, date - Date.now());
  }

  const base = Math.min(1000 * Math.pow(2, attempt), 60_000);
  const jitter = Math.random() * 1000;
  return base + jitter;
}


// Fetch avec retry — cœur de la partie 1

async function fetchWithRetry(url, options = {}, attempt = 0) {
  await rateLimiter.acquire(); // ← limite globale de débit

  let response;
  try {

    response = await mockFetch(url, options); 
  } catch (networkErr) {

    if (attempt >= MAX_RETRIES) throw new Error(`[RÉSEAU] Abandon après ${MAX_RETRIES} tentatives : ${networkErr.message}`);
    const delay = computeDelay(attempt);
    console.warn(`Erreur réseau, tentative ${attempt + 1}/${MAX_RETRIES}, attente ${Math.round(delay)}ms`);
    await sleep(delay);
    return fetchWithRetry(url, options, attempt + 1);
  }

  if (response.ok) return response;

  if (isDefinitiveError(response.status)) {

    throw new DefinitiveError(`HTTP ${response.status} — erreur définitive sur ${url}`);
  }

  if (isTransientError(response.status)) {
    if (attempt >= MAX_RETRIES) {
      throw new Error(`[HTTP ${response.status}] Abandon après ${MAX_RETRIES} tentatives sur ${url}`);
    }
    const retryAfter = response.headers?.get?.('retry-after');
    const delay = computeDelay(attempt, retryAfter);
    console.warn(` HTTP ${response.status}, tentative ${attempt + 1}/${MAX_RETRIES}, attente ${Math.round(delay)}ms`);
    await sleep(delay);
    return fetchWithRetry(url, options, attempt + 1);
  }

  throw new Error(`HTTP ${response.status} inattendu sur ${url}`);
}

class DefinitiveError extends Error {
  constructor(msg) { super(msg); this.name = 'DefinitiveError'; }
}


// Pagination — récupère TOUTES les pages d'un SIREN

async function fetchAllPages(siren) {
  const results = [];
  let cursor = null;
  let page = 1;

  do {
    const url = buildUrl(siren, cursor);
    console.log(`  📄 Page ${page} — ${url}`);

    const response = await fetchWithRetry(url, {
      headers: { 'X-INSEE-Api-Key-Integration': SIRENE_API_KEY }
    });

    const data = await response.json();

    // Accumulation des résultats de cette page
    if (data.etablissements) results.push(...data.etablissements);
    if (data.unitesLegales)  results.push(...data.unitesLegales);

    // Récupération du curseur de pagination (header Link ou body)
    cursor = data.header?.curseurSuivant ?? null;
    page++;

    // Sécurité : ne pas boucler indéfiniment
    if (page > 100) { console.warn('Limite de pagination atteinte (100 pages)'); break; }

  } while (cursor);

  return results;
}

function buildUrl(siren, cursor) {
  const base = `${SIRENE_API_URL}/siret?q=siren:${siren}&nombre=20`;
  return cursor ? `${base}&curseur=${encodeURIComponent(cursor)}` : base;
}


// Point d'entrée principal — enrichit un SIREN, retourne les infos clés

async function enrichSiren(siren) {
  console.log(`🔍 Enrichissement SIREN ${siren}`);
  try {
    const records = await fetchAllPages(siren);
    if (!records.length) return { siren, denomination: null, etatAdministratif: null, error: 'Introuvable' };

    // On prend l'unité légale (premier enregistrement)
    const ul = records[0];
    return {
      siren,
      denomination:       ul.denominationUniteLegale || ul.nomUniteLegale || null,
      etatAdministratif:  ul.etatAdministratifUniteLegale || null,
      etablissementsCount: records.length,
    };
  } catch (err) {
    if (err.name === 'DefinitiveError') {
      return { siren, denomination: null, etatAdministratif: null, error: err.message };
    }
    throw err; 
  }
}


// Mock HTTP — simule l'API avec pagination, 429 et 5xx

let mockCallCount = 0;
async function mockFetch(url, _opts) {
  await sleep(50); 
  mockCallCount++;


  if (mockCallCount === 3) {
    return { ok: false, status: 429, headers: { get: (h) => h === 'retry-after' ? '1' : null }, json: async () => ({}) };
  }

  if (mockCallCount === 6) {
    return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) };
  }


  const hasCursor = url.includes('curseur=');
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      header: { curseurSuivant: hasCursor ? null : 'PAGE2_CURSOR_ABC' },
      unitesLegales: [{
        denominationUniteLegale: 'ACME CONSEIL SAS',
        etatAdministratifUniteLegale: 'A',
        siren: url.match(/siren:(\d+)/)?.[1] || '000000000',
      }],
    }),
  };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }


// CLI demo

if (require.main === module) {
  (async () => {
    const sirens = ['552081317', '443061841', '812998002', '327911044'];
    for (const s of sirens) {
      const result = await enrichSiren(s);
      console.log('Résultat :', JSON.stringify(result, null, 2));
    }
  })().catch(console.error);
}

module.exports = { enrichSiren, fetchWithRetry, TokenBucket };
