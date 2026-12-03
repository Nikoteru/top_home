const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Store } = require('express-session');
const defaultDatabase = require('./database');

const schemaFile = path.join(__dirname, 'session-schema.sql');

function createSessionStore({ database = defaultDatabase, directory = __dirname, ttlMs = 1800000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || typeof now !== 'function') throw new Error('Invalid session store configuration.');
  const file = path.join(directory, 'admin-sessions.json');
  let ready;
  let lastCleanup = -Infinity;
  let cleanup;

  function currentTime() {
    const time = now();
    if (!Number.isFinite(time)) throw new Error('Invalid session store clock.');
    return time;
  }

  function expiresAt(data) {
    const maximum = currentTime() + ttlMs;
    const value = data?.cookie?.expires;
    const cookieExpiry = value instanceof Date ? value.getTime()
      : typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(cookieExpiry) ? Math.min(cookieExpiry, maximum) : maximum;
  }

  function sidKey(sid) {
    if (typeof sid !== 'string' || !sid) throw new Error('Invalid session identifier.');
    return createHash('sha256').update(sid).digest('hex');
  }

  function readFile() {
    try {
      const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid session storage.');
      return entries;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  }

  function writeFile(entries) {
    const time = currentTime();
    for (const [key, entry] of Object.entries(entries)) {
      if (!Number.isFinite(entry?.expiresAt) || entry.expiresAt <= time) delete entries[key];
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  function cleanExpiredPostgres(force = false) {
    const time = currentTime();
    if (cleanup) return cleanup;
    if (!force && time - lastCleanup < 300000) return Promise.resolve();
    cleanup = database.query('DELETE FROM admin_sessions WHERE expires_at <= $1', [new Date(time)])
      .then(() => { lastCleanup = time; })
      .finally(() => { cleanup = undefined; });
    return cleanup;
  }

  function callbackResult(work, callback = () => {}) {
    Promise.resolve().then(work).then((value) => callback(null, value), (error) => callback(error));
  }

  class PersistentSessionStore extends Store {
    ensureReady() {
      if (!ready) {
        ready = Promise.resolve().then(async () => {
          if (database.enabled) {
            await database.query(fs.readFileSync(schemaFile, 'utf8'));
            await cleanExpiredPostgres(true);
          }
          else {
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            if (!fs.existsSync(file)) writeFile({});
            else {
              const entries = readFile();
              const time = currentTime();
              if (Object.values(entries).some((entry) => !Number.isFinite(entry?.expiresAt) || entry.expiresAt <= time)) writeFile(entries);
            }
          }
        }).catch((error) => { ready = undefined; throw error; });
      }
      return ready;
    }

    get(sid, callback) {
      callbackResult(async () => {
        const key = sidKey(sid);
        const time = currentTime();
        if (database.enabled) {
          const result = await database.query('SELECT data, expires_at FROM admin_sessions WHERE sid = $1', [key]);
          const entry = result.rows[0];
          if (!entry) return null;
          const expiry = new Date(entry.expires_at).getTime();
          if (!Number.isFinite(expiry) || expiry <= time) {
            // A concurrent refresh must not be deleted using an older expired read.
            await database.query('DELETE FROM admin_sessions WHERE sid = $1 AND expires_at <= $2', [key, new Date(time)]);
            return null;
          }
          return entry.data;
        }
        const entries = readFile();
        const entry = entries[key];
        if (!entry) return null;
        if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= time) {
          delete entries[key];
          writeFile(entries);
          return null;
        }
        return entry.data;
      }, callback);
    }

    set(sid, data, callback) {
      callbackResult(async () => {
        const key = sidKey(sid);
        const expiry = expiresAt(data);
        const snapshot = JSON.parse(JSON.stringify(data));
        if (database.enabled) {
          await cleanExpiredPostgres();
          await database.query(`INSERT INTO admin_sessions (sid, data, expires_at) VALUES ($1, $2, $3)
            ON CONFLICT (sid) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`, [key, snapshot, new Date(expiry)]);
        } else {
          const entries = readFile();
          entries[key] = { data: snapshot, expiresAt: expiry };
          writeFile(entries);
        }
      }, callback);
    }

    destroy(sid, callback) {
      callbackResult(async () => {
        const key = sidKey(sid);
        if (database.enabled) await database.query('DELETE FROM admin_sessions WHERE sid = $1', [key]);
        else {
          const entries = readFile();
          if (Object.hasOwn(entries, key)) {
            delete entries[key];
            writeFile(entries);
          }
        }
      }, callback);
    }

    touch(sid, data, callback) {
      callbackResult(async () => {
        const key = sidKey(sid);
        const time = currentTime();
        const expiry = expiresAt(data);
        if (database.enabled) {
          // UPDATE only: a late touch cannot recreate a logged-out or expired session.
          await database.query('UPDATE admin_sessions SET expires_at = $2 WHERE sid = $1 AND expires_at > $3',
            [key, new Date(expiry), new Date(time)]);
        } else {
          const entries = readFile();
          const entry = entries[key];
          if (!entry || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= time) return;
          entry.expiresAt = expiry;
          writeFile(entries);
        }
      }, callback);
    }

    close() {
      // No timers or private connection pool; the application owns database.close().
    }
  }

  return new PersistentSessionStore();
}

module.exports = { createSessionStore };
