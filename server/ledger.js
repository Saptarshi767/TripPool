'use strict';
/**
 * Pure accounting logic. All money is integer minor units (paise, cents).
 *
 * Model
 * - A pool contribution by X is an advance payment by X towards X's share.
 * - An expense has `amount = pool_amount + sum(personal payers)`.
 *   The pool portion is paid with the pool cash held by the pool holder.
 * - Everyone's net = contributed - refunds received + paid personally
 *                    - share of expenses + settlements paid - settlements received.
 * - Money still in an OPEN pool belongs to the contributors pro rata, so each person's
 *   slice of the leftover is taken out of their net (nobody owes anything for it yet).
 * - Once the pool is CLOSED, any leftover is cash in the holder's hands, so it is
 *   subtracted from the holder's net and settle-up returns it.
 * Either way the nets sum to exactly zero.
 */

class LedgerError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/** Parse a major-unit amount ("1,234.50", 1234.5) into integer minor units. */
function toMinor(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new LedgerError('Amount must be a number');
    return Math.round(value * 100);
  }
  if (typeof value !== 'string') throw new LedgerError('Amount must be a number');
  const clean = value.replace(/[,\s]/g, '');
  if (!/^-?\d+(\.\d{0,2})?$/.test(clean)) throw new LedgerError('Use a number with at most 2 decimals');
  const [whole, frac = ''] = clean.replace('-', '').split('.');
  const minor = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(minor)) throw new LedgerError('Amount is too large');
  return clean.startsWith('-') ? -minor : minor;
}

/**
 * Split `total` into integers proportional to `weights` (largest remainder method).
 * Ties go to the entry with the higher `prefer` value, then to the earlier entry,
 * so results are deterministic.
 */
function allocate(total, weights, prefer = null) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) throw new LedgerError('Split weights must add up to more than zero');
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let rest = total - out.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => {
      if (Math.abs(b.frac - a.frac) > 1e-9) return b.frac - a.frac;
      if (prefer && prefer[b.i] !== prefer[a.i]) return prefer[b.i] - prefer[a.i];
      return a.i - b.i;
    });
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) out[order[k].i] += 1;
  return out;
}

const SPLIT_METHODS = ['equal', 'exact', 'percent', 'shares'];

/**
 * entries: [{ member_id, value }]
 *  equal   -> value ignored
 *  exact   -> value is a major-unit amount
 *  percent -> value is a percentage, all must add up to 100
 *  shares  -> value is a positive number of shares
 * returns [{ member_id, amount, input }]
 */
function computeSplits(method, amount, entries) {
  if (!SPLIT_METHODS.includes(method)) throw new LedgerError('Unknown split method');
  if (!Array.isArray(entries) || entries.length === 0) throw new LedgerError('Choose at least one person to split with');
  const ids = new Set();
  for (const e of entries) {
    if (ids.has(e.member_id)) throw new LedgerError('A person appears twice in the split');
    ids.add(e.member_id);
  }

  if (method === 'equal') {
    const amounts = allocate(amount, entries.map(() => 1));
    return entries.map((e, i) => ({ member_id: e.member_id, amount: amounts[i], input: null }));
  }

  if (method === 'exact') {
    const amounts = entries.map((e) => toMinor(e.value ?? 0));
    if (amounts.some((a) => a < 0)) throw new LedgerError('Split amounts cannot be negative');
    const sum = amounts.reduce((a, b) => a + b, 0);
    if (sum !== amount) {
      throw new LedgerError(`Split amounts add up to ${(sum / 100).toFixed(2)}, expense is ${(amount / 100).toFixed(2)}`);
    }
    return entries
      .map((e, i) => ({ member_id: e.member_id, amount: amounts[i], input: amounts[i] }))
      .filter((s) => s.amount > 0);
  }

  const values = entries.map((e) => Number(e.value));
  if (values.some((v) => !Number.isFinite(v) || v < 0)) throw new LedgerError('Split values must be zero or more');

  if (method === 'percent') {
    const sum = values.reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 100) > 0.01) throw new LedgerError(`Percentages add up to ${+sum.toFixed(2)}%, they must add up to 100%`);
  }
  const amounts = allocate(amount, values);
  return entries
    .map((e, i) => ({ member_id: e.member_id, amount: amounts[i], input: values[i] }))
    .filter((s) => s.amount > 0 || s.input > 0);
}

/** How much of a new expense the pool can cover. */
function poolCover(amount, available) {
  return Math.max(0, Math.min(amount, available));
}

