'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { q } = require('./db');

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = 'ts_session';
const SESSION_DAYS = 60;
const SCRYPT = { N: 16384, r: 8, p: 1 };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, saltB64, hashB64] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, SCRYPT);
  return crypto.timingSafeEqual(expected, actual);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q.run(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, now() + make_interval(days => ?))`,
    sha256(token),
    userId,
    SESSION_DAYS
  );
  await q.run('DELETE FROM sessions WHERE expires_at < now()');
  return { token, maxAge: SESSION_DAYS * 86400 };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        /* ignore malformed cookie */
      }
    }
  }
  return out;
}

async function userFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const row = await q.get(
    `SELECT u.id, u.name, u.email, (u.recovery_hash IS NOT NULL) AS has_recovery
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > now()`,
    sha256(token)
  );
  return row ? { id: row.id, name: row.name, email: row.email, has_recovery: !!row.has_recovery, token } : null;
}

async function destroySession(token) {
  if (token) await q.run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}

function sessionCookie(req, token, maxAge) {
  const secure =
    req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted || process.env.VERCEL || process.env.COOKIE_SECURE === '1';
  return [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, secure ? 'Secure' : '']
    .filter(Boolean)
    .join('; ');
}

// ---------- attempt limits ----------
// Stored in Postgres so they work across serverless instances. Callers record only *failed*
// attempts, and checking never records anything, so retrying while blocked does not extend the wait.

/** Short hash so emails and IPs are not stored in plain text in rate_hits. */
const limitKey = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32);

/** Returns 0 when allowed, otherwise the seconds until the oldest attempt in the window expires. */
async function checkLimit(key, limit, windowMinutes) {
  const r = await q.get(
    `SELECT count(*)::int AS c,
            extract(epoch FROM (min(at) + make_interval(mins => ?) - now()))::int AS wait
       FROM rate_hits WHERE key = ? AND at > now() - make_interval(mins => ?)`,
    windowMinutes,
    key,
    windowMinutes
  );
  return r.c >= limit ? Math.max(1, r.wait || 1) : 0;
}

async function recordAttempt(key) {
  await q.run('INSERT INTO rate_hits (key) VALUES (?)', key);
  if (Math.random() < 0.02) await q.run(`DELETE FROM rate_hits WHERE at < now() - interval '1 day'`);
}

async function clearAttempts(key) {
  await q.run('DELETE FROM rate_hits WHERE key = ?', key);
}

const waitText = (seconds) => {
  const m = Math.ceil(seconds / 60);
  return m <= 1 ? 'a minute' : `${m} minutes`;
};

// ---------- password recovery ----------
// Recovery keys: 16 characters (about 79 bits) without look-alikes, shown as ABCD-EFGH-JKMN-PQRS.
// High entropy, so a plain SHA-256 is enough to store them and guessing is not practical.
const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRecoveryKey() {
  let k = '';
  for (let i = 0; i < 16; i++) k += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
  return k.match(/.{4}/g).join('-');
}
const normaliseKey = (k) => String(k ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const recoveryHash = (k) => sha256('recovery:' + normaliseKey(k));
function sameHash(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = {
  sha256,
  newRecoveryKey,
  normaliseKey,
  recoveryHash,
  sameHash,
  hashPassword,
  verifyPassword,
  createSession,
  userFromRequest,
  destroySession,
  sessionCookie,
  limitKey,
  checkLimit,
  recordAttempt,
  clearAttempts,
  waitText,
};
