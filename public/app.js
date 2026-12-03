'use strict';

(function () {
  const els = {
    version: document.getElementById('version'),
    region: document.getElementById('region'),
    live: document.getElementById('live'),
    liveLabel: document.getElementById('live-label'),
    uptime: document.getElementById('uptime'),
    outbound: document.getElementById('outbound'),
    outboundNote: document.getElementById('outbound-note'),
    sampled: document.getElementById('sampled'),
    runtime: document.getElementById('runtime'),
    cards: document.getElementById('cards'),
    clock: document.getElementById('footer-clock')
  };

  const renderers = new Map();
  let socket = null;
  let retry = 0;

  function fmtUptime(seconds) {
    if (typeof seconds !== 'number') return '—';
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${seconds % 60}s`;
    return `${seconds}s`;
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function sparkline(values) {
    const width = 240;
    const height = 44;
    const pad = 3;
    if (!values || values.length < 2) {
      return `<svg class="spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"></svg>`;
    }
    const max = Math.max(...values, 20);
    const min = Math.min(...values, 0);
    const span = Math.max(max - min, 1);
    const step = width / (values.length - 1);
    const points = values.map((v, i) => {
      const x = i * step;
      const y = height - pad - ((v - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const area = `0,${height} ${points.join(' ')} ${width},${height}`;
    return `
      <svg class="spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
        <polygon points="${area}" fill="rgba(56,189,248,0.10)"></polygon>
        <polyline points="${points.join(' ')}" fill="none" stroke="#38bdf8" stroke-width="1.8"
          stroke-linecap="round" stroke-linejoin="round"></polyline>
      </svg>`;
  }

  function cardFor(ref) {
    let node = renderers.get(ref.id);
    if (!node) {
      const wrap = document.createElement('article');
      wrap.className = 'card';
      wrap.innerHTML = `
        <div class="card-head">
          <span class="card-title"></span>
          <span class="badge"></span>
        </div>
        <div class="card-value"></div>
        <div class="spark-holder"></div>
        <div class="card-foot"><span class="avail"></span><span class="code"></span></div>`;
      els.cards.appendChild(wrap);
      node = {
        badge: wrap.querySelector('.badge'),
        title: wrap.querySelector('.card-title'),
        value: wrap.querySelector('.card-value'),
        spark: wrap.querySelector('.spark-holder'),
        avail: wrap.querySelector('.avail'),
        code: wrap.querySelector('.code')
      };
      renderers.set(ref.id, node);
    }
    return node;
  }

  function render(data) {
    els.version.textContent = 'v' + data.version;
    els.region.textContent = data.region ? 'region ' + data.region : 'region default';
    els.uptime.textContent = fmtUptime(data.uptimeSeconds);
    els.sampled.textContent = fmtTime(data.lastSampleAt);
    els.runtime.textContent = data.runtime
      ? `Node ${data.runtime.node.replace(/^v/, '')} · ${data.runtime.memoryMb} MB`
      : '—';

    const out = data.outbound || {};
    els.outbound.textContent = out.v4 || out.v6 || 'unavailable';
    const parts = [];
    if (out.v6) parts.push('IPv6 ' + out.v6);
    if (out.checkedAt) parts.push('checked ' + fmtTime(out.checkedAt));
    els.outboundNote.textContent = parts.join(' · ');

    for (const ref of data.references || []) {
      const node = cardFor(ref);
      node.title.textContent = ref.label;
      node.badge.className = 'badge ' + (ref.state || 'pending');
      node.badge.textContent =
        ref.state === 'ok' ? 'reachable' : ref.state === 'down' ? 'unreachable' : 'waiting';

      if (ref.state === 'pending') {
        node.value.innerHTML = '—';
        node.spark.innerHTML = sparkline([]);
        node.avail.textContent = 'no samples yet';
        node.code.textContent = '';
        continue;
      }
      node.value.innerHTML = `${ref.latencyMs}<small>ms</small>`;
      node.spark.innerHTML = sparkline(ref.history || []);
      node.avail.textContent = `availability ${ref.availability}%`;
      node.code.textContent = ref.statusCode ? `HTTP ${ref.statusCode}` : 'no response';
    }
  }

  function setLive(on) {
    els.live.classList.toggle('online', on);
    els.liveLabel.textContent = on ? 'live' : 'reconnecting';
  }

  function connect() {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${scheme}//${location.host}/socket`);
    socket.addEventListener('open', () => {
      retry = 0;
      setLive(true);
    });
    socket.addEventListener('message', (event) => {
      try {
        const frame = JSON.parse(event.data);
        if (frame.type === 'status') render(frame.data);
      } catch {
        /* ignore malformed frame */
      }
    });
    socket.addEventListener('close', () => {
      setLive(false);
      retry = Math.min(retry + 1, 6);
      setTimeout(connect, 1000 * retry);
    });
    socket.addEventListener('error', () => socket.close());
  }

  async function initial() {
    try {
      const res = await fetch('/status.json', { cache: 'no-store' });
      if (res.ok) render(await res.json());
    } catch {
      /* the channel will fill it in */
    }
  }

  setInterval(() => {
    els.clock.textContent = new Date().toLocaleString();
  }, 1000);

  initial();
  connect();
})();
