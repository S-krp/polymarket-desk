import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createDesk } from './server.js';

test('local API starts in paper and guards writes, live activation and mode races', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'desk-test-'));
  const desk = await createDesk({ dataDir: dir, port: 0 });
  const server = desk.start();
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const initial = await (await fetch(origin + '/api/state')).json();
  assert.equal(initial.mode, 'paper');
  assert.equal(initial.wallet.address, null);
  const post = (path, body, headers = {}) => fetch(origin + '/api/' + path, {
    method: 'POST', headers: { origin, 'x-desk-token': initial.token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await post('notes', { slug: 'test-market', text: 'note' }, { origin: 'https://other.example' })).status, 403);
  assert.equal((await post('mode', { confirm: 'NO' })).status, 400);
  assert.equal((await post('trade', { expectedMode: 'live', confirm: 'SEND LIVE ORDER' })).status, 409);
  assert.equal((await post('settings', { ...initial.settings, edge: 7 })).status, 400);
  const note = await (await post('notes', { slug: 'test-market', text: '  Thesis  ' })).json();
  assert.equal(note.text, 'Thesis');
  assert.ok(Date.parse(note.time));
  const notes = await (await fetch(origin + '/api/notes/test-market')).json();
  assert.deepEqual(notes, [note]);
});

test('creating a local wallet disarms the env signer and requires unlocking before switching signers', async t => {
  const envKey = process.env.POLYMARKET_PRIVATE_KEY;
  const envWallet = process.env.POLYMARKET_WALLET_ADDRESS;
  t.after(() => {
    if (envKey == null) delete process.env.POLYMARKET_PRIVATE_KEY;
    else process.env.POLYMARKET_PRIVATE_KEY = envKey;
    if (envWallet == null) delete process.env.POLYMARKET_WALLET_ADDRESS;
    else process.env.POLYMARKET_WALLET_ADDRESS = envWallet;
  });
  const generated = generatePrivateKey();
  process.env.POLYMARKET_PRIVATE_KEY = generated;
  delete process.env.POLYMARKET_WALLET_ADDRESS;
  const dir = await mkdtemp(join(tmpdir(), 'desk-test-'));
  const server = (await createDesk({ dataDir: dir, port: 0 })).start({ quiet: true });
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const realFetch = globalThis.fetch;
  const authenticated = [];
  let bookStarted, releaseBook;
  const waitingForBook = new Promise(resolve => { bookStarted = resolve; });
  const bookPause = new Promise(resolve => { releaseBook = resolve; });
  t.after(() => releaseBook());
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const uri = new URL(url.url ?? url);
    if (uri.origin === origin) return realFetch(url, options);
    if (uri.pathname === '/api/geoblock') return Response.json({ blocked: false });
    if (uri.pathname === '/markets/slug/stop-test') return Response.json({ slug: 'stop-test', closed: false, acceptingOrders: true,
      clobTokenIds: '["123","456"]', outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]', feesEnabled: false });
    if (uri.pathname === '/book') {
      bookStarted();
      await bookPause;
      return Response.json({ min_order_size: '5', tick_size: '0.01', asks: [{ price: '0.5', size: '100' }] });
    }
    assert.equal(uri.pathname, '/auth/api-key');
    authenticated.push(new Headers(url.headers ?? options?.headers).get('POLY_ADDRESS')?.toLowerCase());
    return Response.json({ apiKey: 'test', secret: 'c2VjcmV0', passphrase: 'test' });
  });
  const state = async () => (await fetch(origin + '/api/state')).json();
  const { token } = await state();
  const post = (path, body) => fetch(origin + '/api/' + path, {
    method: 'POST', headers: { origin, 'x-desk-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const enable = () => post('mode', { confirm: 'ENABLE LIVE' });
  const password = 'offline test password';
  assert.equal((await enable()).status, 200);
  const { address } = await (await post('wallet/create', { password })).json();
  assert.equal((await state()).mode, 'paper');
  assert.equal((await enable()).status, 403);
  assert.equal((await post('wallet/unlock', { password })).status, 200);
  assert.equal((await enable()).status, 200);
  assert.deepEqual(authenticated, [privateKeyToAccount(generated).address.toLowerCase(), address.toLowerCase()]);
  const order = post('trade', { expectedMode: 'live', confirm: 'SEND LIVE ORDER', desk: 'kelly',
    slug: 'stop-test', outcome: '123', probability: .75, limit: .5 });
  await waitingForBook;
  const stopping = post('mode', { confirm: 'PAPER' });
  try {
    const deadline = Date.now() + 2000;
    while ((await state()).mode !== 'paper' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await state()).mode, 'paper');
  } finally { releaseBook(); }
  assert.equal((await order).status, 409);
  assert.equal((await stopping).status, 200);
  assert.deepEqual((await state()).trades, []);
});

test('creating or importing a wallet is refused before writing a keystore if an old live order is unreconciled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'desk-test-'));
  const trade = { mode: 'live', status: 'open', wallet: 'old-wallet', orderId: 'old-order', cost: 5 };
  await writeFile(join(dir, 'desk.json'), JSON.stringify({ settings: { bankroll: 1000, dailyLoss: 100 }, trades: [trade], notes: [] }));
  const server = (await createDesk({ dataDir: dir, port: 0 })).start({ quiet: true });
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { token } = await (await fetch(origin + '/api/state')).json();
  const result = await fetch(origin + '/api/wallet/create', {
    method: 'POST', headers: { origin, 'x-desk-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'offline test password', imported: generatePrivateKey() }),
  });
  assert.equal(result.status, 409);
  assert.match((await result.json()).error, /reconcile/i);
  await assert.rejects(stat(join(dir, 'wallet.json')), { code: 'ENOENT' });
  const state = await (await fetch(origin + '/api/state')).json();
  assert.deepEqual(state.trades, [trade]);
  assert.equal(state.pendingLive, 1);
});
