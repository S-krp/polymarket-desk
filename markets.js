import { assets, fail, feeRate, settlementPayouts, windowStart, winner } from './desk.js';

export const gamma = 'https://gamma-api.polymarket.com';
const clob = 'https://clob.polymarket.com';
const cache = new Map();
const settlementPolls = new Map();

export async function json(url, ttl = 0, headers) {
  const old = cache.get(url);
  if (ttl && old?.until > Date.now()) return old.value;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw fail(`Public feed unavailable (${new URL(url).hostname}, ${response.status}).`, response.status === 404 ? 404 : 502);
  const value = await response.json();
  if (ttl) {
    if (cache.size > 3000) cache.clear();
    cache.set(url, { until: Date.now() + ttl, value });
  }
  return value;
}

function list(value) {
  try { return Array.isArray(value) ? value : JSON.parse(value ?? '[]'); }
  catch { return []; }
}

export function market(raw) {
  const ids = raw.version === 'v2' ? list(raw.positionIds) : list(raw.clobTokenIds);
  const prices = list(raw.outcomePrices);
  return {
    slug: raw.slug, condition: raw.conditionId, question: raw.question, description: raw.description,
    end: raw.endDate, volume: Number(raw.volumeNum ?? raw.volume ?? 0), volume24: Number(raw.volume24hr ?? 0),
    change24: raw.oneDayPriceChange ?? null, rate: feeRate(raw), closed: raw.closed === true,
    resolution: raw.version === 'v2' ? raw.resolutionStatus : raw.umaResolutionStatus,
    accepting: raw.acceptingOrders === true && raw.closed === false,
    bucket: raw.groupItemTitle,
    outcomes: list(raw.outcomes).map((name, i) => ({ name, id: ids[i], price: prices[i] == null ? null : Number(prices[i]) }))
      .filter(o => o.id),
  };
}

export const validSlug = slug => typeof slug === 'string' && /^[a-z0-9-]{1,220}$/.test(slug);

export async function bySlug(slug, ttl = 0) {
  if (!validSlug(slug)) throw fail('Enter a valid Polymarket market slug.');
  return market(await json(`${gamma}/markets/slug/${slug}`, ttl));
}

