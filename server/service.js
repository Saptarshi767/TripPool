'use strict';
const crypto = require('node:crypto');
const { q, tx, lockGroup } = require('./db');
const L = require('./ledger');
const auth = require('./auth');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'THB', 'MYR', 'AUD', 'CAD', 'CHF', 'SEK', 'LKR', 'NPR'];
const CATEGORIES = ['general', 'stay', 'transport', 'food', 'drinks', 'activities', 'shopping', 'fuel', 'tickets', 'other'];
const MAX_AMOUNT = 2_000_000_000; // minor units per entry (fits a Postgres INTEGER): 2 crore rupees

function money(minor, currency) {
  try {
    const whole = minor % 100 === 0;
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 }).format(
      minor / 100
    );
  } catch {
    return `${currency} ${(minor / 100).toFixed(2)}`;
  }
}

// ---------- validation helpers ----------
function text(value, field, { min = 1, max = 120 } = {}) {
  const s = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (s.length < min) throw bad(`${field} is required`);
  if (s.length > max) throw bad(`${field} must be ${max} characters or fewer`);
  return s;
}
function optText(value, max = 500) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > max) throw bad(`Text must be ${max} characters or fewer`);
  return s;
}
function isoDate(value) {
  const s = typeof value === 'string' && value ? value : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw bad('Date must be YYYY-MM-DD');
  return s;
}
function positiveAmount(value, field = 'Amount') {
  const v = L.toMinor(value);
  if (v <= 0) throw bad(`${field} must be more than zero`);
  if (v > MAX_AMOUNT) throw bad(`${field} is too large`);
  return v;
}
const intId = (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) throw bad('Invalid id');
  return n;
};

// ---------- membership ----------
async function requireMember(user, groupId) {
  const m = await q.get('SELECT * FROM members WHERE group_id = ? AND user_id = ? AND active = 1', groupId, user.id);
  if (!m) throw new HttpError(404, 'Group not found');
  return m;
}
function requireAdmin(member) {
  if (member.role !== 'admin') throw new HttpError(403, 'Only a group admin can do that');
}

// ---------- activity + notifications ----------
async function record(groupId, actorUserId, type, message, { notifyActor = false } = {}) {
  await q.run('INSERT INTO activity (group_id, actor_user_id, type, message) VALUES (?, ?, ?, ?)', groupId, actorUserId, type, message);
  await q.run(
    `INSERT INTO notifications (user_id, group_id, type, message)
     SELECT user_id, group_id, ?::text, ?::text FROM members
      WHERE group_id = ? AND active = 1 AND user_id IS NOT NULL AND (?::boolean OR user_id <> ?)`,
    type,
    message,
    groupId,
    notifyActor,
    actorUserId
  );
}

// ---------- state ----------
async function loadState(groupId) {
  const [group, members, pool, poolMembers, entries, expenses, payers, splits, settlements] = await Promise.all([
    q.get('SELECT * FROM groups WHERE id = ?', groupId),
    q.all('SELECT id, user_id, name, role, active, created_at FROM members WHERE group_id = ? ORDER BY id', groupId),
    q.get('SELECT * FROM pools WHERE group_id = ?', groupId),
    q.all('SELECT member_id, target FROM pool_members WHERE group_id = ? ORDER BY member_id', groupId),
    q.all(
      `SELECT e.id, e.member_id, e.kind, e.amount, e.note, e.date, e.created_at, u.name AS created_by_name
         FROM pool_entries e JOIN users u ON u.id = e.created_by WHERE e.group_id = ? ORDER BY e.date, e.id`,
      groupId
    ),
    q.all(
      `SELECT x.*, u.name AS created_by_name, u2.name AS updated_by_name
         FROM expenses x JOIN users u ON u.id = x.created_by LEFT JOIN users u2 ON u2.id = x.updated_by
        WHERE x.group_id = ? ORDER BY x.date DESC, x.id DESC`,
      groupId
    ),
    q.all('SELECT p.* FROM expense_payers p JOIN expenses x ON x.id = p.expense_id WHERE x.group_id = ?', groupId),
    q.all('SELECT s.* FROM expense_splits s JOIN expenses x ON x.id = s.expense_id WHERE x.group_id = ?', groupId),
    q.all(
      `SELECT s.id, s.from_member, s.to_member, s.amount, s.date, s.note, s.created_at, u.name AS created_by_name
         FROM settlements s JOIN users u ON u.id = s.created_by WHERE s.group_id = ? ORDER BY s.date DESC, s.id DESC`,
      groupId
    ),
  ]);
  if (!group) throw new HttpError(404, 'Group not found');

  const byExpense = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r.expense_id)) m.set(r.expense_id, []);
      m.get(r.expense_id).push({ member_id: r.member_id, amount: r.amount, input: r.input ?? null });
    }
    return m;
  };
  const pm = byExpense(payers);
  const sm = byExpense(splits);
  for (const x of expenses) {
    x.payers = (pm.get(x.id) || []).map(({ member_id, amount }) => ({ member_id, amount }));
    x.splits = (sm.get(x.id) || []).sort((a, b) => a.member_id - b.member_id);
  }

  const ledger = L.computeBalances({
    memberIds: members.map((m) => m.id),
    holderId: pool ? pool.holder_member_id : null,
    poolOpen: !!pool && pool.status === 'open',
    poolEntries: entries,
    expenses,
    settlements,
  });

  return { group, members, pool: pool || null, poolMembers: pool ? poolMembers : [], entries, expenses, settlements, ledger };
}

function memberName(state, id) {
  return state.members.find((m) => m.id === id)?.name ?? 'Someone';
}

