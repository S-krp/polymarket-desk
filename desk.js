export const assets = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE', 'BNB'];
export const defaults = { bankroll: 1000, edge: 8, maxBet: 25, dailyLoss: 100 };
export const day = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
export const windowStart = (ms = Date.now()) => Math.floor(ms / 300000) * 300;
export const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export function number(value, field, min, max) {
  if (!['number', 'string'].includes(typeof value) || !String(value).trim()
      || !Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) {
    throw fail(`${field} must be between ${min} and ${max}.`);
  }
  return Number(value);
}

// https://docs.polymarket.com/trading/fees
export function feePerShare(price, rate) {
  return rate * price * (1 - price);
}

export function kelly({ bankroll, probability, price, rate, edge }) {
  const fee = rate == null ? null : feePerShare(price, rate);
  const cost = fee == null ? null : price + fee;
  const net = cost == null ? null : probability - cost;
  const fraction = net == null ? null : cost < 1 ? Math.max(0, net / (1 - cost)) : 0;
  return { raw: probability - price, fee, cost, net, fraction,
    stake: fraction == null ? null : fraction * bankroll, eligible: net != null && net - edge / 100 > 1e-10 };
}

export function sizedKelly({ settings, limits, bankroll = settings.bankroll, budget = Infinity, probability, price, rate }) {
  const calc = kelly({ bankroll, probability, price, rate, edge: settings.edge });
  if (calc.stake == null) return calc;
  const capped = Math.max(0, Math.min(calc.stake, bankroll, settings.bankroll, settings.maxBet, limits?.available ?? 0, budget));
  const cents = Math.round(capped * 100);
  return { ...calc, stake: (cents / 100 > capped ? cents - 1 : cents) / 100 };
}

export function feeRate(market) {
  const rate = market.feeSchedule?.rate;
  if (market.feesEnabled === false) return 0;
  return market.feeSchedule?.exponent === 1 && market.feeSchedule.takerOnly === true
    && rate != null && Number.isFinite(Number(rate)) && +rate >= 0 && +rate <= 1 ? +rate : null;
}

export function winner(market) {
  if (!market.closed || market.resolution !== 'resolved') return null;
  const index = market.outcomes.findIndex(o => o.price === 1);
  return index >= 0 && market.outcomes.every((o, i) => o.price === (i === index ? 1 : 0))
    ? market.outcomes[index].id : null;
}

export function settlementPayouts(market) {
  if (!market.closed || market.resolution !== 'resolved') return null;
  return winner(market) || (market.outcomes.length === 2 && market.outcomes.every(o => o.price === .5))
    ? new Map(market.outcomes.map(o => [o.id, o.price])) : null;
}

const pending = new Set(['open', 'filled', 'submitting', 'unverified']);
export const isPending = trade => pending.has(trade.status);

export function risk(trades, mode, settings, now = Date.now()) {
  const today = day(now);
  const rows = trades.filter(t => t.mode === mode);
  const pnl = rows.filter(t => t.status === 'settled').reduce((sum, t) => sum + t.pnl, 0);
  const losses = rows.filter(t => t.status === 'settled' && day(t.settledAt) === today)
    .reduce((sum, t) => sum + Math.max(0, -t.pnl), 0);
  const reserved = rows.filter(isPending).reduce((sum, t) => sum + t.cost, 0);
  return { pnl, losses, reserved, halted: losses + 1e-8 >= settings.dailyLoss,
    available: Math.max(0, Math.min(settings.bankroll + pnl - reserved, settings.dailyLoss - losses - reserved)) };
}

export function checkRisk(trades, trade, settings, now) {
  const limits = risk(trades, trade.mode, settings, now);
  if (trade.mode === 'live' && trades.some(t => t.mode === 'live' && ['submitting', 'unverified'].includes(t.status))) {
    throw fail('An earlier live order has an unverified result. Reconcile it before placing another order.', 409);
  }
  if (trade.desk === 'kelly' && trades.some(t => t.desk === 'kelly' && t.mode === trade.mode
    && ['open', 'unverified', 'submitting'].includes(t.status))) {
    throw fail('Only one Kelly limit order can be outstanding.', 409);
  }
  if (limits.halted) throw fail('Daily loss limit reached. Trading is halted until the next UTC day.', 409);
  if (trade.cost > settings.maxBet) throw fail('This order exceeds the per-bet limit.');
  if (trade.cost > Math.min(settings.bankroll, limits.available)) throw fail('This order exceeds bankroll or remaining daily risk budget.', 409);
}

export function getFill(asks, shares, limit, rate) {
  let remaining = shares;
  let subtotal = 0;
  let fees = 0;
  for (const ask of asks) {
    if (ask.price > limit + 1e-10) break;
    const size = Math.min(ask.size, remaining);
    subtotal += size * ask.price;
    fees += Math.round(size * feePerShare(ask.price, rate) * 1e5) / 1e5;
    remaining -= size;
    if (remaining < 1e-8) return { subtotal, fees, cost: subtotal + fees, fillPrice: subtotal / shares };
  }
  return null;
}