function freshSettlement(url, now) {
  return json(`${url}?settlement=${now}`, 0, { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' });
}

async function fetchSettlement(slug, condition, now) {
  const gammaMarket = await freshSettlement(`${gamma}/markets/slug/${slug}`, now).then(market).catch(() => null);
  if (gammaMarket && settlementPayouts(gammaMarket)) return gammaMarket;
  condition = condition ?? gammaMarket?.condition;
  if (!/^0x[\da-f]{64}$/i.test(condition ?? '')) return null;
  const venue = await freshSettlement(`${clob}/markets/${condition}`, now).catch(() => null);
  if (venue?.closed !== true || venue.condition_id?.toLowerCase() !== condition.toLowerCase() || !Array.isArray(venue.tokens)) return null;
  const outcomes = venue.tokens.map(token => ({ id: token.token_id, price: token.price, winner: token.winner }));
  if (outcomes.length < 2 || outcomes.some(o => !/^\d+$/.test(o.id ?? '')) ||
    new Set(outcomes.map(o => o.id)).size !== outcomes.length ||
    (gammaMarket?.outcomes.length && (gammaMarket.outcomes.length !== outcomes.length ||
      gammaMarket.outcomes.some(o => !outcomes.some(t => t.id === o.id)))) ||
    outcomes.filter(o => o.winner === true).length !== 1 ||
    outcomes.some(o => o.price !== (o.winner === true ? 1 : 0) || typeof o.winner !== 'boolean')) return null;
  return { closed: true, resolution: 'resolved', outcomes };
}

export function settlementMarket(slug, condition, now = Date.now()) {
  if (!validSlug(slug)) throw fail('Enter a valid Polymarket market slug.');
  const prior = settlementPolls.get(slug);
  if (prior?.until > now) return prior.result;
  if (settlementPolls.size >= 3000) settlementPolls.clear();
  const result = fetchSettlement(slug, condition, now);
  settlementPolls.set(slug, { until: now + 10000, result });
  return result;
}

export async function search(query) {
  const q = String(query ?? '').trim().slice(0, 220);
  if (!q) return (await json(`${gamma}/markets?active=true&closed=false&limit=18&order=volume24hr&ascending=false`, 30000)).map(market);
  const slug = q.match(/^https:\/\/polymarket\.com\/event\/([a-z0-9-]+)/)?.[1] ?? q;
  if (validSlug(slug)) {
    const exact = await Promise.allSettled([bySlug(slug, 15000), json(`${gamma}/events/slug/${slug}`, 15000)]);
    if (exact[1].status === 'fulfilled' && exact[1].value.markets.length) return exact[1].value.markets.map(market);
    if (exact[0].status === 'fulfilled') return [exact[0].value];
  }
  const rows = await json(`${gamma}/public-search?${new URLSearchParams({ q, limit_per_type: '12' })}`, 15000);
  return (rows.events ?? []).flatMap(e => e.markets ?? []).map(market).filter(m => m.outcomes.length).slice(0, 65);
}

export async function book(id, ttl = 0) {
  if (!/^\d{1,80}$/.test(id)) throw fail('Invalid outcome identifier.');
  const data = await json(`${clob}/book?token_id=${id}`, ttl);
  const levels = (rows, sign) => (rows ?? []).map(r => ({ price: +r.price, size: +r.size }))
    .filter(r => r.price > 0 && r.price < 1 && r.size > 0).sort((a, b) => (a.price - b.price) * sign);
  return { bids: levels(data.bids, -1), asks: levels(data.asks, 1), min: +data.min_order_size, tick: +data.tick_size };
}

export async function detail(slug, selected) {
  const m = await bySlug(slug, 8000);
  const outcome = m.outcomes.find(o => o.id === selected) ?? m.outcomes[0];
  if (!outcome) return { market: m };
  const results = await Promise.allSettled([
    book(outcome.id, 2500),
    json(`${clob}/prices-history?market=${outcome.id}&interval=1d&fidelity=10`, 30000),
    json(`https://data-api.polymarket.com/v2/trades?condition=${encodeURIComponent(m.condition)}&limit=12`, 15000),
  ]);
  return { market: m, selected: outcome.id, book: results[0].value ?? null, history: results[1].value?.history ?? [],
    trades: (results[2].value?.data ?? []).map(t => ({ price: Number(t.price), size: Number(t.size), side: t.side, outcome: t.outcome, timestamp: t.timestamp })),
    unavailable: ['book', 'history', 'trades'].filter((_, i) => results[i].status === 'rejected') };
}

const cryptoEvent = (asset, start, ttl) => json(`${gamma}/events/slug/${asset.toLowerCase()}-updown-5m-${start}`, ttl);

export async function cryptoDesk(asset, now = Date.now()) {
  if (!assets.includes(asset)) throw fail('Unsupported crypto asset.');
  const start = windowStart(now);
  const from = new Date(start * 1000).toISOString();
  const end = new Date((start + 300) * 1000).toISOString();
  const [event, opening, spot, ...past] = await Promise.allSettled([
    cryptoEvent(asset, start, 5000),
    json(`https://polymarket.com/api/crypto/crypto-price?${new URLSearchParams({ symbol: asset, eventStartTime: from, variant: 'fiveminute', endDate: end })}`, 10000),
    json(`https://api.coinbase.com/v2/prices/${asset}-USD/spot`, 5000),
    ...Array.from({ length: 12 }, (_, i) => cryptoEvent(asset, start - (i + 1) * 300, i < 2 ? 10000 : 120000)),
  ]);
  const live = event.value?.markets?.[0] ? market(event.value.markets[0]) : null;
  const books = await Promise.allSettled((live?.outcomes ?? []).map(o => book(o.id, 2200)));
  const tape = past.flatMap(({ value: e }) => {
    if (!e?.markets?.[0]) return [];
    const m = market(e.markets[0]);
    const result = m.outcomes.find(o => o.id === winner(m));
    return [{ start: e.startTime, result: result?.name ?? null, opening: e.eventMetadata?.priceToBeat, final: e.eventMetadata?.finalPrice }];
  });
  return { asset, from, end, market: live, books: books.map(b => b.value ?? null), tape,
    target: event.value?.eventMetadata?.priceToBeat ?? opening.value?.openPrice ?? null,
    oracle: event.value?.resolutionSource ?? null, spot: Number(spot.value?.data?.amount) || null };
}