/** Shape sent to the browser. */
function publicState(state, me) {
  const { group, members, pool, poolMembers, entries, expenses, settlements, ledger } = state;
  const perPool = new Map(poolMembers.map((p) => [p.member_id, { contributed: 0, refunded: 0 }]));
  for (const e of entries) {
    if (!perPool.has(e.member_id)) perPool.set(e.member_id, { contributed: 0, refunded: 0 });
    perPool.get(e.member_id)[e.kind === 'contribution' ? 'contributed' : 'refunded'] += e.amount;
  }
  return {
    group: {
      id: group.id,
      name: group.name,
      description: group.description,
      currency: group.currency,
      invite_code: group.invite_code,
      created_at: group.created_at,
    },
    me: { member_id: me.id, role: me.role, user_id: me.user_id },
    members: members.map((m) => ({
      id: m.id,
      name: m.name,
      role: m.role,
      active: !!m.active,
      joined: m.user_id != null,
      is_me: m.id === me.id,
      net: ledger.net.get(m.id) || 0,
      breakdown: ledger.per.get(m.id),
    })),
    pool: pool && {
      holder_member_id: pool.holder_member_id,
      status: pool.status,
      low_threshold_pct: pool.low_threshold_pct,
      ...ledger.pool,
      target_total: poolMembers.reduce((a, p) => a + p.target, 0),
      members: poolMembers.map((p) => ({ member_id: p.member_id, target: p.target, ...perPool.get(p.member_id) })),
      entries: entries.slice().reverse(),
    },
    expenses,
    settlements,
    totals: ledger.totals,
    suggestions: L.simplify(ledger.net),
    categories: CATEGORIES,
  };
}

async function checkPoolAlerts(groupId, actorUserId) {
  const pool = await q.get('SELECT * FROM pools WHERE group_id = ?', groupId);
  if (!pool) return;
  const state = await loadState(groupId);
  const { contributed, refunded, balance } = state.ledger.pool;
  const collected = contributed - refunded;
  const cur = state.group.currency;
  if (collected <= 0) return;
  const holder = memberName(state, pool.holder_member_id);
  const isLow = balance * 100 <= collected * pool.low_threshold_pct;

  if (balance === 0 && !pool.exhausted_notified && pool.status === 'open') {
    await record(
      groupId,
      actorUserId,
      'pool_exhausted',
      `The pool is used up. All ${money(collected, cur)} has been spent. From now on, expenses are paid personally and split as usual.`,
      { notifyActor: true }
    );
    await q.run('UPDATE pools SET exhausted_notified = 1, low_notified = 1 WHERE group_id = ?', groupId);
  } else if (balance > 0 && isLow && !pool.low_notified) {
    await record(
      groupId,
      actorUserId,
      'pool_low',
      `Pool is running low: ${money(balance, cur)} left of ${money(collected, cur)}. ${holder} is holding it.`,
      { notifyActor: true }
    );
    await q.run('UPDATE pools SET low_notified = 1 WHERE group_id = ?', groupId);
  }
  if (!isLow && pool.low_notified) await q.run('UPDATE pools SET low_notified = 0 WHERE group_id = ?', groupId);
  if (balance > 0 && pool.exhausted_notified) await q.run('UPDATE pools SET exhausted_notified = 0 WHERE group_id = ?', groupId);
}

// ---------- users ----------
async function register(body) {
  const name = text(body.name, 'Name', { max: 60 });
  const email = text(body.email, 'Email', { max: 160 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Enter a valid email address');
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 8) throw bad('Password must be at least 8 characters');
  if (password.length > 200) throw bad('Password is too long');
  const hash = await auth.hashPassword(password);
  const recoveryKey = auth.newRecoveryKey();
  const row = await q.get(
    'INSERT INTO users (name, email, pass_hash, recovery_hash) VALUES (?, ?, ?, ?) ON CONFLICT (email) DO NOTHING RETURNING id',
    name,
    email,
    hash,
    auth.recoveryHash(recoveryKey)
  );
  if (!row) throw new HttpError(409, 'An account with this email already exists. Sign in, or use "Forgot password".');
  return { id: row.id, recoveryKey };
}

function newPassword(value) {
  const password = typeof value === 'string' ? value : '';
  if (password.length < 8) throw bad('New password must be at least 8 characters');
  if (password.length > 200) throw bad('Password is too long');
  return password;
}

/** Sets a new password and signs the user out everywhere else. */
async function setPassword(userId, password) {
  const hash = await auth.hashPassword(password);
  await tx(async () => {
    await q.run('UPDATE users SET pass_hash = ? WHERE id = ?', hash, userId);
    await q.run('DELETE FROM sessions WHERE user_id = ?', userId);
  });
}

/** Forgot password with the recovery key. Returns a fresh key, because the old one has now been used. */
async function resetWithRecoveryKey(body) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const key = auth.normaliseKey(body.recovery_key);
  const password = newPassword(body.password);
  if (!email || key.length !== 16) throw bad('Enter your email and the 16-character recovery key');
  const u = await q.get('SELECT id, recovery_hash FROM users WHERE email = ?', email);
  if (!u || !u.recovery_hash || !auth.sameHash(u.recovery_hash, auth.recoveryHash(key))) {
    throw bad('That email and recovery key do not match. Check both and try again.');
  }
  await setPassword(u.id, password);
  const fresh = auth.newRecoveryKey();
  await q.run('UPDATE users SET recovery_hash = ? WHERE id = ?', auth.recoveryHash(fresh), u.id);
  return { id: u.id, recoveryKey: fresh };
}

/** Signed in: make a new recovery key (the old one stops working). */
async function createRecoveryKey(user) {
  const key = auth.newRecoveryKey();
  await q.run('UPDATE users SET recovery_hash = ? WHERE id = ?', auth.recoveryHash(key), user.id);
  return key;
}

async function changePassword(user, body) {
  const u = await q.get('SELECT pass_hash FROM users WHERE id = ?', user.id);
  if (!(await auth.verifyPassword(String(body.current_password ?? ''), u.pass_hash))) throw bad('Your current password is not right');
  await setPassword(user.id, newPassword(body.password));
}

// ----- email reset -----
// Either Gmail (GMAIL_USER + GMAIL_APP_PASSWORD, no domain needed) or Resend (RESEND_API_KEY + MAIL_FROM).
const gmailOn = () => !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
const resendOn = () => !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
const emailResetEnabled = () => gmailOn() || resendOn();

