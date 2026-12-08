// TripSplit client. Plain ES modules, no build step.
// Money is always integer minor units (paise/cents) to match the server.
import { qrSvg, qrPng } from './qr.js?v=2';

// ---------- tiny helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const appEl = $('#app');

class Raw {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}
const raw = (s) => new Raw(s);
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const val = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(val).join('') : v == null || v === false ? '' : esc(v));
/** Tagged template that escapes every interpolation unless it is already html``. */
const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? val(vals[i]) : ''), ''));

const CATEGORY_LABELS = {
  general: 'General',
  stay: 'Stay',
  transport: 'Transport',
  food: 'Food',
  drinks: 'Drinks',
  activities: 'Activities',
  shopping: 'Shopping',
  fuel: 'Fuel',
  tickets: 'Tickets',
  other: 'Other',
};

function fmt(minor, currency) {
  const whole = minor % 100 === 0;
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(minor / 100);
  } catch {
    return `${currency} ${(minor / 100).toFixed(whole ? 0 : 2)}`;
  }
}
/** Parse "1,234.5" -> 123450. Returns NaN when not a valid amount. */
function parseMoney(s) {
  const clean = String(s ?? '').replace(/[,\s]/g, '');
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return NaN;
  const [w, f = ''] = clean.split('.');
  return Number(w) * 100 + Number((f + '00').slice(0, 2));
}
const major = (minor) => (minor % 100 === 0 ? String(minor / 100) : (minor / 100).toFixed(2));

/** Largest-remainder split, identical to the server. */
function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return weights.map(() => 0);
  const rawParts = weights.map((w) => (total * w) / sum);
  const out = rawParts.map(Math.floor);
  let rest = total - out.reduce((a, b) => a + b, 0);
  const order = rawParts.map((r, i) => ({ i, f: r - Math.floor(r) })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) out[order[k].i] += 1;
  return out;
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const parseDay = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const dayLabel = (s) => parseDay(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const monthLabel = (s) => parseDay(s).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
function ago(time) {
  // Postgres sends ISO timestamps ("2026-12-08T10:00:00.000Z"); older data may be "YYYY-MM-DD HH:MM:SS" in UTC.
  const str = String(time);
  const t = /[zZ]|[+-]\d\d:?\d\d$/.test(str) ? Date.parse(str) : Date.parse(str.replace(' ', 'T') + 'Z');
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

// ---------- API ----------
class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
async function api(method, path, body) {
  let res;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    res = await fetch('/api' + path, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'tripsplit' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new ApiError(
      err.name === 'AbortError'
        ? 'The server is taking too long. Check your connection and try again.'
        : 'You seem to be offline. Check your connection and try again.',
      0
    );
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    session.user = null;
    rememberNext();
    go('#/login');
    const e = new ApiError('Please sign in', 401);
    e.redirected = true; // the sign-in screen is already showing, so callers stay quiet
    throw e;
  }
  if (!res.ok) throw new ApiError(data?.error || `Something went wrong (${res.status})`, res.status);
  return data;
}

// ---------- session + UI chrome ----------
const session = { user: null, currencies: ['INR'], unread: 0, installPrompt: null, emailReset: false };

function rememberNext() {
  const h = location.hash;
  if (h && !/^#\/(login|register|forgot|reset)/.test(h)) sessionStorage.setItem('next', h);
}
function takeNext() {
  const n = sessionStorage.getItem('next');
  sessionStorage.removeItem('next');
  return n && n.startsWith('#/') ? n : '#/';
}

function go(hash) {
  if (location.hash === hash) router();
  else location.hash = hash;
}

let toastTimer;
function toast(message, kind = 'ok') {
  const t = $('#toast');
  t.textContent = message;
  t.className = 'toast' + (kind === 'error' ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'error' ? 6000 : 3500);
}

/** Accessible confirm dialog. Resolves to the chosen value or null. */
function ask({ title, body, ok = 'Confirm', danger = false, options = null }) {
  const d = $('#dialog');
  d.innerHTML = html`
    <form method="dialog">
      <h2 id="dialog-title">${title}</h2>
      ${body ? html`<p class="muted" style="margin-top:8px">${body}</p>` : ''}
      ${options
        ? html`<div class="choices" style="margin-top:16px">
            ${options.map(
              (o, i) => html`<label class="choice">
                <input type="radio" name="opt" value="${o.value}" ${i === 0 ? raw('checked') : ''} />
                <strong>${o.label}</strong>
                <span class="hint">${o.hint}</span>
              </label>`
            )}
          </div>`
        : ''}
      <div class="row">
        <button class="btn" value="cancel">Cancel</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" value="ok">${ok}</button>
      </div>
    </form>`.s;
  return new Promise((resolve) => {
    const done = () => {
      d.removeEventListener('close', done);
      if (d.returnValue !== 'ok') return resolve(null);
      resolve(options ? $('input[name=opt]:checked', d)?.value ?? null : true);
    };
    d.addEventListener('close', done);
    d.returnValue = '';
    d.showModal();
  });
}

function renderNav() {
  const nav = $('#nav');
  if (!session.user) {
    nav.innerHTML = '';
    return;
  }
  const n = session.unread;
  nav.innerHTML = html`
    <a class="navlink" href="#/notifications" aria-label="Notifications${n ? `, ${n} unread` : ''}">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </svg>
      <span class="hide-sm">Notifications</span>
      ${n ? html`<span class="badge">${n > 99 ? '99+' : n}</span>` : ''}
    </a>
    <a class="navlink" href="#/account">${session.user.name.split(' ')[0]}</a>`.s;
}

function render(content, { focus = true } = {}) {
  appEl.innerHTML = content.s ?? content;
  if (focus) {
    window.scrollTo(0, 0);
    const h = $('h1', appEl);
    if (h) {
      h.setAttribute('tabindex', '-1');
      h.focus({ preventScroll: true });
    }
  }
}
const loading = () => render(html`<p class="loading" role="status">Loading…</p>`, { focus: false });
function renderError(err) {
  render(html`<div class="empty">
    <h1>That did not work</h1>
    <p class="muted" style="margin-top:8px">${err.message}</p>
    <div class="row" style="margin-top:16px">
      <button class="btn btn-primary" id="retry">Try again</button>
      <a class="btn" href="#/">Back to your groups</a>
    </div>
  </div>`);
  $('#retry').addEventListener('click', router);
}

/** Wire a form: collects errors into its .form-error slot and disables the submit button while busy. */
function handleForm(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', form);
    const errBox = $('.form-error', form);
    if (form.dataset.busy) return; // ignore double taps
    form.dataset.busy = '1';
    if (errBox) errBox.hidden = true;
    const label = btn?.textContent;
    if (btn) {
      btn.disabled = true;
      if (btn.dataset.busy) btn.textContent = btn.dataset.busy;
    }
    try {
      await fn(new FormData(form));
    } catch (err) {
      if (err.redirected) return;
      if (errBox) {
        errBox.textContent = err.message;
        errBox.hidden = false;
        errBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
        errBox.focus?.();
      } else toast(err.message, 'error');
    } finally {
      delete form.dataset.busy;
      if (btn && btn.isConnected) {
        btn.disabled = false;
        if (btn.dataset.busy) btn.textContent = label;
      }
    }
  });
}
class FormError extends Error {}

// ---------- group helpers ----------
const groupCache = new Map();
async function loadGroup(gid) {
  const g = await api('GET', `/groups/${gid}`);
  groupCache.set(String(gid), g);
  return g;
}
const nameOf = (g, id) => {
  const m = g.members.find((x) => x.id === id);
  if (!m) return 'Someone';
  return m.is_me ? 'You' : m.name;
};
const activeMembers = (g) => g.members.filter((m) => m.active);
const inviteUrl = (code) => `${location.origin}/#/join/${encodeURIComponent(code)}`;
/** "K7QPM2XD" -> "K7QP-M2XD". Older long codes are shown as they are. */
const prettyCode = (code) => (/^[A-Z0-9]{8}$/.test(code) ? `${code.slice(0, 4)}-${code.slice(4)}` : code);
const fileSafe = (s) => s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'group';

function saveQrImage(g) {
  const a = document.createElement('a');
  a.href = qrPng(inviteUrl(g.group.invite_code), { caption: `${g.group.name} · ${prettyCode(g.group.invite_code)}` });
  a.download = `${fileSafe(g.group.name)}-invite-qr.png`;
  document.body.append(a);
  a.click();
  a.remove();
}
async function copyText(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast('Could not copy. Select the text and copy it.', 'error');
  }
}
const holderOf = (g) => g.pool && g.members.find((m) => m.id === g.pool.holder_member_id);
const canManagePool = (g) => g.me.role === 'admin' || (g.pool && g.pool.holder_member_id === g.me.member_id);

function balanceWords(net, cur, who = 'You') {
  const you = who === 'You';
  if (net > 0) return html`<span class="pos">${who} ${you ? 'get' : 'gets'} back ${fmt(net, cur)}</span>`;
  if (net < 0) return html`<span class="neg">${who} ${you ? 'owe' : 'owes'} ${fmt(-net, cur)}</span>`;
  return html`<span class="muted">${who} ${you ? 'are' : 'is'} settled up</span>`;
}

function poolStatus(pool) {
  const collected = pool.contributed - pool.refunded;
  if (pool.status === 'closed') return { text: 'Closed', cls: '' };
  if (collected === 0) return { text: 'Waiting for money', cls: 'warn' };
  if (pool.balance === 0) return { text: 'Used up', cls: 'bad' };
  if (pool.balance * 100 <= collected * pool.low_threshold_pct) return { text: 'Running low', cls: 'warn' };
  return { text: 'Open', cls: 'good' };
}

function poolMeter(g) {
  const p = g.pool;
  const cur = g.group.currency;
  const collected = p.contributed - p.refunded;
  const base = Math.max(collected, p.spent, 1);
  const spentPct = Math.min(100, (p.spent / base) * 100);
  const leftPct = Math.max(0, 100 - spentPct) * (collected > 0 ? 1 : 0);
  const used = collected > 0 ? Math.round((p.spent / collected) * 100) : 0;
  return html`
    <div class="meter" role="img" aria-label="Pool used: ${fmt(p.spent, cur)} of ${fmt(collected, cur)} collected, ${fmt(p.balance, cur)} left">
      <div class="meter-spent" style="width:${spentPct.toFixed(2)}%"></div>
      <div class="meter-left" style="width:${leftPct.toFixed(2)}%"></div>
    </div>
    <div class="meter-caption">
      <span><span class="legend-swatch spent"></span>Spent ${fmt(p.spent, cur)} (${used}%)</span>
      <span><span class="legend-swatch left"></span>Left ${fmt(p.balance, cur)}</span>
    </div>
    <p class="small muted" style="margin-top:4px">Bar shows how much of the ${fmt(collected, cur)} collected has been spent.</p>`;
}

// ---------- views: auth ----------
/** Password input with a Show/Hide button. */
function pwField({ id, name = 'password', label = 'Password', autocomplete = 'current-password', hint = '', extra = '' }) {
  return html`<div class="field">
    <div class="label-row"><label for="${id}">${label}</label>${extra}</div>
    <div class="pw-wrap">
      <input id="${id}" name="${name}" type="password" autocomplete="${autocomplete}" required minlength="8" spellcheck="false" autocapitalize="off" />
      <button type="button" class="pw-toggle" data-pw="${id}" aria-controls="${id}" aria-pressed="false">Show</button>
    </div>
    ${hint ? html`<p class="hint">${hint}</p>` : ''}
  </div>`;
}
function bindPwToggles(root = document) {
  $$('[data-pw]', root).forEach((b) =>
    b.addEventListener('click', () => {
      const inp = document.getElementById(b.dataset.pw);
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      b.textContent = show ? 'Hide' : 'Show';
      b.setAttribute('aria-pressed', String(show));
      b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      inp.focus({ preventScroll: true });
    })
  );
}

async function signedIn() {
  session.user = await api('GET', '/me');
  renderNav();
  pollNow();
}

const OLD_ACCOUNT_INTRO =
  'TripSplit now has recovery keys. Here is yours. If you ever forget your password, this key lets you set a new one from the sign-in screen. Save it somewhere safe, like your notes app or a screenshot. It is shown only now.';

/** Accounts made before recovery keys existed, already signed in: issue a key once and show it. */
async function ensureRecoveryKey() {
  if (!session.user || session.user.has_recovery) return false;
  try {
    const { recovery_key } = await api('POST', '/me/recovery-key', {});
    session.user.has_recovery = true;
    viewRecoveryKey(recovery_key, { intro: OLD_ACCOUNT_INTRO, next: location.hash || '#/' });
    return true;
  } catch {
    return false; // offline or similar: the Account page still offers it
  }
}

