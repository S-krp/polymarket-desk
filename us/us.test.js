import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { risk } from '../desk.js';
import { bookAgeLabel, freshBook } from './feed.js';
import { usLiveClient, usOrder, usSigner } from './live.js';
import { assertGatewayReady, book as usBook, cryptoDesk, displayBook, isCurrentCrypto, json, marketUS, normalizeBookUS } from './markets.js';
import { buyOrderTerms, getFill, kellyEdgeBlock, researchStats, settingsDefault, sizedKelly } from './risk.js';
import { createUSDesk } from './server.js';
import { cryptoSignal, strategyNames } from './strategies.js';
import { readMarketFrame, streamMarket } from './stream.js';
import { terminalInputGuard, terminalStatePoll } from './terminal-state.js';
import { clip, columns, fitTerminalFrame, meter, orderReviewFrame, paint, panel, priceTick, trace, wrap } from './terminal-view.js';
import { assertBook, closeTrade, refreshTrade, submitTrade } from './trading.js';
import { weatherRange } from './weather.js';

const slug = 'us-fixture';
const end = () => new Date(Date.now() + 60000).toISOString();
const raw = () => ({ slug, id: '123', question: 'Fixture?', active: true, closed: false, endDate: end(),
  status: 'MARKET_STATUS_OPEN', minimumTradeQty: 1, orderPriceMinTickSize: .001,
  marketSides: [{ long: true }, { long: false }] });
const money = value => ({ value: String(value), currency: 'USD' });
const level = (price, size) => ({ px: money(price), qty: String(size) });
const rawBook = () => ({ marketSlug: slug, state: 'MARKET_STATE_OPEN', transactTime: new Date().toISOString(),
  bids: [level(.29, 15), level(.32, 30)], offers: [level(.55, 50), level(.33, 2), level(.36, 20)] });
const book = () => normalizeBookUS(rawBook(), slug, true, marketUS(raw()));
const input = { desk: 'kelly', slug, outcome: slug + ':yes', orderType: 'market', probability: .95, budget: 4 };
const venue = { bySlug: async () => marketUS(raw()), book: async (_id, ttl) => {
  assert.equal(ttl, 0);
  return book();
}, settlementMarket: async () => null };
const state = () => ({ settings: { ...settingsDefault }, trades: [] });

test('US quote normalization sorts both sides, complements No depth, and refuses invalid shape', () => {
  const m = marketUS(raw());
  assert.equal(m.rate, .0695);
  const no = normalizeBookUS(rawBook(), slug, false, m);
  assert.deepEqual(no.bids[0], { price: .67, size: 2 });
  assert.deepEqual(no.asks[0], { price: .68, size: 30 });
  assert.equal(book().asks[0].price, .33);
  assert.throws(() => normalizeBookUS({ ...rawBook(), marketSlug: 'wrong' }, slug, true, m), /Unrecognized/);
  assert.throws(() => normalizeBookUS({ ...rawBook(), bids: [level(.2, 'Infinity')] }, slug, true, m), /Invalid/);
});

test('public feed honors Retry-After and avoids hammering a rate-limited gateway', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  t.mock.method(Math, 'random', () => .5);
  let responses = 0;
  const fetcher = t.mock.method(globalThis, 'fetch', async () => responses++ === 0
    ? Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }) : Response.json({ ok: true }));
  await assert.rejects(json('https://public-fixture.invalid/book'), /rate-limited/);
  await assert.rejects(json('https://public-fixture.invalid/search'), /rate-limited/);
  assert.equal(fetcher.mock.callCount(), 1);
  t.mock.timers.tick(2000);
  await assert.rejects(json('https://public-fixture.invalid/search'), /rate-limited/);
  t.mock.timers.tick(750);
  assert.deepEqual(await json('https://public-fixture.invalid/book'), { ok: true });
});