let gmailTransport;
async function sendMail({ to, subject, text }) {
  if (gmailOn()) {
    if (!gmailTransport) {
      const nodemailer = require('nodemailer');
      gmailTransport = nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD.replace(/\s+/g, '') },
      });
    }
    await gmailTransport.sendMail({ from: `TripSplit <${process.env.GMAIL_USER}>`, to, subject, text });
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, text }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text().catch(() => '')}`);
}

function appUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return `http://${req.headers.host || 'localhost:3000'}`; // local development only
}

async function sendResetEmail(req, body) {
  if (!emailResetEnabled()) throw bad('Email reset is not set up. Use your recovery key instead.');
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Enter a valid email address');
  const u = await q.get('SELECT id, name FROM users WHERE email = ?', email);
  // Same answer whether or not the account exists, so the form cannot be used to find accounts.
  if (!u) return;
  const token = crypto.randomBytes(32).toString('base64url');
  await q.run(
    "INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, now() + interval '30 minutes')",
    auth.sha256(token),
    u.id
  );
  await q.run("DELETE FROM password_resets WHERE expires_at < now() - interval '1 day'");
  const link = `${appUrl(req)}/#/reset/${token}`;
  try {
    await sendMail({
      to: email,
      subject: 'Reset your TripSplit password',
      text: `Hi ${u.name},\n\nOpen this link to choose a new TripSplit password. It works once and expires in 30 minutes:\n\n${link}\n\nIf you did not ask for this, you can ignore this email.`,
    });
  } catch (err) {
    console.error('Reset email failed:', err.message);
    throw new HttpError(502, 'Could not send the email right now. Try again, or use your recovery key.');
  }
}

async function resetWithToken(body) {
  const token = typeof body.token === 'string' ? body.token : '';
  const password = newPassword(body.password);
  const row = await q.get(
    'SELECT user_id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > now()',
    auth.sha256(token)
  );
  if (!row) throw bad('This reset link has expired or was already used. Ask for a new one.');
  await q.run('UPDATE password_resets SET used_at = now() WHERE user_id = ? AND used_at IS NULL', row.user_id);
  await setPassword(row.user_id, password);
  return row.user_id;
}

async function login(body) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const u = await q.get('SELECT * FROM users WHERE email = ?', email);
  if (!u) throw new HttpError(401, 'No account uses this email. Check it, or create an account.');
  if (!(await auth.verifyPassword(password, u.pass_hash))) throw new HttpError(401, 'That password is not right. Try again, or use "Forgot password".');
  // Accounts made before recovery keys existed get one on their next sign-in.
  // The WHERE keeps two simultaneous sign-ins from issuing two different keys.
  let recoveryKey = null;
  if (!u.recovery_hash) {
    const key = auth.newRecoveryKey();
    const set = await q.get('UPDATE users SET recovery_hash = ? WHERE id = ? AND recovery_hash IS NULL RETURNING id', auth.recoveryHash(key), u.id);
    if (set) recoveryKey = key;
  }
  return { id: u.id, recoveryKey };
}

async function updateMe(user, body) {
  const name = text(body.name, 'Name', { max: 60 });
  await tx(async () => {
    await q.run('UPDATE users SET name = ? WHERE id = ?', name, user.id);
    await q.run('UPDATE members SET name = ? WHERE user_id = ?', name, user.id);
  });
  return { name };
}

// ---------- groups ----------
// Group codes: 8 characters without look-alikes (no 0/O, 1/I/L), shown as ABCD-EFGH.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
async function newCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 8; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!(await q.get('SELECT 1 AS x FROM groups WHERE invite_code = ?', code))) return code;
  }
}
/** Accepts "abcd-efgh", "ABCD EFGH", or an older long code exactly as issued. */
async function findGroupByCode(code, cols = 'id, name') {
  const rawCode = String(code ?? '').trim().slice(0, 64);
  const exact = await q.get(`SELECT ${cols} FROM groups WHERE invite_code = ?`, rawCode);
  if (exact) return exact;
  const norm = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return norm ? q.get(`SELECT ${cols} FROM groups WHERE invite_code = ?`, norm) : undefined;
}

async function createGroup(user, body) {
  const name = text(body.name, 'Group name', { max: 80 });
  const description = optText(body.description, 300);
  const currency = CURRENCIES.includes(body.currency) ? body.currency : 'INR';
  const code = await newCode();
  return tx(async () => {
    const { id: gid } = await q.get(
      'INSERT INTO groups (name, description, currency, invite_code, created_by) VALUES (?, ?, ?, ?, ?) RETURNING id',
      name,
      description,
      currency,
      code,
      user.id
    );
    await q.run("INSERT INTO members (group_id, user_id, name, role) VALUES (?, ?, ?, 'admin')", gid, user.id, user.name);
    const extra = Array.isArray(body.members) ? body.members : [];
    const seen = new Set([user.name.toLowerCase()]);
    for (const raw of extra.slice(0, 50)) {
      const n = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ').slice(0, 60) : '';
      if (!n || seen.has(n.toLowerCase())) continue;
      seen.add(n.toLowerCase());
      await q.run('INSERT INTO members (group_id, name) VALUES (?, ?)', gid, n);
    }
    await record(gid, user.id, 'group_created', `${user.name} created the group “${name}”.`);
    return gid;
  });
}

async function updateGroup(user, gid, body) {
  const me = await requireMember(user, gid);
  requireAdmin(me);
  const name = text(body.name, 'Group name', { max: 80 });
  const description = optText(body.description, 300);
  await q.run('UPDATE groups SET name = ?, description = ? WHERE id = ?', name, description, gid);
}

async function resetInvite(user, gid) {
  const me = await requireMember(user, gid);
  requireAdmin(me);
  const code = await newCode();
  await q.run('UPDATE groups SET invite_code = ? WHERE id = ?', code, gid);
  return code;
}