/** Shows a recovery key once, then continues to `next`. */
function viewRecoveryKey(key, { title = 'Save your recovery key', intro, next = '#/' } = {}) {
  render(html`
    <section class="auth">
      <h1>${title}</h1>
      <p class="auth-intro">
        ${intro ||
        'If you ever forget your password, this key lets you set a new one. Save it somewhere safe, like your notes app or a screenshot. It is shown only now.'}
      </p>
      <div class="panel">
        <p class="small muted">Recovery key</p>
        <p class="group-code recovery-key" id="rk">${key}</p>
        <div class="row" style="gap:8px;margin-top:12px">
          <button class="btn btn-small" type="button" id="rk-copy">Copy key</button>
          ${navigator.share ? html`<button class="btn btn-small" type="button" id="rk-share">Save or share</button>` : ''}
        </div>
        <label class="checkline" style="margin-top:16px">
          <input type="checkbox" id="rk-saved" />
          <span>I have saved my recovery key</span>
        </label>
        <div class="form-actions"><button class="btn btn-primary btn-block" id="rk-done" type="button" disabled>Continue</button></div>
      </div>
    </section>`);
  $('#rk-copy').addEventListener('click', () => copyText(key, 'Recovery key copied'));
  $('#rk-share')?.addEventListener('click', () => navigator.share({ title: 'TripSplit recovery key', text: `TripSplit recovery key: ${key}` }).catch(() => {}));
  $('#rk-saved').addEventListener('change', (e) => ($('#rk-done').disabled = !e.target.checked));
  $('#rk-done').addEventListener('click', () => go(next));
}

function viewAuth(mode) {
  const isLogin = mode === 'login';
  render(html`
    <section class="auth">
      <h1>${isLogin ? 'Sign in to TripSplit' : 'Create your account'}</h1>
      <p class="auth-intro">
        ${isLogin
          ? 'Split trip costs with friends and keep track of the money everyone puts into the shared pool.'
          : 'You need an account to create groups or join one from an invite link.'}
      </p>
      <form id="auth-form" class="panel" novalidate>
        <p class="form-error" role="alert" tabindex="-1" hidden></p>
        ${isLogin
          ? ''
          : html`<div class="field">
              <label for="name">Your name</label>
              <input id="name" name="name" autocomplete="name" required maxlength="60" />
              <p class="hint">This is what friends see on expenses.</p>
            </div>`}
        <div class="field">
          <label for="email">Email</label>
          <input id="email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required value="${sessionStorage.getItem('lastEmail') || ''}" />
        </div>
        ${pwField({
          id: 'password',
          autocomplete: isLogin ? 'current-password' : 'new-password',
          hint: isLogin ? '' : 'At least 8 characters.',
          extra: isLogin ? html`<a href="#/forgot" class="small">Forgot password?</a>` : '',
        })}
        <div class="form-actions">
          <button class="btn btn-primary btn-block" type="submit" data-busy="${isLogin ? 'Signing in…' : 'Creating account…'}">${isLogin ? 'Sign in' : 'Create account'}</button>
        </div>
      </form>
      <p style="margin-top:16px">
        ${isLogin ? html`New here? <a href="#/register">Create an account</a>` : html`Already have an account? <a href="#/login">Sign in</a>`}
      </p>
    </section>`);
  bindPwToggles();
  const form = $('#auth-form');
  form.email.addEventListener('input', () => sessionStorage.setItem('lastEmail', form.email.value.trim()));
  handleForm(form, async (fd) => {
    const body = Object.fromEntries(fd);
    body.email = String(body.email || '').trim();
    if (!isLogin && !String(body.name || '').trim()) throw new FormError('Enter your name');
    if (!body.email) throw new FormError('Enter your email');
    if (!body.password) throw new FormError('Enter your password');
    if (!isLogin && body.password.length < 8) throw new FormError('Password must be at least 8 characters');
    const r = await api('POST', isLogin ? '/auth/login' : '/auth/register', body);
    await signedIn();
    const next = takeNext();
    if (r.recovery_key) return viewRecoveryKey(r.recovery_key, { next, intro: r.new_key_for_old_account ? OLD_ACCOUNT_INTRO : undefined });
    go(next);
  });
}

function viewForgot() {
  const emailOn = session.emailReset;
  const remembered = sessionStorage.getItem('lastEmail') || '';
  render(html`
    <a class="back" href="#/login">← Sign in</a>
    <section class="auth" style="margin-top:2vh">
      <h1>Forgot your password?</h1>
      <p class="auth-intro">Use the recovery key you saved when you created your account to choose a new password.</p>
      <form id="rk-form" class="panel" novalidate>
        <p class="form-error" role="alert" tabindex="-1" hidden></p>
        <div class="field">
          <label for="f-email">Email</label>
          <input id="f-email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required value="${remembered}" />
        </div>
        <div class="field">
          <label for="f-key">Recovery key</label>
          <input id="f-key" name="recovery_key" class="code-input key-input" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="24" placeholder="ABCD-EFGH-JKMN-PQRS" required />
          <p class="hint">16 letters and numbers. Capitals and dashes are optional.</p>
        </div>
        ${pwField({ id: 'f-pass', label: 'New password', autocomplete: 'new-password', hint: 'At least 8 characters.' })}
        <div class="form-actions"><button class="btn btn-primary btn-block" type="submit" data-busy="Saving…">Set new password</button></div>
      </form>
      ${emailOn
        ? html`<form id="mail-form" class="panel" style="margin-top:16px" novalidate>
            <h2>No recovery key?</h2>
            <p class="small muted" style="margin-top:6px">We can email you a link to set a new password. It works once and expires in 30 minutes.</p>
            <p class="form-error" role="alert" tabindex="-1" hidden style="margin-top:12px"></p>
            <div class="field" style="margin-top:12px">
              <label for="m-email">Email</label>
              <input id="m-email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required value="${remembered}" />
            </div>
            <div class="form-actions"><button class="btn btn-block" type="submit" data-busy="Sending…">Email me a reset link</button></div>
          </form>`
        : html`<p class="callout" style="margin-top:16px">
            No recovery key? Signed in on another phone or computer? Open <strong>Account</strong> there and make a new
            recovery key, or change your password directly.
          </p>`}
    </section>`);
  bindPwToggles();
  const keyInp = $('#f-key');
  keyInp.addEventListener('input', () => {
    const clean = keyInp.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
    const pretty = clean.match(/.{1,4}/g)?.join('-') ?? '';
    if (pretty !== keyInp.value) keyInp.value = pretty;
  });
  handleForm($('#rk-form'), async (fd) => {
    const key = String(fd.get('recovery_key')).replace(/[^A-Za-z0-9]/g, '');
    if (!String(fd.get('email')).trim()) throw new FormError('Enter your email');
    if (key.length !== 16) throw new FormError('The recovery key has 16 letters and numbers');
    if (String(fd.get('password')).length < 8) throw new FormError('New password must be at least 8 characters');
    const r = await api('POST', '/auth/recover', { email: String(fd.get('email')).trim(), recovery_key: key, password: fd.get('password') });
    await signedIn();
    viewRecoveryKey(r.recovery_key, {
      title: 'Password changed',
      intro: 'You are signed in. Your old recovery key has been used up, so here is a new one. Save it somewhere safe.',
      next: takeNext(),
    });
  });
  const mf = $('#mail-form');
  if (mf)
    handleForm(mf, async (fd) => {
      if (!String(fd.get('email')).trim()) throw new FormError('Enter your email');
      await api('POST', '/auth/forgot', { email: String(fd.get('email')).trim() });
      mf.innerHTML = html`<h2>Check your email</h2>
        <p class="muted" style="margin-top:8px">If an account uses that email, a reset link is on its way. It can take a minute, so check your spam folder too.</p>`.s;
    });
}

function viewReset(token) {
  render(html`
    <section class="auth">
      <h1>Choose a new password</h1>
      <p class="auth-intro">This link works once. You will be signed in afterwards, and signed out on other devices.</p>
      <form id="reset-form" class="panel" novalidate>
        <p class="form-error" role="alert" tabindex="-1" hidden></p>
        ${pwField({ id: 'r-pass', label: 'New password', autocomplete: 'new-password', hint: 'At least 8 characters.' })}
        <div class="form-actions"><button class="btn btn-primary btn-block" type="submit" data-busy="Saving…">Save new password</button></div>
      </form>
      <p style="margin-top:16px"><a href="#/forgot">Ask for a new link</a></p>
    </section>`);
  bindPwToggles();
  handleForm($('#reset-form'), async (fd) => {
    if (String(fd.get('password')).length < 8) throw new FormError('New password must be at least 8 characters');
    await api('POST', '/auth/reset', { token, password: fd.get('password') });
    await signedIn();
    toast('Password changed');
    go('#/');
  });
}

// ---------- views: dashboard ----------
async function viewDashboard() {
  loading();
  const { groups } = await api('GET', '/dashboard');
  const byCur = new Map();
  for (const g of groups) byCur.set(g.currency, (byCur.get(g.currency) || 0) + g.net);
  const overall = [...byCur].filter(([, v]) => v !== 0);

  render(html`
    <div class="page-head">
      <div>
        <h1>Your groups</h1>
        <p class="sub">${groups.length ? `${groups.length} group${groups.length > 1 ? 's' : ''}` : 'Nothing here yet'}</p>
      </div>
      <div class="row" style="gap:8px">
        <a class="btn" href="#/join">Join with a code</a>
        <a class="btn btn-primary" href="#/new-group">New group</a>
      </div>
    </div>
    ${groups.length
      ? html`
          <section class="overall" aria-label="Overall balance">
            ${overall.length
              ? overall.map(
                  ([cur, v]) => html`<div>
                    <p class="muted small">${v > 0 ? 'Overall, you get back' : 'Overall, you owe'}</p>
                    <p class="big ${v > 0 ? 'pos' : 'neg'}">${fmt(Math.abs(v), cur)}</p>
                  </div>`
                )
              : html`<div><p class="muted small">Overall</p><p class="big">Settled up</p></div>`}
          </section>
          <ul class="grouplist">
            ${groups.map(
              (g) => html`<li>
                <a href="#/g/${g.id}">
                  <span>
                    <span class="gname">${g.name}</span><br />
                    <span class="gmeta">
                      ${g.members} people · ${fmt(g.total, g.currency)} spent
                      ${g.pool ? html` · pool ${g.pool.status === 'closed' ? 'closed' : `${fmt(g.pool.balance, g.currency)} left`}` : ''}
                    </span>
                  </span>
                  <span class="gbal">
                    ${g.net > 0
                      ? html`<span class="pos">${fmt(g.net, g.currency)}</span><span class="small muted">you get back</span>`
                      : g.net < 0
                        ? html`<span class="neg">${fmt(-g.net, g.currency)}</span><span class="small muted">you owe</span>`
                        : html`<span class="small muted">settled up</span>`}
                  </span>
                </a>
              </li>`
            )}
          </ul>`
      : html`<div class="empty">
          <h2>Start with a trip</h2>
          <p class="muted">
            Create a group, add your friends, and set up a pool if everyone is putting money in before you leave. Expenses
            paid from the pool come out of it first. Once it runs out, people pay personally and TripSplit works out who owes whom.
          </p>
          <div class="row">
            <a class="btn btn-primary" href="#/new-group">Create a group</a>
            <a class="btn" href="#/join">Join with a code</a>
          </div>
        </div>`}
  `);
}