test('display polls share one book for both sides, while execution cannot use an old display response', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const market = { slug: 'display-fixture', min: 1, tick: .001 };
  const wire = { marketSlug: market.slug, bids: [], offers: [], state: 'MARKET_STATE_OPEN' };
  const fetcher = t.mock.method(globalThis, 'fetch', async (_, options) => options.cache === 'no-store'
    ? Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }) : Response.json({ marketData: wire }));
  const [yes, no] = await Promise.all([displayBook(market.slug + ':yes', market), displayBook(market.slug + ':no', market)]);
  assert.ok(yes.book.tradable && no.book.tradable);
  assert.equal(fetcher.mock.callCount(), 1);
  await assert.rejects(usBook(market.slug + ':yes', 0, market), error =>
    error.status === 429 && error.retryAt > Date.now() && /Rate limited by US gateway, retrying in/.test(error.message));
  assert.equal(fetcher.mock.callCount(), 2);
  assert.ok((await displayBook('other-fixture:yes', market)).bookIssue.retryAt > Date.now());
  assert.equal(fetcher.mock.callCount(), 2);
  t.mock.timers.tick(3500);
  assert.equal((await displayBook(market.slug + ':yes', market)).book.tradable, true);
});

test('five-minute series discovery shares its listing across assets, selects the exact window and rolls over', async t => {
  const frame = Date.parse('2031-06-09T14:00:00Z'), interval = 300000;
  const row = (asset, start, status, prices = ['.45', '.55']) => ({ ...raw(), slug: `${asset}-fixture-${start}`,
    status, closed: status !== 'MARKET_STATUS_OPEN',
    marketSides: [{ long: true, price: prices[0] }, { long: false, price: prices[1] }],
    assetPriceTerms: { marketType: 'ASSET_PRICE_MARKET_TYPE_UP_DOWN', horizon: '5m', asset: { symbol: asset },
      windowStart: new Date(start).toISOString(), windowEnd: new Date(start + interval).toISOString() } });
  const fetcher = t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url);
    if (u.pathname === '/v1/series') return Response.json({ series: [{ slug: 'btc-updown-5m', id: '1' }, { slug: 'sol-updown-5m', id: '2' }] });
    if (u.pathname === '/v1/events') {
      assert.deepEqual(u.searchParams.getAll('seriesId'), ['1', '2']);
      const max = Date.parse(u.searchParams.get('endDateMax'));
      if (max <= frame + 1000) return Response.json({ events: [{ markets: [
        row('btc', frame - interval, 'MARKET_STATUS_RESOLVED', ['1', '0']),
        row('btc', frame - 2 * interval, 'MARKET_STATUS_CLOSED', ['1', '0']),
      ] }] });
      return Response.json({ events: [{ markets: [
        row('btc', frame - interval, 'MARKET_STATUS_OPEN'), row('btc', frame, 'MARKET_STATUS_OPEN'),
        row('sol', frame, 'MARKET_STATUS_OPEN'),
        row('btc', frame + interval, max > frame + 2 * interval + 1000 ? 'MARKET_STATUS_OPEN' : 'MARKET_STATUS_CLOSED'),
      ] }] });
    }
    if (u.pathname.endsWith('/book')) return Response.json({ marketData: { ...rawBook(), marketSlug: u.pathname.split('/')[3] } });
    return Response.json({ series: [] });
  });
  const [btc, sol] = await Promise.all([cryptoDesk('BTC', frame + 1000), cryptoDesk('SOL', frame + 1000)]);
  assert.equal(btc.market.slug, `btc-fixture-${frame}`);
  assert.equal(sol.market.slug, `sol-fixture-${frame}`);
  assert.equal(btc.nextStart, new Date(frame + interval).toISOString());
  assert.deepEqual(btc.tape.map(t => t.result), ['Up', null]);
  assert.equal(fetcher.mock.calls.filter(c => c.arguments[0].includes('/v1/events?')).length, 2);
  assert.equal((await cryptoDesk('BTC', frame + interval)).market.slug, `btc-fixture-${frame + interval}`);
});

test('terminal panels fit narrow columns and ticks flash only on price changes for the same outcome', () => {
  const rows = panel('A long title that needs clipping', [paint('東京 market price', 'mint'), meter(.4, 40, 'cyan')], 24);
  assert.deepEqual(rows.map(columns), [24, 24, 24, 24]);
  assert.equal(trace([1, 3, 2, 4], 3, 3).length, 3);
  assert.equal(trace([], 3).length, 1);
  const start = priceTick(null, .7, 'up', 100);
  assert.equal(priceTick(start, .7, 'up', 200), start);
  assert.deepEqual(priceTick(start, .6, 'up', 500), { key: 'up', price: .6, change: -1, until: 1900 });
  assert.equal(priceTick(start, .4, 'down', 500).change, undefined);
});

