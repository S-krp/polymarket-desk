import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRisk, feePerShare, feeRate, getFill, kelly, risk, sizedKelly, windowStart, winner } from './desk.js';
import { bucket, modelMaxima } from './weather.js';
import { market } from './markets.js';
import { submitTrade } from './trading.js';
import { decryptKey, encryptKey, validateTransfer } from './wallet.js';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

test('official fee example and fee-adjusted Kelly', () => {
  assert.equal(100 * feePerShare(.5, .05), 1.25);
  const result = kelly({ bankroll: 1000, probability: .65, price: .5, rate: .05, edge: 8 });
  assert.ok(Math.abs(result.net - .1375) < 1e-12);
  assert.ok(Math.abs(result.fraction - .1375 / .4875) < 1e-12);
  assert.equal(result.stake, result.fraction * 1000);
  assert.equal(result.eligible, true);
});

test('threshold is strict and fees, not just the raw edge, matter', () => {
  const model = { bankroll: 100, probability: .58, price: .5, rate: 0, edge: 8 };
  assert.equal(kelly(model).eligible, false);
  assert.equal(kelly({ ...model, probability: .585 }).eligible, true);
  assert.equal(kelly({ ...model, probability: .585, rate: .05 }).eligible, false);
  assert.equal(kelly({ ...model, probability: .3 }).fraction, 0);
  const unknown = kelly({ ...model, rate: null });
  assert.equal(unknown.net, null);
  assert.equal(unknown.eligible, false);
  assert.equal(feeRate({ feesEnabled: false }), 0);
  assert.equal(feeRate({ feesEnabled: true, feeSchedule: { rate: .99, exponent: 2, takerOnly: true } }), null);
  assert.equal(feeRate({ feesEnabled: true, feeSchedule: { rate: .01, exponent: 1, takerOnly: true } }), .01);
});

test('display sizing caps full Kelly at ticket spend, per-bet limit, risk room and bankroll', () => {
  const input = { settings: { bankroll: 1000, maxBet: 25, edge: 8 }, limits: { available: 75 },
    price: .3, probability: .9, rate: .05 };
  assert.ok(kelly({ ...input, ...input.settings }).stake > 800);
  assert.equal(sizedKelly({ ...input, budget: 10 }).stake, 10);
  assert.equal(sizedKelly(input).stake, 25);
  assert.equal(sizedKelly({ ...input, limits: { available: 7.567 } }).stake, 7.56);
  assert.equal(sizedKelly({ ...input, limits: { available: 0 } }).stake, 0);
  assert.equal(sizedKelly({ ...input, limits: undefined }).stake, 0);
  assert.equal(sizedKelly({ ...input, bankroll: 10000, settings: { ...input.settings, bankroll: 15 } }).stake, 15);
  assert.equal(sizedKelly({ ...input, rate: null }).stake, null);
});

test('paper fills require executable depth and apply fees at each level', () => {
  const asks = [{ price: .4, size: 5 }, { price: .41, size: 5 }];
  assert.equal(getFill(asks, 8, .4, .01), null);
  assert.equal(getFill(asks, 11, .42, .01), null);
  assert.deepEqual(getFill(asks, 10, .41, .01), { subtotal: 4.05, fees: .0241, cost: 4.0741, fillPrice: .40499999999999997 });
});

const settings = { bankroll: 100, maxBet: 20, dailyLoss: 25, edge: 8 };
const now = Date.parse('2026-01-01T02:00:00Z');
const next = { mode: 'paper', desk: 'crypto', cost: 20 };
test('ledger caps cost, all open exposure, and gross daily losses across desks', () => {
  const rows = [{ mode: 'paper', status: 'settled', pnl: -9, settledAt: now },
    { mode: 'paper', status: 'settled', pnl: 17, settledAt: now },
    { mode: 'paper', status: 'open', cost: 6 },
    { mode: 'live', status: 'filled', cost: 12 }];
  assert.equal(risk(rows, 'paper', settings, now).available, 10);
  assert.throws(() => checkRisk([], { ...next, cost: 20.01 }, settings, now), /per-bet/);
  assert.throws(() => checkRisk(rows, next, settings, now), /daily risk/);
  assert.doesNotThrow(() => checkRisk(rows, { ...next, cost: 10 }, settings, now));
  assert.throws(() => checkRisk([{ mode: 'paper', status: 'settled', pnl: 5, settledAt: now }],
    { ...next, cost: 2 }, { ...settings, bankroll: 1 }, now), /bankroll/);
  rows.push({ mode: 'paper', status: 'settled', pnl: -16, settledAt: now });
  assert.throws(() => checkRisk(rows, { ...next, desk: 'weather' }, settings, now), /halted/);
  assert.equal(risk(rows, 'paper', settings, now + 86400000).available, 19);
});

