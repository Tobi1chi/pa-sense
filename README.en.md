<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-sense

**`@pa-sense/core` + `@pa-sense/connectors` + `@pa-sense/conformance` + `@pa-sense/dsh` — Perception gateway unifying mail, calendar, and todos as read-only connectors and event streams for DeepSeek Harness.**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Default_Assembly-4150D6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/pa-app/blob/main/README.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-sense.md)

</div>

---

## Setup & Usage

Requires **Node.js >= 24.9** and **DeepSeek Harness 0.2.2-rc.5**. Enable `@pa-sense/dsh` in your PA profile; installing `@pa-mail/dsh` and `@pa-agenda/dsh` automatically wires their respective sources. Mail retains `pa-mail`'s account setup, and calendar/todos retain `pa-agenda`'s store.

```sh
pa-sense status
npm test
npm run typecheck
```

From a source workspace you can also run `node packages/dsh/bin/pa-sense.ts status`.

- **Storage**: State, pending events, and deduplication IDs are stored in `$PA_DATA_DIR/pa-sense/sense.sqlite` (falls back to `pa/` under DSH home when `$PA_DATA_DIR` is unset). One gateway runs per data directory.

## Read-Only Tools

Both the attention hub and night consolidation read source records through the same toolset:

| Tool | Purpose |
| --- | --- |
| `source_list` | Inspect source status and capabilities; when `since` is supplied, also returns push count and recent items since that timestamp |
| `source_search` | Search keywords across sources with optional source and time-range filters; an empty query lists recent items |
| `source_read` | Read the original record by `ref`; passing `around` includes neighboring entries |

- **Time Ranges & Scope**: Time ranges are half-open `[start, end)` in timezone-aware ISO format. Without an explicit range, calendar search expands instances across the past 30 days and next 90 days (supply a past range for historical instances). Todo search covers completed items as well.
- **Read/Write Boundary**: Source payloads are tagged as external content; sending mail or mutating calendar/todos remains handled by each module's own tools.
- **Mail & Delivery Guarantees**: `pa-mail` archives mail and emits `sense.mail.new` once per new message through the gateway; auth errors emit `sense.mail.account` directly as system alerts. When `pa-mail` runs standalone, the mail connector is disabled, or config is unreadable, `pa-mail` falls back to direct delivery from its own queue. If the bus is temporarily unavailable, the gateway buffers events and replays them with the same ID on restart. Rejected events stay in SQLite and are inspectable via `pa-sense status`. Delivered event IDs are retained for deduplication for 30 days.

## Adding Custom Sources

| Symbol / Convention | Role |
| --- | --- |
| `SourceConnector` (`@pa-sense/core`) | Define connector implementation and declare supported read capabilities; item `ref` must start with the source ID (e.g., `mail:12`) |
| `start(sink)` / `stop()` | Receive push/status sink in `start(sink)` and clean up in `stop()`; event IDs must remain stable across reconnects/restarts, and `sink.event()` resolves once persisted to SQLite |
| `trust: "system"` / `asked: true` | Only connector-generated status events containing zero external content may set `trust: "system"` (add `asked: true` if user-expected direct delivery) |
| `ctx.paSense.register(connector)` | Register source from a DSH plugin; report missing config via `ctx.paSense.unavailable(id, detail)` |
| `$PA_DATA_DIR/pa-sense/<id>/config.json` | Standard per-source config path (mail and calendar accept `{"enabled":false}` here) |
| `defineConformance` (`@pa-sense/conformance`) | Verify connector contract conformance |

## License

MIT, see [LICENSE](LICENSE).