test('a delayed terminal state read cannot overwrite a newer post-command state', async () => {
  let current, resolveOld;
  const reads = [new Promise(resolve => { resolveOld = resolve; }), Promise.resolve({ mode: 'paper', killed: true })];
  const refresh = terminalStatePoll(() => reads.shift(), value => { current = value; }, assert.fail);
  const old = refresh();
  await refresh();
  resolveOld({ mode: 'live', killed: false });
  await old;
  assert.deepEqual(current, { mode: 'paper', killed: true });
});

test('terminal order review requires the ticket to fit before optional chart rows', () => {
  const header = ['header'], footer = ['footer'], ticket = ['limit', 'stake + fee'], chart = ['chart', 'plot'];
  const layout = { end: 2, width: 30, required: ticket };
  const full = fitTerminalFrame(header, [...ticket, ...chart], footer, 4, layout);
  assert.deepEqual(full, { lines: ['header', ...ticket, 'footer'], ticketVisible: true });
  assert.equal(fitTerminalFrame(header, [...ticket, ...chart], footer, 3, layout).ticketVisible, false);
  assert.equal(fitTerminalFrame(header, ticket, footer, 4, { ...layout, width: 5 }).ticketVisible, false);
});

test('terminal order review accepts an ellipsized question but not a clipped side', () => {
  const market = 'Mock crypto window', side = paint('SIDE', 'soft') + ' Up';
  const ticket = ['limit', 'stake + fee'];
  const check = (market, side) => fitTerminalFrame([], [market, side + '  REST · 22s old @ 12:00:00', ...ticket], [], 8,
    { end: 4, width: 28, required: [side, ...ticket] }).ticketVisible;
  assert.equal(check(market, side), true);
  const longQuestion = market + ' with a long market name'.repeat(8) + ' 確認?';
  assert.ok(columns(longQuestion) > 148);
  assert.match(clip(longQuestion, 148), /…/);
  assert.equal(check(longQuestion, side), true);
  assert.equal(check(market, side + ' with a long outcome name'), false);
  const confirmation = wrap('Market: ' + longQuestion, 29);
  assert.ok(confirmation.every(line => columns(line) <= 29));
  assert.equal(confirmation.join(''), 'Market: ' + longQuestion);
});

test('terminal order approval ignores paste and buffered keys', () => {
  const input = terminalInputGuard(), yes = { name: 'y' };
  assert.equal(input.orderAnswer(yes, 299), undefined);
  assert.equal(input.isPaste({ name: 'paste-start' }), true);
  assert.equal(input.orderAnswer(yes, 400), undefined);
  assert.equal(input.orderAnswer({ name: 'paste-end' }, 500), undefined);
  assert.equal(input.orderAnswer(yes, 600), true);
  assert.equal(input.orderAnswer({ name: 'return' }, 600), false);
  assert.equal(input.orderAnswer({ ...yes, ctrl: true }, 600), false);
});

test('terminal confirmation requires room for the full wrapped review and one-line prompt', () => {
  const title = 'Paper order review', prompt = 'BUY Up @≤30¢ · $3.70 total · confirm? [y/N]';
  const review = ['Market: ' + 'Window '.repeat(10) + 'ends here?', 'Side: Up', 'Estimated contracts: 10', 'Estimated fee: $0.15'];
  const full = orderReviewFrame(title, review, prompt, 48, 8);
  assert.equal(full.length, 8);
  assert.ok(full.every(line => columns(line) <= 48));
  assert.match(full.at(-1), /BUY Up @≤30¢ · \$3\.70 total · confirm\? \[y\/N\]/);
  assert.ok(full.some(line => line.includes('ends here?')));
  assert.equal(orderReviewFrame(title, review, prompt, 48, 7), null);
  assert.equal(orderReviewFrame(title, review, prompt, columns(prompt) - 1, 20), null);
});

