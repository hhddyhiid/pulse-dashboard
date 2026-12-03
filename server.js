'use strict';

/**
 * Pulse — a lightweight regional service health dashboard.
 *
 * Zero runtime dependencies. The HTTP layer, the sampler and the small
 * RFC 6455 channel used by the dashboard all live in this file.
 */

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = require('./package.json').version;
const PORT = Number(process.env.PORT || 3000);
const REGION = (process.env.REGION || '').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');

const STARTED_AT = Date.now();

/** Reference endpoints used for the latency cards. */
const REFERENCES = [
  { id: 'google', label: 'Google', url: 'https://www.google.com/generate_204' },
  { id: 'cloudflare', label: 'Cloudflare', url: 'https://www.cloudflare.com/cdn-cgi/trace' },
  { id: 'github', label: 'GitHub', url: 'https://api.github.com/meta' },
  { id: 'apple', label: 'Apple', url: 'https://www.apple.com/library/test/success.html' }
];

const SAMPLE_INTERVAL_MS = 30_000;
const PUSH_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;

const state = {
  samples: new Map(),
  lastSampleAt: null,
  outbound: { v4: null, v6: null, checkedAt: null }
};

const clients = new Set();

/* ------------------------------------------------------------------ */
/* Outbound checks                                                     */
/* ------------------------------------------------------------------ */

function fetchOnce(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const client = url.startsWith('https:') ? https : http;

    const req = client.get(
      url,
      {
        timeout: timeoutMs,
        headers: {
          'user-agent': `pulse/${VERSION} (+service health check)`,
          accept: '*/*'
        }
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          const ms = Number(process.hrtime.bigint() - started) / 1e6;
          resolve({ ok: res.statusCode < 500, status: res.statusCode, ms: Math.round(ms) });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (err) => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      resolve({ ok: false, status: 0, ms: Math.round(ms), error: err.message });
    });
  });
}

async function readJson(url) {
  const body = await new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: REQUEST_TIMEOUT_MS, headers: { accept: 'application/json' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`status ${res.statusCode}`));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
  return JSON.parse(body);
}

async function sampleOnce() {
  const results = await Promise.all(
    REFERENCES.map(async (ref) => {
      const result = await fetchOnce(ref.url);
      return { id: ref.id, label: ref.label, ...result, at: Date.now() };
    })
  );

  for (const result of results) {
    const previous = state.samples.get(result.id) || { okCount: 0, totalCount: 0, history: [] };
    const history = previous.history.concat(result.ms).slice(-20);
    state.samples.set(result.id, {
      ...result,
      okCount: previous.okCount + (result.ok ? 1 : 0),
      totalCount: previous.totalCount + 1,
      history
    });
  }
  state.lastSampleAt = Date.now();
}

async function resolveOutbound() {
  const settle = (promise) => promise.then((value) => value, () => null);

  const [v4, v6] = await Promise.all([
    settle(readJson('https://api.ipify.org?format=json').then((r) => r.ip)),
    settle(readJson('https://api64.ipify.org?format=json').then((r) => r.ip))
  ]);

  const isV6 = (value) => typeof value === 'string' && value.includes(':');

  state.outbound = {
    v4: typeof v4 === 'string' && !isV6(v4) ? v4 : state.outbound.v4,
    v6: isV6(v6) ? v6 : state.outbound.v6,
    checkedAt: Date.now()
  };
}

/* ------------------------------------------------------------------ */
/* Status payload                                                      */
/* ------------------------------------------------------------------ */

function statusPayload() {
  const references = REFERENCES.map((ref) => {
    const sample = state.samples.get(ref.id);
    if (!sample) {
      return { id: ref.id, label: ref.label, state: 'pending' };
    }
    return {
      id: ref.id,
      label: ref.label,
      state: sample.ok ? 'ok' : 'down',
      latencyMs: sample.ms,
      statusCode: sample.status,
      availability: sample.totalCount
        ? Math.round((sample.okCount / sample.totalCount) * 100)
        : null,
      history: sample.history
    };
  });

  return {
    app: 'pulse',
    version: VERSION,
    region: REGION || null,
    startedAt: STARTED_AT,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    lastSampleAt: state.lastSampleAt,
    references,
    outbound: { ...state.outbound },
    runtime: {
      node: process.version,
      memoryMb: Math.round(process.memoryUsage().rss / 1048576)
    }
  };
}

/* ------------------------------------------------------------------ */
/* A small RFC 6455 channel for the dashboard                          */
/* ------------------------------------------------------------------ */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const length = payload.length;
  let header;

  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, payload]);
}

function acceptUpgrade(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  if (head && head.length) {
    socket.unshift(head);
  }

  clients.add(socket);

  socket.write(encodeFrame(JSON.stringify({ type: 'status', data: statusPayload() })));

  socket.on('data', (buffer) => {
    // Only close frames are honoured; the channel is a one-way status feed.
    if (buffer.length && (buffer[0] & 0x0f) === 0x8) {
      socket.end(Buffer.from([0x88, 0x00]));
      clients.delete(socket);
    }
  });
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
}

function broadcast() {
  if (!clients.size) return;
  const frame = encodeFrame(JSON.stringify({ type: 'status', data: statusPayload() }));
  for (const socket of clients) {
    if (socket.writable) socket.write(frame);
  }
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, path.normalize(relative));

  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'cache-control': 'public, max-age=60',
      'content-length': data.length
    });
    res.end(data);
  });
}

function createServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }

    switch (url.pathname) {
      case '/health':
        sendJson(res, 200, { status: 'ok', uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000) });
        return;
      case '/status.json':
        sendJson(res, 200, statusPayload());
        return;
      case '/api/diagnostics':
        try {
          await resolveOutbound();
        } catch {
          /* keep the previous reading */
        }
        sendJson(res, 200, {
          app: 'pulse',
          region: REGION || null,
          outbound: { ...state.outbound },
          checkedAt: state.outbound.checkedAt
        });
        return;
      default:
        serveStatic(res, url.pathname);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/socket') {
      socket.destroy();
      return;
    }
    acceptUpgrade(req, socket, head);
  });

  return server;
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function start() {
  const server = createServer();

  sampleOnce().catch(() => {});
  resolveOutbound().catch(() => {});

  const sampleTimer = setInterval(() => sampleOnce().catch(() => {}), SAMPLE_INTERVAL_MS);
  const pushTimer = setInterval(broadcast, PUSH_INTERVAL_MS);
  const addressTimer = setInterval(() => resolveOutbound().catch(() => {}), 5 * 60_000);

  sampleTimer.unref?.();
  pushTimer.unref?.();
  addressTimer.unref?.();

  server.listen(PORT, () => {
    console.log(`pulse ${VERSION} listening on :${PORT}${REGION ? ` (${REGION})` : ''}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return server;
}

if (require.main === module) {
  start();
}

module.exports = { createServer, statusPayload, fetchOnce };