async function dashboard(user) {
  const rows = await q.all(
    `SELECT g.id, g.name, g.currency, m.id AS member_id FROM members m JOIN groups g ON g.id = m.group_id
      WHERE m.user_id = ? AND m.active = 1 ORDER BY g.id DESC`,
    user.id
  );
  return Promise.all(
    rows.map(async (r) => {
      const s = await loadState(r.id);
      return {
        id: r.id,
        name: r.name,
        currency: r.currency,
        net: s.ledger.net.get(r.member_id) || 0,
        members: s.members.filter((m) => m.active).length,
        total: s.ledger.totals.all,
        pool: s.pool && {
          balance: s.ledger.pool.balance,
          collected: s.ledger.pool.contributed - s.ledger.pool.refunded,
          status: s.pool.status,
        },
      };
    })
  );
}

async function getGroup(user, gid) {
  const me = await requireMember(user, gid);
  return publicState(await loadState(gid), me);
}

async function addMember(user, gid, body) {
  await requireMember(user, gid);
  const name = text(body.name, 'Name', { max: 60 });
  await tx(async () => {
    await lockGroup(gid);
    const clash = await q.get('SELECT 1 AS x FROM members WHERE group_id = ? AND active = 1 AND lower(name) = lower(?::text)', gid, name);
    if (clash) throw bad(`${name} is already in this group`);
    await q.run('INSERT INTO members (group_id, name) VALUES (?, ?)', gid, name);
    await record(gid, user.id, 'member_added', `${user.name} added ${name} to the group.`);
  });
}

async function removeMember(user, gid, mid) {
  const me = await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const target = await q.get('SELECT * FROM members WHERE id = ? AND group_id = ? AND active = 1', mid, gid);
    if (!target) throw new HttpError(404, 'Member not found');
    if (target.id !== me.id) requireAdmin(me);
    const state = await loadState(gid);
    const net = state.ledger.net.get(mid) || 0;
    if (net !== 0) throw bad(`${target.name} still has an open balance of ${money(Math.abs(net), state.group.currency)}. Settle up first.`);
    if (state.pool && state.pool.holder_member_id === mid) throw bad('Hand the pool over to someone else first.');
    if ((state.ledger.per.get(mid)?.poolLeftShare || 0) > 0) throw bad(`${target.name} still has money in the open pool. Close the pool or give it back first.`);
    if (target.role === 'admin') {
      const admins = state.members.filter((m) => m.active && m.role === 'admin' && m.user_id != null);
      if (admins.length <= 1) {
        const next = state.members.find((m) => m.active && m.id !== mid && m.user_id != null);
        if (!next) throw bad('You are the last person in the group.');
        await q.run("UPDATE members SET role = 'admin' WHERE id = ?", next.id);
      }
    }
    await q.run('UPDATE members SET active = 0 WHERE id = ?', mid);
    const msg = target.id === me.id ? `${target.name} left the group.` : `${user.name} removed ${target.name} from the group.`;
    await record(gid, user.id, 'member_removed', msg);
  });
}

async function setRole(user, gid, mid, body) {
  const me = await requireMember(user, gid);
  requireAdmin(me);
  const role = body.role === 'admin' ? 'admin' : 'member';
  await tx(async () => {
    await lockGroup(gid);
    const target = await q.get('SELECT * FROM members WHERE id = ? AND group_id = ? AND active = 1', mid, gid);
    if (!target || target.user_id == null) throw bad('Only people who have joined can be admins');
    if (role === 'member' && target.role === 'admin') {
      const { c } = await q.get("SELECT count(*)::int AS c FROM members WHERE group_id = ? AND active = 1 AND role = 'admin'", gid);
      if (c <= 1) throw bad('A group needs at least one admin');
    }
    await q.run('UPDATE members SET role = ? WHERE id = ?', role, mid);
  });
}

async function inviteInfo(user, code) {
  const g = await findGroupByCode(code, 'id, name, currency, description, invite_code');
  if (!g) throw new HttpError(404, 'No group has that code. Check it and try again, or ask for a new invite.');
  const [already, open, count] = await Promise.all([
    q.get('SELECT id FROM members WHERE group_id = ? AND user_id = ? AND active = 1', g.id, user.id),
    q.all('SELECT id, name FROM members WHERE group_id = ? AND active = 1 AND user_id IS NULL ORDER BY name', g.id),
    q.get('SELECT count(*)::int AS c FROM members WHERE group_id = ? AND active = 1', g.id),
  ]);
  return { group: g, member_count: count.c, already_member: !!already, unclaimed: open };
}

async function joinInvite(user, code, body) {
  const g = await findGroupByCode(code);
  if (!g) throw new HttpError(404, 'No group has that code. Check it and try again, or ask for a new invite.');
  return tx(async () => {
    await lockGroup(g.id);
    const existing = await q.get('SELECT * FROM members WHERE group_id = ? AND user_id = ?', g.id, user.id);
    if (existing && existing.active) return g.id;
    if (body.claim_member_id) {
      const seat = await q.get(
        'SELECT * FROM members WHERE id = ? AND group_id = ? AND active = 1 AND user_id IS NULL',
        intId(body.claim_member_id),
        g.id
      );
      if (!seat) throw bad('That person has already joined. Pick another name or join as yourself.');
      if (existing) throw bad('You were in this group before. Ask an admin to add you back.');
      await q.run('UPDATE members SET user_id = ?, name = ? WHERE id = ?', user.id, user.name, seat.id);
      await record(g.id, user.id, 'member_joined', `${user.name} joined and took over the place of ${seat.name}.`);
    } else if (existing) {
      await q.run('UPDATE members SET active = 1, name = ? WHERE id = ?', user.name, existing.id);
      await record(g.id, user.id, 'member_joined', `${user.name} rejoined the group.`);
    } else {
      await q.run('INSERT INTO members (group_id, user_id, name) VALUES (?, ?, ?)', g.id, user.id, user.name);
      await record(g.id, user.id, 'member_joined', `${user.name} joined the group.`);
    }
    return g.id;
  });
}