test('Kelly restricts outstanding orders, and an unverified live submission fails closed', () => {
  const order = { ...next, desk: 'kelly' };
  assert.throws(() => checkRisk([{ ...order, cost: 1, status: 'open' }], order, settings, now), /one Kelly/);
  assert.doesNotThrow(() => checkRisk([{ ...order, cost: 1, status: 'filled' }], order, settings, now));
  assert.throws(() => checkRisk([{ mode: 'live', cost: 1, status: 'unverified' }], { ...next, mode: 'live' }, settings, now), /unverified/);
});

test('the kill switch prevents submission during a live exchange preflight', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/markets/slug/')) return Response.json({ slug: 'test-market', active: true, closed: false, acceptingOrders: true,
      endDate: new Date(Date.now() + 3600000).toISOString(), clobTokenIds: '["123","456"]',
      outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]', feesEnabled: false });
    if (url.includes('/book?')) return Response.json({ min_order_size: '5', tick_size: '0.01', asks: [{ price: '0.5', size: '100' }] });
    if (url.includes('/api/geoblock')) return Response.json({ blocked: false });
    throw new Error('Unexpected public request');
  });
  const state = { settings, trades: [] };
  let armed = true;
  const submit = t.mock.fn();
  const service = { openOrders: async () => { armed = false; return []; }, submit };
  await assert.rejects(submitTrade({ state, save: async () => {}, service, walletAddress: 'test-wallet',
    input: { desk: 'kelly', slug: 'test-market', outcome: '123', limit: .5, probability: .75 },
    mode: 'live', armed: () => armed }), /disarmed/);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(state.trades[0].status, 'canceled');
});

test('paper and automated live sizing cap fee-inclusive order costs on the server', async t => {
  const slug = `btc-updown-5m-${windowStart()}`;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/markets/slug/')) return Response.json({ slug, active: true, closed: false, acceptingOrders: true,
      endDate: new Date(Date.now() + 3600000).toISOString(), clobTokenIds: '["123","456"]',
      outcomes: '["Up","Down"]', outcomePrices: '["0.3","0.7"]', feesEnabled: true,
      feeSchedule: { exponent: 1, takerOnly: true, rate: .05 } });
    if (url.includes('/book?')) return Response.json({ min_order_size: '5', tick_size: '0.01', asks: [{ price: '0.3', size: '100' }] });
    if (url.includes('/api/geoblock')) return Response.json({ blocked: false });
    throw new Error('Unexpected public request');
  });
  const submit = t.mock.fn(async () => ({ ok: true, orderId: 'test-order' }));
  const state = { settings: { bankroll: 1000, maxBet: 10, dailyLoss: 75, edge: 8 }, trades: [] };
  const order = { state, save: async () => {}, armed: () => true, walletAddress: 'test-wallet',
    service: { openOrders: async () => [], submit },
    input: { desk: 'crypto', slug, outcome: '123', probability: .9, budget: 900 } };
  const paper = await submitTrade({ ...order, mode: 'paper' });
  assert.equal(paper.status, 'filled');
  assert.ok(paper.fees > 0 && paper.cost > 9.99 && paper.cost <= 10);
  state.trades.push({ mode: 'paper', desk: 'crypto', status: 'settled', pnl: 0, settledAt: Date.now() },
    { mode: 'live', status: 'settled', pnl: -68, settledAt: Date.now() });
  await submitTrade({ ...order, mode: 'live', input: { ...order.input, automated: true } });
  assert.equal(submit.mock.callCount(), 1);
  const [live] = submit.mock.calls[0].arguments;
  assert.equal(live.automated, true);
  assert.ok(live.cost > 6.99 && live.cost <= 7);
});