// ---------- views: new group ----------
function viewNewGroup() {
  render(html`
    <a class="back" href="#/">← Your groups</a>
    <div class="narrow">
      <h1>New group</h1>
      <form id="new-group" class="panel" style="margin-top:16px" novalidate>
        <p class="form-error" role="alert" hidden></p>
        <div class="field">
          <label for="g-name">Group name</label>
          <input id="g-name" name="name" required maxlength="80" placeholder="Goa trip, December" />
        </div>
        <div class="field">
          <label for="g-desc">Description <span class="muted">(optional)</span></label>
          <input id="g-desc" name="description" maxlength="300" />
        </div>
        <div class="field">
          <label for="g-cur">Currency</label>
          <select id="g-cur" name="currency">
            ${session.currencies.map((c) => html`<option value="${c}" ${c === 'INR' ? raw('selected') : ''}>${c}</option>`)}
          </select>
        </div>
        <fieldset class="fieldset">
          <legend>People in the group</legend>
          <p class="hint" style="margin:0 0 8px">You are added automatically. Add friends by name now; they can claim their name later from the invite link.</p>
          <div id="names" class="stack" style="--gap:8px"></div>
          <button type="button" class="linkbtn" id="add-name" style="margin-top:8px">Add another person</button>
        </fieldset>
        <label class="checkline" style="margin-top:16px">
          <input type="checkbox" name="pool" checked />
          <span>Set up a shared pool next (everyone puts money in before the trip)</span>
        </label>
        <div class="form-actions">
          <button class="btn btn-primary btn-block" type="submit">Create group</button>
        </div>
      </form>
    </div>`);
  const box = $('#names');
  const addRow = () => {
    const i = box.children.length + 1;
    const wrap = document.createElement('div');
    wrap.innerHTML = html`<label class="sr-only" for="n${i}">Person ${i}</label><input id="n${i}" name="member" maxlength="60" placeholder="Name" />`.s;
    box.append(wrap);
    return wrap.querySelector('input');
  };
  for (let i = 0; i < 4; i++) addRow();
  $('#add-name').addEventListener('click', () => addRow().focus());
  handleForm($('#new-group'), async (fd) => {
    const { id } = await api('POST', '/groups', {
      name: fd.get('name'),
      description: fd.get('description'),
      currency: fd.get('currency'),
      members: fd.getAll('member').filter((s) => s.trim()),
    });
    toast('Group created');
    go(fd.get('pool') ? `#/g/${id}/pool/setup` : `#/g/${id}`);
  });
}

// ---------- views: group ----------
const TABS = [
  ['expenses', 'Expenses'],
  ['balances', 'Balances'],
  ['pool', 'Pool'],
  ['people', 'People'],
  ['activity', 'Activity'],
];

async function viewGroup(gid, tab = 'expenses') {
  if (!groupCache.has(String(gid))) loading();
  const g = await loadGroup(gid);
  const cur = g.group.currency;
  const me = g.members.find((m) => m.is_me);
  const holder = holderOf(g);

  const aside = html`
    <aside class="group-aside ${tab === 'expenses' ? '' : 'secondary'}">
      <section class="panel" aria-labelledby="my-bal">
        <h2 id="my-bal" class="small muted" style="font-weight:600">Your balance in this group</h2>
        <p class="my-balance" style="margin-top:4px">${balanceWords(me.net, cur)}</p>
        ${me.net !== 0 ? html`<a href="#/g/${gid}/settle" class="small">Settle up</a>` : ''}
      </section>
      ${g.pool
        ? (() => {
            const st = poolStatus(g.pool);
            return html`<section class="panel" aria-labelledby="pool-h">
              <div class="panel-head">
                <h2 id="pool-h">Shared pool</h2>
                <span class="status-text ${st.cls}">${st.text}</span>
              </div>
              <p class="small muted">Left in the pool</p>
              <p class="pool-figure">${fmt(g.pool.balance, cur)}</p>
              ${poolMeter(g)}
              <dl class="facts">
                <dt>Held by</dt><dd>${holder ? (holder.is_me ? 'You' : holder.name) : '—'}</dd>
                <dt>Collected</dt><dd>${fmt(g.pool.contributed - g.pool.refunded, cur)}</dd>
                ${g.pool.target_total ? html`<dt>Expected</dt><dd>${fmt(g.pool.target_total, cur)}</dd>` : ''}
                <dt>People in the pool</dt><dd>${g.pool.members.length}</dd>
              </dl>
              <p style="margin-top:12px"><a href="#/g/${gid}/pool">Pool details and contributions</a></p>
            </section>`;
          })()
        : html`<section class="panel">
            <h2>No shared pool</h2>
            <p class="muted small" style="margin-top:6px">
              Collect money from everyone before the trip and pay hotels, cars and meals from one place.
            </p>
            ${g.me.role === 'admin'
              ? html`<a class="btn btn-block" style="margin-top:12px" href="#/g/${gid}/pool/setup">Set up a pool</a>`
              : html`<p class="small muted" style="margin-top:6px">A group admin can set one up.</p>`}
          </section>`}
    </aside>`;

  let body;
  if (tab === 'balances') body = tabBalances(g);
  else if (tab === 'pool') body = tabPool(g);
  else if (tab === 'people') body = tabPeople(g);
  else if (tab === 'activity') body = html`<div id="activity"><p class="loading">Loading…</p></div>`;
  else body = tabExpenses(g);

  render(
    html`
    <a class="back" href="#/">← Your groups</a>
    <div class="page-head">
      <div>
        <h1>${g.group.name}</h1>
        <p class="sub">${activeMembers(g).length} people · ${fmt(g.totals.all, cur)} spent in total${g.group.description ? ` · ${g.group.description}` : ''}</p>
        <p class="small" style="margin-top:4px">Group code <strong class="num">${prettyCode(g.group.invite_code)}</strong> · <a href="#/g/${gid}/qr">Show QR to invite</a></p>
      </div>
      <div class="desktop-actions">
        <a class="btn btn-primary" href="#/g/${gid}/expense/new">Add expense</a>
        <a class="btn" href="#/g/${gid}/settle">Settle up</a>
      </div>
    </div>
    <div class="group-layout">
      ${aside}
      <section aria-label="Group details">
        <nav class="tabs" aria-label="Group sections">
          ${TABS.map(([k, label]) => html`<a href="#/g/${gid}/${k}" ${k === tab ? raw('aria-current="page"') : ''}>${label}</a>`)}
        </nav>
        ${body}
      </section>
    </div>
    <div class="actionbar">
      <a class="btn btn-primary" href="#/g/${gid}/expense/new">Add expense</a>
      <a class="btn" href="#/g/${gid}/settle">Settle up</a>
    </div>`,
    { focus: !viewGroup.lastKey || viewGroup.lastKey !== `${gid}` }
  );
  viewGroup.lastKey = `${gid}`;
  bindGroupTab(g, tab);
}

function tabExpenses(g) {
  const cur = g.group.currency;
  const items = [
    ...g.expenses.map((x) => ({ kind: 'x', date: x.date, id: x.id, x })),
    ...g.settlements.map((s) => ({ kind: 's', date: s.date, id: s.id, s })),
  ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
  if (!items.length) {
    return html`<div class="empty">
      <h2>No expenses yet</h2>
      <p class="muted">${g.pool
        ? 'Add the hotel, car or anything else. Choose "From the pool" and it comes out of the shared money first.'
        : 'Add the first expense and choose who it is split between.'}</p>
      <a class="btn btn-primary" href="#/g/${g.group.id}/expense/new">Add expense</a>
    </div>`;
  }
  let lastMonth = '';
  const out = [];
  for (const it of items) {
    const m = monthLabel(it.date);
    if (m !== lastMonth) {
      if (out.length) out.push(raw('</ul>'));
      out.push(html`<h2 class="month">${m}</h2>`);
      out.push(raw('<ul class="ledger">'));
      lastMonth = m;
    }
    const d = parseDay(it.date);
    const dateCell = html`<span class="lr-date" aria-hidden="true"><b>${d.getDate()}</b>${d.toLocaleDateString('en-IN', { month: 'short' })}</span>`;
    if (it.kind === 'x') {
      const x = it.x;
      const mine = x.splits.find((s) => s.member_id === g.me.member_id)?.amount || 0;
      const names = x.payers.map((p) => nameOf(g, p.member_id));
      const source =
        x.pool_amount === x.amount
          ? html`<span class="tag">Pool</span>Paid from the pool`
          : x.pool_amount > 0
            ? html`<span class="tag mixed">Pool + personal</span>${fmt(x.pool_amount, cur)} from pool, ${names.join(', ').replace(/\bYou\b/, 'you')} paid the rest`
            : html`${names.join(', ')} paid`;
      out.push(html`<li>
        <a class="ledger-row" href="#/g/${g.group.id}/expense/${x.id}">
          ${dateCell}
          <span>
            <span class="lr-title">${x.description}</span><br />
            <span class="lr-sub">${source}</span>
          </span>
          <span class="lr-amt">${fmt(x.amount, cur)}<span class="small muted">${mine ? `your share ${fmt(mine, cur)}` : 'not in this one'}</span></span>
        </a>
      </li>`);
    } else {
      const s = it.s;
      out.push(html`<li>
        <div class="ledger-row">
          ${dateCell}
          <span>
            <span class="lr-title">${nameOf(g, s.from_member)} paid ${nameOf(g, s.to_member)}</span><br />
            <span class="lr-sub">Payment to settle up${s.note ? ` · ${s.note}` : ''} ·
              <button class="linkbtn danger small" data-del-settlement="${s.id}">Delete</button></span>
          </span>
          <span class="lr-amt">${fmt(s.amount, cur)}</span>
        </div>
      </li>`);
    }
  }
  out.push(raw('</ul>'));
  return html`${out}
    <p style="margin-top:20px"><a href="/api/groups/${g.group.id}/export.csv" download>Download all as a spreadsheet (CSV)</a></p>`;
}

function tabBalances(g) {
  const cur = g.group.currency;
  const holder = holderOf(g);
  const rows = activeMembers(g)
    .concat(g.members.filter((m) => !m.active && m.net !== 0))
    .sort((a, b) => b.net - a.net);
  return html`
    ${g.pool && g.pool.balance > 0
      ? g.pool.status === 'open'
        ? html`<p class="callout pool" style="margin:12px 0">
            ${fmt(g.pool.balance, cur)} is still in the pool with ${holder.is_me ? 'you' : holder.name}. It still belongs to the people who
            put it in, so it is not counted as owed. Balances below only cover what has actually been spent. When the trip is over,
            close the pool to give the leftover back.
          </p>`
        : html`<p class="callout warn" style="margin:12px 0">
            The pool is closed with ${fmt(g.pool.balance, cur)} left, which ${holder.is_me ? 'you hold' : `${holder.name} holds`}.
            The suggested payments below hand it back.
          </p>`
      : ''}
    <ul class="ledger" aria-label="Balances per person">
      ${rows.map((m) => {
        const b = m.breakdown || {};
        const isHolder = g.pool && m.id === g.pool.holder_member_id;
        return html`<li class="balance-row">
          <span><strong>${m.is_me ? 'You' : m.name}</strong>${isHolder ? html` <span class="small muted">· holds the pool</span>` : ''}</span>
          <span class="num">${balanceWords(m.net, cur, m.is_me ? 'You' : '')}</span>
          <details>
            <summary>How this is worked out</summary>
            <dl class="facts">
              ${g.pool ? html`<dt>Put into the pool</dt><dd>${fmt(b.contributed - b.refunded, cur)}</dd>` : ''}
              <dt>Paid personally</dt><dd>${fmt(b.paidPersonal, cur)}</dd>
              <dt>Share of all expenses</dt><dd>−${fmt(b.share, cur)}</dd>
              ${b.settledOut ? html`<dt>Payments made</dt><dd>${fmt(b.settledOut, cur)}</dd>` : ''}
              ${b.settledIn ? html`<dt>Payments received</dt><dd>−${fmt(b.settledIn, cur)}</dd>` : ''}
              ${b.poolLeftShare ? html`<dt>Their part of money still in the pool</dt><dd>−${fmt(b.poolLeftShare, cur)}</dd>` : ''}
              ${isHolder && g.pool.status === 'closed' && g.pool.balance ? html`<dt>Pool cash still held</dt><dd>−${fmt(g.pool.balance, cur)}</dd>` : ''}
              <dt><strong>Balance</strong></dt><dd>${m.net > 0 ? '+' : m.net < 0 ? '−' : ''}${fmt(Math.abs(m.net), cur)}</dd>
            </dl>
          </details>
        </li>`;
      })}
    </ul>
    <h2 class="section-title">Suggested payments</h2>
    ${g.suggestions.length
      ? html`<p class="small muted">The fewest payments that settle everyone up.</p>
          <ul class="ledger">
            ${g.suggestions.map(
              (t) => html`<li class="transfer">
                <span>${nameOf(g, t.from)} → ${nameOf(g, t.to)}</span>
                <strong class="num">${fmt(t.amount, cur)}</strong>
                <a class="btn btn-small" href="#/g/${g.group.id}/settle?from=${t.from}&to=${t.to}&amount=${t.amount}">Record</a>
              </li>`
            )}
          </ul>`
      : html`<p class="muted">Everyone is settled up.</p>`}`;
}

function tabPool(g) {
  const cur = g.group.currency;
  const gid = g.group.id;
  if (!g.pool) {
    return html`<div class="empty">
      <h2>No pool in this group</h2>
      <p class="muted">A pool is money everyone puts in before the trip. One person holds it and pays for shared things.
        When it runs out, the last expense is split between whatever is left in the pool and the payer's own money.</p>
      ${g.me.role === 'admin' ? html`<a class="btn btn-primary" href="#/g/${gid}/pool/setup">Set up a pool</a>` : ''}
    </div>`;
  }
  const p = g.pool;
  const holder = holderOf(g);
  const manage = canManagePool(g);
  const firstDue = p.members.find((m) => m.target > m.contributed - m.refunded);
  const poolExpenses = g.expenses.filter((x) => x.pool_amount > 0);

  const statusOf = (m) => {
    const put = m.contributed - m.refunded;
    if (!m.target) return put > 0 ? { t: 'Put in', c: 'good' } : { t: 'No amount set', c: '' };
    if (put >= m.target) return put > m.target ? { t: 'Paid extra', c: 'good' } : { t: 'Paid in full', c: 'good' };
    if (put > 0) return { t: `Partly paid, ${fmt(m.target - put, cur)} to go`, c: 'warn' };
    return { t: 'Not paid yet', c: 'bad' };
  };

  const st = poolStatus(p);
  return html`
    <section style="margin-top:12px">
      <div class="mobile-only" style="margin-bottom:16px">
        <div class="row" style="justify-content:space-between">
          <p class="small muted">Left in the pool</p>
          <span class="status-text ${st.cls}">${st.text}</span>
        </div>
        <p class="pool-figure">${fmt(p.balance, cur)}</p>
        ${poolMeter(g)}
      </div>
      <p>
        <strong>${holder.is_me ? 'You hold' : `${holder.name} holds`}</strong> the pool money and pays shared expenses from it.
        ${p.status === 'closed' ? 'The pool is closed, so new expenses are paid personally.' : ''}
      </p>
      <h2 class="section-title">Who has put money in</h2>
      <div class="table-wrap">
        <table class="plain">
          <thead><tr><th scope="col">Person</th><th scope="col" class="num">Expected</th><th scope="col" class="num">Put in</th><th scope="col">Status</th></tr></thead>
          <tbody>
            ${p.members.map((m) => {
              const st = statusOf(m);
              const mem = g.members.find((x) => x.id === m.member_id);
              return html`<tr>
                <td>${nameOf(g, m.member_id)}${m.member_id === p.holder_member_id ? html`<br /><span class="muted">holder</span>` : ''}${mem && !mem.active ? html`<br /><span class="muted">left the group</span>` : ''}</td>
                <td class="num">${m.target ? fmt(m.target, cur) : '—'}</td>
                <td class="num">${fmt(m.contributed - m.refunded, cur)}</td>
                <td><span class="status-text ${st.c}">${st.t}</span></td>
              </tr>`;
            })}
          </tbody>
          <tfoot>
            <tr><th scope="row">Total</th><td class="num">${p.target_total ? fmt(p.target_total, cur) : '—'}</td><td class="num"><strong>${fmt(p.contributed - p.refunded, cur)}</strong></td><td></td></tr>
          </tfoot>
        </table>
      </div>

      ${manage && p.status === 'open'
        ? html`<form id="entry-form" class="panel" style="margin-top:20px" novalidate>
            <h2>Record pool money</h2>
            <p class="form-error" role="alert" hidden style="margin-top:12px"></p>
            <div class="seg" role="radiogroup" aria-label="Type" style="margin-top:12px">
              <label><input type="radio" name="kind" value="contribution" checked />Money received into the pool</label>
              <label><input type="radio" name="kind" value="refund" />Money given back from the pool</label>
            </div>
            <div class="two" style="margin-top:16px">
              <div class="field">
                <label for="e-member">Person</label>
                <select id="e-member" name="member_id">
                  ${p.members
                    .filter((m) => g.members.find((x) => x.id === m.member_id)?.active)
                    .map((m) => html`<option value="${m.member_id}" ${firstDue && firstDue.member_id === m.member_id ? raw('selected') : ''}>${nameOf(g, m.member_id)}</option>`)}
                </select>
              </div>
              <div class="field">
                <label for="e-amount">Amount (${cur})</label>
                <input id="e-amount" name="amount" inputmode="decimal" autocomplete="off" required value="${firstDue ? major(firstDue.target - (firstDue.contributed - firstDue.refunded)) : ''}" />
              </div>
            </div>
            <div class="two" style="margin-top:16px">
              <div class="field"><label for="e-date">Date</label><input id="e-date" name="date" type="date" value="${today()}" /></div>
              <div class="field"><label for="e-note">Note <span class="muted">(optional)</span></label><input id="e-note" name="note" maxlength="200" /></div>
            </div>
            <div class="form-actions"><button class="btn btn-primary btn-block" type="submit">Save</button></div>
          </form>`
        : ''}

      <h2 class="section-title">Pool history</h2>
      ${p.entries.length || poolExpenses.length
        ? html`<ul class="ledger">
            ${[
              ...p.entries.map((e) => ({ date: e.date, sort: e.id, e })),
              ...poolExpenses.map((x) => ({ date: x.date, sort: x.id, x })),
            ]
              .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.sort - a.sort))
              .map((it) =>
                it.e
                  ? html`<li class="transfer">
                      <span>
                        ${it.e.kind === 'contribution' ? `${nameOf(g, it.e.member_id)} put money in` : `Given back to ${nameOf(g, it.e.member_id)}`}
                        <br /><span class="small muted">${dayLabel(it.e.date)}${it.e.note ? ` · ${it.e.note}` : ''}</span>
                      </span>
                      <strong class="num ${it.e.kind === 'contribution' ? 'pos' : ''}">${it.e.kind === 'contribution' ? '+' : '−'}${fmt(it.e.amount, cur)}</strong>
                      ${manage ? html`<button class="linkbtn danger small" data-del-entry="${it.e.id}">Delete</button>` : html`<span></span>`}
                    </li>`
                  : html`<li class="transfer">
                      <span>
                        <a href="#/g/${gid}/expense/${it.x.id}">${it.x.description}</a>
                        <br /><span class="small muted">${dayLabel(it.x.date)}${it.x.pool_amount < it.x.amount ? ` · ${fmt(it.x.amount - it.x.pool_amount, cur)} more paid personally` : ''}</span>
                      </span>
                      <strong class="num">−${fmt(it.x.pool_amount, cur)}</strong>
                      <span></span>
                    </li>`
              )}
          </ul>`
        : html`<p class="muted">Nothing recorded yet.</p>`}

      ${manage
        ? html`<hr />
          <div class="row">
            ${g.me.role === 'admin' ? html`<a class="btn" href="#/g/${gid}/pool/edit">Change holder or people</a>` : ''}
            ${p.status === 'open'
              ? html`<button class="btn" id="close-pool">Close the pool</button>`
              : html`<button class="btn" id="reopen-pool">Reopen the pool</button>`}
          </div>`
        : ''}
    </section>`;
}

