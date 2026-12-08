'use strict';
/**
 * The JSON API. Used by both the Vercel function (api/index.js) and the local dev server (server/index.js).
 */
const auth = require('./auth');
const S = require('./service');

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function send(res, status, body, headers = {}) {
  const isText = typeof body === 'string';
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isText ? body : JSON.stringify(body));
}

async function readJson(req) {
  // Vercel's Node runtime may already have parsed the body (a getter on req.body).
  if ('body' in req) {
    let b;
    try {
      b = req.body;
    } catch {
      throw new S.HttpError(400, 'Request body must be JSON');
    }
    if (b == null || b === '') return {};
    if (typeof b === 'string' || Buffer.isBuffer(b)) {
      try {
        b = JSON.parse(b.toString('utf8'));
      } catch {
        throw new S.HttpError(400, 'Request body must be JSON');
      }
    }
    return b && typeof b === 'object' ? b : {};
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) {
        reject(new S.HttpError(413, 'Request is too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(new S.HttpError(400, 'Request body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler, { open = false } = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, handler, open });
};

const clientIp = (req) =>
  String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '')
    .split(',')[0]
    .trim();

// Only failed attempts count. A correct sign-in clears that email's failures.
const LIMITS = {
  loginEmail: { limit: 8, mins: 15 }, // wrong passwords for one email
  loginIp: { limit: 40, mins: 15 }, // wrong passwords from one network, any email
  register: { limit: 10, mins: 60 }, // new accounts from one network
  inviteMiss: { limit: 30, mins: 10 }, // wrong group codes per account
};
async function guard(key, { limit, mins }, message) {
  const wait = await auth.checkLimit(key, limit, mins);
  if (wait) throw new S.HttpError(429, message(auth.waitText(wait)));
}

route(
  'POST',
  '/api/auth/register',
  async (ctx) => {
    const key = 'register:' + auth.limitKey(ctx.ip || 'unknown');
    await guard(key, LIMITS.register, (w) => `Too many new accounts from this network. Try again in ${w}.`);
    const id = await S.register(ctx.body);
    await auth.recordAttempt(key);
    return ctx.startSession(id);
  },
  { open: true }
);
route(
  'POST',
  '/api/auth/login',
  async (ctx) => {
    const email = typeof ctx.body.email === 'string' ? ctx.body.email.trim().toLowerCase() : '';
    const emailKey = 'loginfail:e:' + auth.limitKey(email);
    const ipKey = ctx.ip ? 'loginfail:ip:' + auth.limitKey(ctx.ip) : null;
    await guard(emailKey, LIMITS.loginEmail, (w) => `Too many wrong passwords for this email. Try again in ${w}.`);
    if (ipKey) await guard(ipKey, LIMITS.loginIp, (w) => `Too many failed sign-ins from this network. Try again in ${w}.`);
    let id;
    try {
      id = await S.login(ctx.body);
    } catch (err) {
      if (err.status === 401) {
        await auth.recordAttempt(emailKey);
        if (ipKey) await auth.recordAttempt(ipKey);
      }
      throw err;
    }
    await auth.clearAttempts(emailKey);
    return ctx.startSession(id);
  },
  { open: true }
);
route(
  'POST',
  '/api/auth/logout',
  async (ctx) => {
    if (ctx.user) await auth.destroySession(ctx.user.token);
    ctx.headers['Set-Cookie'] = auth.sessionCookie(ctx.req, '', 0);
    return { ok: true };
  },
  { open: true }
);
route('GET', '/api/me', (ctx) => ({ id: ctx.user.id, name: ctx.user.name, email: ctx.user.email }));
route('PATCH', '/api/me', (ctx) => S.updateMe(ctx.user, ctx.body));
route('GET', '/api/meta', () => ({ currencies: S.CURRENCIES }), { open: true });

const ok = (p) => p.then(() => ({ ok: true }));
route('GET', '/api/dashboard', async (ctx) => ({ groups: await S.dashboard(ctx.user) }));
route('POST', '/api/groups', async (ctx) => ({ id: await S.createGroup(ctx.user, ctx.body) }));
route('GET', '/api/groups/:gid', (ctx) => S.getGroup(ctx.user, ctx.gid));
route('PATCH', '/api/groups/:gid', (ctx) => ok(S.updateGroup(ctx.user, ctx.gid, ctx.body)));
route('POST', '/api/groups/:gid/invite/reset', async (ctx) => ({ invite_code: await S.resetInvite(ctx.user, ctx.gid) }));
route('POST', '/api/groups/:gid/members', (ctx) => ok(S.addMember(ctx.user, ctx.gid, ctx.body)));
route('DELETE', '/api/groups/:gid/members/:id', (ctx) => ok(S.removeMember(ctx.user, ctx.gid, ctx.id)));
route('PATCH', '/api/groups/:gid/members/:id', (ctx) => ok(S.setRole(ctx.user, ctx.gid, ctx.id, ctx.body)));

