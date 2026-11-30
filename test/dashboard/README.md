# test/dashboard

Builds small synthetic event logs with `EventLog` in a temp directory and checks the dashboard's JSON
endpoints, redaction of the boot config, live following of a second log file, and automatic choice of
the machine from the boot event. `fixture-machine.ts` is a minimal deterministic machine used by the tests;
`throw-machine.ts` throws on its first timer. `summary-regressions.test.ts` pins earlier bug fixes (summary exit
status on machine errors, post-event settlement chart, sequence resets, `rows=0`).

```bash
node --test "test/dashboard/*.test.ts"
```
