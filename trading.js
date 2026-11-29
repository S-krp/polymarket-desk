import { randomUUID } from 'node:crypto';
import { assets, checkRisk, fail, feePerShare, getFill, isPending, number, risk, sizedKelly, windowStart, winner } from './desk.js';
import { assertRegion } from './live.js';
import { book, bySlug, settlementMarket } from './markets.js';
import { weatherDesk } from './weather.js';

export async function submitTrade({ state, save, service, walletAddress, input, mode, armed }) {
  const { desk, slug } = input;
  if (!['kelly', 'crypto', 'weather'].includes(desk)) throw fail('This desk does not take orders.');
  const m = await bySlug(slug);
  if (!m.accepting || (m.end && Date.parse(m.end) <= Date.now())) throw fail('This market is not accepting orders.');
  if (desk === 'crypto' && !assets.some(a => slug === `${a.toLowerCase()}-updown-5m-${windowStart()}`)) {
    throw fail('This is not the current 5-minute window.');
  }
  const outcome = m.outcomes.find(o => o.id === input.outcome);
  if (!outcome || m.rate == null) throw fail('Outcome or verified fee schedule unavailable.');
  const b = await book(outcome.id);
  const topAsk = b.asks[0]?.price;
  const limit = number(desk === 'kelly' ? input.limit : topAsk, 'Price', 0.001, 0.999);
  if (!(b.tick > 0) || Math.abs(limit / b.tick - Math.round(limit / b.tick)) > 1e-7 || !Number.isFinite(b.min)) {
    throw fail(`Price must follow the market tick (${b.tick}).`);
  }
  let probability = number(input.probability, 'Probability', 0, 1);
  if (desk === 'weather') {
    const forecasts = await weatherDesk(input.event);
    const selected = forecasts.buckets.find(bucket => bucket.market.slug === slug && bucket.outcome === outcome.id);
    if (!selected) throw fail('The selected outcome is not a verified forecast bucket.');
    probability = selected.probability;
  }
  const limits = risk(state.trades, mode, state.settings);
  const budget = input.budget == null ? undefined : number(input.budget, 'Maximum spend', 0.01, 1000000);
  const calc = sizedKelly({ settings: state.settings, limits, budget, probability, price: limit, rate: m.rate });
  if (!calc.eligible) throw fail('The fee-adjusted edge must strictly exceed your threshold.');
  const maxCost = shares => shares * limit + Math.ceil(shares * calc.fee * 1e5) / 1e5;
  let hundredths = Math.floor((calc.stake / calc.cost) * 100);
  while (maxCost(hundredths / 100) > calc.stake) hundredths--;
  const shares = hundredths / 100;
  if (shares < Math.max(b.min, .01)) throw fail(limits.halted ? 'Daily loss limit reached. Trading halted.' : `The permitted stake is below the market minimum of ${b.min} shares.`, 409);
  const trade = { id: randomUUID(), desk, mode, slug, condition: m.condition, question: m.question, outcome: outcome.id, side: outcome.name, created: Date.now(),
    end: m.end, rate: m.rate, limit, probability, shares, cost: maxCost(shares), status: mode === 'paper' ? 'open' : 'submitting', automated: !!input.automated };
  checkRisk(state.trades, trade, state.settings);
  const fill = getFill(b.asks, shares, limit, m.rate);
  if (desk !== 'kelly' && !fill) throw fail('Not enough displayed liquidity at the quoted price. Try a smaller bet.');
  if (!armed()) throw fail('Execution was disarmed before the order was sent.', 409);
  if (mode === 'paper') {
    if (fill) {
      if (fill.cost > calc.stake) throw fail('The fee-rounded fill exceeds the permitted stake. Try a smaller bet.');
      checkRisk(state.trades, { ...trade, cost: fill.cost }, state.settings);
      Object.assign(trade, fill, { status: 'filled' });
    }
    state.trades.unshift(trade);
    await save();
    return trade;
  }
  if (!service) throw fail('Live mode must be explicitly enabled.', 403);
  if (desk !== 'kelly' && !state.trades.some(t => t.mode === 'paper' && t.desk === desk && t.status === 'settled')) {
    throw fail('Settle at least one paper trade in this desk before placing a live order.', 403);
  }
  await assertRegion();
  const known = new Set(state.trades.filter(t => t.mode === 'live' && t.wallet === walletAddress && isPending(t)).map(t => t.orderId));
  if ((await service.openOrders()).some(order => !known.has(order.id))) {
    throw fail('This wallet has open orders outside this desk. Use a dedicated wallet or cancel those orders first.', 409);
  }
  if (state.trades.some(t => t.mode === 'live' && isPending(t) && t.wallet !== walletAddress)) {
    throw fail('Another wallet has unreconciled orders on this ledger.', 409);
  }
  if ((m.end && Date.parse(m.end) <= Date.now()) || (desk === 'crypto' && Date.now() >= Date.parse(m.end) - 3000)) {
    throw fail('The market window is closing; the order was not sent.', 409);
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
    throw fail('Exchange response could not be verified. Live ordering is blocked; inspect your wallet before retrying.', 502);
  }
  if (response.canceled) {
    trade.status = 'canceled';
    await save();
    throw fail('Execution was disarmed before the order was sent.', 409);
  }
  if (!response.ok) {
    trade.status = 'rejected';
    await save();
    throw fail(response.error ?? 'Polymarket rejected the order. Check approvals, liquidity and balance.', 409);
  }
  Object.assign(trade, { orderId: response.orderId, status: response.orderId ? 'open' : 'unverified' });
  await save();
  return trade;
}

