import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { RequestRejectedError, TransportError } from '@polymarket/client';
import { checkRisk, defaults } from './desk.js';
import { liveClient, submitPreparedOrder } from './live.js';
import { submitTrade } from './trading.js';

test('the SDK preflight lists EOA orders with account credentials', async t => {
  const request = t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url.url ?? url).pathname;
    if (path === '/auth/api-key') return Response.json({ apiKey: 'test', secret: 'c2VjcmV0', passphrase: 'test' });
    assert.equal(path, '/data/orders');
    return Response.json({ data: [], next_cursor: 'LTE=', limit: 100, count: 0 });
  });
  const client = await liveClient(generatePrivateKey());
  assert.deepEqual(await client.openOrders(), []);
  assert.equal(request.mock.callCount(), 2);
});

test('definitive SDK order rejection releases the reserve, but an ambiguous send does not', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/markets/slug/')) return Response.json({ slug: 'reject-test', closed: false, acceptingOrders: true,
      clobTokenIds: '["123","456"]', outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]', feesEnabled: false });
    if (url.includes('/book?')) return Response.json({ min_order_size: '5', tick_size: '0.01', asks: [{ price: '0.5', size: '100' }] });
    if (url.includes('/api/geoblock')) return Response.json({ blocked: false });
    throw new Error('Unexpected public request');
  });
  const state = { settings: defaults, trades: [] };
  const input = { desk: 'kelly', slug: 'reject-test', outcome: '123', limit: .5, probability: .75 };
  let rejection = new RequestRejectedError('Invalid order payload', { status: 400 });
  const client = { postOrder: async () => { throw rejection; } };
  const order = { state, input, save: async () => {}, walletAddress: 'test-wallet', mode: 'live', armed: () => true,
    service: { openOrders: async () => [], submit: (_, armed) => submitPreparedOrder(client, async () => ({}), armed) } };
  await assert.rejects(submitTrade(order), /Polymarket rejected/);
  assert.equal(state.trades[0].status, 'rejected');
  assert.doesNotThrow(() => checkRisk(state.trades, { ...input, mode: 'live', cost: 1 }, defaults));
  rejection = new TransportError('Lost connection after post');
  await assert.rejects(submitTrade(order), /could not be verified/);
  assert.equal(state.trades[0].status, 'unverified');
  assert.throws(() => checkRisk(state.trades, { ...input, mode: 'live', cost: 1 }, defaults), /unverified/);
});

test('disarm during SDK preparation prevents posting the signed order', async t => {
  const postOrder = t.mock.fn();
  let armed = true;
  const result = await submitPreparedOrder({ postOrder }, async () => { armed = false; return {}; }, () => armed);
  assert.deepEqual(result, { canceled: true });
  assert.equal(postOrder.mock.callCount(), 0);
});
