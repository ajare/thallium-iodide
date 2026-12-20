import test from 'node:test';
import assert from 'node:assert/strict';
import { scanComfyUI } from '../src/comfyui.js';
import { DEFAULT_COMFYUI_URL } from '../src/config.js';

const respond = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

test('counts running and pending prompts from a usable /queue response', async () => {
  const status = await scanComfyUI(DEFAULT_COMFYUI_URL, 1000, respond(200, {
    queue_running: [[1, 'a', {}, [], {}], [2, 'b', {}, [], {}]],
    queue_pending: [[3, 'c', {}], [4, 'd', {}], [5, 'e', {}]]
  }));
  assert.equal(status.up, true);
  assert.equal(status.running, 2);
  assert.equal(status.pending, 3);
  assert.equal(status.error, null);
  assert.equal(status.url, DEFAULT_COMFYUI_URL);
  assert.ok(!Number.isNaN(Date.parse(status.checkedAt)));
  assert.equal(DEFAULT_COMFYUI_URL, 'http://127.0.0.1:8188/queue');
});

test('accepts empty queues and reports unusable shapes without failing the probe', async () => {
  const idle = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, respond(200, { queue_running: [], queue_pending: [] }));
  assert.equal(idle.up, true);
  assert.equal(idle.running, 0);
  assert.equal(idle.pending, 0);
  // Older builds report running prompts under queue.
  const legacy = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, respond(200, { queue: [[1, 'a', {}, [], {}]], queue_pending: [] }));
  assert.equal(legacy.up, true);
  assert.equal(legacy.running, 1);
  assert.equal(legacy.pending, 0);
  const partial = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, respond(200, { queue_running: [] }));
  assert.equal(partial.up, true);
  assert.equal(partial.running, 0);
  assert.equal(partial.pending, null);
  assert.match(partial.error!, /queue_running/);
  const partialPending = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, respond(200, { queue_pending: [] }));
  assert.equal(partialPending.up, true);
  assert.equal(partialPending.running, null);
  assert.equal(partialPending.pending, 0);
  assert.match(partialPending.error!, /queue_running/);
  for (const body of [{}, { queue_running: 'busy', queue_pending: null }, null]) {
    const status = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, respond(200, body));
    assert.equal(status.up, true);
    assert.match(status.error!, /queue_running/);
    assert.equal(status.running, null);
    assert.equal(status.pending, null);
  }
});

test('reports failures and non-2xx responses as down, not as server errors', async () => {
  const refused = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
  assert.equal(refused.up, false);
  assert.equal(refused.running, null);
  assert.equal(refused.pending, null);
  assert.match(refused.error!, /fetch failed/);
  const serverError = await scanComfyUI('http://127.0.0.1:8188/queue', 1000, respond(500, { error: 'boom' }));
  assert.equal(serverError.up, false);
  assert.equal(serverError.error, 'HTTP 500');
});