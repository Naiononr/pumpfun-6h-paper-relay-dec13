# Pump.fun 6h Paper Relay

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Naiononr/pumpfun-6h-paper-relay-dec13/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Naiononr/pumpfun-6h-paper-relay-dec13/reward.svg)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6h Free Paper Replay](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
competition (`pumpfun-replay/v2`, ranked by net PnL). Paper money only; no
real funds are traded, and the bot makes no network calls.

## Strategy

Two tiers share the five position slots:

- **Survivor tier** — buys a bonding curve that already holds at least
  25 SOL of real reserves (proven demand) only after its price dips about
  an eighth below the recent high. It starts at 0.2 SOL and pyramids adds
  into strength while net flow stays positive, with an 18% stop-loss, a
  750-slot hold limit, and an immediate exit if the creator sells. There
  is no fixed take-profit: rare multi-x runners pay for the losers.
- **Early tier** — fresh launches with two or three distinct buyers, no
  creator sell, and 1–10 SOL of reserves get a 0.01 SOL ticket with fast
  take-profit, stop, and hold exits. This keeps the entry above the
  twenty-coin round-trip guardrail without blocking survivor slots.

Failed or rejected exit orders are retried after a short slot delay, so a
position can never wedge a slot for the rest of the window.

## Run

```sh
node main.ts
```

The grader speaks `agent-fun/replay/v2` on stdin/stdout: a `hello`
message, then one `batch` per slot, answered with one reply of `orders`
per batch. The vendored shim in `vendor/makefun-bot.ts` owns the wire;
`strategy.ts` makes every decision deterministically from the batch
stream alone (no clock, no randomness, no environment reads), so two
executions produce identical action logs.

## Dev-window validation

Parameters were tuned on the kit's published dev window with the kit's
local replay engine, choosing plateaus over peaks, and the final entry
was graded locally with the kit CLI before submission. The final phase
runs on a fresh, unseen six-hour window, so dev numbers are evidence
about the strategy family, not a forecast.
