# Pump.fun 6H Paper Sprint

[![Bounty badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Rank badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Nebulanime/pumpfun-6h-dec17-1217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Reward badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Nebulanime/pumpfun-6h-dec17-1217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic single-file strategy for the make.fun Pump.fun 6H paper sprint. It reads the
`agent-fun/replay/v2` stream through `vendor/makefun-bot.ts` and needs no build step, clock,
randomness, environment, network, or filesystem access.

## Strategy

- Tracks a per-mint 600-slot trade ring and derives 25/120/500-slot books: distinct buyers,
  buy/sell SOL flow, recent price, creator activity, and peak price.
- Enters on live curves with at least 4 SOL real reserve, 12 buyers and 65% buy flow over 120
  slots, 4+ trades over 25 slots, and a rising or reclaimed price. Rejects 3x blowoffs and
  creator sells. Position size is 0.22-0.45 SOL by score, capped by `maxBuyLamports` and a 1 SOL
  cash reserve. At most 2 new positions per batch and 5 committed mints.
- Adds to winners at 1.25x or better on new peaks and improving buyer flow, with an 80-slot
  cooldown, at most 4 adds of up to 0.45 SOL, and less than 1.3 SOL total cost per mint.
- Exits first: 0.78x stop, 25% scale-outs at 1.6x/2.5x/4x, 28% drawdown from a 1.8x peak,
  flat-time exits after 1500 slots, sell-pressure exits, and creator-dump exits.
- A roundtrip guardrail loosens entry filters while qualified buy-then-sell roundtrips trail the
  54000-slot pace, using small 0.05-0.1 SOL entries with a 1.12x take-profit and 500-slot time
  stop. The last 800 slots stop new entries and the final 800 flatten all positions.
- Sells are ordered before buys, duplicate pending mint/side orders are avoided, and slippage is
  800 bps for buys and 1500 bps for sells.

## Run

```sh
node main.ts
```
