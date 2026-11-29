import { randomUUID } from 'node:crypto';
import { fail, isPending, number, risk } from '../desk.js';
import { bookAgeLabel, bookAgeLimit, freshBook } from './feed.js';
import { buyOrderTerms, checkRisk, getFill, sizedKelly } from './risk.js';
import * as markets from './markets.js';
import { cryptoSignal, orderBookImbalance } from './strategies.js';
import { weatherDesk } from './weather.js';

export function assertBook(b, mode) {
  if (!b?.tradable || !b.bids.length || !b.asks.length) throw fail('The order book is closed or one side is empty.', 409);
  if (!freshBook(b, Date.now(), mode))
    throw fail(`The order-book snapshot is stale (${bookAgeLabel(b)}; ${bookAgeLimit(b, mode) / 1000}s maximum${mode === 'live' ? ' for live trading' : ''}). No order sent.`, 409);
}

export async function submitTrade({ state, save, service, walletAddress, input, mode, armed, venue = markets, forecast = weatherDesk, strategy }) {
  const { desk, slug } = input;
  if (!['kelly', 'crypto', 'weather'].includes(desk)) throw fail('This desk does not take orders.');
  const orderType = input.orderType ?? (desk === 'kelly' ? 'limit' : 'market');
  if (!['market', 'limit'].includes(orderType)) throw fail('Choose a market or limit order.');
  const review = input.review == null ? null : {
    priceCap: number(input.review.priceCap, 'Reviewed price cap', .001, .999),
    totalCap: number(input.review.totalCap, 'Reviewed total cap', .00001, 1000000),
    shares: number(input.review.shares, 'Reviewed contracts', .01, 1000000000),
  };
  venue.assertGatewayReady?.();
  const m = await venue.bySlug(slug);
  if (!m.accepting) throw fail('This market is not accepting orders.');
  if (desk === 'crypto' && !venue.isCurrentCrypto(m)) throw fail('This is not the current 5-minute window.');
  const outcome = m.outcomes.find(o => o.id === input.outcome);
  if (!outcome || m.rate == null) throw fail('Outcome or verified fee schedule unavailable.');
  let probability = number(input.probability, 'Probability', 0, 1);
  if (desk === 'weather') {
    const forecasts = await forecast(input.event);
    const selected = forecasts.buckets.find(bucket => bucket.market.slug === slug && bucket.outcome === outcome.id);
    if (!selected) throw fail('The selected outcome is not a verified forecast bucket.');
    probability = selected.probability;
  }
  if (mode === 'live') {
    if (!service) throw fail('Live mode must be explicitly enabled.', 403);
    if (desk !== 'kelly' && !state.trades.some(t => t.mode === 'paper' && t.desk === desk && t.status === 'settled')) {
      throw fail('Settle at least one paper trade in this desk before placing a live order.', 403);
    }
    await service.balances();
    const known = new Set(state.trades.filter(t => t.mode === 'live' && t.wallet === walletAddress && isPending(t)).map(t => t.orderId));
    if ((await service.openOrders()).some(order => !known.has(order.id))) {
      throw fail('This account has open orders outside this desk. Use a dedicated account or cancel those orders first.', 409);
    }
    if (state.trades.some(t => t.mode === 'live' && isPending(t) && t.wallet !== walletAddress)) {
      throw fail('Another credential has unreconciled orders on this ledger.', 409);
    }
    await verifyLots(state.trades, { slug, outcome: outcome.id }, service);
  }
  const b = await venue.book(outcome.id, 0, m);
  assertBook(b, mode);
  const topAsk = b.asks.reduce((best, level) => Math.min(best, level.price), Infinity);
  const reviewChanged = () => {
    const prices = `Fresh best ask: ${Number((100 * topAsk).toFixed(6))}¢`;
    return fail(`${prices}. The order no longer fits the confirmed terms; review again.`, 409);
  };
  if (review && orderType === 'market' && topAsk > review.priceCap) throw reviewChanged();
  let matchesStrategy = () => true;
  if (strategy) {
    const { rule, reference } = strategy;
    const now = Date.now();
    const up = outcome.name === 'Up';
    const opposite = Number((1 - b.bids[0].price).toFixed(10));
    const imbalance = orderBookImbalance(b);
    const spot = Math.abs(now - reference.spotTime) <= 20000 ? reference.spot : null;
    const seconds = (Date.parse(m.terms.windowEnd) - now) / 1000;
    matchesStrategy = price => cryptoSignal(rule.strategy, { spot, target: reference.target, seconds,
      up: up ? price : opposite, down: up ? opposite : price,
      imbalance: imbalance == null ? null : up ? imbalance : -imbalance }, rule) === outcome.name;
    if (!matchesStrategy(topAsk)) throw fail('Fresh executable price no longer meets the strategy entry rules.', 409);
  }
  const limits = risk(state.trades, mode, state.settings);
  const budget = input.budget == null ? undefined : number(input.budget, 'Maximum spend', 0.01, 1000000);
  const calculate = price => sizedKelly({ settings: state.settings, limits, budget, probability, price, rate: m.rate });
  const price = number(orderType === 'limit' ? input.limit : topAsk, 'Price', 0.001, 0.999);
  const { asks, limit, calc, shares, cost } = buyOrderTerms({ book: b, orderType, price, calculate,
    matchesStrategy: level => (!review || level <= review.priceCap) && matchesStrategy(level), maxShares: review?.shares });
  if (review && (limit > review.priceCap || shares !== review.shares)) throw reviewChanged();
  if (!(b.tick > 0) || Math.abs(limit / b.tick - Math.round(limit / b.tick)) > 1e-7 || !Number.isFinite(b.min)) {
    throw fail(`Price must follow the market tick (${b.tick}).`);
  }
  if (!calc.eligible) throw fail('The fee-adjusted edge must strictly exceed your threshold.');
  if (shares < Math.max(b.min, .01)) throw fail(limits.halted ? 'Daily loss limit reached. Trading halted.' : `The permitted stake is below the market minimum of ${b.min} shares.`, 409);
  const trade = { id: randomUUID(), desk, mode, slug, condition: m.condition, question: m.question, outcome: outcome.id, side: outcome.name, created: Date.now(),
    end: m.end, rate: m.rate, limit, probability, shares, cost, status: mode === 'paper' ? 'open' : 'submitting',
    automated: !!input.automated, orderType,
    takeProfit: input.takeProfit == null ? null : number(input.takeProfit, 'Take profit (%)', .01, 10000),
    stopLoss: input.stopLoss == null ? null : number(input.stopLoss, 'Stop loss (%)', .01, 100) };
  checkRisk(state.trades, trade, state.settings);
  const fill = getFill(asks, shares, limit, m.rate);
  if (review && (mode === 'live' || orderType === 'limit' ? cost : fill?.cost ?? Infinity) > review.totalCap + 1e-10) throw reviewChanged();
  if (orderType === 'market' && !fill) throw fail('Not enough liquidity at the checked prices. Try a smaller bet.');
  if (desk === 'crypto' && Date.now() >= Date.parse(m.terms.windowEnd) - 3000) {
    throw fail('The market window is closing; the order was not sent.', 409);
  }
  if (!armed()) throw fail('Execution was disarmed before the order was sent.', 409);
  if (mode === 'paper') {
    if (fill) {
      if (fill.cost > calc.stake) throw fail('The fill exceeds the permitted stake. Try a smaller bet.');
      checkRisk(state.trades, { ...trade, cost: fill.cost }, state.settings);
      Object.assign(trade, fill, { status: 'filled', filledAt: Date.now() });
    }
    state.trades.unshift(trade);
    await save();
    return trade;
  }
  trade.wallet = walletAddress;
  state.trades.unshift(trade);
  await save();
  if (!armed()) {
    trade.status = 'canceled';
    await save();
    throw fail('Execution was disarmed before the order was sent.', 409);
  }
  let response;
  try { response = await service.submit(trade, armed); }
  catch {
    trade.status = 'unverified';
    await save();
    throw fail('Exchange response could not be verified. Live ordering is blocked; inspect your account before retrying.', 502);
  }
  if (response?.canceled) {
    trade.status = 'canceled';
    await save();
    throw fail('Execution was disarmed before the order was sent.', 409);
  }
  if (response?.ok === false) {
    trade.status = 'rejected';
    await save();
    throw fail(response.error ?? 'Polymarket US rejected the order. Check eligibility, liquidity and balance.', 409);
  }
  const valid = response?.ok === true && typeof response.orderId === 'string' && response.orderId.trim();
  Object.assign(trade, { orderId: valid ? response.orderId : undefined, status: valid ? 'open' : 'unverified' });
  await save();
  if (!valid) throw fail('Exchange response could not be verified. Live ordering is blocked; inspect your account before retrying.', 502);
  if (orderType === 'market') {
    await refreshTrade(trade, service, venue).catch(() => {});
    await save();
  }
  return trade;
}

