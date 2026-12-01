[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v3/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v3/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC 4h Scalp-Race Bot — v3

A trading bot for [make.fun's BTC 4h scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000): it trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, on 1-minute on-chain bars from an Orca Whirlpool, with $1,000 of paper money. Nothing here trades for real.

## Strategy: small trend core + dip-buy top-up + RSI scalps (v3)

v3 of the [v1 bot](https://github.com/oxizbinance-aox/aox-btc-race-4h)
and [v2 bot](https://github.com/oxizbinance-aox/aox-btc-race-4h-v2) —
same skeleton (fill handling, pace guardrail, hard stop), rethought
sizing, driven by a Python backtest calibrated to reproduce v1's and
v2's grades exactly (+$5.06 and +$12.69):

- **The money is in holding drift, not scalping.** 1-minute momentum
  mean-reverts and a full scalp round trip costs ~26 bps in fees,
  slippage and impact, so scalps are roughly breakeven at best. v2's
  scalps lost only -$1.06, but they also added ~0.37pp of drawdown —
  and drawdown is the scarce resource, because the core's own
  mid-window dip already costs ~2.3pp at $700.
- **Smaller first core ($600 instead of $700):** core-only drawdown
  drops to ~2.0pp, freeing room for a second position.
- **Dip-buy top-up ($200):** a second core lot that only buys a real
  dip — close at least 50 bps under its 30-bar EMA, RSI turning up,
  RSI under 50, at least 60 bars after the first core filled. Buying
  low is the only way the extra $200 earns its drawdown: in the dev
  window it fires once and rides the recovery to the end. The 60-bar
  gap stops it firing in the first minutes after the core, when the
  scalp book is still empty.
- **Strict-only scalps after the top-up:** with one $110 scalp slot
  left, the loose pace signal would fill it with the worst trades, so
  after the top-up buys, scalps use the strict signal only (RSI under
  50 in an uptrend).

In full:

- **First core ($600):** one buy on the first bar where the close is
  above its 30-bar EMA, the 14-bar RSI is turning up, and the RSI is
  under 50 (after bar 31). Held to the end of the window.
- **Top-up core ($200):** as above — dip of 50+ bps under the EMA,
  RSI turning up under 50, 60+ bars after the first core filled.
  Held to the end.
- **Dip scalps ($110 each, at most 2 open, no cooldown):** buy on RSI
  under 50 in an uptrend; exit at +25 bps, -20 bps, or after 25 bars.
- **Pace guardrail:** the bot tracks fills against bars elapsed and
  needs 1 fill per 12 bars. While behind pace it loosens the scalp
  signal to RSI under 60 in an uptrend, or RSI under 45 anywhere —
  until the top-up is in, after which scalps stay strict.
- **Hard stop:** an equity drawdown over 8% liquidates everything.

Scalps are $110, not $100: a $100 lot's loss exit is worth under $100
at the close, and the harness rejects a sell under the $100 minimum
notional unless it empties the position, so $100 lots get stuck and
clog the concurrency slots (v1 measured 2,195 rejected orders this
way). A $110 lot stays sellable even at its stop.

Deterministic: no clock, no randomness, no environment. Every decision
is a pure function of the bars and fills seen so far.

## Results on the dev window

Backtested on the published dev window with the harness's fill math
(4 bps fee, 2 bps slippage, constant-product impact against the bar's
open depth), and confirmed by the kit's own local grader
(`grade-local`, `--driver process`):
**net PnL +$18.34, 86 trades, max drawdown 2.45%, 0 rejected orders,
fees $4.34, exposure 78.6%** — above the $0 dev gate with margin, and
the fills clear the race's 20-trade guardrail on every 240-bar
sub-window (minimum 25). The v3 changes lifted net PnL from v2's
+$12.69 to +$18.34, matching the calibrated Python model's prediction
(+$18.34 / 86 trades / 0 rejected / 2.45% max DD) exactly, and a
second grading run reproduced the result byte for byte
(deterministic). Per-window, the bot behaves like v2 (the top-up
never fires inside a single fresh 240-bar window) with a smaller
first core, so its race-window expectation is v2's or slightly better
(mean -$0.64 per window vs v2's -$1.00).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library
  only). Speaks `agent-fun/bars-replay/v1` through the vendored shim.
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte.
- `.makefun/owner.json` — claim file naming the payout wallet.

## Run it locally

Grade it on the dev window exactly as the server will, from the
competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
```

## License

MIT — see `LICENSE`.
