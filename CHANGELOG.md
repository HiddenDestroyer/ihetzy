# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-10

Initial public release.

### Added

- Event log (hourly gzip JSON lines) with log-before-act rules at the network edge, and exact replay of any log.
- Taker state machine with a risk gate (money caps, order rates, loss stop, trailing protection, sticky halts) and
  example strategies: `stale-quote`, `momentum`, `btc-lead` / `eth-lead` / `sol-lead`, `close-fav`, `vol-edge`,
  `reversal`, `place-cancel`.
- Maker state machine with order identity, make-before-break quoting, group caps, reviewed fair values, and the
  handling of unknown placement outcomes, fills before replies and lagging REST snapshots.
- Taker and maker simulators on recorded data, and live-versus-simulated scoring.
- Shadow, paper and live executors; Agara order signing (EIP-712, pinned by golden vectors), streams and REST.
- P&L ledger against a write-once baseline with a sticky loss latch; kill file; heartbeat.
- Local read-only dashboard and text summary of any event log.
- Cycle maker for rolling Up/Down cycles (outside the event-log core).
- Offline quickstart with a synthetic session, fictional example configs, generic systemd and deploy examples.
- Documentation: architecture, strategy guide, research process, go-live checklist, observed venue behaviour,
  lessons and gotchas.

[0.1.0]: https://github.com/r-nikhil/agara-trading-harness/releases/tag/v0.1.0


---

[📡 free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