function tabPeople(g) {
  const gid = g.group.id;
  const code = g.group.invite_code;
  const link = inviteUrl(code);
  const admin = g.me.role === 'admin';
  const cur = g.group.currency;
  return html`
    <section class="panel invite" style="margin-top:12px" aria-labelledby="invite-h">
      <div class="invite-qr">
        <a href="#/g/${gid}/qr" class="qr-frame" aria-label="Show the QR code full screen">${raw(qrSvg(link, { label: `QR code to join ${g.group.name}` }))}</a>
        <a href="#/g/${gid}/qr" class="small">Show full screen</a>
      </div>
      <div class="invite-body">
        <h2 id="invite-h">Invite friends</h2>
        <p class="small muted" style="margin-top:6px">
          Friends scan the QR code with their phone camera, or open TripSplit, tap <strong>Join with a code</strong> and type the group code.
        </p>
        <p class="small muted" style="margin-top:14px">Group code</p>
        <p class="group-code">${prettyCode(code)}</p>
        <div class="row" style="gap:8px;margin-top:10px">
          <button class="btn btn-small" id="copy-code" type="button">Copy code</button>
          <button class="btn btn-small" id="save-qr" type="button">Save QR image</button>
          ${navigator.share ? html`<button class="btn btn-small" id="share-invite" type="button">Share link</button>` : ''}
        </div>
        <div class="invite-box" style="margin-top:14px">
          <label class="sr-only" for="invite">Invite link</label>
          <input id="invite" readonly value="${link}" />
          <button class="btn btn-small" id="copy-invite" type="button">Copy link</button>
        </div>
        <p class="hint">Anyone with the code, QR or link can join. People you added by name can pick their name when they join.</p>
        ${admin ? html`<button class="linkbtn small" id="reset-invite" style="margin-top:4px">Make a new code (the old code, QR and link stop working)</button>` : ''}
      </div>
    </section>
    <h2 class="section-title">People</h2>
    <ul class="ledger">
      ${activeMembers(g).map(
        (m) => html`<li class="transfer">
          <span>
            <strong>${m.is_me ? `${m.name} (you)` : m.name}</strong><br />
            <span class="small muted">
              ${m.role === 'admin' ? 'Admin · ' : ''}${m.joined ? 'Joined' : 'Not joined yet'}${g.pool && g.pool.holder_member_id === m.id ? ' · holds the pool' : ''}
            </span>
          </span>
          <span class="small num">${balanceWords(m.net, cur, m.is_me ? 'You' : '')}</span>
          <span class="row" style="gap:4px;justify-content:flex-end">
            ${admin && m.joined && !m.is_me
              ? html`<button class="linkbtn small" data-role="${m.id}" data-to="${m.role === 'admin' ? 'member' : 'admin'}">${m.role === 'admin' ? 'Remove admin' : 'Make admin'}</button>`
              : ''}
            ${m.is_me
              ? html`<button class="linkbtn danger small" data-remove="${m.id}" data-name="${m.name}" data-self="1">Leave</button>`
              : admin
                ? html`<button class="linkbtn danger small" data-remove="${m.id}" data-name="${m.name}">Remove</button>`
                : ''}
          </span>
        </li>`
      )}
    </ul>
    <form id="add-person" class="panel" style="margin-top:20px" novalidate>
      <h2>Add someone by name</h2>
      <p class="form-error" role="alert" hidden style="margin-top:12px"></p>
      <div class="field" style="margin-top:12px">
        <label for="p-name">Name</label>
        <input id="p-name" name="name" maxlength="60" required />
        <p class="hint">Useful for people who will not use the app. You can still add their expenses.</p>
      </div>
      <div class="form-actions"><button class="btn btn-block" type="submit">Add person</button></div>
    </form>
    ${admin
      ? html`<form id="edit-group" class="panel" style="margin-top:16px" novalidate>
          <h2>Group details</h2>
          <p class="form-error" role="alert" hidden style="margin-top:12px"></p>
          <div class="field" style="margin-top:12px"><label for="eg-name">Group name</label><input id="eg-name" name="name" maxlength="80" value="${g.group.name}" /></div>
          <div class="field"><label for="eg-desc">Description</label><input id="eg-desc" name="description" maxlength="300" value="${g.group.description}" /></div>
          <div class="form-actions"><button class="btn btn-block" type="submit">Save details</button></div>
        </form>`
      : ''}`;
}

