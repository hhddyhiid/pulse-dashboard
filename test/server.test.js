'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server.js');

function listen() {
  const server = createServer();
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

test('health probe answers 200', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.uptimeSeconds, 'number');
});

test('status payload lists every reference endpoint', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const res = await fetch(`${base}/status.json`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.app, 'pulse');
  assert.equal(body.references.length, 4);
  for (const ref of body.references) {
    assert.ok(ref.id, 'reference has an id');
    assert.ok(ref.label, 'reference has a label');
  }
});

test('unknown paths are 404', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const res = await fetch(`${base}/definitely-not-here`);
  assert.equal(res.status, 404);
});

test('root serves the dashboard', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /Pulse/);
});
