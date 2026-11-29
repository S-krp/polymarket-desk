import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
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
