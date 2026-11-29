import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLiveStop } from './terminal-shutdown.js';

test('terminal exit waits for live cancellation even after state changes to paper', async t => {
  let release;
  const send = t.mock.fn(() => new Promise(resolve => { release = resolve; }));
  const stop = createLiveStop(send);
  assert.equal(stop.waitForExit(false), undefined);
  const request = stop.request();
  const waiting = stop.waitForExit(false);
  assert.equal(waiting, request);
  assert.equal(stop.waitForExit(true), request);
  const exit = t.mock.fn();
  waiting.then(exit);
  await Promise.resolve();
  assert.equal(exit.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 1);
  release({ mode: 'paper', pendingLive: 0 });
  assert.deepEqual(await waiting, { mode: 'paper', pendingLive: 0 });
  assert.equal(exit.mock.callCount(), 1);
  assert.equal(stop.pending, undefined);
});