function bindGroupTab(g, tab) {
  const gid = g.group.id;
  const refresh = () => viewGroup(gid, tab);

  $$('[data-del-settlement]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!(await ask({ title: 'Delete this payment?', body: 'Balances will go back to how they were before it.', ok: 'Delete', danger: true }))) return;
      await api('DELETE', `/groups/${gid}/settlements/${b.dataset.delSettlement}`).then(() => toast('Payment deleted'), (e) => toast(e.message, 'error'));
      refresh();
    })
  );

  if (tab === 'activity') {
    api('GET', `/groups/${gid}/activity`).then(
      ({ activity }) => {
        $('#activity').innerHTML = activity.length
          ? html`<ul class="ledger">${activity.map((a) => html`<li class="note-row"><span>${a.message}</span><span class="small muted">${ago(a.created_at)}</span></li>`)}</ul>`.s
          : html`<p class="muted">No activity yet.</p>`.s;
      },
      (e) => ($('#activity').textContent = e.message)
    );
  }

  if (tab === 'pool' && g.pool) {
    const ef = $('#entry-form');
    if (ef) {
      handleForm(ef, async (fd) => {
        const amount = parseMoney(fd.get('amount'));
        if (!(amount > 0)) throw new FormError('Enter an amount more than zero');
        await api('POST', `/groups/${gid}/pool/entries`, {
          kind: fd.get('kind'),
          member_id: Number(fd.get('member_id')),
          amount: fd.get('amount'),
          date: fd.get('date'),
          note: fd.get('note'),
        });
        toast('Saved');
        refresh();
      });
    }
    $$('[data-del-entry]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!(await ask({ title: 'Delete this pool entry?', ok: 'Delete', danger: true }))) return;
        await api('DELETE', `/groups/${gid}/pool/entries/${b.dataset.delEntry}`).then(() => toast('Deleted'), (e) => toast(e.message, 'error'));
        refresh();
      })
    );
    $('#close-pool')?.addEventListener('click', async () => {
      const cur = g.group.currency;
      const left = g.pool.balance;
      const choice = await ask({
        title: 'Close the pool?',
        body: left > 0 ? `${fmt(left, cur)} is still in the pool.` : 'New expenses will be paid personally after this.',
        ok: 'Close pool',
        options:
          left > 0
            ? [
                { value: 'refund', label: 'Give the leftover back now', hint: 'Recorded as refunds, split in proportion to what each person put in.' },
                { value: 'keep', label: 'Keep it in the balances', hint: 'The holder hands it back through the suggested settle-up payments.' },
              ]
            : null,
      });
      if (!choice) return;
      await api('POST', `/groups/${gid}/pool/close`, { mode: choice === true ? 'keep' : choice }).then(
        () => toast('Pool closed'),
        (e) => toast(e.message, 'error')
      );
      refresh();
    });
    $('#reopen-pool')?.addEventListener('click', async () => {
      await api('POST', `/groups/${gid}/pool/reopen`).then(() => toast('Pool reopened'), (e) => toast(e.message, 'error'));
      refresh();
    });
  }

  if (tab === 'people') {
    const inp = $('#invite');
    $('#copy-invite').addEventListener('click', () => copyText(inp.value, 'Invite link copied'));
    $('#copy-code').addEventListener('click', () => copyText(prettyCode(g.group.invite_code), 'Group code copied'));
    $('#save-qr').addEventListener('click', () => saveQrImage(g));
    $('#share-invite')?.addEventListener('click', () =>
      navigator
        .share({ title: g.group.name, text: `Join "${g.group.name}" on TripSplit. Group code: ${prettyCode(g.group.invite_code)}`, url: inp.value })
        .catch(() => {})
    );
    $('#reset-invite')?.addEventListener('click', async () => {
      const ok = await ask({
        title: 'Make a new group code?',
        body: 'The current code, QR code and link stop working. People already in the group stay in it.',
        ok: 'Make new code',
      });
      if (!ok) return;
      await api('POST', `/groups/${gid}/invite/reset`).then(() => toast('New code ready'), (e) => toast(e.message, 'error'));
      refresh();
    });
    $$('[data-role]').forEach((b) =>
      b.addEventListener('click', async () => {
        await api('PATCH', `/groups/${gid}/members/${b.dataset.role}`, { role: b.dataset.to }).catch((e) => toast(e.message, 'error'));
        refresh();
      })
    );
    $$('[data-remove]').forEach((b) =>
      b.addEventListener('click', async () => {
        const self = !!b.dataset.self;
        const ok = await ask({
          title: self ? 'Leave this group?' : `Remove ${b.dataset.name}?`,
          body: 'Only possible when the balance is settled. Past expenses stay as they are.',
          ok: self ? 'Leave group' : 'Remove',
          danger: true,
        });
        if (!ok) return;
        try {
          await api('DELETE', `/groups/${gid}/members/${b.dataset.remove}`);
          toast(self ? 'You left the group' : 'Removed');
          if (self) return go('#/');
        } catch (e) {
          toast(e.message, 'error');
        }
        refresh();
      })
    );
    handleForm($('#add-person'), async (fd) => {
      await api('POST', `/groups/${gid}/members`, { name: fd.get('name') });
      toast('Added');
      refresh();
    });
    const eg = $('#edit-group');
    if (eg)
      handleForm(eg, async (fd) => {
        await api('PATCH', `/groups/${gid}`, { name: fd.get('name'), description: fd.get('description') });
        toast('Saved');
        refresh();
      });
  }
}

// ---------- views: pool setup / edit ----------
async function viewPoolSetup(gid, edit) {
  const g = await loadGroup(gid);
  const cur = g.group.currency;
  if (g.me.role !== 'admin') throw new ApiError('Only a group admin can set up the pool', 403);
  if (!edit && g.pool) return go(`#/g/${gid}/pool`);
  if (edit && !g.pool) return go(`#/g/${gid}/pool/setup`);
  const people = activeMembers(g);
  const inPool = new Map((g.pool?.members || []).map((m) => [m.member_id, m]));
  const locked = new Set((g.pool?.members || []).filter((m) => m.contributed || m.refunded).map((m) => m.member_id));
  const holderId = g.pool ? g.pool.holder_member_id : g.me.member_id;

  render(html`
    <a class="back" href="#/g/${gid}/pool">← ${g.group.name}</a>
    <div class="narrow">
      <h1>${edit ? 'Edit the pool' : 'Set up a shared pool'}</h1>
      <p class="muted" style="margin-top:8px">
        Everyone puts money in before the trip. One person holds it and pays for shared things like the hotel and car.
        Pool contributions count towards each person's share, so nobody pays twice.
      </p>
      <form id="pool-form" class="panel" style="margin-top:16px" novalidate>
        <p class="form-error" role="alert" hidden></p>
        <div class="field">
          <label for="each">Each person puts in (${cur})</label>
          <div class="row" style="flex-wrap:nowrap">
            <input id="each" inputmode="decimal" autocomplete="off" placeholder="4000" />
            <button type="button" class="btn" id="apply-each" style="flex:none">Apply to all</button>
          </div>
          <p class="hint">You can change the amount for anyone below.</p>
        </div>
        <fieldset class="fieldset">
          <legend>Who is in the pool</legend>
          <div class="people">
            ${people.map((m) => {
              const pm = inPool.get(m.id);
              const checked = edit ? !!pm : true;
              return html`<div class="person">
                <label class="checkline">
                  <input type="checkbox" name="in" value="${m.id}" ${checked ? raw('checked') : ''} ${locked.has(m.id) ? raw('disabled') : ''} />
                  <span>${m.is_me ? `${m.name} (you)` : m.name}${locked.has(m.id) ? html`<span class="small muted"> · has paid in</span>` : ''}</span>
                </label>
                <span>
                  <label class="sr-only" for="t${m.id}">Amount for ${m.name}</label>
                  <input type="text" id="t${m.id}" data-target="${m.id}" inputmode="decimal" autocomplete="off" value="${pm && pm.target ? major(pm.target) : ''}" placeholder="0" />
                </span>
              </div>`;
            })}
          </div>
          <p class="summary-line" id="pool-total" aria-live="polite"></p>
        </fieldset>
        <div class="field">
          <label for="holder">Who holds the money</label>
          <select id="holder" name="holder"></select>
          <p class="hint">${edit ? 'If this changes, the old holder hands the remaining pool cash to the new one.' : 'This person pays shared expenses from the pool. They also put in their own share.'}</p>
        </div>
        <div class="field">
          <label for="low">Warn everyone when the pool drops to (%)</label>
          <input id="low" name="low" type="number" min="0" max="90" step="5" value="${g.pool ? g.pool.low_threshold_pct : 20}" />
        </div>
        ${edit
          ? ''
          : html`<label class="checkline" style="margin-top:16px">
              <input type="checkbox" name="paid" />
              <span>Everyone has already handed over their amount</span>
            </label>
            <p class="hint" style="margin-top:0">Records a contribution for each person now. Leave unticked to record them as money comes in.</p>`}
        <div class="form-actions">
          <button class="btn btn-primary btn-block" type="submit">${edit ? 'Save changes' : 'Create pool'}</button>
          ${edit && !g.pool.entries.length && !g.expenses.some((x) => x.pool_amount) ? html`<button type="button" class="btn btn-danger btn-block" id="delete-pool">Remove the pool</button>` : ''}
          <a class="btn btn-block" href="#/g/${gid}">Cancel</a>
        </div>
      </form>
    </div>`);

  const form = $('#pool-form');
  const holderSel = $('#holder');
  const sync = () => {
    const ids = $$('input[name=in]', form)
      .filter((c) => c.checked)
      .map((c) => Number(c.value));
    const keep = Number(holderSel.value) || holderId;
    holderSel.innerHTML = people
      .filter((m) => ids.includes(m.id))
      .map((m) => html`<option value="${m.id}" ${m.id === keep ? raw('selected') : ''}>${m.is_me ? `${m.name} (you)` : m.name}</option>`.s)
      .join('');
    let total = 0;
    let bad = false;
    for (const id of ids) {
      const v = $(`[data-target="${id}"]`).value.trim();
      if (!v) continue;
      const n = parseMoney(v);
      if (Number.isNaN(n)) bad = true;
      else total += n;
    }
    for (const inp of $$('[data-target]', form)) inp.disabled = !ids.includes(Number(inp.dataset.target));
    $('#pool-total').textContent = bad
      ? 'One of the amounts is not a valid number.'
      : `${ids.length} ${ids.length === 1 ? 'person' : 'people'} · pool will be ${fmt(total, cur)}`;
    $('#pool-total').className = 'summary-line ' + (bad ? 'off' : 'ok');
  };
  form.addEventListener('input', sync);
  form.addEventListener('change', sync);
  $('#apply-each').addEventListener('click', () => {
    const v = $('#each').value.trim();
    if (Number.isNaN(parseMoney(v))) return toast('Enter a valid amount first', 'error');
    $$('[data-target]', form).forEach((i) => {
      if (!i.disabled) i.value = v;
    });
    sync();
  });
  sync();

  $('#delete-pool')?.addEventListener('click', async () => {
    if (!(await ask({ title: 'Remove the pool?', ok: 'Remove', danger: true }))) return;
    await api('DELETE', `/groups/${gid}/pool`).then(() => toast('Pool removed'), (e) => toast(e.message, 'error'));
    go(`#/g/${gid}`);
  });

  handleForm(form, async (fd) => {
    const ids = $$('input[name=in]', form)
      .filter((c) => c.checked)
      .map((c) => Number(c.value));
    if (!ids.length) throw new FormError('Choose at least one person for the pool');
    const members = ids.map((id) => {
      const v = $(`[data-target="${id}"]`).value.trim();
      if (v && Number.isNaN(parseMoney(v))) throw new FormError('One of the amounts is not a valid number');
      return { member_id: id, target: v };
    });
    const body = { members, holder_member_id: Number(holderSel.value), low_threshold_pct: Number(fd.get('low')) };
    if (edit) {
      await api('PATCH', `/groups/${gid}/pool`, body);
      toast('Pool updated');
    } else {
      await api('POST', `/groups/${gid}/pool`, body);
      if (fd.get('paid')) {
        for (const m of members) {
          if (m.target && parseMoney(m.target) > 0) {
            await api('POST', `/groups/${gid}/pool/entries`, { kind: 'contribution', member_id: m.member_id, amount: m.target, date: today() });
          }
        }
      }
      toast('Pool created');
    }
    go(`#/g/${gid}/pool`);
  });
}

