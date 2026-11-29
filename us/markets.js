import { fail } from '../desk.js';
import { bookPollMs, feedMessage } from './feed.js';
const gateway = 'https://gateway.polymarket.us';
export const validSlug = slug => typeof slug === 'string' && /^[a-z0-9-]{1,220}$/.test(slug);
const cache = new Map();
const pending = new Map();
const backoff = new Map();
export async function json(url, ttl = 0) {
  const cached = cache.get(url);
  if (ttl && cached?.until > Date.now()) return cached.value;
  if (ttl && pending.has(url)) return pending.get(url);
  const request = fetchJSON(url, ttl);
  if (!ttl) return request;
  pending.set(url, request);
  try { return await request; }
  finally { pending.delete(url); }
}

function limited(hostname, retryAt) {
  const error = fail(hostname === 'gateway.polymarket.us' ? feedMessage({ retryAt }) : `Public feed is rate-limited (${hostname}).`, 429);
  if (hostname === 'gateway.polymarket.us') error.retryAt = retryAt;
  return error;
}

export function gatewayRetryAt(now = Date.now()) {
  const retryAt = backoff.get(gateway);
  return retryAt > now ? retryAt : undefined;
}

export function assertGatewayReady() {
  const retryAt = gatewayRetryAt();
  if (retryAt) throw limited('gateway.polymarket.us', retryAt);
}

async function fetchJSON(url, ttl) {
  const { origin, hostname } = new URL(url);
  if (backoff.get(origin) > Date.now()) throw limited(hostname, backoff.get(origin));
  const response = await fetch(url, { cache: ttl ? 'default' : 'no-store', signal: AbortSignal.timeout(7000) });
  if (response.status === 429) {
    const header = response.headers.get('Retry-After');
    const seconds = Number(header);
    const wait = header && Number.isFinite(seconds) ? seconds * 1000 : header ? Date.parse(header) - Date.now() : NaN;
    const retryAt = Math.max(backoff.get(origin) ?? 0,
      Date.now() + (Number.isFinite(wait) && wait >= 0 ? wait : 6000) + 250 + Math.floor(Math.random() * 1000));
    backoff.set(origin, retryAt);
    throw limited(hostname, retryAt);
  }
  if (!response.ok) throw fail(`Public data unavailable (${hostname}: HTTP ${response.status}).`, response.status === 404 ? 404 : 502);
  const value = await response.json();
  if (ttl) {
    if (cache.size >= 500) cache.clear();
    cache.set(url, { value, until: Date.now() + ttl });
  }
  return value;
}
export const feedIssue = error => ({ message: error.status ? error.message : 'US public feed is unavailable.', retryAt: error.retryAt });