test('paper market fills walk the low ask first, obey limits, and book sell-side fees', async () => {
  const ledger = state(), save = async () => {}, armed = () => true;
  const trade = await submitTrade({ input, state: ledger, save, armed, mode: 'paper', venue });
  assert.equal(trade.shares, 10);
  assert.equal(trade.limit, .36);
  const estimate = buyOrderTerms({ book: book(), orderType: 'market', price: .33,
    calculate: price => sizedKelly({ settings: ledger.settings, limits: { available: 1000 },
      budget: input.budget, probability: input.probability, price, rate: .0695 }) });
  assert.equal(estimate.limit, trade.limit);
  assert.equal(estimate.shares, trade.shares);
  assert.ok(estimate.fee >= trade.fees && estimate.cost >= trade.cost);
  const preview = getFill(estimate.asks, estimate.shares, estimate.limit, .0695);
  assert.deepEqual(preview, { fillPrice: trade.fillPrice, subtotal: trade.subtotal, fees: trade.fees, cost: trade.cost });
  assert.notEqual(preview.fillPrice, estimate.limit);
  assert.notEqual(preview.fees, estimate.fee);
  assert.notEqual(preview.cost, estimate.cost);
  assert.ok(Math.abs(trade.fillPrice - (2 * .33 + 8 * .36) / 10) < 1e-10);
  assert.ok(Math.abs(trade.fees - .0695 * (2 * .33 * .67 + 8 * .36 * .64)) < 1e-10);
  await closeTrade({ trade, trades: ledger.trades, save, armed, venue });
  assert.equal(trade.status, 'settled');
  assert.equal(trade.exitPrice, .32);
  assert.ok(trade.pnl < 0);
  assert.equal(risk(ledger.trades, 'paper', ledger.settings).losses, -trade.pnl);
  const resting = await submitTrade({ input: { ...input, orderType: 'limit', limit: .30 }, state: ledger, save, armed, mode: 'paper', venue });
  assert.equal(resting.status, 'open');
  await refreshTrade(resting, null, { ...venue, book: async () => ({ ...book(), asks: [{ price: .27, size: 50 }] }) });
  assert.equal(resting.status, 'filled');
  assert.ok(Math.abs(resting.fillPrice - .27) < 1e-10);
});

test('a reviewed order requires fresh depth within its confirmed price and total', async () => {
  const ledger = state();
  const submit = (review, asks, extra = {}) => submitTrade({
    input: { ...input, review, ...extra }, state: ledger, save: async () => {}, armed: () => true, mode: 'paper',
    venue: { ...venue, book: async (_id, ttl) => {
      assert.equal(ttl, 0);
      return { ...book(), asks };
    } },
  });
  const review = { priceCap: .36, totalCap: 3.6988353, shares: 10 };
  await assert.rejects(submit(review, [{ price: .37, size: 20 }]), /37¢.*review/i);
  await assert.rejects(submit(review, [{ price: .33, size: 2 }, { price: .37, size: 20 }]), /33¢.*review/i);
  await assert.rejects(submit(review, [{ price: .36, size: 20 }]), /36¢.*review/i);
  assert.equal(ledger.trades.length, 0);
  const better = await submit(review, [{ price: .32, size: 20 }]);
  assert.equal(better.shares, 10);
  assert.equal(better.fillPrice, .32);
  assert.ok(better.cost < review.totalCap);
});