// ---------- pool ----------
function canManagePool(me, pool) {
  return me.role === 'admin' || (pool && pool.holder_member_id === me.id);
}

async function readPoolMembers(gid, body) {
  const list = Array.isArray(body.members) ? body.members : [];
  if (list.length === 0) throw bad('Choose who is putting money into the pool');
  const active = new Set((await q.all('SELECT id FROM members WHERE group_id = ? AND active = 1', gid)).map((r) => r.id));
  const seen = new Set();
  return list.map((p) => {
    const mid = intId(p.member_id);
    if (seen.has(mid)) throw bad('A person appears twice in the pool');
    seen.add(mid);
    if (!active.has(mid)) throw bad('Pool members must be in the group');
    const target = p.target === '' || p.target == null ? 0 : L.toMinor(p.target);
    if (target < 0 || target > MAX_AMOUNT) throw bad('Contribution amount is not valid');
    return { member_id: mid, target };
  });
}

const parseThreshold = (v) => Math.min(90, Math.max(0, Math.round(Number(v)) || 0));

async function createPool(user, gid, body) {
  const me = await requireMember(user, gid);
  requireAdmin(me);
  const holder = intId(body.holder_member_id);
  const members = await readPoolMembers(gid, body);
  if (!members.some((m) => m.member_id === holder)) throw bad('The pool holder must be one of the pool members');
  const threshold = parseThreshold(body.low_threshold_pct ?? 20);
  await tx(async () => {
    await lockGroup(gid);
    if (await q.get('SELECT 1 AS x FROM pools WHERE group_id = ?', gid)) throw bad('This group already has a pool');
    await q.run('INSERT INTO pools (group_id, holder_member_id, low_threshold_pct) VALUES (?, ?, ?)', gid, holder, threshold);
    for (const m of members) await q.run('INSERT INTO pool_members (group_id, member_id, target) VALUES (?, ?, ?)', gid, m.member_id, m.target);
    const state = await loadState(gid);
    const target = members.reduce((a, m) => a + m.target, 0);
    await record(
      gid,
      user.id,
      'pool_created',
      `${user.name} set up a pool of ${money(target, state.group.currency)} with ${members.length} people. ${memberName(state, holder)} is holding the money.`
    );
  });
}

async function updatePool(user, gid, body) {
  const me = await requireMember(user, gid);
  requireAdmin(me);
  const members = body.members ? await readPoolMembers(gid, body) : null;
  await tx(async () => {
    await lockGroup(gid);
    const pool = await q.get('SELECT * FROM pools WHERE group_id = ?', gid);
    if (!pool) throw new HttpError(404, 'No pool yet');
    const before = await loadState(gid);
    const cur = before.group.currency;
    if (members) {
      const ids = new Set(members.map((m) => m.member_id));
      for (const e of before.entries) {
        if (!ids.has(e.member_id)) throw bad(`${memberName(before, e.member_id)} has pool entries and cannot be removed from the pool`);
      }
      await q.run('DELETE FROM pool_members WHERE group_id = ?', gid);
      for (const m of members) await q.run('INSERT INTO pool_members (group_id, member_id, target) VALUES (?, ?, ?)', gid, m.member_id, m.target);
    }
    if (body.low_threshold_pct != null) {
      await q.run('UPDATE pools SET low_threshold_pct = ? WHERE group_id = ?', parseThreshold(body.low_threshold_pct), gid);
    }
    if (body.holder_member_id != null) {
      const holder = intId(body.holder_member_id);
      if (!(await q.get('SELECT 1 AS x FROM pool_members WHERE group_id = ? AND member_id = ?', gid, holder))) {
        throw bad('The new holder must be one of the pool members');
      }
      if (holder !== pool.holder_member_id) {
        await q.run('UPDATE pools SET holder_member_id = ? WHERE group_id = ?', holder, gid);
        await record(
          gid,
          user.id,
          'pool_holder',
          `${memberName(before, holder)} is now holding the pool. ${memberName(before, pool.holder_member_id)} hands over ${money(before.ledger.pool.balance, cur)} in pool cash.`
        );
      }
    }
    const current = await q.get('SELECT holder_member_id FROM pools WHERE group_id = ?', gid);
    if (!(await q.get('SELECT 1 AS x FROM pool_members WHERE group_id = ? AND member_id = ?', gid, current.holder_member_id))) {
      throw bad('The pool holder must stay in the pool. Pick a new holder first.');
    }
  });
}

async function addPoolEntry(user, gid, body) {
  const me = await requireMember(user, gid);
  const kind = body.kind === 'refund' ? 'refund' : 'contribution';
  const mid = intId(body.member_id);
  const amount = positiveAmount(body.amount);
  const note = optText(body.note, 200);
  const date = isoDate(body.date);
  await tx(async () => {
    await lockGroup(gid);
    const pool = await q.get('SELECT * FROM pools WHERE group_id = ?', gid);
    if (!pool) throw bad('Set up a pool first');
    if (!canManagePool(me, pool)) throw new HttpError(403, 'Only the pool holder or an admin can record pool money');
    if (pool.status !== 'open') throw bad('The pool is closed');
    if (!(await q.get('SELECT 1 AS x FROM pool_members WHERE group_id = ? AND member_id = ?', gid, mid))) throw bad('That person is not in the pool');
    const state = await loadState(gid);
    const cur = state.group.currency;
    if (kind === 'refund' && amount > state.ledger.pool.balance) {
      throw bad(`The pool only has ${money(state.ledger.pool.balance, cur)} left`);
    }
    await q.run(
      'INSERT INTO pool_entries (group_id, member_id, kind, amount, note, date, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      gid,
      mid,
      kind,
      amount,
      note,
      date,
      user.id
    );
    const who = memberName(state, mid);
    const holder = memberName(state, pool.holder_member_id);
    const msg =
      kind === 'contribution'
        ? `${who} put ${money(amount, cur)} into the pool (held by ${holder}). Pool now has ${money(state.ledger.pool.balance + amount, cur)}.`
        : `${holder} returned ${money(amount, cur)} of pool money to ${who}.`;
    await record(gid, user.id, kind === 'contribution' ? 'pool_contribution' : 'pool_refund', msg);
    await checkPoolAlerts(gid, user.id);
  });
}

