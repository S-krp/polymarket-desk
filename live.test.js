import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { liveClient } from './live.js';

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