// ---------- views: expense form ----------
async function viewExpenseForm(gid, eid) {
  const g = await loadGroup(gid);
  const cur = g.group.currency;
  const existing = eid ? g.expenses.find((x) => x.id === Number(eid)) : null;
  if (eid && !existing) throw new ApiError('That expense was not found. It may have been deleted.', 404);

  const people = g.members.filter(
    (m) => m.active || existing?.splits.some((s) => s.member_id === m.id) || existing?.payers.some((p) => p.member_id === m.id)
  );
  const pool = g.pool;
  const prevPool = existing ? existing.pool_amount : 0;
  const available = pool ? (pool.status === 'open' ? pool.balance + prevPool : prevPool) : 0;
  const showFunding = !!pool && (pool.status === 'open' || prevPool > 0);
  const holder = holderOf(g);

  let funding = 'personal';
  if (existing) funding = existing.pool_amount === 0 ? 'personal' : existing.pool_amount === existing.amount ? 'pool' : 'custom';
  else if (showFunding && available > 0) funding = 'pool';

  const method = existing ? existing.split_method : 'equal';
  const splitIn = new Map((existing?.splits || []).map((s) => [s.member_id, s]));
  const payerIn = new Map((existing?.payers || []).map((p) => [p.member_id, p.amount]));
  const multiPay = (existing?.payers.length || 0) > 1;
  const defaultPayer = existing?.payers[0]?.member_id ?? (funding === 'pool' && holder ? holder.id : g.me.member_id);
  const inputVal = (m) => {
    const s = splitIn.get(m.id);
    if (!s || s.input == null) return '';
    return method === 'exact' ? major(s.input) : String(+Number(s.input).toFixed(4));
  };
  const mName = (m) => (m.is_me ? `${m.name} (you)` : m.name);

  render(html`
    <a class="back" href="#/g/${gid}${existing ? `/expense/${existing.id}` : ''}">← ${existing ? 'Back to expense' : g.group.name}</a>
    <div class="narrow">
      <h1>${existing ? 'Edit expense' : 'Add an expense'}</h1>
      <form id="x-form" class="panel" style="margin-top:16px" novalidate>
        <p class="form-error" role="alert" hidden></p>
        <div class="field">
          <label for="x-desc">What was it for?</label>
          <input id="x-desc" name="description" maxlength="120" required value="${existing?.description ?? ''}" placeholder="Hotel booking" />
        </div>
        <div class="field">
          <label for="x-amount">Amount (${cur})</label>
          <input id="x-amount" name="amount" class="amount-input" inputmode="decimal" autocomplete="off" required value="${existing ? major(existing.amount) : ''}" placeholder="0" />
        </div>
        <div class="two" style="margin-top:18px">
          <div class="field"><label for="x-date">Date</label><input id="x-date" name="date" type="date" value="${existing?.date ?? today()}" /></div>
          <div class="field">
            <label for="x-cat">Category</label>
            <select id="x-cat" name="category">
              ${g.categories.map((c) => html`<option value="${c}" ${c === (existing?.category ?? 'general') ? raw('selected') : ''}>${CATEGORY_LABELS[c] ?? c}</option>`)}
            </select>
          </div>
        </div>

        ${showFunding
          ? html`<fieldset class="fieldset" style="margin-top:22px">
              <legend>Paid from</legend>
              <div class="choices">
                <label class="choice">
                  <input type="radio" name="funding" value="pool" ${funding === 'pool' ? raw('checked') : ''} />
                  <strong>The pool</strong>
                  <span class="hint">${fmt(available, cur)} available${holder ? `, held by ${holder.is_me ? 'you' : holder.name}` : ''}. If it is not enough, the rest is paid personally.</span>
                </label>
                <label class="choice">
                  <input type="radio" name="funding" value="personal" ${funding === 'personal' ? raw('checked') : ''} />
                  <strong>Paid personally</strong>
                  <span class="hint">Someone paid from their own pocket. The pool is not touched.</span>
                </label>
                <label class="choice">
                  <input type="radio" name="funding" value="custom" ${funding === 'custom' ? raw('checked') : ''} />
                  <strong>Part pool, part personal</strong>
                  <span class="hint">Choose exactly how much came out of the pool.</span>
                </label>
              </div>
              <div class="field" id="custom-pool" style="margin-top:12px" ${funding === 'custom' ? '' : raw('hidden')}>
                <label for="x-pool">Amount from the pool (${cur})</label>
                <input id="x-pool" name="pool_amount" inputmode="decimal" autocomplete="off" value="${funding === 'custom' ? major(prevPool) : ''}" />
              </div>
              <p class="callout pool" id="funding-summary" style="margin-top:12px" aria-live="polite"></p>
            </fieldset>`
          : pool
            ? html`<p class="callout" style="margin-top:18px">The pool is closed, so this is recorded as paid personally.</p>`
            : ''}

        <fieldset class="fieldset" id="payer-block" style="margin-top:22px">
          <legend id="payer-legend">Paid by</legend>
          <div id="single-pay">
            <label class="sr-only" for="x-payer">Who paid</label>
            <select id="x-payer">
              ${people.map((m) => html`<option value="${m.id}" ${m.id === defaultPayer ? raw('selected') : ''}>${mName(m)}</option>`)}
            </select>
          </div>
          <div id="multi-pay" class="people" ${multiPay ? '' : raw('hidden')}>
            ${people.map(
              (m) => html`<div class="person">
                <label for="pay${m.id}">${mName(m)}</label>
                <input type="text" id="pay${m.id}" data-pay="${m.id}" inputmode="decimal" autocomplete="off" placeholder="0" value="${payerIn.has(m.id) && multiPay ? major(payerIn.get(m.id)) : ''}" />
              </div>`
            )}
          </div>
          <button type="button" class="linkbtn small" id="toggle-multi" style="margin-top:6px">${multiPay ? 'One person paid' : 'More than one person paid'}</button>
          <p class="summary-line" id="pay-summary" aria-live="polite"></p>
        </fieldset>

        <fieldset class="fieldset" style="margin-top:22px">
          <legend>Split</legend>
          <div class="seg" role="radiogroup" aria-label="Split method">
            ${[
              ['equal', 'Equally'],
              ['exact', 'Exact amounts'],
              ['percent', 'Percentages'],
              ['shares', 'Shares'],
            ].map(([k, l]) => html`<label><input type="radio" name="split_method" value="${k}" ${k === method ? raw('checked') : ''} />${l}</label>`)}
          </div>
          <div class="people" style="margin-top:10px">
            ${people.map((m) => {
              const on = existing ? splitIn.has(m.id) : m.active;
              return html`<div class="person" data-person="${m.id}">
                <label class="checkline">
                  <input type="checkbox" data-include="${m.id}" ${on ? raw('checked') : ''} />
                  <span>${mName(m)}</span>
                </label>
                <span>
                  <label class="sr-only" for="sv${m.id}">Value for ${m.name}</label>
                  <input type="text" id="sv${m.id}" data-split="${m.id}" inputmode="decimal" autocomplete="off" placeholder="0" value="${method !== 'equal' ? inputVal(m) : ''}" />
                  <span class="calc" data-calc="${m.id}"></span>
                </span>
              </div>`;
            })}
          </div>
          <p class="summary-line" id="split-summary" aria-live="polite"></p>
        </fieldset>

        <div class="field" style="margin-top:22px">
          <label for="x-notes">Notes <span class="muted">(optional)</span></label>
          <textarea id="x-notes" name="notes" maxlength="500">${existing?.notes ?? ''}</textarea>
        </div>

        <div class="form-actions">
          <button class="btn btn-primary btn-block" type="submit">${existing ? 'Save changes' : 'Add expense'}</button>
          <a class="btn btn-block" href="#/g/${gid}${existing ? `/expense/${existing.id}` : ''}">Cancel</a>
        </div>
      </form>
    </div>`);

  const form = $('#x-form');
  let multi = multiPay;
  let payerTouched = !!existing;

  const read = () => {
    const amount = parseMoney($('#x-amount').value);
    const f = showFunding ? $('input[name=funding]:checked', form).value : 'personal';
    let poolAmt = 0;
    let poolErr = '';
    if (Number.isFinite(amount) && amount > 0) {
      if (f === 'pool') poolAmt = Math.min(amount, available);
      if (f === 'custom') {
        const v = $('#x-pool').value.trim();
        poolAmt = v ? parseMoney(v) : 0;
        if (Number.isNaN(poolAmt)) poolErr = 'Pool amount is not a valid number';
        else if (poolAmt > amount) poolErr = 'Pool amount is more than the expense';
        else if (poolAmt > available) poolErr = `The pool only has ${fmt(available, cur)}`;
      }
    }
    const splitMethod = $('input[name=split_method]:checked', form).value;
    return { amount, f, poolAmt: Number.isNaN(poolAmt) ? 0 : poolAmt, poolErr, splitMethod };
  };

  const update = () => {
    const { amount, f, poolAmt, poolErr, splitMethod } = read();
    const okAmount = Number.isFinite(amount) && amount > 0;
    const rest = okAmount ? amount - poolAmt : 0;

    // funding summary
    if (showFunding) {
      $('#custom-pool').hidden = f !== 'custom';
      const box = $('#funding-summary');
      const payerName = multi ? 'the people below' : nameOf(g, Number($('#x-payer').value)).replace(/^You$/, 'you');
      if (!okAmount) {
        box.textContent = 'Enter the amount to see how it is paid.';
        box.className = 'callout';
      } else if (poolErr) {
        box.textContent = poolErr;
        box.className = 'callout bad';
      } else if (f === 'personal') {
        box.textContent = `${fmt(amount, cur)} paid personally. The pool stays at ${fmt(available, cur)}.`;
        box.className = 'callout';
      } else if (rest > 0) {
        box.textContent =
          f === 'pool'
            ? `The pool only has ${fmt(available, cur)}. ${fmt(poolAmt, cur)} comes from the pool and the other ${fmt(rest, cur)} is paid personally by ${payerName}.`
            : `${fmt(poolAmt, cur)} from the pool and ${fmt(rest, cur)} paid personally by ${payerName}. Pool left: ${fmt(available - poolAmt, cur)}.`;
        box.className = f === 'pool' ? 'callout warn' : 'callout pool';
      } else {
        box.textContent = `All ${fmt(amount, cur)} comes from the pool. Pool left after this: ${fmt(available - poolAmt, cur)}.`;
        box.className = 'callout pool';
      }
      if (!payerTouched && !multi && holder) {
        $('#x-payer').value = f === 'personal' ? g.me.member_id : holder.id;
      }
    }

    // payer block
    const block = $('#payer-block');
    block.hidden = okAmount && rest === 0 && f !== 'personal';
    $('#payer-legend').textContent = poolAmt > 0 ? `Who paid the ${okAmount ? fmt(rest, cur) : ''} not covered by the pool?` : 'Paid by';
    $('#single-pay').hidden = multi;
    $('#multi-pay').hidden = !multi;
    $('#toggle-multi').textContent = multi ? 'One person paid' : 'More than one person paid';
    const ps = $('#pay-summary');
    if (multi && okAmount) {
      let sum = 0;
      let bad = false;
      for (const i of $$('[data-pay]', form)) {
        const v = i.value.trim();
        if (!v) continue;
        const n = parseMoney(v);
        if (Number.isNaN(n)) bad = true;
        else sum += n;
      }
      const diff = rest - sum;
      ps.textContent = bad ? 'One of the amounts is not a valid number.' : diff === 0 ? `Adds up to ${fmt(rest, cur)}.` : diff > 0 ? `${fmt(diff, cur)} still to assign.` : `${fmt(-diff, cur)} too much.`;
      ps.className = 'summary-line ' + (!bad && diff === 0 ? 'ok' : 'off');
    } else ps.textContent = '';

    // split block
    let entries = [];
    const rows = people.map((m) => ({
      id: m.id,
      on: $(`[data-include="${m.id}"]`).checked,
      raw: $(`[data-split="${m.id}"]`).value.trim(),
    }));
    for (const r of rows) {
      const inp = $(`[data-split="${r.id}"]`);
      const chk = $(`[data-include="${r.id}"]`);
      inp.hidden = splitMethod === 'equal';
      chk.closest('label').querySelector('input').hidden = splitMethod !== 'equal';
      inp.placeholder = splitMethod === 'percent' ? '%' : splitMethod === 'shares' ? 'shares' : '0';
    }
    const ss = $('#split-summary');
    let calc = new Map();
    let msg = '';
    let good = false;
    if (splitMethod === 'equal') {
      entries = rows.filter((r) => r.on);
      if (okAmount && entries.length) {
        const parts = allocate(amount, entries.map(() => 1));
        entries.forEach((e, i) => calc.set(e.id, parts[i]));
        msg = `${fmt(parts[0], cur)} each, ${entries.length} ${entries.length === 1 ? 'person' : 'people'}`;
        good = true;
      } else msg = entries.length ? '' : 'Choose at least one person.';
    } else {
      const nums = rows.map((r) => ({ id: r.id, v: r.raw === '' ? 0 : splitMethod === 'exact' ? parseMoney(r.raw) : Number(r.raw) }));
      const bad = nums.some((n) => Number.isNaN(n.v) || n.v < 0);
      if (bad) msg = 'One of the values is not a valid number.';
      else if (splitMethod === 'exact') {
        const sum = nums.reduce((a, n) => a + n.v, 0);
        nums.forEach((n) => n.v && calc.set(n.id, n.v));
        if (okAmount) {
          const diff = amount - sum;
          msg = diff === 0 ? `Adds up to ${fmt(amount, cur)}.` : diff > 0 ? `${fmt(diff, cur)} still to assign.` : `${fmt(-diff, cur)} too much.`;
          good = diff === 0;
        }
      } else {
        const sum = nums.reduce((a, n) => a + n.v, 0);
        if (okAmount && sum > 0) {
          const parts = allocate(amount, nums.map((n) => n.v));
          nums.forEach((n, i) => n.v && calc.set(n.id, parts[i]));
        }
        if (splitMethod === 'percent') {
          const left = +(100 - sum).toFixed(2);
          msg = Math.abs(left) <= 0.01 ? 'Adds up to 100%.' : left > 0 ? `${left}% still to assign.` : `${-left}% too much.`;
          good = Math.abs(left) <= 0.01;
        } else {
          msg = sum > 0 ? `${+sum.toFixed(2)} shares in total.` : 'Give at least one person a share.';
          good = sum > 0;
        }
      }
    }
    for (const m of people) {
      const c = $(`[data-calc="${m.id}"]`);
      const v = calc.get(m.id);
      c.textContent = splitMethod === 'exact' ? '' : v ? fmt(v, cur) : '';
    }
    ss.textContent = msg;
    ss.className = 'summary-line ' + (good ? 'ok' : 'off');
  };

  form.addEventListener('input', update);
  form.addEventListener('change', (e) => {
    if (e.target.id === 'x-payer') payerTouched = true;
    update();
  });
  $('#toggle-multi').addEventListener('click', () => {
    multi = !multi;
    payerTouched = true;
    update();
  });
  update();

  handleForm(form, async (fd) => {
    const { amount, f, poolAmt, poolErr, splitMethod } = read();
    if (!fd.get('description').trim()) throw new FormError('Add a short description');
    if (!(amount > 0)) throw new FormError('Enter an amount more than zero');
    if (poolErr) throw new FormError(poolErr);
    const rest = amount - poolAmt;
    let payers = [];
    if (rest > 0) {
      if (multi) {
        payers = $$('[data-pay]', form)
          .filter((i) => i.value.trim())
          .map((i) => ({ member_id: Number(i.dataset.pay), amount: i.value.trim() }));
        if (!payers.length) throw new FormError('Enter how much each person paid');
      } else payers = [{ member_id: Number($('#x-payer').value) }];
    }
    let splits;
    if (splitMethod === 'equal') {
      splits = people.filter((m) => $(`[data-include="${m.id}"]`).checked).map((m) => ({ member_id: m.id }));
    } else {
      splits = people
        .map((m) => ({ member_id: m.id, value: $(`[data-split="${m.id}"]`).value.trim() }))
        .filter((s) => s.value !== '' && Number(s.value.replace(/,/g, '')) > 0);
    }
    if (!splits.length) throw new FormError('Choose who this is split between');
    const body = {
      description: fd.get('description'),
      amount: $('#x-amount').value.trim(),
      date: fd.get('date'),
      category: fd.get('category'),
      notes: fd.get('notes'),
      funding: f,
      pool_amount: f === 'custom' ? $('#x-pool').value.trim() : undefined,
      payers,
      split_method: splitMethod,
      splits,
    };
    if (existing) {
      await api('PUT', `/groups/${gid}/expenses/${existing.id}`, body);
      toast('Expense updated');
      go(`#/g/${gid}/expense/${existing.id}`);
    } else {
      await api('POST', `/groups/${gid}/expenses`, body);
      toast('Expense added');
      go(`#/g/${gid}`);
    }
  });
}