test('five-minute windows and oracle settlement never infer a winner from a near-one quote', () => {
  assert.equal(windowStart(Date.parse('2026-01-01T02:02:17Z')), Date.parse('2026-01-01T02:00:00Z') / 1000);
  const resolved = { closed: true, resolution: 'resolved', outcomes: [{ id: 'a', price: 1 }, { id: 'b', price: 0 }] };
  assert.equal(winner(resolved), 'a');
  assert.equal(winner({ ...resolved, closed: false }), null);
  assert.equal(winner({ ...resolved, resolution: 'proposed' }), null);
  assert.equal(winner({ ...resolved, outcomes: [{ id: 'a', price: .999 }, { id: 'b', price: .001 }] }), null);
});

test('Gamma V2 markets use position IDs and the native oracle resolution status', () => {
  const raw = { version: 'v2', closed: true, resolutionStatus: 'resolved', positionIds: ['101', '102'],
    clobTokenIds: '["201","202"]', outcomes: '["Up","Down"]', outcomePrices: '["0","1"]' };
  assert.equal(winner(market(raw)), '102');
  assert.equal(winner(market({ ...raw, resolutionStatus: 'proposed' })), null);
  assert.equal(winner(market({ ...raw, version: 'v1', umaResolutionStatus: 'resolved' })), '202');
});

test('weather buckets parse official labels and use complete station-local days', () => {
  assert.deepEqual(bucket('48–49°F', 'F'), [48, 49]);
  assert.deepEqual(bucket('−4°C or below', 'C'), [-Infinity, -4]);
  assert.deepEqual(bucket('8°C or higher', 'C'), [8, Infinity]);
  assert.equal(bucket('32°F', 'C'), null);
  const prefix = '2026-11-29';
  const hours = Array.from({ length: 24 }, (_, i) => prefix + 'T' + String(i).padStart(2, '0') + ':00');
  assert.deepEqual(modelMaxima({ time: hours, temperature_2m: hours.map(() => 12.7),
    temperature_2m_member01: hours.map((_, i) => i === 15 ? 10.4 : 0),
    temperature_2m_member02: hours.map((_, i) => i === 2 ? null : 100) }, prefix), [13, 10]);
});

test('scrypt V3 wallet can be recovered with the password, not from the stored JSON', async () => {
  const key = generatePrivateKey();
  const password = 'a local throwaway test password only';
  const encrypted = await encryptKey(key, password);
  assert.equal(encrypted.address, privateKeyToAccount(key).address.slice(2).toLowerCase());
  assert.equal(encrypted.version, 3);
  assert.equal(encrypted.crypto.kdf, 'scrypt');
  assert.ok(!JSON.stringify(encrypted).includes(key.slice(2)));
  assert.equal(await decryptKey(encrypted, password), key);
  await assert.rejects(decryptKey(encrypted, 'an incorrect wallet password'), /Incorrect/);
  encrypted.crypto.mac = '00'.repeat(32);
  await assert.rejects(decryptKey(encrypted, password), /Incorrect/);
});

test('Polygon transfer validation rejects unsafe addresses and over-precise amounts', () => {
  const own = '0x0000000000000000000000000000000000000001';
  const recipient = '0x0000000000000000000000000000000000000002';
  assert.deepEqual(validateTransfer({ recipient, asset: 'pUSD', amount: '13.000001' }, own),
    { to: recipient, asset: 'pUSD', amount: '13.000001', units: 13000001n });
  for (const invalid of [{ recipient: 'not a wallet' }, { recipient: own }, { recipient: '0x' + '00'.repeat(20) },
    { asset: 'USDC' }, { amount: '0' }, { amount: '1e-3' }, { amount: '0.0000001' }]) {
    assert.throws(() => validateTransfer({ recipient, asset: 'pUSD', amount: '13', ...invalid }, own));
  }
});
