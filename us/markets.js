import { fail } from '../desk.js';
const gateway = 'https://gateway.polymarket.us';
export const validSlug = slug => typeof slug === 'string' && /^[a-z0-9-]{1,220}$/.test(slug);
const cache = new Map();
const backoff = new Map();
export async function json(url, ttl = 0) {
  const cached = cache.get(url);
  if (ttl && cached?.until > Date.now()) return cached.value;
  const { origin, hostname } = new URL(url);
  if (backoff.get(origin) > Date.now()) throw fail(`Public feed is rate-limited (${hostname}); waiting to retry.`, 429);
  const response = await fetch(url, { cache: ttl ? 'default' : 'no-store', signal: AbortSignal.timeout(7000) });
  if (response.status === 429) {
    const header = response.headers.get('Retry-After');
    const seconds = Number(header);
    const wait = header && Number.isFinite(seconds) ? seconds * 1000 : header ? Date.parse(header) - Date.now() : NaN;
    backoff.set(origin, Date.now() + (Number.isFinite(wait) && wait > 0 ? wait : 6000));
    throw fail(`Public feed is rate-limited (${hostname}); waiting to retry.`, 429);
  }
  if (!response.ok) throw fail(`Public data unavailable (${hostname}: HTTP ${response.status}).`, response.status === 404 ? 404 : 502);
  const value = await response.json();
  if (ttl) {
    if (cache.size >= 500) cache.clear();
    cache.set(url, { value, until: Date.now() + ttl });
  }
  return value;
}
const marketPath = slug => {
  if (!validSlug(slug)) throw fail('Enter a valid Polymarket US market slug.');
  return `${gateway}/v1/markets/${slug}`;
};
const outcomeId = (slug, long) => `${slug}:${long ? 'yes' : 'no'}`;
const rate = 0.0695; // https://docs.polymarket.us/fees
export const amount = value => value?.currency === 'USD' && typeof value.value === 'string' && value.value.trim()
  ? Number(value.value) : NaN;

export function marketUS(raw) {
  if (!validSlug(raw?.slug)) throw fail('Unrecognized Polymarket US market.', 502);
  const sides = Array.isArray(raw.marketSides) ? raw.marketSides : [];
  const valid = sides.length === 2 && sides.every(s => typeof s.long === 'boolean') && sides[0].long !== sides[1].long;
  return { slug: raw.slug, condition: String(raw.id ?? raw.slug), question: raw.question, description: raw.description,
    end: raw.endDate, volume: raw.volumeNum ?? raw.volume ?? null, volume24: raw.volume24hr ?? null,
    change24: null, rate, closed: raw.closed === true, resolution: null, terms: raw.assetPriceTerms,
    accepting: valid && raw.active === true && raw.closed === false && raw.status === 'MARKET_STATUS_OPEN',
    min: Number(raw.minimumTradeQty), tick: Number(raw.orderPriceMinTickSize),
    outcomes: valid ? sides.map(s => ({ id: outcomeId(raw.slug, s.long),
      name: raw.assetPriceTerms?.marketType === 'ASSET_PRICE_MARKET_TYPE_UP_DOWN' ? (s.long ? 'Up' : 'Down') : (s.long ? 'Yes' : 'No'),
      price: null })) : [] };
}

export async function bySlug(slug, ttl = 0) {
  marketPath(slug);
  const { market } = await json(`${gateway}/v1/market/slug/${slug}`, ttl);
  if (market?.slug !== slug) throw fail('Market identifier did not match.', 502);
  return marketUS(market);
}

export async function events(query, limit = 20) {
  const row = await json(`${gateway}/v1/search?${new URLSearchParams({ query, limit })}`, 5000);
  return row.events ?? [];
}

export async function event(slug) {
  if (!validSlug(slug)) throw fail('Invalid event slug.');
  const { event } = await json(`${gateway}/v1/events/slug/${slug}`, 20000);
  if (event?.slug !== slug || !Array.isArray(event.markets)) throw fail('Unrecognized event.', 502);
  return event;
}

