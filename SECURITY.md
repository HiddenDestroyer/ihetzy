# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability** (a private security advisory). Do not open a public issue for a security problem.

Useful details: what is affected (file, command, configuration), how to reproduce it, and the impact you expect.
You will get an acknowledgement as soon as practical; please allow time for a fix before any public disclosure.

## Never post secrets

Never paste a private key, personal access token, wallet secret, `.env` file or an unredacted event log of a live
account into an issue, a pull request, a discussion or a security report. If you posted one by mistake, rotate the
credential at the venue immediately: deleting the text does not remove it from copies and caches.

## Scope

In scope: anything in this repository that could leak credentials (for example into the event log or process
logs), send orders or cancels that the configuration did not ask for, bypass the live-trading switches, the kill
file, the loss latch or the risk gate, or sign something other than the intended order.

Out of scope: the Agara venue itself (report venue issues to the venue), losses from strategies or configurations
you chose to run, and third-party dependencies (report those upstream; tell us if this repo needs to update).

## Supported versions

Only the latest commit on `main` is supported.


---

[📡 free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