async function deletePoolEntry(user, gid, eid) {
  const me = await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const pool = await q.get('SELECT * FROM pools WHERE group_id = ?', gid);
    if (!pool || !canManagePool(me, pool)) throw new HttpError(403, 'Only the pool holder or an admin can change pool money');
    const entry = await q.get('SELECT * FROM pool_entries WHERE id = ? AND group_id = ?', eid, gid);
    if (!entry) throw new HttpError(404, 'Entry not found');
    const state = await loadState(gid);
    const cur = state.group.currency;
    const after = state.ledger.pool.balance + (entry.kind === 'refund' ? entry.amount : -entry.amount);
    if (after < 0) {
      throw bad(`Removing this would leave the pool at ${money(after, cur)}. Edit or remove pool-paid expenses first.`);
    }
    await q.run('DELETE FROM pool_entries WHERE id = ?', eid);
    await record(
      gid,
      user.id,
      'pool_entry_deleted',
      `${user.name} removed a pool ${entry.kind} of ${money(entry.amount, cur)} for ${memberName(state, entry.member_id)}.`
    );
    await checkPoolAlerts(gid, user.id);
  });
}

/** Close the pool. mode 'refund' returns the leftover to contributors pro rata. */
async function closePool(user, gid, body) {
  const me = await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const pool = await q.get('SELECT * FROM pools WHERE group_id = ?', gid);
    if (!pool) throw new HttpError(404, 'No pool yet');
    if (!canManagePool(me, pool)) throw new HttpError(403, 'Only the pool holder or an admin can close the pool');
    if (pool.status === 'closed') throw bad('The pool is already closed');
    const state = await loadState(gid);
    const cur = state.group.currency;
    const left = state.ledger.pool.balance;
    let msg = `${user.name} closed the pool.`;
    if (body.mode === 'refund' && left > 0) {
      const contrib = new Map();
      for (const e of state.entries) {
        const v = e.kind === 'contribution' ? e.amount : -e.amount;
        contrib.set(e.member_id, (contrib.get(e.member_id) || 0) + v);
      }
      const ids = [...contrib.keys()].filter((id) => contrib.get(id) > 0);
      // Same rounding rule as the open-pool balances, so refunds leave nobody owing a paisa.
      const credit = ids.map((id) => (state.ledger.net.get(id) || 0) + (state.ledger.per.get(id)?.poolLeftShare || 0));
      const parts = L.allocate(left, ids.map((id) => contrib.get(id)), credit);
      const today = new Date().toISOString().slice(0, 10);
      for (let i = 0; i < ids.length; i++) {
        if (parts[i] > 0) {
          await q.run(
            "INSERT INTO pool_entries (group_id, member_id, kind, amount, note, date, created_by) VALUES (?, ?, 'refund', ?, 'Leftover returned when pool closed', ?, ?)",
            gid,
            ids[i],
            parts[i],
            today,
            user.id
          );
        }
      }
      msg += ` ${money(left, cur)} left over was returned to everyone in proportion to what they put in.`;
    } else if (left > 0) {
      msg += ` ${money(left, cur)} left over is counted in balances, so settle up returns it.`;
    }
    await q.run("UPDATE pools SET status = 'closed' WHERE group_id = ?", gid);
    await record(gid, user.id, 'pool_closed', msg);
  });
}

async function reopenPool(user, gid) {
  const me = await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const pool = await q.get('SELECT * FROM pools WHERE group_id = ?', gid);
    if (!pool || !canManagePool(me, pool)) throw new HttpError(403, 'Only the pool holder or an admin can reopen the pool');
    await q.run("UPDATE pools SET status = 'open' WHERE group_id = ?", gid);
    await record(gid, user.id, 'pool_reopened', `${user.name} reopened the pool.`);
  });
}

async function deletePool(user, gid) {
  const me = await requireMember(user, gid);
  requireAdmin(me);
  await tx(async () => {
    await lockGroup(gid);
    const { c } = await q.get(
      `SELECT ((SELECT count(*) FROM pool_entries WHERE group_id = ?) +
               (SELECT count(*) FROM expenses WHERE group_id = ? AND pool_amount > 0))::int AS c`,
      gid,
      gid
    );
    if (c > 0) throw bad('The pool already has money or expenses recorded. Close it instead.');
    await q.run('DELETE FROM pool_members WHERE group_id = ?', gid);
    await q.run('DELETE FROM pools WHERE group_id = ?', gid);
    await record(gid, user.id, 'pool_deleted', `${user.name} removed the pool setup.`);
  });
}

