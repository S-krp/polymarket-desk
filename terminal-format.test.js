import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cash } from './terminal-format.js';

test('terminal whole-dollar formatting keeps cents for small nonzero amounts', () => {
  assert.equal(cash(0, 0) + '/' + cash(.01, 0), '$0/$0.01');
  assert.equal(cash(.03, 0), '$0.03');
  assert.equal(cash(-.01, 0), '$-0.01');
  assert.equal(cash(.5, 0), '$1');
  assert.equal(cash(1000.25, 0), '$1,000');
  assert.equal(cash(0), '$0.00');
  assert.equal(cash(.00025, 5), '$0.00025');
  assert.equal(cash(null, 0), '—');
});
