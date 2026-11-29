import assert from 'node:assert/strict';
import { test } from 'node:test';
import { risk } from './desk.js';
import { refreshTrade } from './trading.js';

test('ended positions retry fresh official resolution and reserve the worst case until settled', async t => {
  const now = Date.parse('2026-11-29T05:40:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const condition = '0x' + 'a'.repeat(64);
  const trade = { desk: 'crypto', mode: 'paper', status: 'filled', slug: 'retry-test-market',
    end: new Date(now).toISOString(), outcome: '123', shares: 20, cost: 10 };
  const open = { desk: 'kelly', mode: 'paper', status: 'open', cost: 3 };
  const trades = [trade, open];
  const settings = { bankroll: 1000, maxBet: 20, dailyLoss: 13 };
  let resolved = false;
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const uri = new URL(url);
    assert.equal(uri.searchParams.get('settlement'), String(Date.now()));
    assert.match(options.headers['Cache-Control'], /no-cache/);
    assert.equal(options.headers.Pragma, 'no-cache');
    if (uri.hostname === 'gamma-api.polymarket.com') {
      return Response.json({ closed: false, conditionId: condition, clobTokenIds: '["123","456"]',
        outcomes: '["Up","Down"]', outcomePrices: '["0.999","0.001"]' });
    }
    assert.equal(uri.origin + uri.pathname, 'https://clob.polymarket.com/markets/' + condition);
    return Response.json({ closed: true, condition_id: condition, tokens: [
      { token_id: '123', price: 0, winner: false }, { token_id: '456', price: 1, winner: resolved },
    ] });
  });
  await Promise.all([refreshTrade(trade), refreshTrade({ ...trade })]);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(trade.status, 'filled');
  assert.deepEqual(risk(trades, 'paper', settings), { pnl: 0, losses: 0, reserved: 13, halted: false, available: 0 });
  t.mock.timers.tick(5000);
  await refreshTrade(trade);
  assert.equal(request.mock.callCount(), 2);
  resolved = true;
  t.mock.timers.tick(5000);
  await refreshTrade(trade);
  assert.equal(request.mock.callCount(), 4);
  assert.equal(trade.status, 'settled');
  assert.deepEqual(risk(trades, 'paper', settings), { pnl: -10, losses: 10, reserved: 3, halted: false, available: 0 });
});

test('official 50/50 resolutions pay half per share and release both reserves', async t => {
  const end = new Date(Date.now() - 1000).toISOString();
  const trades = ['123', '456'].map(outcome => ({ desk: 'kelly', mode: 'paper', status: 'filled',
    slug: 'split-test-market', end, outcome, shares: 10, cost: 6 }));
  const request = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).hostname, 'gamma-api.polymarket.com');
    return Response.json({ closed: true, umaResolutionStatus: 'resolved', clobTokenIds: '["123","456"]',
      outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]' });
  });
  await Promise.all(trades.map(trade => refreshTrade(trade)));
  assert.equal(request.mock.callCount(), 1);
  for (const trade of trades) {
    assert.equal(trade.status, 'settled');
    assert.equal(trade.payout, 5);
    assert.equal(trade.pnl, -1);
  }
  assert.equal(risk(trades, 'paper', { bankroll: 1000, dailyLoss: 20 }).reserved, 0);
});
