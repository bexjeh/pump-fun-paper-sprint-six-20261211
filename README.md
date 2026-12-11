# pump-fun-paper-sprint-six-20261211

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/bexjeh/pump-fun-paper-sprint-six-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/bexjeh/pump-fun-paper-sprint-six-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic dip-buying paper-trading bot for pump.fun tokens. It buys a coin only after the coin ran up, pulled back 35% off its recent high, bounced 5% off its trough, and shows buy-side flow returning over the last 480 slots. Each position is one fixed 0.05 SOL stake, exited on a 15% take-profit, a 5% stop-loss, a trailing exit once a run arms it, or a 450-slot hold cap. One buy per coin, at most five coins held at once.

## Run it

```sh
node main.ts
```

The grader runs the bot as `node /bot/main.ts` against the pumpfun-replay/v2 harness; the bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout and needs no install step. Local grading with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