/**
 * Core balance calculation.
 * state = {
 *   memberIds: number[],
 *   holderId: number|null,
 *   poolEntries: [{ member_id, kind: 'contribution'|'refund', amount }],
 *   expenses: [{ amount, pool_amount, payers: [{member_id, amount}], splits: [{member_id, amount}] }],
 *   settlements: [{ from_member, to_member, amount }]
 * }
 */
function computeBalances(state) {
  const net = new Map(state.memberIds.map((id) => [id, 0]));
  const per = new Map(
    state.memberIds.map((id) => [id, { contributed: 0, refunded: 0, paidPersonal: 0, share: 0, settledOut: 0, settledIn: 0 }])
  );
  const touch = (id) => {
    if (!net.has(id)) {
      net.set(id, 0);
      per.set(id, { contributed: 0, refunded: 0, paidPersonal: 0, share: 0, settledOut: 0, settledIn: 0 });
    }
  };
  const add = (id, v) => {
    touch(id);
    net.set(id, net.get(id) + v);
  };

  let contributed = 0;
  let refunded = 0;
  for (const e of state.poolEntries) {
    touch(e.member_id);
    if (e.kind === 'contribution') {
      contributed += e.amount;
      per.get(e.member_id).contributed += e.amount;
      add(e.member_id, e.amount);
    } else {
      refunded += e.amount;
      per.get(e.member_id).refunded += e.amount;
      add(e.member_id, -e.amount);
    }
  }

  let poolSpent = 0;
  let personalSpent = 0;
  for (const x of state.expenses) {
    poolSpent += x.pool_amount;
    for (const p of x.payers) {
      personalSpent += p.amount;
      add(p.member_id, p.amount);
      per.get(p.member_id).paidPersonal += p.amount;
    }
    for (const s of x.splits) {
      add(s.member_id, -s.amount);
      per.get(s.member_id).share += s.amount;
    }
  }

  for (const s of state.settlements) {
    add(s.from_member, s.amount);
    add(s.to_member, -s.amount);
    per.get(s.from_member).settledOut += s.amount;
    per.get(s.to_member).settledIn += s.amount;
  }

  const poolBalance = contributed - refunded - poolSpent;
  for (const p of per.values()) p.poolLeftShare = 0;
  if (poolBalance > 0 && state.poolOpen) {
    // Open pool: the unspent money still belongs to the contributors, in proportion to
    // what each put in. Nobody owes anybody for it yet.
    const ids = [...per.keys()].filter((id) => per.get(id).contributed - per.get(id).refunded > 0);
    // Rounding paisa go to whoever is furthest in credit, so they cancel the paisa left by
    // the expense splits instead of leaving people "owing ₹0.01".
    const parts = allocate(
      poolBalance,
      ids.map((id) => per.get(id).contributed - per.get(id).refunded),
      ids.map((id) => net.get(id))
    );
    ids.forEach((id, i) => {
      per.get(id).poolLeftShare = parts[i];
      add(id, -parts[i]);
    });
  } else if (state.holderId != null && poolBalance !== 0) {
    // Closed pool with money left: the holder has it in hand and pays it back through settle-up.
    add(state.holderId, -poolBalance);
  }

  const check = [...net.values()].reduce((a, b) => a + b, 0);
  if (check !== 0) {
    throw new Error(`Ledger does not balance (off by ${check})`);
  }

  return {
    net,
    per,
    pool: { contributed, refunded, spent: poolSpent, balance: poolBalance },
    totals: { pool: poolSpent, personal: personalSpent, all: poolSpent + personalSpent },
  };
}

/** Greedy debt simplification: fewest practical transfers. */
function simplify(net) {
  const debtors = [];
  const creditors = [];
  for (const [id, v] of net) {
    if (v < 0) debtors.push({ id, v: -v });
    else if (v > 0) creditors.push({ id, v });
  }
  debtors.sort((a, b) => b.v - a.v || a.id - b.id);
  creditors.sort((a, b) => b.v - a.v || a.id - b.id);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].v, creditors[j].v);
    out.push({ from: debtors[i].id, to: creditors[j].id, amount: pay });
    debtors[i].v -= pay;
    creditors[j].v -= pay;
    if (debtors[i].v === 0) i++;
    if (creditors[j].v === 0) j++;
  }
  return out;
}

module.exports = { LedgerError, toMinor, allocate, computeSplits, poolCover, computeBalances, simplify, SPLIT_METHODS };