export async function refreshTrade(trade, service, venue = markets) {
  if (!isPending(trade)) return;
  if (trade.mode === 'live' && ['open', 'unverified'].includes(trade.status) && service && trade.orderId) {
    const status = await service.fetchOrder(trade.orderId, trade).catch(() => null);
    if (!status) { trade.status = 'unverified'; return; }
    const exchangeStatus = status.status.toLowerCase();
    const size = Number(status.sizeMatched);
    if (['matched', 'filled', 'canceled', 'cancelled', 'expired', 'rejected'].includes(exchangeStatus)
      && Number.isFinite(size) && size >= 0) {
      if (!size) { trade.status = 'canceled'; return; }
      if (!Number.isFinite(status.fillPrice) || !Number.isFinite(status.fees)) { trade.status = 'unverified'; return; }
      const subtotal = size * status.fillPrice;
      const cost = subtotal + status.fees;
      if (cost > trade.cost + .00001 || status.fillPrice > trade.limit + 1e-8) {
        Object.assign(trade, { cost: Math.max(cost, trade.cost), status: 'unverified' });
        return;
      }
      Object.assign(trade, { shares: size, cost, status: 'filled', subtotal, fillPrice: status.fillPrice, fees: status.fees, filledAt: Date.now() });
    } else if (exchangeStatus === 'open') {
      trade.status = 'open';
    }
  }
  if (!['open', 'filled'].includes(trade.status)) return;
  const now = Date.now();
  const hasEnded = trade.end && Date.parse(trade.end) <= now;
  if (trade.status === 'open' && trade.mode === 'paper') {
    if (trade.desk === 'crypto' && hasEnded) { trade.status = 'expired'; return; }
    const market = await venue.bySlug(trade.slug, 4000);
    if (market.closed) { trade.status = 'expired'; return; }
    if (!market.accepting || (trade.desk === 'crypto' && !venue.isCurrentCrypto(market))) return;
    const b = await venue.book(trade.outcome, 0, market);
    assertBook(b, trade.mode);
    const fill = getFill(b.asks, trade.shares, trade.limit, trade.rate);
    if (fill && fill.cost <= trade.cost) Object.assign(trade, fill, { status: 'filled', filledAt: Date.now() });
  }
  if (trade.status !== 'filled') return;
  if (trade.exit) return refreshExit(trade, service);
  const current = hasEnded || !trade.end ? null : await venue.bySlug(trade.slug, 10000);
  const market = !current || current.closed ? await venue.settlementMarket(trade.slug) : current;
  const payoutPerShare = market?.resolution === 'resolved' ? market.outcomes.find(o => o.id === trade.outcome)?.price : null;
  if (payoutPerShare != null) {
    const payout = payoutPerShare * trade.shares;
    Object.assign(trade, { status: 'settled', payout, pnl: payout - trade.cost, settledAt: Date.now() });
  }
}