test('paper uses the real age of REST books, and both order and cash-out honor gateway cooldown', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  t.mock.method(Math, 'random', () => .5);
  const wire = { ...rawBook(), transactTime: new Date(now - 22000).toISOString() };
  const rest = { ...normalizeBookUS(wire, slug, true, marketUS(raw())), source: 'REST' };
  assert.equal(bookAgeLabel(rest, now), '22s old');
  assert.equal(freshBook(rest, now), true);
  assert.equal(freshBook({ ...rest, source: 'WS' }, now), false);
  assert.throws(() => assertBook(rest, 'live'), /22s old; 15s maximum for live trading/);
  assert.doesNotThrow(() => assertBook({ ...rest, timestamp: now - 30000 }, 'paper'));
  assert.throws(() => assertBook({ ...rest, timestamp: now - 30001 }, 'paper'), /30s maximum/);
  let rateLimited = false;
  const fetcher = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(url.endsWith('/book'));
    assert.equal(options.cache, 'no-store');
    return rateLimited ? Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }) : Response.json({ marketData: wire });
  });
  const ledger = state(), save = async () => {}, armed = () => true;
  const exchange = { ...venue, book: usBook, assertGatewayReady };
  const order = type => submitTrade({ input: { ...input, orderType: type, limit: .4 }, state: ledger, save, armed, mode: 'paper', venue: exchange });
  const trade = await order('market');
  const cashOut = () => closeTrade({ trade, trades: ledger.trades, save, armed, venue: exchange });
  rateLimited = true;
  const retry = error => error.status === 429 && error.retryAt === now + 2750 && /retrying in 3s/.test(error.message);
  await assert.rejects(order('limit'), retry);
  await assert.rejects(cashOut(), retry);
  await assert.rejects(order('limit'), retry);
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(trade.status, 'filled');
  t.mock.timers.tick(2750);
  rateLimited = false;
  await cashOut();
  assert.equal(fetcher.mock.callCount(), 3);
  assert.equal(trade.status, 'settled');
});

test('paper preserves twenty different lots in the same market and rejects stale or empty snapshots', async () => {
  const ledger = state(), save = async () => {}, armed = () => true;
  for (let i = 0; i < 20; i++) {
    const ask = .2 + i / 1000;
    await submitTrade({ input: { ...input, budget: 1 }, state: ledger, save, armed, mode: 'paper',
      venue: { ...venue, book: async () => ({ ...book(), bids: [{ price: .19, size: 30 }], asks: [{ price: ask, size: 50 }] }) } });
  }
  assert.equal(new Set(ledger.trades.map(t => t.id)).size, 20);
  assert.equal(new Set(ledger.trades.map(t => t.fillPrice)).size, 20);
  const place = (target, fakeBook) => submitTrade({ input, state: target, save, armed, mode: 'paper',
    venue: { ...venue, book: async () => fakeBook } });
  await assert.rejects(place(ledger, book()), /Twenty/);
  await assert.rejects(place(state(), { ...book(), timestamp: Date.now() - 30001 }), /stale/);
  await assert.rejects(place(state(), { ...book(), asks: [] }), /empty/);
  await assert.rejects(place(state(), { ...book(), bids: [] }), /empty/);
});

test('fractional Kelly, strict edge, depth and calibration use independent logic', () => {
  const settings = { ...settingsDefault, maxBet: 1000 };
  const sized = sizedKelly({ settings, limits: { available: 1000 }, price: .5, probability: .7, rate: 0 });
  assert.equal(sized.stake, 60);
  assert.equal(sizedKelly({ settings, limits: { available: 1000 }, price: .5, probability: .58, rate: 0 }).eligible, false);
  assert.equal(getFill([{ price: .8, size: 3 }, { price: .3, size: 1 }], 3, .4, 0), null);
  const stats = researchStats([{ probability: .75, result: 1 }, { probability: .25, result: 0 }, { probability: .5, result: 'void' }]);
  assert.deepEqual(stats, { count: 2, brier: .0625 });
  const now = Date.now();
  const rows = [-40, 120, -35].map(pnl => ({ mode: 'paper', status: 'settled', settledAt: now, pnl }));
  assert.equal(risk(rows, 'paper', { ...settings, dailyLoss: 75 }, now).halted, true);
  assert.equal(risk(rows, 'paper', settings, now).losses, 75);
});

test('Kelly does not suggest a stake unless net edge strictly clears the gate', () => {
  const args = { settings: settingsDefault, limits: { available: 1000 }, price: .50, rate: .0695 };
  const below = sizedKelly({ ...args, probability: .59 });
  assert.equal((100 * below.raw).toFixed(2), '9.00');
  assert.equal(below.stake, null);
  assert.equal(kellyEdgeBlock(below, 8), 'net edge 7.26 < 8.00');
  const tied = sizedKelly({ ...args, rate: 0, probability: .58 });
  assert.equal(tied.stake, null);
  assert.equal(kellyEdgeBlock(tied, 8), 'net edge 8.00 ≤ 8.00');
  const above = sizedKelly({ ...args, probability: .60 });
  assert.ok(above.stake > 0);
  assert.equal(kellyEdgeBlock(above, 8), null);
});

