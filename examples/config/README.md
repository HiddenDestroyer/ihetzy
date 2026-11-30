# examples/config

Configs used by the offline walkthrough. `hello-taker.json` drives the example strategy;
`close-fav-shadow.json` runs the registered `close-fav` strategy in shadow (executor `none`) to show
that `src/core/replay.ts`, `src/sim/run.ts` and `src/sim/score.ts` work on the synthetic log unchanged.
Real configs live in `/config`.