export async function displayBook(id, market) {
  try { return { book: await book(id, bookPollMs, market) }; }
  catch (error) { return { book: null, bookIssue: feedIssue(error) }; }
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
  const m = await bySlug(slug, 20000);
  const outcome = m.outcomes.find(o => o.id === selected) ?? m.outcomes[0];
  if (!outcome) return { market: m };
  const [depth, history] = await Promise.all([
    displayBook(outcome.id, m),
    json(`${gateway}/v1/price-history?${new URLSearchParams({ symbol: slug, fixedInterval: 'INTERVAL_1D', fidelity: '5' })}`, 60000).catch(() => null),
  ]);
  const key = outcome.id.endsWith(':yes') ? 'longPrice' : 'shortPrice';
  return { market: m, selected: outcome.id, ...depth,
    history: (history?.history ?? []).flatMap(row => Number.isFinite(row.timestamp) && row[key] > 0 && row[key] < 1
      ? [{ t: row.timestamp, p: row[key] }] : []),
    trades: depth.book?.lastTrade ? [depth.book.lastTrade] : [],
    unavailable: [...(depth.bookIssue ? ['book'] : []), ...(!history ? ['history'] : [])] };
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

async function cryptoWindows(frame, archive = false) {
  const slugs = assets.map(asset => ['slug', asset.toLowerCase() + '-updown-5m']);
  const { series } = await json(`${gateway}/v1/series?${new URLSearchParams(slugs)}`, 600000);
  const ids = series.filter(s => slugs.some(([, slug]) => s.slug === slug) && /^\d+$/.test(s.id))
    .map(s => ['seriesId', s.id]).sort((a, b) => a[1].localeCompare(b[1]));
  if (!ids.length) return [];
  const min = archive ? frame - 3300000 : frame + 300000;
  const max = archive ? frame : frame + 600000;
  const { events } = await json(`${gateway}/v1/events?${new URLSearchParams([...ids, ['limit', '100'],
    ['endDateMin', new Date(min - 1000).toISOString()], ['endDateMax', new Date(max + 1000).toISOString()]])}`,
  archive ? 30000 : 5000);
  return events.flatMap(e => e.markets ?? []);
}

export async function cryptoDesk(asset, now = Date.now()) {
  if (!assets.includes(asset)) throw fail('Unsupported asset.');
  const symbol = asset.toLowerCase();
  const before = Math.floor(now / 5000) * 5;
  const frame = Math.floor(now / 300000) * 300000;
  const [listed, price, archive] = await Promise.allSettled([cryptoWindows(frame),
    json(`${gateway}/v1/asset-prices/history?${new URLSearchParams({
      assets: 'crypto:' + symbol, from: before - 1200, to: before, bucket: 'ASSET_PRICE_BUCKET_5S',
    })}`, 5000), cryptoWindows(frame, true)]);
  const windows = rows => Array.from(new Map(rows.filter(raw => raw.assetPriceTerms?.asset?.symbol?.toLowerCase() === symbol)
    .map(raw => [raw.slug, { raw, market: marketUS(raw) }])).values()).filter(({ market }) => isFive(market));
  const upcoming = windows(listed.value ?? []);
  const market = upcoming.find(({ market }) => isCurrentCrypto(market, now))?.market ?? null;
  const next = upcoming.find(({ market }) => Date.parse(market.terms.windowStart) === frame + 300000)?.market;
  const depth = await Promise.all((market?.outcomes ?? []).map(o => displayBook(o.id, market)));
  const books = depth.map(q => q.book);
  const index = price.value?.series?.find(s => s.asset?.symbol === symbol && s.currency === 'USD');
  const candles = (index?.candles ?? []).filter(x => x.tickCount > 0 && Number(x.close) > 0 && Number.isFinite(x.timestamp));
  const latest = candles.at(-1);
  const liveSpot = latest && now - latest.timestamp * 1000 <= 20000 ? latest : null;
  const past = windows(archive.value ?? []).filter(({ market }) => Date.parse(market.terms.windowEnd) <= now)
    .sort((a, b) => Date.parse(b.market.terms.windowEnd) - Date.parse(a.market.terms.windowEnd)).slice(0, 12);
  const tape = past.map(({ raw, market }) => {
    const up = raw.marketSides?.find(s => s.long === true)?.price;
    const down = raw.marketSides?.find(s => s.long === false)?.price;
    const result = up != null && down != null && raw.status === 'MARKET_STATUS_RESOLVED'
      ? +up === 1 && +down === 0 ? 'Up' : +down === 1 && +up === 0 ? 'Down' : null : null;
    return { start: market.terms.windowStart, result };
  });
  return { asset, market, books, bookIssue: depth.find(q => q.bookIssue)?.bookIssue, tape,
    nextStart: next?.terms.windowStart, from: market?.terms.windowStart, end: market?.terms.windowEnd, index: market?.terms.indexSymbol,
    target: Number.isFinite(amount(market?.terms.priceToBeat)) ? amount(market.terms.priceToBeat) : null,
    spot: liveSpot ? Number(liveSpot.close) : null, spotTime: liveSpot ? liveSpot.timestamp * 1000 : null,
    candles, discoveryIssue: listed.status === 'rejected' ? feedIssue(listed.reason) : undefined,
    unavailable: market ? null : listed.status === 'rejected' ? 'US discovery unavailable.'
      : next ? 'The exchange has not opened this window yet.' : 'The exchange has no current 5-minute listing for this asset.' };
}