test('5-minute rules use validated schedule and never infer missing prices; weather parses inclusive NWS ranges', () => {
  const now = Date.now();
  const terms = { marketType: 'ASSET_PRICE_MARKET_TYPE_UP_DOWN', horizon: '5m', windowStart: new Date(now - 120000),
    windowEnd: new Date(now + 180000) };
  assert.equal(isCurrentCrypto({ accepting: true, terms }, now), true);
  assert.equal(isCurrentCrypto({ accepting: true, terms: { ...terms, horizon: '15m' } }, now), false);
  const snap = { spot: 65520, target: 65500, up: .7, down: .31, seconds: 60 };
  for (const name of ['btc_momentum', 'odds_favorite', 'btc_and_odds', 'btc_or_odds']) assert.equal(cryptoSignal(name, snap), 'Up');
  assert.equal(cryptoSignal('btc_mean_revert', snap), 'Down');
  assert.equal(cryptoSignal('contrarian', { ...snap, down: .1 }), 'Down');
  assert.equal(cryptoSignal('resolution_sniper', { ...snap, seconds: 10, up: .98, down: .03 }), 'Up');
  assert.equal(cryptoSignal('one_cent_sniper', { ...snap, seconds: 10, down: .01 }), 'Down');
  for (const name of strategyNames) assert.equal(cryptoSignal(name, { ...snap, up: null }), null);
  assert.deepEqual(weatherRange('be between -2F and 0F?'), [-2, 0]);
  assert.deepEqual(weatherRange('be greater than or equal to 64F?'), [64, Infinity]);
});

test('automation revalidates every executable level against the strategy after fetching the uncached book', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'us-auto-test-'));
  const expires = Date.now() + 25000;
  const market = marketUS({ ...raw(), assetPriceTerms: { marketType: 'ASSET_PRICE_MARKET_TYPE_UP_DOWN', horizon: '5m',
    windowStart: new Date(expires - 300000).toISOString(), windowEnd: new Date(expires).toISOString() } });
  let shown = .01, live = [[.02, 500]], requests = 0;
  const fixtureBook = (asks, bid) => ({ ...book(), bids: [{ price: bid, size: 500 }],
    asks: asks.map(([price, size]) => ({ price, size })) });
  let upBid = .009;
  const desk = await createUSDesk({ port: 0, dist: null, dataDir: dir, keyId: undefined, secretKey: undefined, venue: {
    ...venue, bySlug: async () => market, isCurrentCrypto,
    cryptoDesk: async () => ({ market, end: market.terms.windowEnd, target: 100, spot: 120, spotTime: Date.now(),
      books: [fixtureBook([[shown, 500]], upBid), fixtureBook([[1 - upBid, 500]], 1 - shown)] }),
    book: async (outcome, ttl) => {
      assert.equal(outcome, slug + ':yes');
      assert.equal(ttl, 0);
      requests++;
      return fixtureBook(live, upBid);
    },
  } });
  const server = desk.start();
  await once(server, 'listening');
  t.after(async () => { await desk.shutdown(); await new Promise(resolve => server.close(resolve)); await rm(dir, { force: true, recursive: true }); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const read = async () => (await fetch(base + '/api/state')).json();
  const { token } = await read();
  const run = async (strategy, probability = .99) => {
    const res = await fetch(base + '/api/automation', { method: 'POST', headers: {
      origin: base, 'x-desk-token': token, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ confirm: 'ARM PAPER', asset: 'BTC', strategy, probability, budget: 3,
      minSeconds: 3, maxSeconds: 30, takeProfit: 10000, stopLoss: 100 }) });
    assert.equal(res.status, 200);
    await desk.tick();
    return read();
  };
  const moved = await run('one_cent_sniper');
  assert.equal(requests, 1);
  assert.equal(moved.trades.length, 0, 'cached 1¢ must not authorize buying a fresh 2¢ ask');
  live = [[.01, 10], [.02, 500]];
  const capped = await run('one_cent_sniper');
  assert.equal(capped.trades[0].shares, 10);
  assert.equal(capped.trades[0].limit, .01);
  shown = .66; upBid = .58; live = [[.64, 500]];
  const noFavorite = await run('odds_favorite');
  assert.equal(noFavorite.trades.length, 1, 'a fresh price below the favorite threshold must not place another order');
});

