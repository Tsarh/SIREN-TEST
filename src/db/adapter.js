// src/db/adapter.js
// En production : better-sqlite3 (synchrone, performant)
// Dans ce sandbox : sql.js (pure JS, même API synchrone)

let _db = null;
let _SQL = null;

function getDb() {
  if (_db) return _db;
  throw new Error('DB non initialisée — appeler initDb() d\'abord');
}

async function initDb() {
  if (_db) return _db;

  const initSqlJs = require('sql.js');
  _SQL = await initSqlJs();
  _db = new _SQL.Database();

  // Polyfill pour ressembler à better-sqlite3
  _db.pragma = () => {};


  const originalPrepare = _db.prepare.bind(_db);
  _db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    return {
      run(...args) {
        const params = flattenArgs(args);
        stmt.run(params);
        stmt.reset();
        return { changes: _db.getRowsModified() };
      },
      get(...args) {
        const params = flattenArgs(args);
        stmt.bind(params);
        if (stmt.step()) {
          const row = stmt.getAsObject();
          stmt.reset();
          return row;
        }
        stmt.reset();
        return undefined;
      },
      all(...args) {
        const params = flattenArgs(args);
        const results = [];
        stmt.bind(params);
        while (stmt.step()) results.push(stmt.getAsObject());
        stmt.reset();
        return results;
      },
    };
  };


  const originalExec = _db.exec.bind(_db);
  _db.exec = (sql) => { originalExec(sql); };


  _db.transaction = (fn) => {
    return (...args) => {
      originalExec('BEGIN');
      try {
        const result = fn(...args);
        originalExec('COMMIT');
        return result;
      } catch (e) {
        originalExec('ROLLBACK');
        throw e;
      }
    };
  };

  return _db;
}

function flattenArgs(args) {
  if (args.length === 1 && typeof args[0] === 'object' && !Array.isArray(args[0]) && args[0] !== null) {
    return Object.values(args[0]);
  }
  return args.flat();
}

module.exports = { initDb, getDb };
