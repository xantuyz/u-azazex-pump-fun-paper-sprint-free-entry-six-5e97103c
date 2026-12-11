# Pump.fun Paper Sprint — Launch Sniper (Config A)

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![make.fun rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xantuyz/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![make.fun reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xantuyz/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic launch sniper for the pump.fun paper-trading replay
(`agent-fun/replay/v2`). It buys fresh launches only in their first two slots,
only when the curve already holds at least 10 SOL of real reserves and the
creator did not buy in the create slot — then exits on a tight stop, a large
take-profit, a max hold, or the moment the creator sells.

## Strategy

- **Entry (one buy per coin, 0.07 SOL):** decided at most 2 slots after the
  `CreateEvent`; requires real SOL reserves ≥ 10 SOL at decision time and zero
  creator buys in the create slot. Buy slippage is capped at 300 bps — a buy
  rejected for slippage costs nothing, so the cap is a free filter against the
  2-slot latency, and a rejected/failed buy may be tried again while the coin
  is still inside the 2-slot window. At most 5 open positions.
- **Exits (full position, sells never blocked by slippage):** take-profit
  +30%, stop-loss −2% (both measured on all-in cost including tx fees),
  max hold 40 slots from the buy's fill slot, or an immediate exit when the
  creator sells while the position is held.
- **Determinism:** all money math is integer lamports/bps (`BigInt`); no clock,
  no randomness, no I/O. The same batches always produce the same orders, so
  the two grading runs agree byte for byte.

## Files

- `main.ts` — the protocol client: reads NDJSON `hello` / `batch` / `done` on
  stdin, writes one `reply` per batch on stdout.
- `strategy.ts` — the strategy: a pure function of the batches (parameters in
  `PARAMS` at the top of the file).

## Local grade (dev)

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```
