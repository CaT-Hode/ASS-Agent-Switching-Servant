const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { isDeepStrictEqual: equal } = require('node:util');
const { aggregateUsage } = require('./usage-readers.cjs');

// An older running desktop keeps flushing its in-memory pre-reconciliation
// snapshot. Import that ledger once and give the new writer its own file.
const ledgerFile = directory => path.join(directory, 'usage-daily-v2.sqlite');

function read(directory, readDatabase) {
  const file = fs.existsSync(ledgerFile(directory)) ? ledgerFile(directory) : path.join(directory, 'usage-daily.sqlite');
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return readDatabase(db);
  } finally {
    db.close();
  }
}

function loadUsageLedger(directory, { timeZone, from, to }) {
  return read(directory, db => ({
    days: new Map(db.prepare('SELECT day, records FROM usage_days WHERE zone = ? AND day BETWEEN ? AND ?')
      .all(timeZone, from, to).map(({ day, records }) => [day, JSON.parse(records)])),
    superseded: new Set(db.prepare('SELECT key FROM codex_superseded').all().map(row => row.key)),
  }));
}

function readUsageDays(directory, { timeZone, from, to }, excluded) {
  return read(directory, db => db.prepare('SELECT day, totals FROM usage_days WHERE zone = ? AND day BETWEEN ? AND ? ORDER BY day')
    .all(timeZone, from, to).flatMap(({ day, totals }) => {
      const rollups = JSON.parse(totals);
      if (!rollups.some(row => row.client === 'antigravity' && row.sessions.some(id => excluded.has(id)))) return rollups;
      const { records } = db.prepare('SELECT records FROM usage_days WHERE zone = ? AND day = ?').get(timeZone, day);
      return aggregateUsage(JSON.parse(records).filter(row => row.client !== 'antigravity' || !excluded.has(row.session)), true);
    }));
}

function retainObservations(ledger, cache) {
  const byClient = new Map(), superseded = new Set(ledger?.superseded);
  const add = row => {
    if (!byClient.has(row.client)) byClient.set(row.client, []);
    byClient.get(row.client).push(row);
  };
  if (ledger) {
    for (const rows of ledger.days.values()) for (const row of rows) add(row);
  } else {
    // Import last observed metadata once, including logs moved before the upgrade.
    for (const entry of Object.values(cache || {})) {
      const updatedAt = Number(entry.signature?.split(':').at(3)) || 0;
      for (const row of entry.rows || []) add({ ...row, fileUpdatedAt: updatedAt });
      for (const key of entry.superseded || []) superseded.add(key);
    }
  }
  return { byClient, superseded };
}

function saveUsageLedger(directory, { timeZone, from, to }, records, superseded, previous) {
  // Keep the normalized usage identities with each date. A restored log can
  // replace the matching observations while leaving other records on that day.
  if (!fs.existsSync(ledgerFile(directory))) previous = undefined;
  const days = new Map();
  for (const row of records.values()) {
    if (!days.has(row.day)) days.set(row.day, []);
    days.get(row.day).push(row);
  }
  const changed = [...days].filter(([day, rows]) => {
    rows.sort((a, b) => a.key.localeCompare(b.key));
    return !equal(rows, previous?.days.get(day));
  });
  const removed = [...(previous?.days.keys() || [])].filter(day => from <= day && day <= to && !days.has(day));
  const newKeys = [...superseded].filter(key => !previous?.superseded.has(key));
  if (!changed.length && !removed.length && !newKeys.length) return previous;
  fs.mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(ledgerFile(directory));
  try {
    db.exec(`
      PRAGMA busy_timeout = 3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS usage_days (
        zone TEXT NOT NULL, day TEXT NOT NULL, totals TEXT NOT NULL, records TEXT NOT NULL,
        PRIMARY KEY (zone, day)
      );
      CREATE TABLE IF NOT EXISTS codex_superseded (key TEXT PRIMARY KEY);
    `);
    try {
      const write = db.prepare(`INSERT INTO usage_days (zone, day, totals, records) VALUES (?, ?, ?, ?)
        ON CONFLICT (zone, day) DO UPDATE SET totals = excluded.totals, records = excluded.records`);
      const remove = db.prepare('DELETE FROM usage_days WHERE zone = ? AND day = ?');
      const remember = db.prepare('INSERT OR IGNORE INTO codex_superseded (key) VALUES (?)');
      for (const [day, rows] of changed) write.run(timeZone, day, JSON.stringify(aggregateUsage(rows, true)), JSON.stringify(rows));
      for (const day of removed) remove.run(timeZone, day);
      for (const key of newKeys) remember.run(key);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
  return { days, superseded };
}

module.exports = { loadUsageLedger, readUsageDays, retainObservations, saveUsageLedger };