// ---------- views: expense detail ----------
async function viewExpense(gid, eid) {
  const g = await loadGroup(gid);
  const cur = g.group.currency;
  const x = g.expenses.find((e) => e.id === Number(eid));
  if (!x) throw new ApiError('That expense was not found. It may have been deleted.', 404);
  const holder = holderOf(g);
  const methodText = { equal: 'split equally', exact: 'split by exact amounts', percent: 'split by percentage', shares: 'split by shares' }[x.split_method];

  render(html`
    <a class="back" href="#/g/${gid}">← ${g.group.name}</a>
    <div class="narrow">
      <p class="muted small">${CATEGORY_LABELS[x.category] ?? x.category} · ${dayLabel(x.date)}</p>
      <h1 style="margin-top:4px">${x.description}</h1>
      <p class="detail-amount" style="margin-top:8px">${fmt(x.amount, cur)}</p>

      <section class="panel" style="margin-top:20px">
        <h2>How it was paid</h2>
        <dl class="facts" style="font-size:1rem">
          ${x.pool_amount ? html`<dt>From the pool${holder ? ` (held by ${holder.is_me ? 'you' : holder.name})` : ''}</dt><dd>${fmt(x.pool_amount, cur)}</dd>` : ''}
          ${x.payers.map((p) => html`<dt>${nameOf(g, p.member_id)} paid personally</dt><dd>${fmt(p.amount, cur)}</dd>`)}
        </dl>
      </section>

      <section class="panel">
        <h2>Who it is for <span class="muted small" style="font-weight:400">· ${methodText}</span></h2>
        <dl class="facts" style="font-size:1rem">
          ${x.splits.filter((s) => s.amount > 0).map((s) => html`<dt>${nameOf(g, s.member_id)}${x.split_method === 'percent' ? ` (${+s.input}%)` : x.split_method === 'shares' ? ` (${+s.input} share${+s.input === 1 ? '' : 's'})` : ''}</dt><dd>${fmt(s.amount, cur)}</dd>`)}
        </dl>
      </section>

      ${x.notes ? html`<section class="panel"><h2>Notes</h2><p style="margin-top:8px;white-space:pre-wrap">${x.notes}</p></section>` : ''}

      <p class="small muted" style="margin-top:16px">
        Added by ${x.created_by_name} ${ago(x.created_at)}${x.updated_at ? ` · edited by ${x.updated_by_name} ${ago(x.updated_at)}` : ''}
      </p>
      <div class="form-actions">
        <a class="btn btn-primary btn-block" href="#/g/${gid}/expense/${x.id}/edit">Edit</a>
        <button class="btn btn-danger btn-block" id="del-x">Delete expense</button>
      </div>
    </div>`);

  $('#del-x').addEventListener('click', async () => {
    const ok = await ask({
      title: 'Delete this expense?',
      body: x.pool_amount ? `${fmt(x.pool_amount, cur)} goes back into the pool and balances are recalculated.` : 'Balances are recalculated.',
      ok: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('DELETE', `/groups/${gid}/expenses/${x.id}`);
      toast('Expense deleted');
      go(`#/g/${gid}`);
    } catch (e) {
      toast(e.message, 'error');
    }
  });
}

// ---------- views: settle up ----------
async function viewSettle(gid, query) {
  const g = await loadGroup(gid);
  const cur = g.group.currency;
  const people = activeMembers(g);
  const mine = g.suggestions.find((t) => t.from === g.me.member_id || t.to === g.me.member_id);
  const pre = query.get('from')
    ? { from: Number(query.get('from')), to: Number(query.get('to')), amount: Number(query.get('amount')) }
    : mine || { from: g.me.member_id, to: people.find((m) => m.id !== g.me.member_id)?.id, amount: 0 };
  const opt = (sel) => people.map((m) => html`<option value="${m.id}" ${m.id === sel ? raw('selected') : ''}>${m.is_me ? `${m.name} (you)` : m.name}</option>`);

  render(html`
    <a class="back" href="#/g/${gid}/balances">← ${g.group.name}</a>
    <div class="narrow">
      <h1>Record a payment</h1>
      <p class="muted" style="margin-top:8px">Use this when someone pays another person back in cash, UPI or a bank transfer.</p>
      ${g.suggestions.length
        ? html`<section class="panel" style="margin-top:16px">
            <h2>Suggested</h2>
            <ul class="ledger" style="margin-top:6px">
              ${g.suggestions.map(
                (t) => html`<li class="transfer">
                  <span>${nameOf(g, t.from)} → ${nameOf(g, t.to)}</span>
                  <strong class="num">${fmt(t.amount, cur)}</strong>
                  <button class="btn btn-small" type="button" data-fill="${t.from},${t.to},${t.amount}">Use</button>
                </li>`
              )}
            </ul>
          </section>`
        : html`<p class="callout" style="margin-top:16px">Everyone is settled up. You can still record a payment.</p>`}
      <form id="settle-form" class="panel" style="margin-top:16px" novalidate>
        <p class="form-error" role="alert" hidden></p>
        <div class="two">
          <div class="field"><label for="s-from">Who paid</label><select id="s-from" name="from">${opt(pre.from)}</select></div>
          <div class="field"><label for="s-to">Who received it</label><select id="s-to" name="to">${opt(pre.to)}</select></div>
        </div>
        <div class="field" style="margin-top:18px">
          <label for="s-amount">Amount (${cur})</label>
          <input id="s-amount" name="amount" class="amount-input" inputmode="decimal" autocomplete="off" value="${pre.amount ? major(pre.amount) : ''}" />
        </div>
        <div class="two" style="margin-top:18px">
          <div class="field"><label for="s-date">Date</label><input id="s-date" name="date" type="date" value="${today()}" /></div>
          <div class="field"><label for="s-note">Note <span class="muted">(optional)</span></label><input id="s-note" name="note" maxlength="200" placeholder="UPI" /></div>
        </div>
        <div class="form-actions">
          <button class="btn btn-primary btn-block" type="submit">Save payment</button>
          <a class="btn btn-block" href="#/g/${gid}/balances">Cancel</a>
        </div>
      </form>
    </div>`);

  $$('[data-fill]').forEach((b) =>
    b.addEventListener('click', () => {
      const [f, t, a] = b.dataset.fill.split(',').map(Number);
      $('#s-from').value = f;
      $('#s-to').value = t;
      $('#s-amount').value = major(a);
      $('#s-amount').focus();
    })
  );
  handleForm($('#settle-form'), async (fd) => {
    if (fd.get('from') === fd.get('to')) throw new FormError('Choose two different people');
    if (!(parseMoney(fd.get('amount')) > 0)) throw new FormError('Enter an amount more than zero');
    await api('POST', `/groups/${gid}/settlements`, {
      from_member: Number(fd.get('from')),
      to_member: Number(fd.get('to')),
      amount: fd.get('amount'),
      date: fd.get('date'),
      note: fd.get('note'),
    });
    toast('Payment recorded');
    go(`#/g/${gid}/balances`);
  });
}

// ---------- views: QR full screen ----------
async function viewQr(gid) {
  const g = await loadGroup(gid);
  const code = g.group.invite_code;
  const link = inviteUrl(code);
  render(html`
    <a class="back" href="#/g/${gid}/people">← ${g.group.name}</a>
    <section class="qr-page">
      <h1>Join ${g.group.name}</h1>
      <p class="muted" style="margin-top:6px">Point your phone camera at the code.</p>
      <div class="qr-frame qr-big">${raw(qrSvg(link, { label: `QR code to join ${g.group.name}` }))}</div>
      <p class="small muted">Or open TripSplit, tap <strong>Join with a code</strong> and enter</p>
      <p class="group-code big">${prettyCode(code)}</p>
      <div class="row" style="justify-content:center;gap:8px;margin-top:16px">
        <button class="btn" id="save-qr" type="button">Save QR image</button>
        <button class="btn" id="copy-code" type="button">Copy code</button>
        ${navigator.share ? html`<button class="btn" id="share-invite" type="button">Share link</button>` : ''}
      </div>
    </section>`);
  $('#save-qr').addEventListener('click', () => saveQrImage(g));
  $('#copy-code').addEventListener('click', () => copyText(prettyCode(code), 'Group code copied'));
  $('#share-invite')?.addEventListener('click', () =>
    navigator.share({ title: g.group.name, text: `Join "${g.group.name}" on TripSplit. Group code: ${prettyCode(code)}`, url: link }).catch(() => {})
  );
}

// ---------- views: join with a code ----------
function viewJoinCode() {
  render(html`
    <a class="back" href="#/">← Your groups</a>
    <div class="narrow auth" style="margin-top:2vh">
      <h1>Join with a code</h1>
      <p class="auth-intro">Ask someone in the group for the 8-character group code. It is on the group's People tab, under the QR code.</p>
      <form id="code-form" class="panel" novalidate>
        <p class="form-error" role="alert" hidden></p>
        <div class="field">
          <label for="code">Group code</label>
          <input id="code" name="code" class="code-input" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="ABCD-EFGH" required />
          <p class="hint">Capitals and the dash are optional. Scanning the QR code with your camera works too.</p>
        </div>
        <div class="form-actions"><button class="btn btn-primary btn-block" type="submit">Find group</button></div>
      </form>
    </div>`);
  const inp = $('#code');
  inp.addEventListener('input', () => {
    const clean = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    const pretty = clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
    if (pretty !== inp.value) inp.value = pretty;
  });
  handleForm($('#code-form'), async (fd) => {
    const code = String(fd.get('code')).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 8) throw new FormError('A group code has 8 letters and numbers, like ABCD-EFGH');
    await api('GET', `/invite/${code}`); // shows "no group has that code" inline
    go(`#/join/${code}`);
  });
}

