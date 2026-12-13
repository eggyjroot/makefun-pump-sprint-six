# Pump.fun Paper Sprint — seasoned-buyer / wallet-credit bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/eggyjroot/makefun-pump-sprint-six/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/eggyjroot/makefun-pump-sprint-six/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the make.fun competition "Pump.fun Paper Sprint: Free Entry, Six
Hours, Top 10 Paid" (harness `pumpfun-replay/v2`, metric: net PnL in
lamports on a 6h unseen pump.fun window, 10 SOL capital, max 5 open
positions, 1% of real reserve buy cap per reply, 2-slot latency).

## Strategy

Entry only on high-reserve lanes (real reserve 46-84 SOL) where demand is
broad and credited: at least 8 unique buyers and at least 4 seasoned
wallets (wallets that already bought at least 3 other mints earlier in the
replay) in the last 120 slots, at least 40% of buy SOL from seasoned
wallets, net inflow positive, price within 12% of window high. Buys are
0-bps limit orders (fill only on a dip to the decision price). Each lane
loads in stages every batch - only on proof (gain at least +6%, reserve
within 3 SOL of entry, breadth not collapsing) - up to a lane budget of
70% of equity (cap 20 SOL), so winners compound. Lanes recycle with no
cooldown and no per-mint entry cap.

Exits: bank 25% at +6% (0-bps), runner trails 9% below peak (armed +15%),
peak-stop -15%, hard stop -8%, reserve stop (-12 SOL from peak reserve),
breadth-collapse, stall cut, dev-sell exit, ride at least 78 SOL reserve.
Guardrail probes bank at least 26 counted mints; 18% drawdown breaker
stops entries. Deterministic: no clock, no env, no Math.random.

## Validation

Grade-local on the published dev window (kit-new, driver process):
net PnL +3.248 SOL, 119 fills / 35 round trips, max drawdown 6.4%,
ex-top3-coins +0.06 SOL, PnL at 2x fees +2.483 SOL.