async function verifyLots(trades, trade, service) {
  const lots = trades.filter(t => t.mode === 'live' && t.slug === trade.slug && isPending(t));
  if (lots.some(t => t.outcome !== trade.outcome || t.status !== 'filled' || t.exit)) {
    throw fail('Reconcile pending orders or close the opposite side before trading this US market.', 409);
  }
  const positions = await service.positions(trade.slug);
  const row = positions[trade.slug];
  const net = row ? (typeof row.netPositionDecimal === 'string' && row.netPositionDecimal.trim() ? Number(row.netPositionDecimal) : NaN) : 0;
  const expected = (trade.outcome.endsWith(':yes') ? 1 : -1) * lots.reduce((sum, t) => sum + t.shares, 0);
  if (!Number.isFinite(net) || Math.abs(net - expected) > 1e-8) throw fail('Exchange position does not match this desk’s lots.', 409);
}

function bookExit(trade, price, fees) {
  const payout = trade.shares * price - fees;
  Object.assign(trade, { status: 'settled', payout, pnl: payout - trade.cost, settledAt: Date.now(), exitPrice: price, exitFees: fees });
  return trade;
}

async function refreshExit(trade, service) {
  if (!trade.exit?.orderId || !service) return;
  const status = await service.fetchOrder(trade.exit.orderId, { ...trade, action: 'sell' }).catch(() => null);
  if (!status) { trade.exit.unverified = true; return; }
  if (status.status === 'filled' && status.sizeMatched === trade.shares && status.fillPrice >= trade.exit.limit - 1e-8) {
    bookExit(trade, status.fillPrice, status.fees);
  } else if (['rejected', 'canceled', 'expired'].includes(status.status) && !status.sizeMatched) {
    delete trade.exit;
  } else if (status.sizeMatched) {
    trade.exit.unverified = true;
  }
}