test('signed US requests verify against the documented timestamp/method/path and map No to the Yes level', () => {
  const seed = randomBytes(32), keyId = 'mock-key';
  const priv = createPrivateKey({ format: 'der', type: 'pkcs8',
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]) });
  const headers = usSigner(keyId, seed.toString('base64'), () => 1000)('POST', '/v1/orders');
  assert.equal(headers['X-PM-Access-Key'], keyId);
  assert.equal(verify(null, Buffer.from('1000POST/v1/orders'), createPublicKey(priv), Buffer.from(headers['X-PM-Signature'], 'base64')), true);
  const order = usOrder({ ...input, action: 'sell', shares: 4, limit: .41, outcome: slug + ':no' });
  assert.equal(order.intent, 'ORDER_INTENT_SELL_SHORT');
  assert.equal(order.price.value, '0.59');
  assert.equal(order.tif, 'TIME_IN_FORCE_FILL_OR_KILL');
  assert.equal(usOrder({ ...input, orderType: 'limit', shares: 2, limit: .31 }).tif, 'TIME_IN_FORCE_GOOD_TILL_CANCEL');
});

test('authenticated WebSocket subscribes to book and trade frames; disconnect clears stream', () => {
  const messages = [], sent = [];
  const socket = { send: data => sent.push(JSON.parse(data)), close() { this.onclose(); } };
  const m = marketUS(raw());
  const stop = streamMarket({ socket: () => socket }, m, data => messages.push(data));
  try {
    socket.onopen();
    assert.deepEqual(sent.map(s => s.subscribe.subscriptionType), ['SUBSCRIPTION_TYPE_MARKET_DATA', 'SUBSCRIPTION_TYPE_TRADE']);
    socket.onmessage({ data: JSON.stringify({ marketData: rawBook() }) });
    assert.equal(messages[0].books[slug + ':yes'].source, 'WS');
    assert.equal(messages[0].books[slug + ':no'].asks[0].price, .68);
    assert.equal(readMarketFrame(JSON.stringify({ marketData: { ...rawBook(), marketSlug: 'wrong' } }), m), null);
    socket.onclose();
    assert.deepEqual(messages[1], { disconnected: true });
  } finally { stop(); }
});

