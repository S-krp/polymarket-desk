import express from 'express';
import { bookPollMs, freshBook } from './feed.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fail, isPending, number, risk } from '../desk.js';
import * as market from './markets.js';
import { weatherDesk, weatherEvents } from './weather.js';
import { usLiveClient } from './live.js';
import { streamMarket } from './stream.js';
import { cryptoSignal, microstructure, orderBookImbalance, strategyNames } from './strategies.js';
import { equityCurve, researchStats, settingsDefault } from './risk.js';
import { closeTrade, refreshTrade, submitTrade } from './trading.js';

export async function createUSDesk({ dataDir = process.env.US_DATA_DIR ?? './data/us',
  port = Number(process.env.US_PORT ?? 8788), dist = new URL('./dist/', import.meta.url).pathname,
  venue = market, makeClient = usLiveClient, keyId = process.env.POLYMARKET_KEY_ID,
  secretKey = process.env.POLYMARKET_SECRET_KEY, forecasts = weatherDesk } = {}) {
  const dir = resolve(dataDir), file = resolve(dir, 'desk.json');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let state = { venue: 'us', settings: { ...settingsDefault }, trades: [], notes: [], forecasts: [], killed: false };
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    if (raw.venue !== 'us') throw fail('US_DATA_DIR must not point to the international desk ledger.');
    state = { ...state, ...raw };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  async function save() {
    await writeFile(file + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(file + '.tmp', file);
  }
  let queue = Promise.resolve(), epoch = 0, armedLive = false, automation, client, tickPending = false;
  const streams = new Set();
  const mode = () => armedLive ? 'live' : 'paper';
  function serial(op) {
    const result = queue.then(op);
    queue = result.catch(() => {});
    return result;
  }
  function disarm() {
    epoch++;
    automation = null;
    armedLive = false;
  }
  const pendingLive = () => state.trades.filter(t => t.mode === 'live' && (t.status === 'open' || t.status === 'submitting'
    || t.status === 'unverified' || (t.status === 'filled' && t.exit)));
  function authenticated() {
    if (!client) client = makeClient(keyId, secretKey);
    return client;
  }
  async function stopLive() {
    disarm();
    for (const row of pendingLive()) {
      const order = row.exit?.orderId ?? row.orderId;
      if (!order || row.wallet !== keyId || (row.exit && !row.exit.orderId)) continue;
      try {
        await authenticated().cancel(order, row);
        await refreshTrade(row, client, venue);
      } catch { /* Never release an unconfirmed reserve. */ }
    }
    await save();
  }
  const currentRisk = () => risk(state.trades, mode(), state.settings);
  async function place(input, rule, reference) {
    const initial = epoch, requested = mode();
    if (state.killed || currentRisk().halted) throw fail('Circuit is open: new orders are disabled.', 409);
    if (requested === 'live' && pendingLive().some(t => t.status === 'unverified' || t.status === 'submitting' || t.exit?.unverified)) {
      throw fail('Reconcile ambiguous live submissions before sending another order.', 409);
    }
    return submitTrade({ input, state, save, mode: requested, service: requested === 'live' ? authenticated() : undefined,
      walletAddress: keyId, venue, forecast: forecasts, strategy: rule ? { rule, reference } : null,
      armed: () => epoch === initial && requested === mode() && !state.killed && (!rule || automation === rule) });
  }
  async function close(row, automatic = false) {
    const counter = epoch;
    return closeTrade({ trade: row, trades: state.trades, save, venue, automatic,
      service: row.mode === 'live' && armedLive && row.wallet === keyId ? authenticated() : undefined,
      armed: () => epoch === counter && (row.mode === 'paper' || armedLive) });
  }
  async function crypto(asset) {
    const data = await venue.cryptoDesk(asset);
    const { market: active, books, spot, target, end } = data;
    const up = active?.outcomes.findIndex(x => x.name === 'Up') ?? -1;
    const down = active?.outcomes.findIndex(x => x.name === 'Down') ?? -1;
    const fresh = i => {
      const book = books[i];
      return freshBook(book, Date.now(), mode()) && book.bids.length ? book : null;
    };
    const snapshot = { spot, target, up: fresh(up)?.asks[0]?.price, down: fresh(down)?.asks[0]?.price,
      seconds: (Date.parse(end) - Date.now()) / 1000, imbalance: orderBookImbalance(fresh(up)) };
    return { ...data, snapshot, indicators: microstructure(data.candles ?? []),
      signals: Object.fromEntries(strategyNames.map(name => [name, cryptoSignal(name, snapshot)])) };
  }
  async function runAuto() {
    const rule = automation;
    if (!rule || rule.next > Date.now()) return;
    if (state.killed || currentRisk().halted) { automation = null; return; }
    rule.next = Date.now() + 20000;
    try {
      const feed = await crypto(rule.asset);
      const side = cryptoSignal(rule.strategy, feed.snapshot, rule);
      if (!side) { rule.message = 'No entry signal inside the current window.'; return; }
      const outcome = feed.market?.outcomes.find(o => o.name === side);
      if (!outcome || automation !== rule) return;
      await place({ ...rule, desk: 'crypto', orderType: 'market', slug: feed.market.slug, outcome: outcome.id, automated: true }, rule, feed);
      rule.message = side + ' order recorded.';
    } catch (error) {
      rule.message = error.status ? error.message : 'Feed unavailable; no new entry.';
      if (error.retryAt) rule.next = Math.max(rule.next, error.retryAt);
    }
  }
  async function tick() {
    let changed = false;
    function cancelPaperIfHalted() {
      if (!state.killed && !risk(state.trades, 'paper', state.settings).halted) return;
      for (const row of state.trades) if (row.mode === 'paper' && row.status === 'open') { row.status = 'canceled'; changed = true; }
    }
    cancelPaperIfHalted();
    await Promise.all(state.trades.filter(isPending).map(async row => {
      const before = JSON.stringify(row);
      try { await refreshTrade(row, row.wallet === keyId && keyId && secretKey ? authenticated() : undefined, venue); }
      catch { /* Leave the current reserve intact. */ }
      changed ||= JSON.stringify(row) !== before;
    }));
    for (const row of state.trades) {
      if (state.killed || venue.gatewayRetryAt?.() || row.status !== 'filled' || row.exit || (row.takeProfit == null && row.stopLoss == null)
        || (row.mode === 'live' && !armedLive)) continue;
      try { if (await close(row, true)) changed = true; } catch { /* No confirmed exit. */ }
    }
    cancelPaperIfHalted();
    const due = state.forecasts.filter(row => row.result == null && (!row.end || Date.parse(row.end) <= Date.now())).slice(0, 30);
    await Promise.all(due.map(async row => {
      try {
        const m = await venue.settlementMarket(row.slug);
        const value = m?.outcomes.find(o => o.id === row.outcome)?.price;
        if (value === 0 || value === 1) { row.result = value; changed = true; }
        else if (m?.resolution === 'resolved' && Number.isFinite(value)) { row.result = 'void'; changed = true; }
      } catch { /* Do not score forecasts without official resolution. */ }
    }));
    if (changed) await save();
    if (currentRisk().halted) automation = null;
    if (armedLive && currentRisk().halted) await stopLive();
    await runAuto();
  }
  const app = express(), token = randomUUID();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (![`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`].includes(req.headers.host)) return res.sendStatus(403);
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; style-src 'self'; frame-ancestors 'none'; form-action 'self'" });
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && (req.get('x-desk-token') !== token || req.get('origin') !== `http://${req.headers.host}`)) return res.sendStatus(403);
    next();
  }, express.json({ limit: '16kb' }));
  const get = (path, fn) => app.get('/api' + path, async (req, res) => res.json(await fn(req)));
  const post = (path, fn, before) => app.post('/api' + path, async (req, res) => {
    const body = req.body ?? {};
    before?.(body);
    const at = epoch;
    res.json(await serial(() => fn(body, at)));
  });
  get('/health', () => ({ ok: true, platform: 'polymarket.us' }));
  get('/state', () => ({ token, mode: mode(), settings: state.settings, trades: state.trades, automation,
    killed: state.killed, limits: currentRisk(), calibration: researchStats(state.forecasts), pendingLive: pendingLive().length,
    authenticatedFeed: !!(keyId && secretKey), gatewayRetryAt: venue.gatewayRetryAt?.(),
    equity: equityCurve(state.trades, state.settings.bankroll) }));
  get('/markets', req => venue.search(req.query.q));
  get('/market/:slug', req => venue.detail(req.params.slug, req.query.outcome));
  get('/marks', async req => {
    const ids = new Set(typeof req.query.ids === 'string' ? req.query.ids.split(',').slice(0, 15) : []);
    const rows = state.trades.filter(t => ids.has(t.id) && t.status === 'filled');
    const books = new Map([...new Set(rows.map(t => t.outcome))].map(id => [id, venue.book(id, bookPollMs).catch(() => null)]));
    return Object.fromEntries(await Promise.all(rows.map(async row => {
      const b = await books.get(row.outcome);
      const mark = freshBook(b)
        && b.asks.length && b.bids.length ? b.bids[0].price : null;
      return [row.id, mark == null ? null : { mark, time: b.timestamp, pnl: (mark - row.fillPrice) * row.shares - (row.fees ?? 0) }];
    })));
  });
  get('/crypto/:asset', req => crypto(req.params.asset));
  get('/weather', weatherEvents);
  get('/weather/:slug', req => forecasts(req.params.slug, { display: true, selected: req.query.outcome }));
  get('/notes/:slug', req => state.notes.filter(n => n.slug === req.params.slug));
  app.get('/api/stream/:slug', async (req, res) => {
    if (!keyId || !secretKey) throw fail('US WebSocket requires API credentials; using public REST.', 403);
    if (streams.size >= 8) throw fail('Too many quote streams.', 429);
    const m = await venue.bySlug(req.params.slug, 8000);
    const service = authenticated();
    res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    res.flushHeaders();
    const stop = streamMarket(service, m, frame => res.write('data: ' + JSON.stringify(frame) + '\n\n'));
    const ping = setInterval(() => res.write(': keepalive\n\n'), 15000);
    const cleanup = () => { clearInterval(ping); stop(); streams.delete(cleanup); res.end(); };
    streams.add(cleanup);
    res.once('close', cleanup);
  });
  post('/notes', async ({ slug, text, outcome, probability }) => {
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw fail('Write a note of 1 to 4,000 characters.');
    const m = await venue.bySlug(slug, 8000);
    const row = { id: randomUUID(), slug: m.slug, text: text.trim(), time: Date.now() };
    if (probability != null) {
      if (!m.accepting || !m.outcomes.some(o => o.id === outcome)) throw fail('Forecast requires an active market and a valid side.');
      row.outcome = outcome;
      row.probability = number(probability, 'Probability', 0, 1);
      state.forecasts.unshift({ ...row, end: m.end, result: null });
    }
    state.notes.unshift(row);
    await save();
    return row;
  });
  post('/settings', async input => {
    if (armedLive || pendingLive().length) throw fail('Disarm live and reconcile pending orders before changing risk.', 409);
    const next = { bankroll: number(input.bankroll, 'Bankroll', 1, 1000000),
      edge: number(input.edge, 'Net edge (points)', 0, 99), maxBet: number(input.maxBet, 'Per-bet cap', .01, 1000000),
      dailyLoss: number(input.dailyLoss, 'Gross daily cap', .01, 1000000),
      kellyFraction: number(input.kellyFraction, 'Kelly multiplier', .01, 1) };
    if (next.dailyLoss > state.settings.dailyLoss && ['paper', 'live'].some(m => risk(state.trades, m, state.settings).halted)) {
      throw fail('The daily cap cannot be raised after a halt until the next UTC day.', 409);
    }
    state.settings = next;
    await save();
    return next;
  });
  post('/mode', async ({ confirm }, at) => {
    if (confirm === 'PAPER') { await stopLive(); return { mode: mode() }; }
    if (confirm !== 'ENABLE LIVE' || state.killed || risk(state.trades, 'live', state.settings).halted) {
      throw fail('Live requires explicit opt-in and an enabled risk circuit.', 409);
    }
    if (pendingLive().some(row => row.wallet !== keyId)) throw fail('Pending orders belong to another credential.', 409);
    if (at !== epoch) throw fail('Live activation was canceled.', 409);
    await authenticated().balances();
    if (at !== epoch) throw fail('Live activation was canceled.', 409);
    automation = null;
    armedLive = true;
    return { mode: mode() };
  }, input => { if (input.confirm === 'PAPER') disarm(); });
  post('/trade', input => {
    if (input.expectedMode !== mode() || (armedLive && input.confirm !== 'SEND LIVE ORDER')) throw fail('Review execution mode and confirm.', 409);
    if (!input.review) throw fail('Review the order price and total before placing it.', 409);
    return place({ ...input, automated: false });
  });
  post('/close', async ({ id, expectedMode, confirm }) => {
    if (expectedMode !== mode() || (armedLive && confirm !== 'CLOSE LIVE LOT')) throw fail('Review execution mode and confirm.', 409);
    const row = state.trades.find(t => t.id === id && t.mode === mode());
    if (!row) throw fail('Position not found.', 404);
    const result = await close(row);
    await save();
    return result;
  });
  post('/cancel', async ({ id }) => {
    const row = state.trades.find(t => t.id === id && t.status === 'open');
    if (!row) throw fail('No working order with this ID.', 404);
    if (row.mode === 'paper') row.status = 'canceled';
    else {
      if (!row.orderId || row.wallet !== keyId) throw fail('Use the credential associated with this order.', 403);
      const service = authenticated();
      await service.cancel(row.orderId, row);
      await refreshTrade(row, service, venue);
    }
    await save();
    return row;
  });
  post('/kill', async ({ confirm }) => {
    if (confirm === 'RESET CIRCUIT') { state.killed = false; await save(); return { killed: false }; }
    if (confirm !== 'KILL') throw fail('Explicit kill confirmation required.');
    state.killed = true;
    for (const row of state.trades) if (row.mode === 'paper' && row.status === 'open') row.status = 'canceled';
    await stopLive();
    return { killed: true, pendingLive: pendingLive().length };
  }, input => { if (input.confirm === 'KILL') disarm(); });
  post('/automation', input => {
    if (input.stop === true) { automation = null; return { stopped: true }; }
    if (input.confirm !== `ARM ${mode().toUpperCase()}` || state.killed || currentRisk().halted
      || !strategyNames.includes(input.strategy) || !market.assets.includes(input.asset)) throw fail('Select a strategy and explicitly arm the current mode.');
    const minSeconds = number(input.minSeconds, 'Earliest remaining seconds', 3, 299);
    const maxSeconds = number(input.maxSeconds, 'Latest remaining seconds', minSeconds, 300);
    automation = { strategy: input.strategy, asset: input.asset, minSeconds, maxSeconds, next: 0, message: 'Armed for next tick.',
      probability: number(input.probability, 'Probability', 0, 1), budget: number(input.budget, 'Maximum spend', .01, 1000000),
      takeProfit: number(input.takeProfit, 'Take profit', .01, 10000), stopLoss: number(input.stopLoss, 'Stop loss', .01, 100) };
    return automation;
  }, input => { if (input.stop === true) automation = null; });
  if (dist) app.use(express.static(dist));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.retryAt) res.set('Retry-After', String(Math.max(0, Math.ceil((error.retryAt - Date.now()) / 1000))));
    res.status(error.status ?? 502).json({ error: error.status ? error.message : 'Request failed or the upstream feed is unavailable.', retryAt: error.retryAt });
  });
  return { app, tick: () => serial(tick), start() {
    const interval = setInterval(() => {
      if (tickPending) return;
      tickPending = true;
      serial(tick).catch(() => {}).finally(() => { tickPending = false; });
    }, 5000).unref();
    const server = app.listen(port, '127.0.0.1');
    server.on('close', () => clearInterval(interval));
    return server;
  }, async shutdown() {
    disarm();
    streams.forEach(stop => stop());
    await serial(stopLive);
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const desk = await createUSDesk();
  const server = desk.start();
  server.once('listening', () => console.log(`Polymarket US Desk: http://127.0.0.1:${server.address().port}`));
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, async () => {
    try { await desk.shutdown(); } finally { server.close(); }
  });
}
