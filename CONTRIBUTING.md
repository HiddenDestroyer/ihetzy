# Contributing

Thanks for helping. This harness moves real money for the people who run it, so changes are held to a few strict
rules. Read [AGENTS.md](AGENTS.md) first: it applies to people and AI coding agents alike.

## Before you start

- For anything larger than a small fix, open an issue describing the problem and the change you have in mind.
- Never include keys, tokens, wallet secrets, or private logs of your account in an issue, a pull request or a test
  fixture. Recorded venue frames in fixtures must be anonymized (placeholder ids, no account data).
- Security problems: do not open a public issue; see [SECURITY.md](SECURITY.md).

## Development

Requires Node 24 or newer. There is no build step.

```bash
npm ci
npm run typecheck
npm test
bash examples/walkthrough.sh   # offline tour: replay must report 0 mismatches
```

Tests never touch the network or a real account. A test that needs a socket uses a local fake.

## Pull requests

- Keep machines pure and replay exact (AGENTS.md rules 3 to 5). If you change a machine, say in the PR that replay
  of a log from the same code version reports 0 mismatches.
- Every bug fix comes with a test named after what it pins.
- Update the README of every folder you changed. Add to `docs/LESSONS.md` or `docs/GOTCHAS.md` when you learned
  something others would otherwise relearn.
- Do not add dependencies without discussing it first.
- Do not loosen a live-trading switch, a risk cap default, the kill file, the loss latch or secret redaction.
- Claims about profitability do not belong in code comments or docs. Describe what a strategy does, not what it
  earned.

## Style

TypeScript with erasable syntax only (no `enum`, no `namespace`, no parameter properties), ESM, `.ts` extensions in
relative imports. Prose in plain English with short sentences. Comments explain why, not what.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE) of this repository.


---

📡 daily picks: [https://194-242-56-10.sslip.io/m/gh](https://194-242-56-10.sslip.io/m/gh)