test('loopback live opt-in, known fill and cash-out, cancellation, unknown order reserve, and kill switch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'us-desk-test-'));
  const fakeSeed = randomBytes(32).toString('base64');
  const orders = new Map(); let net = 0, unknown = false, dispatches = 0, deny = false;
  const exchange = async (url, request) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.polymarket.us');
    assert.equal(request.headers['X-PM-Access-Key'], 'test-only');
    assert.match(request.headers['X-PM-Signature'], /^[\w+/]+=+$/);
    if (u.pathname === '/v1/account/balances') return deny ? Response.json({}, { status: 403 }) : Response.json({ balances: [] });
    if (u.pathname === '/v1/orders/open') return Response.json({ orders: [...orders.values()].filter(o => o.state === 'ORDER_STATE_NEW') });
    if (u.pathname === '/v1/portfolio/positions') {
      assert.equal(u.searchParams.get('market'), slug);
      return Response.json({ positions: net ? { [slug]: { netPositionDecimal: String(net) } } : {}, eof: true });
    }
    if (u.pathname === '/v1/orders' && request.method === 'POST') {
      dispatches++;
      const sent = JSON.parse(request.body);
      if (unknown) return Response.json({ success: true });
      const id = String(dispatches), fill = sent.tif.includes('FILL_OR_KILL');
      if (fill) net += sent.intent.includes('SELL') ? -sent.quantity : sent.quantity;
      orders.set(id, { id, marketSlug: sent.marketSlug, intent: sent.intent, state: fill ? 'ORDER_STATE_FILLED' : 'ORDER_STATE_NEW',
        cumQuantity: fill ? sent.quantity : 0, avgPx: money(sent.intent.includes('SELL') ? .32 : .35),
        commissionNotionalTotalCollected: money(.01) });
      return Response.json({ id, executions: [] });
    }
    const match = u.pathname.match(/^\/v1\/order\/(\d+)(\/cancel)?$/);
    assert.ok(match);
    const row = orders.get(match[1]);
    assert.ok(row);
    if (!match[2]) return Response.json({ order: row });
    assert.equal(JSON.parse(request.body).marketSlug, slug);
    row.state = 'ORDER_STATE_CANCELED';
    return Response.json({});
  };
  const desk = await createUSDesk({ port: 0, dist: null, dataDir: dir, venue, keyId: 'test-only', secretKey: fakeSeed,
    makeClient: (id, key) => usLiveClient(id, key, exchange) });
  const server = desk.start();
  await once(server, 'listening');
  t.after(async () => { await desk.shutdown(); await new Promise(resolve => server.close(resolve)); await rm(dir, { force: true, recursive: true }); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const read = async () => (await fetch(base + '/api/state')).json();
  const initial = await read();
  const post = (path, body) => fetch(base + '/api/' + path, { method: 'POST', headers: {
    origin: base, 'x-desk-token': initial.token, 'Content-Type': 'application/json',
  }, body: JSON.stringify(body) });
  assert.equal(initial.mode, 'paper');
  assert.equal((await post('trade', { ...input, expectedMode: 'live', confirm: 'SEND LIVE ORDER' })).status, 409);
  deny = true;
  assert.equal((await post('mode', { confirm: 'ENABLE LIVE' })).status, 403);
  assert.equal((await read()).mode, 'paper');
  deny = false;
  assert.equal((await post('mode', { confirm: 'ENABLE LIVE' })).status, 200);
  assert.equal((await post('trade', { ...input, expectedMode: 'live' })).status, 409);
  assert.equal((await post('trade', { ...input, expectedMode: 'live', confirm: 'SEND LIVE ORDER' })).status, 409);
  const review = { shares: 10, priceCap: .36, totalCap: 3.76013 };
  const place = (extra = {}) => post('trade', { ...input, expectedMode: 'live', confirm: 'SEND LIVE ORDER', review, ...extra });
  const overCap = await place({ review: { ...review, totalCap: 3.6988353 } });
  assert.equal(overCap.status, 409);
  assert.match((await overCap.json()).error, /33¢.*review/i);
  assert.equal(dispatches, 0);
  const filled = await (await place()).json();
  assert.equal(filled.status, 'filled');
  assert.equal(filled.fillPrice, .35);
  assert.equal(filled.fees, .01);
  const closed = await (await post('close', { id: filled.id, expectedMode: 'live', confirm: 'CLOSE LIVE LOT' })).json();
  assert.equal(closed.status, 'settled');
  assert.equal(closed.exitPrice, .32);
  assert.equal(closed.exitFees, .01);
  const limit = await (await place({ orderType: 'limit', limit: .3, review: { shares: 12, priceCap: .3, totalCap: 3.77514 } })).json();
  assert.equal(limit.status, 'open');
  assert.equal((await post('kill', { confirm: 'KILL' })).status, 200);
  assert.equal((await read()).trades.find(x => x.id === limit.id).status, 'canceled');
  assert.equal((await post('mode', { confirm: 'ENABLE LIVE' })).status, 409);
  assert.equal((await post('kill', { confirm: 'RESET CIRCUIT' })).status, 200);
  assert.equal((await post('mode', { confirm: 'ENABLE LIVE' })).status, 200);
  unknown = true;
  assert.equal((await place()).status, 502);
  const trapped = await read();
  assert.equal(trapped.trades[0].status, 'unverified');
  assert.ok(trapped.limits.reserved > 0);
  assert.equal((await place()).status, 409);
  assert.equal(dispatches, 4);
});