export async function search(query) {
  const q = String(query ?? '').trim().slice(0, 220);
  if (!q) {
    const { markets } = await json(`${gateway}/v1/markets?active=true&closed=false&limit=40`, 15000);
    return markets.map(marketUS).filter(m => m.outcomes.length);
  }
  const slug = q.match(/^https:\/\/(?:www\.)?polymarket\.us\/(?:event|market)\/([a-z0-9-]+)/)?.[1] ?? q;
  if (validSlug(slug)) {
    const match = await bySlug(slug, 15000).catch(e => { if (e.status !== 404) throw e; });
    if (match) return [match];
  }
  const distinct = new Map((await events(q)).flatMap(e => e.markets ?? []).map(m => [m.slug, m]));
  return Array.from(distinct.values(), marketUS).filter(m => m.outcomes.length).slice(0, 65);
}

export function normalizeBookUS(data, slug, long, m) {
  if (data?.marketSlug !== slug || !Array.isArray(data.bids) || !Array.isArray(data.offers)) {
    throw fail('Unrecognized Polymarket US order book.', 502);
  }
  const levels = (rows, descending) => rows.map(r => {
    const price = amount(r.px);
    const size = Number(r.qty);
    if (!(price > 0 && price < 1 && size > 0 && Number.isFinite(size))) throw fail('Invalid order-book level.', 502);
    return { price: long ? price : Number((1 - price).toFixed(10)), size };
  }).sort((a, b) => descending ? b.price - a.price : a.price - b.price);
  const exchangeTime = Date.parse(data.transactTime);
  const lastPrice = amount(data.stats?.lastTradePx);
  const lastTime = Date.parse(data.stats?.lastTradeSetTime);
  const lastSize = Number(data.stats?.lastTradeQty);
  const notional = amount(data.stats?.notionalTraded);
  return { bids: levels(long ? data.bids : data.offers, true), asks: levels(long ? data.offers : data.bids, false),
    min: m.min, tick: m.tick, step: m.min >= 1 ? 1 : .01, timestamp: Number.isFinite(exchangeTime) ? exchangeTime : null,
    volume: Number.isFinite(notional) ? notional : null,
    lastTrade: lastPrice > 0 && lastPrice < 1 && Number.isFinite(lastTime) && lastSize > 0 && Number.isFinite(lastSize)
      ? { price: lastPrice, size: lastSize, time: lastTime } : null,
    tradable: data.state === 'MARKET_STATE_OPEN' };
}

export async function book(id, ttl = 0, market) {
  const parts = typeof id === 'string' && id.match(/^([a-z0-9-]{1,220}):(yes|no)$/);
  if (!parts) throw fail('Invalid Polymarket US outcome identifier.');
  const [, slug, side] = parts;
  const m = market ?? await bySlug(slug, 8000);
  const { marketData } = await json(`${marketPath(slug)}/book`, ttl);
  return { ...normalizeBookUS(marketData, slug, side === 'yes', m), source: 'REST' };
}

export async function detail(slug, selected) {
  const m = await bySlug(slug, 8000);
  const outcome = m.outcomes.find(o => o.id === selected) ?? m.outcomes[0];
  if (!outcome) return { market: m };
  const [depth, history] = await Promise.allSettled([
    book(outcome.id, 2200, m),
    json(`${gateway}/v1/price-history?${new URLSearchParams({ symbol: slug, fixedInterval: 'INTERVAL_1D', fidelity: '5' })}`, 30000),
  ]);
  const key = outcome.id.endsWith(':yes') ? 'longPrice' : 'shortPrice';
  return { market: m, selected: outcome.id, book: depth.value ?? null,
    history: (history.value?.history ?? []).flatMap(row => Number.isFinite(row.timestamp) && row[key] > 0 && row[key] < 1
      ? [{ t: row.timestamp, p: row[key] }] : []),
    trades: depth.value?.lastTrade ? [depth.value.lastTrade] : [],
    unavailable: ['book', 'history'].filter((_, i) => [depth, history][i].status !== 'fulfilled') };
}

