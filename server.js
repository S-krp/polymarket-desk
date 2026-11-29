import express from 'express';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaults, fail, isPending, kelly, number, risk, windowStart } from './desk.js';
import { book, bySlug, cryptoDesk, detail, search, validSlug } from './markets.js';
import { weatherDesk, weatherEvents } from './weather.js';
import { assertRegion, liveClient } from './live.js';
import { localWallet } from './wallet.js';
import { refreshTrade, submitTrade } from './trading.js';

export async function createDesk({ dataDir = process.env.DATA_DIR ?? './data', rpc = process.env.POLYGON_RPC_URL,
  port = Number(process.env.PORT ?? 8787), dist = './dist' } = {}) {
  const dir = resolve(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = resolve(dir, 'desk.json');
  let state = { settings: { ...defaults }, trades: [], notes: [] };
  try { state = JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  async function save() {
    await writeFile(file + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(file + '.tmp', file);
  }
  const wallet = localWallet(resolve(dir, 'wallet.json'), rpc);
  let session;
  let enabled = false;
  let automation = null;
  let liveEpoch = 0;
  let queue = Promise.resolve();
  let tickPending = false;
  function serial(fn) {
    const op = queue.then(fn);
    queue = op.catch(() => {});
    return op;
  }
  const mode = () => enabled ? 'live' : 'paper';
  const place = (input, rule) => {
    const requested = mode(), epoch = liveEpoch;
    return submitTrade({ input, mode: requested, state, save, service: session?.client, walletAddress: session?.address,
      armed: () => (!rule || automation === rule) && (requested === 'paper' || (enabled && epoch === liveEpoch)) });
  };
  const pendingLive = () => state.trades.filter(t => t.mode === 'live' && ['open', 'submitting', 'unverified'].includes(t.status));
  function disarmLive() {
    liveEpoch++;
    enabled = false;
    automation = null;
  }
  async function stopLive() {
    disarmLive();
    for (const row of pendingLive()) {
      if (!row.orderId || session?.address !== row.wallet) continue;
      try {
        await session.client.cancel(row.orderId);
        await refreshTrade(row, session.client);
      } catch { /* The local reserve stays in place until the order is reconciled. */ }
    }
    await save();
  }

  async function openSession() {
    const local = await wallet.state();
    const key = local.address ? wallet.unlockedKey() : process.env.POLYMARKET_PRIVATE_KEY;
    if (!key) throw fail('Create or import and unlock a local wallet first.', 403);
    const { privateKeyToAccount } = await import('viem/accounts');
    const signer = privateKeyToAccount(key).address.toLowerCase();
    const address = (local.address ?? process.env.POLYMARKET_WALLET_ADDRESS ?? signer).toLowerCase();
    if (session?.address === address && session.signer === signer) return session;
    if (session && pendingLive().some(row => row.wallet === session.address)) {
      throw fail('Reconcile outstanding live orders before switching wallets.', 409);
    }
    const client = await liveClient(key, address, rpc);
    session = { client, address, signer };
    return session;
  }

  async function runAuto() {
    if (!automation || automation.mode !== mode() || automation.next > Date.now()) return;
    if (risk(state.trades, mode(), state.settings).halted) {
      automation = null;
      return;
    }
    const a = automation;
    a.next = Date.now() + 20000;
    try {
      let input = a;
      let key = a.slug;
      if (a.desk === 'crypto') {
        key = String(windowStart());
        if (key === a.last) return;
        const slug = `${a.asset.toLowerCase()}-updown-5m-${key}`;
        const m = await bySlug(slug);
        input = { ...a, slug, outcome: m.outcomes.find(x => x.name === a.side)?.id };
      } else if (a.desk === 'weather') {
        if (key === a.last) return;
        const w = await weatherDesk(a.event);
        const candidate = w.buckets.filter(b => b.ask && b.market.rate != null).map(b => ({ ...b,
          calc: kelly({ bankroll: state.settings.bankroll, probability: b.probability, price: b.ask, rate: b.market.rate, edge: state.settings.edge })
        })).filter(b => b.calc.eligible).sort((x, y) => y.calc.net - x.calc.net)[0];
        if (!candidate) { a.message = 'No weather bucket clears your edge threshold.'; return; }
        key = a.event;
        if (key === a.last) return;
        input = { ...a, slug: candidate.market.slug, outcome: candidate.outcome, probability: candidate.probability };
      } else if (key === a.last) return;
      if (state.trades.some(t => t.mode === mode() && t.desk === a.desk && t.slug === input.slug
        && t.automated && !['rejected', 'canceled', 'expired'].includes(t.status))) {
        a.last = key;
        return;
      }
      if (automation !== a) return;
      await place({ ...input, automated: true }, a);
      a.last = key;
      a.message = 'Order recorded.';
      if (a.desk !== 'crypto') a.next = Number.MAX_SAFE_INTEGER;
    } catch (e) { a.message = e.status ? e.message : 'Feed unavailable; no order was placed.'; }
  }

  async function tick() {
    let changed = false;
    const pending = state.trades.filter(isPending);
    await Promise.all(pending.map(async trade => {
      const before = JSON.stringify(trade);
      try { await refreshTrade(trade, trade.wallet === session?.address ? session?.client : undefined); } catch { /* Retain risk reserve. */ }
      changed ||= before !== JSON.stringify(trade);
    }));
    if (changed) await save();
    if (enabled && risk(state.trades, 'live', state.settings).halted) await stopLive();
    await runAuto();
  }

  const app = express();
  const token = randomUUID();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const localPort = req.socket.localPort;
    if (![`127.0.0.1:${localPort}`, `localhost:${localPort}`].includes(req.headers.host)) return res.sendStatus(403);
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' wss://ws-subscriptions-clob.polymarket.com; style-src 'self'; frame-ancestors 'none'; form-action 'self'" });
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && (req.get('x-desk-token') !== token || req.get('origin') !== `http://${req.headers.host}`)) {
      return res.sendStatus(403);
    }
    next();
  }, express.json({ limit: '16kb' }));
  const get = (path, fn) => app.get('/api' + path, async (req, res) => res.json(await fn(req)));
  const post = (path, fn, before) => app.post('/api' + path, async (req, res) => {
    const body = req.body ?? {};
    before?.(body);
    res.json(await serial(() => fn(body)));
  });
  get('/health', () => ({ ok: true, platform: 'polymarket.com' }));
  get('/state', async () => ({ token, mode: mode(), settings: state.settings, trades: state.trades,
    limits: risk(state.trades, mode(), state.settings), wallet: await wallet.state(), automation,
    pendingLive: pendingLive().length }));
  get('/markets', req => search(req.query.q));
  get('/market/:slug', req => detail(req.params.slug, req.query.outcome));
  get('/crypto/:asset', req => cryptoDesk(req.params.asset));
  get('/weather', () => weatherEvents());
  get('/weather/:slug', req => weatherDesk(req.params.slug));
  get('/notes/:slug', req => state.notes.filter(n => n.slug === req.params.slug));
  get('/wallet/balances', async () => {
    const { address } = await wallet.state();
    if (!address) throw fail('No local wallet yet.', 404);
    return wallet.balances(address);
  });
  post('/notes', async ({ slug, text }) => {
    if (!validSlug(slug) || typeof text !== 'string' || !text.trim() || text.length > 4000) throw fail('Write a note of up to 4,000 characters.');
    const row = { id: randomUUID(), slug, text: text.trim(), time: new Date().toISOString() };
    state.notes.unshift(row);
    await save();
    return row;
  });
  post('/settings', async input => {
    if (enabled) throw fail('Switch back to paper before changing limits.', 409);
    const next = { bankroll: number(input.bankroll, 'Bankroll', 1, 1000000),
      edge: number(input.edge, 'Minimum edge (points)', 8, 99), maxBet: number(input.maxBet, 'Per-bet limit', .01, 1000000),
      dailyLoss: number(input.dailyLoss, 'Daily loss limit', .01, 1000000) };
    if (next.dailyLoss > state.settings.dailyLoss && ['paper', 'live'].some(m => risk(state.trades, m, state.settings).halted)) {
      throw fail('The daily limit cannot be raised after a halt until the next UTC day.', 409);
    }
    state.settings = next;
    await save();
    return next;
  });
  post('/trade', input => {
    if (input.expectedMode !== mode() || (enabled && input.confirm !== 'SEND LIVE ORDER')) {
      throw fail('Execution mode changed or live order confirmation is missing. Review the ticket and retry.', 409);
    }
    return place({ ...input, automated: false });
  });
  post('/cancel', async ({ id }) => {
    const row = state.trades.find(t => t.id === id && t.status === 'open');
    if (!row) throw fail('No open order with this ID.', 404);
    if (row.mode === 'paper') row.status = 'canceled';
    else {
      if (session?.address !== row.wallet || !row.orderId) throw fail('Connect the order wallet first.', 403);
      await session.client.cancel(row.orderId);
      await refreshTrade(row, session.client);
      if (row.status === 'open') throw fail('Cancel is not confirmed; the risk stays reserved.', 409);
    }
    await save();
    return row;
  });
  post('/automation', async input => {
    if (input.stop === true) { automation = null; return { stopped: true }; }
    if (input.confirm !== `ARM ${mode().toUpperCase()}`) throw fail('Explicit automation confirmation required.');
    if (!['kelly', 'crypto', 'weather'].includes(input.desk)) throw fail('This desk does not support automation.');
    if (input.desk === 'crypto' && !['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE', 'BNB'].includes(input.asset)) throw fail('Choose a crypto asset.');
    if (input.desk === 'crypto' && !['Up', 'Down'].includes(input.side)) throw fail('Choose Up or Down.');
    if (input.desk === 'kelly' && (!validSlug(input.slug) || typeof input.outcome !== 'string')) throw fail('Choose a Kelly market and outcome.');
    if (input.desk === 'weather' && !validSlug(input.event)) throw fail('Choose a weather event.');
    if (enabled && input.desk !== 'kelly' && !state.trades.some(t => t.mode === 'paper' && t.desk === input.desk && t.status === 'settled')) {
      throw fail('Settle at least one paper trade in this desk before arming live automation.', 403);
    }
    automation = { desk: input.desk, asset: input.asset, side: input.side, slug: input.slug, outcome: input.outcome,
      event: input.event, mode: mode(), next: 0, message: 'Armed; checking on next tick.',
      probability: number(input.probability, 'Probability', 0, 1), budget: input.budget == null ? null : number(input.budget, 'Maximum spend', .01, 1000000),
      limit: input.desk === 'kelly' ? number(input.limit, 'Limit price', .001, .999) : null };
    return automation;
  }, input => { if (input.stop === true) automation = null; });
  post('/mode', async ({ confirm }) => {
    if (confirm === 'PAPER') {
      await stopLive();
      return { mode: mode(), pendingLive: pendingLive().length };
    }
    if (confirm !== 'ENABLE LIVE') throw fail('Explicit live confirmation required.');
    if (risk(state.trades, 'live', state.settings).halted) throw fail('Live daily loss limit reached. Trading is stopped until the next UTC day.', 409);
    const epoch = liveEpoch;
    await assertRegion();
    await openSession();
    if (epoch !== liveEpoch) throw fail('Live activation was canceled.', 409);
    automation = null;
    enabled = true;
    return { mode: mode() };
  }, body => { if (body.confirm === 'PAPER') disarmLive(); });
  post('/wallet/create', async ({ password, imported }) => {
    if (pendingLive().length) throw fail('Reconcile outstanding live orders before creating or importing a wallet.', 409);
    const address = await wallet.create(password, imported);
    if (session) await stopLive();
    session = undefined;
    return { address };
  });
  post('/wallet/unlock', async ({ password }) => ({ address: await wallet.unlock(password) }));
  post('/wallet/lock', async () => {
    await stopLive();
    wallet.lock();
    session = undefined;
    return { locked: true, pendingLive: pendingLive().length };
  }, disarmLive);
  post('/wallet/export', async ({ password, confirm }) => {
    if (confirm !== 'EXPORT PRIVATE KEY') throw fail('Explicit private-key export confirmation required.');
    return { privateKey: await wallet.exportKey(password) };
  });
  post('/wallet/transfer/preview', input => wallet.prepare(input));
  post('/wallet/transfer/send', async ({ id, password, confirm }) => {
    if (enabled) throw fail('Switch back to paper before making a transfer.');
    if (pendingLive().length) throw fail('Resolve outstanding live orders before moving wallet funds.', 409);
    if (confirm !== 'SEND TRANSFER') throw fail('Explicit transfer confirmation required.');
    return { hash: await wallet.send(id, password) };
  });
  post('/wallet/approvals', async ({ confirm, password }) => {
    if (confirm !== 'APPROVE TRADING') throw fail('Explicit trading approval confirmation required.');
    if (enabled) throw fail('Switch back to paper before changing approvals.');
    await assertRegion();
    if (!(await wallet.state()).address) throw fail('Only a local generated/imported EOA can approve trading in this app.');
    await wallet.exportKey(password);
    await (await openSession()).client.approve();
    return { approved: true };
  });
  if (dist) app.use(express.static(resolve(dist)));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status ?? 502).json({ error: err.status ? err.message : 'Request failed. Check the public feed or Polygon RPC and try again.' });
  });
  return { app, port, start({ quiet = false } = {}) {
    const interval = setInterval(() => {
      if (tickPending) return;
      tickPending = true;
      serial(tick).catch(() => {}).finally(() => { tickPending = false; });
    }, 5000).unref();
    const server = app.listen(port, '127.0.0.1', () => {
      if (!quiet) console.log(`Polymarket Desk: http://127.0.0.1:${server.address().port}`);
    });
    server.on('close', () => clearInterval(interval));
    return server;
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  (await createDesk()).start();
}
