<div align="center">
  <h1>Kata Token Usage</h1>
  <p><strong>Multi-user, multi-device AI token usage hub, public dashboard, quota window tracker, and headless collector</strong></p>
  <p><strong>🌎 English</strong>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="README.zh-CN.md">🇨🇳 中文</a></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux%20%7C%20macOS%20%7C%20Windows-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux | macOS | Windows">
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License: MIT"></a>
  </p>
</div>

Part of the **Kata AI Tool Stack**, this repository works both as a standalone project and as a reusable AI Skill (see [SKILL.md](SKILL.md)), shipping a zero-npm-dependency Node.js 22+ multi-user aggregation hub, bilingual public dashboard, low-overhead headless collector, and optional Cloudflare Worker KV edge publisher.

## Preview

Live demo: [token.wty-yy.top](https://token.wty-yy.top/)

<table>
  <tr>
    <th width="76%">Desktop</th>
    <th width="24%">Mobile</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/desktop-en.png" alt="Desktop dashboard preview (English)" height="420"></td>
    <td align="center"><img src="docs/assets/mobile-en.png" alt="Mobile dashboard preview (English)" height="420"></td>
  </tr>
</table>

## Features

- **Multi-user & multi-device hub**: Single Node.js 22+ process hosting per-user isolated Token Monitor Hubs with SQLite WAL daily/monthly history; public APIs serve a strict field allowlist (`PUBLIC_STATS_SCHEMA=2`, ETag/304, gzip) so keys, raw emails, session text, and project paths never leak, alongside global and per-user daily upload budgets.
- **Account attribution & official quota windows**: Detects Antigravity (`agy_*`) and Codex (`codex_*`) accounts using deterministic hashed IDs, domain-preserving masked aliases (`aa***aa@domain.tld`), and plan tiers, tracking 5h/7d official reset windows, remaining percentages, and monthly family/team shares.
- **Interactive bilingual dashboard**: Renders 2D/3D contribution heatmaps, multi-series usage trend charts with 7d official reset cycle bands, day breakdowns, and cache hit rates; includes a single-button header language toggle (`?lang=en` / `?lang=zh-CN`, `localStorage`, browser auto-detection), single-icon moon/sun theme toggle, and responsive desktop/mobile layouts.
- **Low-overhead collector & verified auto-updates**: Single-process `run.cjs` supports gzip delta uploads (`/api/ingest/delta`), ~78 B idle heartbeats (`/api/ingest/heartbeat`), conflict-free dual-hub isolation (`--isolated`), and 3-tier resilient proxy fallback; both hub and collector verify updates in a test sandbox with automatic rollback.
- **Cloudflare edge publishing & AI Skill workflow**: Optional 10-minute KV snapshot publisher (`deploy/cf-push.py` + `deploy/cf-worker.mjs`) serves public traffic with zero origin hits; bundled with [SKILL.md](SKILL.md) and [references/](references/server.md) for automated deployment.

## Quick Start

Requires Node.js `>= 22.22.0` and Python 3; installing the headless collector also requires `npm` and `git`.

```bash
# Clone the repository
git clone https://github.com/wty-yy/kata-token-usage.git
cd kata-token-usage

# 1. Generate an isolated server deployment (per-user keys, SQLite history, systemd units)
python3 scripts/manage.py server \
  --root /opt/token-usage \
  --url https://usage.example.com \
  --user alice=Alice --user bob=Bob \
  --node "$(which node)"

# 2. Generate and install a headless collector for a user (add --isolated for dual-hub hosts)
python3 scripts/manage.py client \
  --root "$HOME/token-usage-agent" \
  --credentials /opt/token-usage/config/alice-agent.env \
  --device workstation-a --name "Workstation-A" --install

# 3. Preview local usage without uploading, or run a single upload
cd "$HOME/token-usage-agent"
npm run preview
npm run once
```

See [references/server.md](references/server.md), [references/client.md](references/client.md), and [references/cloudflare.md](references/cloudflare.md) for HTTPS setup, Cloudflare KV publishing, background services, and troubleshooting.

## Configuration

Both server and collector are configured via environment variables plus generated `config/` and `.env` files (git-ignored and never committed):

| Variable | Default | Description |
| --- | --- | --- |
| `PUBLIC_STATS_SCHEMA` | `2` | Public stats schema version (`2` compact deduplicated format; UI supports `1` and `2`) |
| `HUB_PERSIST_INTERVAL_MS` | `30000` | Server snapshot persistence throttle interval (ms) |
| `DAILY_UPLOAD_LIMIT_BYTES` | `5000000000` | Global daily ingest body budget in bytes (resets at `Asia/Shanghai` midnight) |
| `AUTO_UPDATE_DISABLED` | `0` | Set to `1` to disable scheduled server auto-updates (`deploy/auto-update.py`) |
| `AUTO_UPDATE_REPO` | `wty-yy/kata-token-usage` | Upstream repo for auto-updates (defaults to `main` / root `""`; override via `AUTO_UPDATE_BRANCH` / `AUTO_UPDATE_SUBPATH`) |
| `TOKEN_MONITOR_INTERVAL_MS` | `3600000` | Collector upload interval in milliseconds (default 1 hour) |
| `TOKEN_MONITOR_WATCH` | `0` | Set to `1` to enable live file watching (off by default to save budget and CPU) |
| `TOKEN_MONITOR_QUOTA_WINDOWS_ENABLED` | `1` | Set to `0` to disable AGY/Codex 5h/7d official quota window tracking |
| `TOKEN_MONITOR_AUTO_UPDATE` | `1` | Set to `0` to disable collector auto-updates (`updater.cjs`) |
| `TOKEN_MONITOR_AUTO_PROXY` | `1` | Set to `0` to disable automatic local proxy discovery for AGY OAuth probes |

## Layout

- `SKILL.md` & `references/`: AI Skill guide and server, collector, and Cloudflare deployment references.
- `scripts/`: `manage.py` (server/client/Node.js/account-alias/group management) and `pack_upstream.py` (verified upstream bundle builder).
- `src/app/`: Server backend (`src/`), build-free bilingual frontend (`public/`), ops scripts and Worker (`deploy/`), and tests (`tests/`).
- `src/client/`: Single-process headless collector (`run.cjs`, `agy-accounts.cjs`, `quota-windows.cjs`, `updater.cjs`) and unit tests.
- `assets/versions.json` & `assets/upstream.tar.xz`: Pinned versions and SHA-256-verified upstream Hub bundle.

---

Part of the **Kata AI Tool Stack** — see the unified portal [kata-portal](https://github.com/wty-yy/kata-portal) for the full suite.