export async function closeTrade({ trade, trades, save, service, armed, venue = markets, automatic = false }) {
  if (trade.status !== 'filled' || trade.exit) throw fail('No available position with this ID.', 404);
  venue.assertGatewayReady?.();
  const market = await venue.bySlug(trade.slug);
  if (!market.accepting || market.rate == null) throw fail('This market is not accepting cash-outs.', 409);
  if (trade.mode === 'live') {
    if (!service) throw fail('Live mode is not armed.', 403);
    await service.balances();
    if ((await service.openOrders()).length) throw fail('Cancel working exchange orders before closing a live lot.', 409);
    await verifyLots(trades, trade, service);
  }
  const b = await venue.book(trade.outcome, 0, market);
  assertBook(b, trade.mode);
  const fill = getFill(b.bids, trade.shares, .001, market.rate, 'sell');
  if (!fill) throw fail('Insufficient bid depth to close this lot.', 409);
  const payout = fill.subtotal - fill.fees;
  const pnl = payout - trade.cost;
  const percent = 100 * pnl / trade.cost;
  if (automatic && !((trade.takeProfit != null && percent >= trade.takeProfit) ||
    (trade.stopLoss != null && percent <= -trade.stopLoss))) return;
  if (!armed()) throw fail('Execution was disarmed.', 409);
  if (trade.mode === 'paper') return bookExit(trade, fill.fillPrice, fill.fees);
  let depth = 0;
  const marginal = b.bids.find(row => (depth += row.size) >= trade.shares - 1e-8);
  trade.exit = { limit: marginal.price, created: Date.now() };
  await save();
  try {
    const result = await service.submit({ ...trade, orderType: 'market', action: 'sell', limit: marginal.price }, armed);
    if (result.canceled) { delete trade.exit; throw fail('Execution disarmed before sending.', 409); }
    if (!result.ok || !result.orderId) throw fail('Exit order not verified.', 502);
    trade.exit.orderId = result.orderId;
    await save();
    await refreshExit(trade, service);
  } catch (error) {
    if (trade.exit) trade.exit.unverified = true;
    throw error;
  } finally { await save(); }
  return trade;
}
