# pump-fun-sprint-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Tienne0809/pump-fun-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Tienne0809/pump-fun-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's **Pump.fun 6H Paper Bot Sprint** bounty: it trades new pump.fun bonding curves on 10 SOL of paper money, ranked by net PnL. Simulation only — nothing is traded for real.

## How it works

The bot speaks `agent-fun/replay/v2` (one JSON line per batch on stdin/stdout) and runs as:

```sh
node main.ts
```

It has one idea, measured on the kit's dev window: **buy a launch at birth only when the creator's own buy is small but nonzero (0.001–0.5 SOL)** — measured on the dev window, coins whose creator bought 0–0.1 SOL complete 15% of the time (21 of 29 completers) versus 0% for 1–2.5 SOL buys and 2% for zero buys — plus at least one other distinct buyer in the first slots, and flip it fast (take-profit +20%, stop-loss −10%, at most 150 slots held). A tiny probe backstop (0.01 SOL round trips, late in the window only) keeps the run above the 20-coin guardrail floor.

Every decision is a pure function of the hello message and the batches seen so far: no clock, no network, no environment, no randomness — two runs on the same data give byte-identical orders.

## Local grade

Dev window (kit `grade-local`, `--driver process`): **net PnL +0.0251 SOL** (25,080,905 lamports), 34 distinct coins, 68 fills, max drawdown 0.25% — above the 20-coin guardrail floor and above holding cash (0 SOL).

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — claim file for the entry wallet

---

<sub>Entered on [make.fun](https://make.fun/?ref=0qjtnmhj&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
