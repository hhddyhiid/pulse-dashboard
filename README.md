# Pulse

A small, dependency-free **regional service health dashboard**.

Pulse samples round-trip time to a handful of public reference endpoints and
shows the results on one page, refreshed live over a WebSocket channel. It is
meant to answer a simple question: *from the place this copy is running, how
does the wider internet look right now?* Light enough to run on any Node 18+
host, including the smallest container tiers.

![status: stable](https://img.shields.io/badge/status-stable-brightgreen)

## What it shows

| Card | Meaning |
| --- | --- |
| Reference latency | Round-trip time to four well-known public endpoints, sampled every 30 s |
| Availability | Share of successful samples since start-up |
| Runtime | Uptime, memory use, Node version |
| Connects from | The public address this copy makes its outbound checks from |

That last card exists because people run Pulse in more than one region and
occasionally need to know which copy answered. It is a diagnostic, not a
security feature.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/` | Dashboard UI |
| `GET` | `/health` | Liveness probe, always `200` while the process is up |
| `GET` | `/status.json` | Current samples and runtime figures |
| `GET` | `/api/diagnostics` | Outbound address of this copy, IPv4 and IPv6 |
| `WS` | `/socket` | Streams a status frame every 5 s |

## Run it

```bash
npm start            # http://localhost:3000
PORT=8080 npm start  # custom port
npm test             # unit and HTTP tests
```

No build step, no native modules, no configuration file. `PORT` and an
optional `REGION` label are the only environment variables it reads.

## Deploying

Pulse runs anywhere Node 18+ runs: a container platform, a small VM, or a
static-friendly PaaS that starts `node server.js`. A `Dockerfile` is included
for hosts that prefer images.

## Design notes

- Zero runtime dependencies. The WebSocket server is a small RFC 6455
  implementation in `server.js`; it carries plain JSON status frames both ways
  and is not a general-purpose messaging layer.
- All sampling is outbound HTTPS with a 5 s timeout. Nothing is written to
  disk; state lives in memory and resets on restart.
- The UI is plain HTML, CSS and one script — no framework, no bundler.

## License

MIT