export async function refreshTrade(trade, service) {
  if (!isPending(trade)) return;
  if (trade.mode === 'live' && ['open', 'unverified'].includes(trade.status) && service && trade.orderId) {
    const status = await service.fetchOrder(trade.orderId);
    const venue = status.status.toLowerCase();
    const size = Number(status.sizeMatched);
    if (!['live', 'open', 'unmatched'].includes(venue) && ['matched', 'filled', 'canceled', 'cancelled', 'expired'].includes(venue)
      && Number.isFinite(size) && size >= 0) {
      if (!size) { trade.status = 'canceled'; return; }
      // Book fills may be cheaper; keep a conservative cost until resolution.
      const cost = trade.desk === 'kelly' ? size * (trade.limit + feePerShare(trade.limit, trade.rate)) : trade.cost;
      if (cost > trade.cost + .00001) {
        Object.assign(trade, { cost, status: 'unverified' });
        return;
      }
      Object.assign(trade, { shares: size, cost, status: 'filled' });
    }
  }
  if (!['open', 'filled'].includes(trade.status)) return;
  const now = Date.now();
  const hasEnded = trade.end && Date.parse(trade.end) <= now;
  if (trade.status === 'open' && trade.mode === 'paper') {
    if (hasEnded) { trade.status = 'expired'; return; }
    const market = await bySlug(trade.slug, 4000);
    if (market.closed) { trade.status = 'expired'; return; }
    if (!market.accepting) return;
    const { asks } = await book(trade.outcome, 2000);
    const fill = getFill(asks, trade.shares, trade.limit, trade.rate);
    if (fill && fill.cost <= trade.cost) Object.assign(trade, fill, { status: 'filled' });
  }
  if (trade.status !== 'filled') return;
  const market = hasEnded || !trade.end ? await settlementMarket(trade.slug, trade.condition, now) : await bySlug(trade.slug, 10000);
  const result = market && winner(market);
  if (result && market.outcomes.some(o => o.id === trade.outcome)) {
    const payout = result === trade.outcome ? trade.shares : 0;
    Object.assign(trade, { status: 'settled', payout, pnl: payout - trade.cost, settledAt: Date.now() });
  }
}