export async function settlementMarket(slug) {
  const m = await bySlug(slug, 5000);
  if (!m.closed || m.outcomes.length !== 2) return null;
  const row = await json(`${marketPath(slug)}/settlement`, 4000).catch(e => { if (e.status !== 404) throw e; });
  if (row?.slug !== slug || !Number.isFinite(row.settlement) || row.settlement < 0 || row.settlement > 1) return null;
  return { ...m, resolution: 'resolved', outcomes: m.outcomes.map(o => ({
    ...o, price: o.id.endsWith(':yes') ? row.settlement : 1 - row.settlement,
  })) };
}

export const assets = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE', 'BNB'];
const isFive = m => m.terms?.marketType === 'ASSET_PRICE_MARKET_TYPE_UP_DOWN' && m.terms?.horizon === '5m'
  && Date.parse(m.terms.windowEnd) - Date.parse(m.terms.windowStart) === 300000;
export function isCurrentCrypto(m, now = Date.now()) {
  return isFive(m) && m.accepting && now >= Date.parse(m.terms.windowStart) && now < Date.parse(m.terms.windowEnd);
}

export async function cryptoDesk(asset, now = Date.now()) {
  if (!assets.includes(asset)) throw fail('Unsupported asset.');
  const symbol = asset.toLowerCase();
  const before = Math.floor(now / 1000);
  const anchor = Math.floor(now / 60000) * 60000;
  const [listed, price, archive] = await Promise.allSettled([events(`${asset === 'BTC' ? 'Bitcoin' : asset} Up or Down`, 30),
    json(`${gateway}/v1/asset-prices/history?${new URLSearchParams({
      assets: 'crypto:' + symbol, from: before - 1200, to: before, bucket: 'ASSET_PRICE_BUCKET_5S',
    })}`, 2500),
    json(`${gateway}/v1/markets?${new URLSearchParams({
      categories: 'crypto', limit: '100', endDateMin: new Date(anchor - 65 * 60000).toISOString(),
      endDateMax: new Date(anchor + 10 * 60000).toISOString(),
    })}`, 10000)]);
  const windows = [...(archive.value?.markets ?? []), ...(listed.value ?? []).flatMap(e => e.markets ?? [])].map(marketUS)
    .filter(m => isFive(m) && m.terms.asset?.symbol?.toLowerCase() === symbol);
  const uniq = Array.from(new Map(windows.map(m => [m.slug, m])).values());
  const market = uniq.find(m => isCurrentCrypto(m, now)) ?? null;
  const books = await Promise.all((market?.outcomes ?? []).map(o => book(o.id, 1500, market).catch(() => null)));
  const index = price.value?.series?.find(s => s.asset?.symbol === symbol && s.currency === 'USD');
  const candles = (index?.candles ?? []).filter(x => x.tickCount > 0 && Number(x.close) > 0 && Number.isFinite(x.timestamp));
  const latest = candles.at(-1);
  const liveSpot = latest && before - latest.timestamp <= 20 ? latest : null;
  const past = uniq.filter(m => m.closed && Date.parse(m.terms.windowEnd) <= now)
    .sort((a, b) => Date.parse(b.terms.windowEnd) - Date.parse(a.terms.windowEnd)).slice(0, 12);
  const tape = await Promise.all(past.map(async m => {
    const row = await json(`${marketPath(m.slug)}/settlement`, 300000).catch(() => null);
    return { start: m.terms.windowStart, result: row?.slug !== m.slug ? null : row.settlement === 1 ? 'Up' : row.settlement === 0 ? 'Down' : null };
  }));
  return { asset, market, books, tape, from: market?.terms.windowStart, end: market?.terms.windowEnd, index: market?.terms.indexSymbol,
    target: Number.isFinite(amount(market?.terms.priceToBeat)) ? amount(market.terms.priceToBeat) : null,
    spot: liveSpot ? Number(liveSpot.close) : null, spotTime: liveSpot ? liveSpot.timestamp * 1000 : null,
    candles, unavailable: market ? null : listed.status === 'rejected' ? 'US discovery unavailable.' : 'No active 5-minute listing returned for this asset.' };
}
