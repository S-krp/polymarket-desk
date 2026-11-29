import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults } from './desk.js';
import { refreshTrade, submitTrade } from './trading.js';

test('a weather market that still accepts orders can trade after its scheduled end', async t => {
  const event = 'highest-temperature-in-nyc-on-november-29-2026';
  const slug = event + '-52-53f';
  const date = '2026-11-29';
  const market = { slug, groupItemTitle: '52-53°F', endDate: '2026-01-01T00:00:00Z', closed: false,
    acceptingOrders: true, outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]', clobTokenIds: '["123","456"]', feesEnabled: false };
  const hourly = { time: Array.from({ length: 24 }, (_, i) => date + 'T' + String(i).padStart(2, '0') + ':00') };
  for (let i = 0; i < 10; i++) hourly['temperature_2m_member' + i] = Array(24).fill(52);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/markets/slug/')) return Response.json(market);
    if (url.includes('/events/slug/')) return Response.json({ description: 'NYC (KLGA)', markets: [market] });
    if (url.includes('/ensemble?')) return Response.json({ hourly });
    if (url.includes('/book?')) return Response.json({ min_order_size: '5', tick_size: '0.01', asks: [{ price: '.5', size: '100' }] });
    throw new Error('Unexpected public request');
  });
  const trade = await submitTrade({ state: { settings: defaults, trades: [] }, save: async () => {}, mode: 'paper', armed: () => true,
    input: { desk: 'weather', slug, event, outcome: '123', probability: 0 } });
  assert.equal(trade.status, 'filled');
});

test('past-date resting paper limits follow actual market state, not scheduled end', async t => {
  const end = '2026-01-01T00:00:00Z';
  const market = { endDate: end, closed: false, acceptingOrders: true };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/markets/slug/closed-kelly-test')) return Response.json({ ...market, closed: true, acceptingOrders: false });
    if (url.includes('/markets/slug/')) return Response.json(market);
    if (url.includes('/book?')) return Response.json({ min_order_size: '5', tick_size: '0.01', asks: [{ price: '.5', size: '100' }] });
    throw new Error('Unexpected public request');
  });
  const trade = { status: 'open', mode: 'paper', desk: 'kelly', end, slug: 'open-kelly-test', outcome: '123',
    shares: 10, limit: .5, rate: 0, cost: 5 };
  const closed = { ...trade, slug: 'closed-kelly-test' };
  await refreshTrade(trade);
  await refreshTrade(closed);
  assert.equal(trade.status, 'filled');
  assert.equal(closed.status, 'expired');
});