// ---------- expenses ----------
function buildExpense(state, body, existing) {
  const description = text(body.description, 'Description', { max: 120 });
  const category = CATEGORIES.includes(body.category) ? body.category : 'general';
  const date = isoDate(body.date);
  const notes = optText(body.notes, 500);
  const amount = positiveAmount(body.amount);
  const funding = ['pool', 'personal', 'custom'].includes(body.funding) ? body.funding : 'personal';

  const allowed = new Set(state.members.filter((m) => m.active).map((m) => m.id));
  if (existing) {
    for (const p of existing.payers) allowed.add(p.member_id);
    for (const s of existing.splits) allowed.add(s.member_id);
  }
  const checkMember = (id) => {
    const n = intId(id);
    if (!allowed.has(n)) throw bad('Everyone on an expense must be in the group');
    return n;
  };

  const pool = state.pool;
  const previous = existing ? existing.pool_amount : 0;
  let available = 0;
  if (pool) available = pool.status === 'open' ? state.ledger.pool.balance + previous : previous;

  let poolAmount = 0;
  if (funding === 'pool') {
    if (!pool) throw bad('This group has no pool. Choose "Paid personally".');
    poolAmount = L.poolCover(amount, available);
  } else if (funding === 'custom') {
    if (!pool) throw bad('This group has no pool.');
    poolAmount = body.pool_amount === '' || body.pool_amount == null ? 0 : L.toMinor(body.pool_amount);
    if (poolAmount < 0) throw bad('Pool amount cannot be negative');
    if (poolAmount > amount) throw bad('Pool amount cannot be more than the expense');
    if (poolAmount > available) throw bad(`The pool only has ${money(available, state.group.currency)} available`);
  }
  const remainder = amount - poolAmount;

  let payers = [];
  if (remainder > 0) {
    const list = Array.isArray(body.payers) ? body.payers.filter((p) => p && p.member_id) : [];
    if (list.length === 0) throw bad('Choose who paid');
    if (list.length === 1) {
      payers = [{ member_id: checkMember(list[0].member_id), amount: remainder }];
    } else {
      const seen = new Set();
      payers = list.map((p) => {
        const id = checkMember(p.member_id);
        if (seen.has(id)) throw bad('A person appears twice in "paid by"');
        seen.add(id);
        return { member_id: id, amount: L.toMinor(p.amount ?? 0) };
      });
      if (payers.some((p) => p.amount < 0)) throw bad('Paid amounts cannot be negative');
      payers = payers.filter((p) => p.amount > 0);
      const sum = payers.reduce((a, p) => a + p.amount, 0);
      if (sum !== remainder) {
        const cur = state.group.currency;
        throw bad(`Paid amounts add up to ${money(sum, cur)} but ${money(remainder, cur)} was paid personally`);
      }
    }
  }

  const method = L.SPLIT_METHODS.includes(body.split_method) ? body.split_method : 'equal';
  const entries = (Array.isArray(body.splits) ? body.splits : []).map((s) => ({ member_id: checkMember(s.member_id), value: s.value }));
  const splits = L.computeSplits(method, amount, entries);

  return { description, category, date, notes, amount, pool_amount: poolAmount, split_method: method, payers, splits };
}

function expenseMessage(state, user, verb, x, previousPool = 0) {
  const cur = state.group.currency;
  const parts = [];
  if (x.pool_amount > 0) parts.push(`${money(x.pool_amount, cur)} from the pool`);
  for (const p of x.payers) parts.push(`${money(p.amount, cur)} paid by ${memberName(state, p.member_id)}`);
  let msg = `${user.name} ${verb} “${x.description}” for ${money(x.amount, cur)}: ${parts.join(', ')}.`;
  if (state.pool && (x.pool_amount > 0 || previousPool > 0)) {
    const left = state.ledger.pool.balance + previousPool - x.pool_amount;
    msg += ` Pool left: ${money(left, cur)}.`;
  }
  return msg;
}

async function writeExpenseRows(eid, x) {
  await q.run('DELETE FROM expense_payers WHERE expense_id = ?', eid);
  await q.run('DELETE FROM expense_splits WHERE expense_id = ?', eid);
  for (const p of x.payers) await q.run('INSERT INTO expense_payers (expense_id, member_id, amount) VALUES (?, ?, ?)', eid, p.member_id, p.amount);
  for (const s of x.splits) {
    await q.run('INSERT INTO expense_splits (expense_id, member_id, amount, input) VALUES (?, ?, ?, ?)', eid, s.member_id, s.amount, s.input);
  }
}