// ---------- views: join ----------
async function viewJoin(code) {
  const info = await api('GET', `/invite/${encodeURIComponent(code)}`);
  if (info.already_member) return go(`#/g/${info.group.id}`);
  render(html`
    <div class="narrow auth">
      <p class="muted small">You have been invited to</p>
      <h1 style="margin-top:4px">${info.group.name}</h1>
      <p class="muted" style="margin-top:6px">${info.member_count} people${info.group.description ? ` · ${info.group.description}` : ''}</p>
      <form id="join-form" class="panel" style="margin-top:20px" novalidate>
        <p class="form-error" role="alert" hidden></p>
        ${info.unclaimed.length
          ? html`<fieldset class="fieldset">
              <legend>Are you one of these people?</legend>
              <p class="hint" style="margin:0 0 8px">Pick your name so expenses already added for you become yours.</p>
              <div class="choices">
                ${info.unclaimed.map(
                  (m) => html`<label class="choice"><input type="radio" name="claim" value="${m.id}" /><strong>I am ${m.name}</strong><span class="hint"></span></label>`
                )}
                <label class="choice"><input type="radio" name="claim" value="" checked /><strong>I'm not on the list</strong><span class="hint">Join as ${session.user.name}.</span></label>
              </div>
            </fieldset>`
          : html`<p>You will join as <strong>${session.user.name}</strong>.</p>`}
        <div class="form-actions"><button class="btn btn-primary btn-block" type="submit">Join group</button></div>
      </form>
    </div>`);
  handleForm($('#join-form'), async (fd) => {
    const claim = fd.get('claim');
    const { id } = await api('POST', `/invite/${encodeURIComponent(code)}/join`, { claim_member_id: claim ? Number(claim) : null });
    toast('You joined the group');
    go(`#/g/${id}`);
  });
}

// ---------- views: notifications ----------
async function viewNotifications() {
  loading();
  const { notifications } = await api('GET', '/notifications');
  const canAsk = 'Notification' in window && Notification.permission === 'default';
  render(html`
    <div class="page-head"><h1>Notifications</h1></div>
    ${canAsk
      ? html`<p class="callout" style="margin-bottom:16px">
          Want a notice on this device when someone adds an expense or the pool runs low?
          <button class="linkbtn" id="enable-notes">Turn on device notifications</button>
        </p>`
      : ''}
    ${notifications.length
      ? html`<ul class="ledger">
          ${notifications.map(
            (n) => html`<li class="note-row ${n.read ? '' : 'unread'}">
              ${n.read ? '' : html`<span class="sr-only">Unread.</span>`}
              <span>${n.message}</span>
              <span class="small muted">${n.group_id ? html`<a href="#/g/${n.group_id}">${n.group_name}</a> · ` : ''}${ago(n.created_at)}</span>
            </li>`
          )}
        </ul>`
      : html`<div class="empty"><h2>Nothing yet</h2><p class="muted">You will see new expenses, payments and pool updates here.</p></div>`}`);
  $('#enable-notes')?.addEventListener('click', enableDeviceNotifications);
  if (notifications.some((n) => !n.read)) {
    await api('POST', '/notifications/read', {});
    session.unread = 0;
    renderNav();
  }
}

// ---------- views: account ----------
function viewAccount() {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  render(html`
    <div class="narrow">
      <h1>Account</h1>
      <form id="me-form" class="panel" style="margin-top:16px" novalidate>
        <p class="form-error" role="alert" hidden></p>
        <div class="field"><label for="me-name">Your name</label><input id="me-name" name="name" maxlength="60" value="${session.user.name}" /></div>
        <p class="hint">Signed in as ${session.user.email}</p>
        <div class="form-actions"><button class="btn btn-block" type="submit">Save name</button></div>
      </form>

      <section class="panel" id="recovery">
        <h2>Recovery key</h2>
        <p class="muted" style="margin:6px 0 12px">
          ${session.user.has_recovery
            ? 'You have a recovery key. Use it on the sign-in screen under "Forgot password?". Lost it? Make a new one, and the old key stops working.'
            : 'You do not have a recovery key yet. Make one now so you can reset your password if you forget it.'}
        </p>
        <button class="btn ${session.user.has_recovery ? '' : 'btn-primary'} btn-block" id="new-key" type="button">
          ${session.user.has_recovery ? 'Make a new recovery key' : 'Make a recovery key'}
        </button>
      </section>

      <form id="pw-form" class="panel" novalidate>
        <h2>Change password</h2>
        <p class="form-error" role="alert" tabindex="-1" hidden style="margin-top:12px"></p>
        <div style="margin-top:12px">
          ${pwField({ id: 'pw-current', name: 'current_password', label: 'Current password' })}
          ${pwField({ id: 'pw-new', label: 'New password', autocomplete: 'new-password', hint: 'At least 8 characters. Other phones and computers will be signed out.' })}
        </div>
        <div class="form-actions"><button class="btn btn-block" type="submit" data-busy="Saving…">Change password</button></div>
      </form>

      <section class="panel">
        <h2>Install on your phone</h2>
        ${standalone
          ? html`<p class="muted" style="margin-top:6px">You are using the installed app.</p>`
          : isIos
            ? html`<p class="muted" style="margin-top:6px">In Safari, tap the Share button, then <strong>Add to Home Screen</strong>. TripSplit then opens like a normal app.</p>`
            : session.installPrompt
              ? html`<p class="muted" style="margin:6px 0 12px">Add TripSplit to your home screen or desktop.</p><button class="btn btn-primary btn-block" id="install">Install app</button>`
              : html`<p class="muted" style="margin-top:6px">In Chrome or Edge, open the browser menu and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</p>`}
      </section>

      <section class="panel">
        <h2>Device notifications</h2>
        <p class="muted" style="margin:6px 0 12px">
          ${perm === 'granted'
            ? 'On. You get a notice on this device while TripSplit is open or running in the background.'
            : perm === 'denied'
              ? 'Blocked in your browser settings. Allow notifications for this site to turn them on.'
              : perm === 'unsupported'
                ? isIos
                  ? 'On iPhone, install the app to the home screen first, then turn this on from the installed app.'
                  : 'This browser does not support notifications.'
                : 'Get a notice when someone adds an expense, puts money into the pool, or the pool runs low.'}
        </p>
        ${perm === 'default' ? html`<button class="btn btn-block" id="enable-notes">Turn on notifications</button>` : ''}
      </section>

      <div class="form-actions"><button class="btn btn-danger btn-block" id="logout">Sign out</button></div>
    </div>`);
  bindPwToggles();
  $('#new-key').addEventListener('click', async () => {
    if (session.user.has_recovery) {
      const ok = await ask({ title: 'Make a new recovery key?', body: 'Your current recovery key will stop working.', ok: 'Make new key' });
      if (!ok) return;
    }
    try {
      const { recovery_key } = await api('POST', '/me/recovery-key', {});
      session.user.has_recovery = true;
      viewRecoveryKey(recovery_key, { next: '#/account' });
    } catch (e) {
      if (!e.redirected) toast(e.message, 'error');
    }
  });
  handleForm($('#pw-form'), async (fd) => {
    if (!fd.get('current_password')) throw new FormError('Enter your current password');
    if (String(fd.get('password')).length < 8) throw new FormError('New password must be at least 8 characters');
    await api('POST', '/me/password', { current_password: fd.get('current_password'), password: fd.get('password') });
    $('#pw-form').reset();
    toast('Password changed');
  });
  handleForm($('#me-form'), async (fd) => {
    const r = await api('PATCH', '/me', { name: fd.get('name') });
    session.user.name = r.name;
    renderNav();
    groupCache.clear();
    toast('Saved');
  });
  $('#install')?.addEventListener('click', async () => {
    session.installPrompt.prompt();
    await session.installPrompt.userChoice;
    session.installPrompt = null;
    viewAccount();
  });
  $('#enable-notes')?.addEventListener('click', async () => {
    await enableDeviceNotifications();
    viewAccount();
  });
  $('#logout').addEventListener('click', async () => {
    await api('POST', '/auth/logout', {}).catch(() => {});
    session.user = null;
    groupCache.clear();
    renderNav();
    go('#/login');
  });
}

// ---------- notifications polling ----------
async function enableDeviceNotifications() {
  if (!('Notification' in window)) return toast('This browser does not support notifications', 'error');
  const p = await Notification.requestPermission();
  toast(p === 'granted' ? 'Notifications are on' : 'Notifications were not allowed', p === 'granted' ? 'ok' : 'error');
}

let lastLatest = Number(localStorage.getItem('lastNotification') || 0);
async function pollNow() {
  if (!session.user || document.visibilityState !== 'visible') return;
  let c;
  try {
    c = await fetch('/api/notifications/count', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null));
  } catch {
    return;
  }
  if (!c) return;
  const changed = c.unread !== session.unread;
  session.unread = c.unread;
  if (changed) renderNav();
  if (c.latest > lastLatest) {
    const first = lastLatest === 0;
    const prev = lastLatest;
    lastLatest = c.latest;
    localStorage.setItem('lastNotification', String(c.latest));
    if (first) return;
    const { notifications } = await api('GET', '/notifications').catch(() => ({ notifications: [] }));
    const fresh = notifications.filter((n) => n.id > prev && !n.read);
    if ('Notification' in window && Notification.permission === 'granted' && fresh.length) {
      const reg = await navigator.serviceWorker?.getRegistration();
      for (const n of fresh.slice(0, 3)) {
        const opts = { body: n.message, icon: '/icons/icon-192.png', tag: `n${n.id}`, data: { url: n.group_id ? `/#/g/${n.group_id}` : '/#/notifications' } };
        if (reg) reg.showNotification(n.group_name || 'TripSplit', opts);
        else new Notification(n.group_name || 'TripSplit', opts);
      }
    }
    // Live refresh when looking at an affected group (never on a form, so typing is not lost).
    const m = location.hash.match(/^#\/g\/(\d+)(?:\/(expenses|balances|pool|people|activity))?$/);
    if (m && fresh.some((n) => String(n.group_id) === m[1])) viewGroup(Number(m[1]), m[2] || 'expenses').catch(() => {});
  }
}
setInterval(pollNow, 20000);
document.addEventListener('visibilitychange', pollNow);

// ---------- router ----------
async function router() {
  const hash = location.hash || '#/';
  const [path, qs] = hash.slice(1).split('?');
  const query = new URLSearchParams(qs || '');
  const parts = path.split('/').filter(Boolean);
  // Only keep scroll position when switching tabs inside the same group.
  const isGroupTab = parts[0] === 'g' && (!parts[2] || TABS.some(([k]) => k === parts[2]));
  if (!isGroupTab) viewGroup.lastKey = null;

  // Password reset screens work signed in or out.
  if (parts[0] === 'forgot') return viewForgot();
  if (parts[0] === 'reset' && parts[1]) return viewReset(parts[1]);

  if (!session.user && parts[0] !== 'login' && parts[0] !== 'register') {
    rememberNext();
    return viewAuth(parts[0] === 'join' ? 'register' : 'login');
  }
  try {
    if (parts[0] === 'login' || parts[0] === 'register') {
      if (session.user) return go('#/');
      return viewAuth(parts[0]);
    }
    if (!parts.length) return await viewDashboard();
    if (parts[0] === 'new-group') return viewNewGroup();
    if (parts[0] === 'notifications') return await viewNotifications();
    if (parts[0] === 'account') return viewAccount();
    if (parts[0] === 'join' && parts[1]) return await viewJoin(parts[1]);
    if (parts[0] === 'join') return viewJoinCode();
    if (parts[0] === 'g' && parts[1]) {
      const gid = Number(parts[1]);
      const [, , a, b, c] = parts;
      if (a === 'expense' && b === 'new') return await viewExpenseForm(gid);
      if (a === 'expense' && b && c === 'edit') return await viewExpenseForm(gid, b);
      if (a === 'expense' && b) return await viewExpense(gid, b);
      if (a === 'settle') return await viewSettle(gid, query);
      if (a === 'qr') return await viewQr(gid);
      if (a === 'pool' && b === 'setup') return await viewPoolSetup(gid, false);
      if (a === 'pool' && b === 'edit') return await viewPoolSetup(gid, true);
      return await viewGroup(gid, TABS.some(([k]) => k === a) ? a : 'expenses');
    }
    render(html`<div class="empty"><h1>Page not found</h1><p style="margin-top:12px"><a href="#/">Go to your groups</a></p></div>`);
  } catch (err) {
    if (err.redirected) return;
    renderError(err);
  }
}

// ---------- boot ----------
window.addEventListener('hashchange', router);
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  session.installPrompt = e;
});

(async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try {
    const [me, meta] = await Promise.all([
      fetch('/api/me', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)),
      fetch('/api/meta').then((r) => (r.ok ? r.json() : null)),
    ]);
    session.user = me;
    if (meta) {
      session.currencies = meta.currencies;
      session.emailReset = !!meta.email_reset;
    }
  } catch {
    /* offline: show sign-in which will explain */
  }
  renderNav();
  const onResetScreen = /^#\/(forgot|reset)/.test(location.hash);
  if (onResetScreen || !(await ensureRecoveryKey())) router();
  pollNow();
})();
