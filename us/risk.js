import { checkRisk as baseCheck, fail, feePerShare, isPending, kelly, risk } from '../desk.js';

export const settingsDefault = { bankroll: 1000, edge: 8, maxBet: 25, dailyLoss: 100, kellyFraction: .15 };

export function sizedKelly({ settings, limits, bankroll = settings.bankroll, budget = Infinity, probability, price, rate }) {
  const calc = kelly({ bankroll, probability, price, rate, edge: settings.edge });
  if (!calc.eligible) return { ...calc, stake: null };
  const fractional = Math.floor(calc.stake * (settings.kellyFraction ?? .15) * 100 + 1e-9);
  const hard = Math.floor(Math.min(settings.bankroll, bankroll, settings.maxBet, limits?.available ?? 0, budget) * 100);
  return { ...calc, stake: Math.max(0, Math.min(fractional, hard)) / 100 };
}

export function kellyEdgeBlock(calc, threshold) {
  if (calc.eligible || !Number.isFinite(calc.net) || !Number.isFinite(threshold)) return null;
  const net = (100 * calc.net).toFixed(2), gate = threshold.toFixed(2);
  return `net edge ${net} ${Number(net) < Number(gate) ? '<' : '≤'} ${gate}`;
}

export function buyOrderTerms({ book, orderType, price, calculate, matchesStrategy = () => true, maxShares = Infinity }) {
  const asks = [...book.asks].sort((a, b) => a.price - b.price);
  let limit = price;
  let availableDepth = Infinity;
  if (orderType === 'market') {
    availableDepth = 0;
    for (const level of asks) {
      if (!matchesStrategy(level.price)) break;
      const candidate = calculate(level.price);
      if (!candidate.eligible || candidate.stake < book.min * candidate.cost) break;
      availableDepth += level.size;
      limit = level.price;
      if (availableDepth >= Math.min(maxShares, candidate.stake / candidate.cost)) break;
    }
  }
  const calc = calculate(limit);
  if (!calc.eligible) return { asks, limit, calc };
  const step = book.step ?? .01;
  const quantity = units => Number((units * step).toFixed(10));
  const fee = shares => Math.ceil(shares * calc.fee * 1e5) / 1e5;
  const cost = shares => shares * limit + fee(shares);
  let units = Math.floor(Math.min(calc.stake / calc.cost, availableDepth, maxShares) / step + 1e-9);
  while (units > 0 && cost(quantity(units)) > calc.stake) units--;
  const shares = quantity(units);
  return { asks, limit, calc, shares, fee: fee(shares), cost: cost(shares) };
}

export function buyReview({ book, orderType, price, calculate, rate, mode }) {
  const terms = buyOrderTerms({ book, orderType, price, calculate });
  if (!(terms.shares >= Math.max(book.min, .01))) return null;
  const fill = getFill(terms.asks, terms.shares, terms.limit, rate);
  if (orderType === 'market' && !fill) return null;
  const reserve = mode === 'live' || orderType === 'limit';
  const totalCap = Number((reserve ? terms.cost : fill.cost).toFixed(10));
  return { terms, fill, reserve, bounds: { shares: terms.shares, priceCap: terms.limit, totalCap } };
}

export function checkRisk(trades, trade, settings) {
  if (trades.filter(t => t.mode === trade.mode && isPending(t)).length >= 20) throw fail('Twenty open lots and working orders are already reserved.', 409);
  if (trade.orderType !== 'market' && trade.desk === 'kelly' && trades.some(t => t.mode === trade.mode && t.desk === 'kelly'
    && t.orderType !== 'market' && t.status === 'open')) throw fail('Only one Kelly limit order may rest at a time.', 409);
  const limits = risk(trades, trade.mode, settings);
  if (limits.halted) throw fail('Daily gross loss limit reached; trading halted.', 409);
  baseCheck(trades, { ...trade, desk: null }, settings);
}

export function getFill(levels, shares, limit, rate, action = 'buy') {
  let remaining = shares, subtotal = 0, fees = 0;
  const buy = action === 'buy';
  for (const { price, size } of [...levels].sort((a, b) => buy ? a.price - b.price : b.price - a.price)) {
    if (buy ? price > limit + 1e-10 : price < limit - 1e-10) break;
    const quantity = Math.min(size, remaining);
    subtotal += quantity * price;
    fees += quantity * feePerShare(price, rate);
    remaining -= quantity;
    if (remaining < 1e-8) return { subtotal, fees, cost: subtotal + fees, fillPrice: subtotal / shares };
  }
  return null;
}

export function researchStats(forecasts) {
  const resolved = forecasts.filter(f => f.result === 0 || f.result === 1);
  return { count: resolved.length, brier: resolved.length
    ? resolved.reduce((sum, f) => sum + (f.probability - f.result) ** 2, 0) / resolved.length : null };
}

export function equityCurve(trades, bankroll) {
  let equity = bankroll;
  return trades.filter(t => t.mode === 'paper' && t.status === 'settled').sort((a, b) => a.settledAt - b.settledAt)
    .map(t => ({ time: t.settledAt, equity: equity += t.pnl }));
}