// Codes are short enough to type, so limit wrong guesses per account. Valid codes never count.
async function inviteLookup(ctx, fn) {
  const key = 'invitemiss:' + ctx.user.id;
  await guard(key, LIMITS.inviteMiss, (w) => `Too many wrong group codes. Try again in ${w}.`);
  try {
    return await fn();
  } catch (err) {
    if (err.status === 404) await auth.recordAttempt(key);
    throw err;
  }
}
route('GET', '/api/invite/:code', (ctx) => inviteLookup(ctx, () => S.inviteInfo(ctx.user, ctx.params.code)));
route('POST', '/api/invite/:code/join', (ctx) =>
  inviteLookup(ctx, async () => ({ id: await S.joinInvite(ctx.user, ctx.params.code, ctx.body) }))
);

route('POST', '/api/groups/:gid/pool', (ctx) => ok(S.createPool(ctx.user, ctx.gid, ctx.body)));
route('PATCH', '/api/groups/:gid/pool', (ctx) => ok(S.updatePool(ctx.user, ctx.gid, ctx.body)));
route('DELETE', '/api/groups/:gid/pool', (ctx) => ok(S.deletePool(ctx.user, ctx.gid)));
route('POST', '/api/groups/:gid/pool/entries', (ctx) => ok(S.addPoolEntry(ctx.user, ctx.gid, ctx.body)));
route('DELETE', '/api/groups/:gid/pool/entries/:id', (ctx) => ok(S.deletePoolEntry(ctx.user, ctx.gid, ctx.id)));
route('POST', '/api/groups/:gid/pool/close', (ctx) => ok(S.closePool(ctx.user, ctx.gid, ctx.body)));
route('POST', '/api/groups/:gid/pool/reopen', (ctx) => ok(S.reopenPool(ctx.user, ctx.gid)));

route('POST', '/api/groups/:gid/expenses', async (ctx) => ({ id: await S.createExpense(ctx.user, ctx.gid, ctx.body) }));
route('PUT', '/api/groups/:gid/expenses/:id', (ctx) => ok(S.updateExpense(ctx.user, ctx.gid, ctx.id, ctx.body)));
route('DELETE', '/api/groups/:gid/expenses/:id', (ctx) => ok(S.deleteExpense(ctx.user, ctx.gid, ctx.id)));
route('POST', '/api/groups/:gid/settlements', (ctx) => ok(S.createSettlement(ctx.user, ctx.gid, ctx.body)));
route('DELETE', '/api/groups/:gid/settlements/:id', (ctx) => ok(S.deleteSettlement(ctx.user, ctx.gid, ctx.id)));
route('GET', '/api/groups/:gid/activity', async (ctx) => ({ activity: await S.activity(ctx.user, ctx.gid) }));
route('GET', '/api/groups/:gid/export.csv', async (ctx) => {
  const { name, csv } = await S.exportCsv(ctx.user, ctx.gid);
  const file = name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'trip';
  ctx.raw = {
    body: csv,
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}.csv"` },
  };
});

route('GET', '/api/notifications', async (ctx) => ({ notifications: await S.notifications(ctx.user) }));
route('GET', '/api/notifications/count', (ctx) => S.unreadCount(ctx.user));
route('POST', '/api/notifications/read', (ctx) => ok(S.markRead(ctx.user, ctx.body)));

/** Resolve the API path. On Vercel the rewrite passes it as ?__path=... */
function apiPath(req) {
  const url = new URL(req.url, 'http://localhost');
  const forwarded = url.searchParams.get('__path');
  if (forwarded != null) return '/api/' + forwarded.replace(/^\/+/, '');
  return url.pathname;
}

async function handleApi(req, res) {
  try {
    const pathname = apiPath(req);
    const match = routes.filter((r) => r.re.test(pathname)).find((r) => r.method === req.method);
    if (!match) {
      const known = routes.some((r) => r.re.test(pathname));
      return send(res, known ? 405 : 404, { error: known ? 'Method not allowed' : 'Not found' });
    }

    const mutating = req.method !== 'GET' && req.method !== 'HEAD';
    // CSRF defence on top of SameSite=Lax: browsers cannot send this header cross-site without CORS approval.
    if (mutating && req.headers['x-requested-with'] !== 'tripsplit') {
      return send(res, 403, { error: 'Missing request header' });
    }

    const m = pathname.match(match.re);
    const params = {};
    match.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));

    const ctx = {
      req,
      params,
      headers: {},
      ip: clientIp(req),
      user: await auth.userFromRequest(req),
      body: mutating ? await readJson(req) : {},
    };
    if (!match.open && !ctx.user) return send(res, 401, { error: 'Please sign in' });
    if (params.gid) ctx.gid = S.intId(params.gid);
    if (params.id) ctx.id = S.intId(params.id);
    ctx.startSession = async (userId) => {
      const { token, maxAge } = await auth.createSession(userId);
      ctx.headers['Set-Cookie'] = auth.sessionCookie(req, token, maxAge);
      return { ok: true };
    };

    const result = await match.handler(ctx);
    if (ctx.raw) return send(res, 200, ctx.raw.body, ctx.raw.headers);
    send(res, 200, result ?? { ok: true }, ctx.headers);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    if (!res.headersSent) send(res, status, { error: status >= 500 ? 'Something went wrong on the server' : err.message });
  }
}

module.exports = { handleApi, send, SECURITY_HEADERS };