async function createExpense(user, gid, body) {
  await requireMember(user, gid);
  return tx(async () => {
    await lockGroup(gid);
    const state = await loadState(gid);
    const x = buildExpense(state, body, null);
    const { id: eid } = await q.get(
      `INSERT INTO expenses (group_id, description, category, amount, pool_amount, split_method, date, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      gid,
      x.description,
      x.category,
      x.amount,
      x.pool_amount,
      x.split_method,
      x.date,
      x.notes,
      user.id
    );
    await writeExpenseRows(eid, x);
    let msg = expenseMessage(state, user, 'added', x);
    if (body.funding === 'pool' && x.pool_amount < x.amount && x.pool_amount > 0) {
      msg += ' The pool did not have enough, so the rest was paid personally.';
    }
    await record(gid, user.id, 'expense_added', msg);
    await checkPoolAlerts(gid, user.id);
    return eid;
  });
}

async function updateExpense(user, gid, eid, body) {
  await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const state = await loadState(gid);
    const existing = state.expenses.find((e) => e.id === eid);
    if (!existing) throw new HttpError(404, 'Expense not found');
    const x = buildExpense(state, body, existing);
    await q.run(
      `UPDATE expenses SET description = ?, category = ?, amount = ?, pool_amount = ?, split_method = ?, date = ?, notes = ?,
              updated_by = ?, updated_at = now() WHERE id = ?`,
      x.description,
      x.category,
      x.amount,
      x.pool_amount,
      x.split_method,
      x.date,
      x.notes,
      user.id,
      eid
    );
    await writeExpenseRows(eid, x);
    await record(gid, user.id, 'expense_edited', expenseMessage(state, user, 'edited', x, existing.pool_amount));
    await checkPoolAlerts(gid, user.id);
  });
}

async function deleteExpense(user, gid, eid) {
  await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const state = await loadState(gid);
    const x = state.expenses.find((e) => e.id === eid);
    if (!x) throw new HttpError(404, 'Expense not found');
    await q.run('DELETE FROM expenses WHERE id = ?', eid);
    const back = x.pool_amount > 0 ? ` ${money(x.pool_amount, state.group.currency)} went back into the pool.` : '';
    await record(gid, user.id, 'expense_deleted', `${user.name} deleted “${x.description}” (${money(x.amount, state.group.currency)}).${back}`);
    await checkPoolAlerts(gid, user.id);
  });
}

// ---------- settlements ----------
async function createSettlement(user, gid, body) {
  await requireMember(user, gid);
  const from = intId(body.from_member);
  const to = intId(body.to_member);
  if (from === to) throw bad('Choose two different people');
  const amount = positiveAmount(body.amount);
  const date = isoDate(body.date);
  const note = optText(body.note, 200);
  await tx(async () => {
    await lockGroup(gid);
    const state = await loadState(gid);
    const active = new Set(state.members.filter((m) => m.active).map((m) => m.id));
    if (!active.has(from) || !active.has(to)) throw bad('Both people must be in the group');
    await q.run(
      'INSERT INTO settlements (group_id, from_member, to_member, amount, date, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      gid,
      from,
      to,
      amount,
      date,
      note,
      user.id
    );
    await record(gid, user.id, 'settlement', `${memberName(state, from)} paid ${memberName(state, to)} ${money(amount, state.group.currency)}.`);
  });
}

async function deleteSettlement(user, gid, sid) {
  await requireMember(user, gid);
  await tx(async () => {
    await lockGroup(gid);
    const state = await loadState(gid);
    const s = state.settlements.find((x) => x.id === sid);
    if (!s) throw new HttpError(404, 'Payment not found');
    await q.run('DELETE FROM settlements WHERE id = ?', sid);
    await record(
      gid,
      user.id,
      'settlement_deleted',
      `${user.name} deleted the payment of ${money(s.amount, state.group.currency)} from ${memberName(state, s.from_member)} to ${memberName(state, s.to_member)}.`
    );
  });
}

// ---------- activity, notifications, export ----------
async function activity(user, gid) {
  await requireMember(user, gid);
  return q.all('SELECT id, type, message, created_at FROM activity WHERE group_id = ? ORDER BY id DESC LIMIT 200', gid);
}

function notifications(user) {
  return q.all(
    `SELECT n.id, n.group_id, g.name AS group_name, n.type, n.message, n.read, n.created_at
       FROM notifications n LEFT JOIN groups g ON g.id = n.group_id WHERE n.user_id = ? ORDER BY n.id DESC LIMIT 100`,
    user.id
  );
}
async function unreadCount(user) {
  const r = await q.get('SELECT count(*)::int AS c, max(id) AS latest FROM notifications WHERE user_id = ? AND read = 0', user.id);
  return { unread: r.c, latest: r.latest || 0 };
}
async function markRead(user, body) {
  if (Array.isArray(body.ids) && body.ids.length) {
    const ids = body.ids.slice(0, 200).map(intId);
    await q.run('UPDATE notifications SET read = 1 WHERE user_id = ? AND id = ANY(?::int[])', user.id, ids);
  } else {
    await q.run('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0', user.id);
  }
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCsv(user, gid) {
  const me = await requireMember(user, gid);
  const s = publicState(await loadState(gid), me);
  const name = (id) => s.members.find((m) => m.id === id)?.name ?? '';
  const amt = (v) => (v / 100).toFixed(2);
  const rows = [];
  rows.push([`${s.group.name} (${s.group.currency})`]);
  rows.push([]);
  rows.push(['Expenses']);
  rows.push(['Date', 'Description', 'Category', 'Amount', 'From pool', 'Paid personally', 'Split']);
  for (const x of s.expenses.slice().reverse()) {
    rows.push([
      x.date,
      x.description,
      x.category,
      amt(x.amount),
      amt(x.pool_amount),
      x.payers.map((p) => `${name(p.member_id)}: ${amt(p.amount)}`).join('; '),
      x.splits.map((p) => `${name(p.member_id)}: ${amt(p.amount)}`).join('; '),
    ]);
  }
  if (s.pool) {
    rows.push([]);
    rows.push([`Pool (held by ${name(s.pool.holder_member_id)})`]);
    rows.push(['Date', 'Person', 'Type', 'Amount', 'Note']);
    for (const e of s.pool.entries.slice().reverse()) rows.push([e.date, name(e.member_id), e.kind, amt(e.amount), e.note]);
    rows.push(['', '', 'Collected', amt(s.pool.contributed - s.pool.refunded)]);
    rows.push(['', '', 'Spent from pool', amt(s.pool.spent)]);
    rows.push(['', '', 'Left in pool', amt(s.pool.balance)]);
  }
  rows.push([]);
  rows.push(['Payments between people']);
  rows.push(['Date', 'From', 'To', 'Amount', 'Note']);
  for (const p of s.settlements.slice().reverse()) rows.push([p.date, name(p.from_member), name(p.to_member), amt(p.amount), p.note]);
  rows.push([]);
  rows.push(['Balances']);
  rows.push(['Person', 'Put in pool', 'Paid personally', 'Share of expenses', 'Net (+ gets back, - owes)']);
  for (const m of s.members) {
    const b = m.breakdown || {};
    rows.push([m.name, amt((b.contributed || 0) - (b.refunded || 0)), amt(b.paidPersonal || 0), amt(b.share || 0), amt(m.net)]);
  }
  rows.push([]);
  rows.push(['Suggested payments']);
  for (const t of s.suggestions) rows.push([`${name(t.from)} pays ${name(t.to)}`, amt(t.amount)]);
  return { name: s.group.name, csv: '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') };
}

module.exports = {
  HttpError,
  CURRENCIES,
  register,
  login,
  updateMe,
  resetWithRecoveryKey,
  createRecoveryKey,
  changePassword,
  emailResetEnabled,
  sendResetEmail,
  resetWithToken,
  createGroup,
  updateGroup,
  resetInvite,
  dashboard,
  getGroup,
  addMember,
  removeMember,
  setRole,
  inviteInfo,
  joinInvite,
  createPool,
  updatePool,
  addPoolEntry,
  deletePoolEntry,
  closePool,
  reopenPool,
  deletePool,
  createExpense,
  updateExpense,
  deleteExpense,
  createSettlement,
  deleteSettlement,
  activity,
  notifications,
  unreadCount,
  markRead,
  exportCsv,
  intId,
};
