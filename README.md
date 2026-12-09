# Pump.fun 6H Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/satsuki-sys/pump-fun-6h-paper-sprint-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/satsuki-sys/pump-fun-6h-paper-sprint-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, ranked by net PnL.

## Strategy

Early-breadth launch sniper, written from scratch for the `agent-fun/replay/v2` harness:

- Watch every `CreateEvent`. Within 1 slot of creation, buy launches whose opening tape shows real crowd demand: at least 6 distinct non-creator buyers already in, the creator's own buy at most 2.5 SOL, no creator sell, no single large dump, and at least 0.3 SOL of real reserve.
- First buy 0.08 SOL (capped at 1% of the mint's real SOL reserve), at most 5 open positions. One 0.04 SOL add two slots later if the tape is still healthy.
- Exits: take profit +10%, stop loss −6%, trailing stop of 4% armed at +6%, never hold past 12 slots, exit at once on a creator sell or on negative 10-slot net flow.

The bot is a pure function of the batches it is fed — no clock, no randomness, no I/O — so the grader's two executions produce byte-identical action logs.

## Files

- `main.ts` — the entrypoint, run by the grader as `node /bot/main.ts` (Node 22, stdlib only).
- `vendor/agentfun-bot.ts` — the kit's replay-v2 bot shim, vendored byte-identical from the competition kit.
- `.makefun/owner.json` — the claim file naming the payout wallet.

## License

MIT — see [LICENSE](LICENSE).
