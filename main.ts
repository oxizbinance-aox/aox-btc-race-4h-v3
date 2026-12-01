// BTC 4h scalp-race bot v3: "small trend core + dip-buy top-up + RSI scalps".
//
// v3 of the v1/v2 bot family. The skeleton (fill handling, pace guardrail,
// hard stop) is the same battle-tested shape, but the position sizing is
// rethought from what the 1,440-bar dev window actually rewards:
//
// - The money is in holding the window's drift, not in scalping: 1-minute
//   momentum mean-reverts and a full scalp round trip costs ~26 bps in
//   fees, slippage and impact, so scalps are roughly breakeven at best.
//   v2's scalps lost only -$1.06, but they also added ~0.37pp of
//   drawdown — drawdown is the scarce resource, because the core's own
//   mid-window dip already costs ~2.3pp at $700.
// - So v3 SHRINKS the first core to $600 (core-only drawdown ~2.0pp)
//   and spends the freed cash on a SECOND core lot of $200 that only
//   buys a real dip: price at least 50 bps under its 30-bar EMA, RSI
//   turning up, RSI under 50, at least 60 bars after the first core
//   filled. Buying low is the only way the extra $200 earns its
//   drawdown: in the dev window the dip-buy fires once, ~260 bars
//   after the first core, and rides the recovery to the end.
// - After the top-up buys, scalps go strict-only (RSI under 50 in an
//   uptrend, no pace loosening). With only one $110 scalp slot left the
//   loose pace signal would fill it with the worst trades; strict-only
//   keeps the scalp book near breakeven (-$0.67) while still cycling
//   enough fills for the 20-trade guardrail.
// - Everything else is v2: EMA(30) first core on the first up-trend RSI
//   upturn under 50 after bar 31, held to the end; $110 dip scalps
//   (TP +25 bps, SL -20 bps, max hold 25 bars, at most 2 open, no
//   cooldown); pace guardrail 1 fill per 12 bars; hard 8% equity stop.
//
// Why $110 lots, not $100: a $100 lot's loss exit is worth under $100
// at the close and the harness rejects a sell under the $100 minimum
// notional unless it empties the position — $100 lots get stuck and clog
// the concurrency slots (v1 measured 2,195 rejected orders this way).
// A $110 lot stays sellable even at its stop.
//
// Why a 60-bar gap before the top-up: it stops the dip-buy from firing
// in the first minutes after the core, when the scalp book is still
// empty — buying the top-up that early would leave too little cash for
// scalps to reach 20 fills in a 240-bar race window.
//
// Deterministic: no clock, no randomness, no environment. Every
// decision is a pure function of the bars and fills seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters, in one place. Money is USDC raw units
// (1 USDC = 1,000,000). Every value is v3 as graded — do not tune here.
const PARAMS = {
  // First trend-core size ($600).
  core1Notional: 600_000_000n,
  // Dip-buy top-up size ($200).
  core2Notional: 200_000_000n,
  // Min bars between the first-core fill and the top-up buy.
  core2GapBars: 60,
  // Dip depth below EMA(30) that triggers the top-up (bps).
  core2DipBps: 50,
  // EMA length for the trend + dip reference.
  emaLen: 30,
  // Earliest bar the first core may fire.
  coreMinBar: 31,
  // Scalp lot size ($110 — stays sellable even at its stop).
  scalpNotional: 110_000_000n,
  // Scalp take-profit (bps).
  scalpTpBps: 25,
  // Scalp stop-loss (bps).
  scalpSlBps: 20,
  // Scalp max hold (bars).
  scalpHold: 25,
  // Max concurrent scalp lots.
  maxConc: 2,
  // Pace guardrail: target 1 fill per this many bars.
  paceBars: 12,
  // Pace multiplier for the 20-trade guardrail.
  paceFactor: 1.2,
  // Hard-stop equity drawdown (8% liquidates the whole position).
  stopDd: 0.08,
  // Max slippage per order (bps).
  maxSlippageBps: 100,
} as const;

type LotKind = 'scalp' | 'core1' | 'core2';

interface OpenLot {
  id: string;
  qty: bigint;
  entry: bigint;
  hold: number;
  kind: LotKind;
}

// One process runs one window; all state is reset in onHello.
interface BotState {
  closes: number;
  bars: number;
  prevClose: number | null;
  ema: number | null;
  gains: number[];
  losses: number[];
  prevRsi: number;
  core1In: boolean;
  core1Waiting: boolean;
  core1FillBar: number;
  core2In: boolean;
  core2Waiting: boolean;
  halted: boolean;
  cooldown: number;
  fills: number;
  peak: bigint;
  scalpSeq: number;
  exitSeq: number;
  scalps: OpenLot[];
  awaitingSell: Map<string, OpenLot>;
}

function freshState(): BotState {
  return {
    closes: 0,
    bars: 0,
    prevClose: null,
    ema: null,
    gains: [],
    losses: [],
    prevRsi: 50,
    core1In: false,
    core1Waiting: false,
    core1FillBar: -1,
    core2In: false,
    core2Waiting: false,
    halted: false,
    cooldown: 0,
    fills: 0,
    peak: 1_000_000_000n,
    scalpSeq: 0,
    exitSeq: 0,
    scalps: [],
    awaitingSell: new Map(),
  };
}

let s: BotState = freshState();

function onHello(state: BarsState): void {
  s = freshState();
  const sym = state.symbols.get(SYMBOL);
  console.error(
    'hello: symbol=' + SYMBOL +
    ' price_scale=' + (sym === undefined ? '?' : sym.price_scale) +
    ' qty_scale=' + (sym === undefined ? '?' : sym.qty_scale) +
    ' fee_bps=' + state.hello.fees.fee_bps +
    ' slippage_bps=' + state.hello.fees.slippage_bps +
    ' min_notional=' + state.hello.fees.min_notional_quote_units +
    ' warmup=' + state.warmupBars,
  );
}

// Fold the fills that arrived with this batch into the book. A fill is
// only counted once it lands. A rejected sell puts its lot back where it
// came from; a rejected buy clears its pending flag so the buy can be
// retried while the signal holds.
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.charAt(0) === '_') continue;
    if (f.status === 'filled') {
      s.fills += 1;
      if (f.side === 'buy') {
        if (f.client_id === 'core1') {
          s.core1In = true;
          s.core1Waiting = false;
          s.core1FillBar = s.bars;
        } else if (f.client_id === 'core2') {
          s.core2In = true;
          s.core2Waiting = false;
        } else if (f.client_id.charAt(0) === 's') {
          s.scalps.push({
            id: f.client_id,
            qty: BigInt(f.qty),
            entry: BigInt(f.price),
            hold: 0,
            kind: 'scalp',
          });
        }
      } else {
        s.awaitingSell.delete(f.client_id);
      }
    } else if (f.side === 'sell') {
      const lot = s.awaitingSell.get(f.client_id);
      if (lot !== undefined) {
        s.awaitingSell.delete(f.client_id);
        // Only scalp lots are ever sold individually; core lots are sold
        // solely by the whole-position hard stop, which is never retried.
        if (lot.kind === 'scalp') s.scalps.push(lot);
      }
    } else if (f.client_id === 'core1') {
      s.core1Waiting = false;
    } else if (f.client_id === 'core2') {
      s.core2Waiting = false;
    } else if (f.client_id.charAt(0) === 's') {
      s.cooldown = 0;
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch);

  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  s.bars += 1;
  s.closes += 1;

  // Indicators: EMA(30) and 14-bar RSI on simple averages. The first
  // bar only seeds the EMA.
  if (s.prevClose === null) {
    s.ema = close;
    s.prevClose = close;
    return [];
  }
  const ch = close - s.prevClose;
  s.prevClose = close;
  s.gains.push(ch > 0 ? ch : 0);
  s.losses.push(ch < 0 ? -ch : 0);
  if (s.gains.length > 14) s.gains.shift();
  if (s.losses.length > 14) s.losses.shift();
  if (s.ema === null) s.ema = close;
  const k = 2 / (PARAMS.emaLen + 1);
  s.ema = close * k + s.ema * (1 - k);
  let rsi = 50;
  if (s.gains.length === 14) {
    let ag = 0;
    let al = 0;
    for (let i = 0; i < 14; i++) {
      ag += s.gains[i];
      al += s.losses[i];
    }
    ag /= 14;
    al /= 14;
    rsi = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  const ema = s.ema;
  const uptrend = close > ema;
  const turning = rsi > s.prevRsi;
  s.prevRsi = rsi;

  // Hard stop: equity drawdown over 8% liquidates the whole position.
  if (state.equity > s.peak) s.peak = state.equity;
  const dd = Number(s.peak - state.equity) / Number(s.peak);
  const pos = state.positions.get(SYMBOL);
  const posQty = pos === undefined ? 0n : pos.qty;
  if (dd > PARAMS.stopDd && posQty > 0n && !s.halted) {
    s.halted = true;
    s.scalps.length = 0;
    s.awaitingSell.clear();
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'stop' }];
  }
  if (s.halted) return [];

  // Scalp exits: TP +25 bps, SL -20 bps, or 25-bar time stop. A lot
  // leaves the open list when its sell is sent and only comes back if
  // the harness rejects that sell.
  const exitOrders: OrderInput[] = [];
  const stillOpen: OpenLot[] = [];
  for (const lot of s.scalps) {
    lot.hold += 1;
    const gainBps = (close / Number(lot.entry) - 1) * 10000;
    const act = gainBps >= PARAMS.scalpTpBps || gainBps <= -PARAMS.scalpSlBps || lot.hold >= PARAMS.scalpHold;
    if (act) {
      s.exitSeq += 1;
      const cid = 'x' + String(s.exitSeq);
      s.awaitingSell.set(cid, lot);
      exitOrders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: PARAMS.maxSlippageBps, client_id: cid });
    } else {
      stillOpen.push(lot);
    }
  }
  s.scalps = stillOpen;

  // First core: one $600 buy on the first up-trend RSI upturn under 50
  // after bar 31. Whether the buy goes out or the cash is short, no
  // scalp is bought on a bar the core signal fires.
  if (!s.core1In && !s.core1Waiting && s.closes >= PARAMS.coreMinBar && uptrend && turning && rsi < 50) {
    if (state.cash >= PARAMS.core1Notional) {
      s.core1Waiting = true;
      return [
        ...exitOrders,
        { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.core1Notional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'core1' },
      ];
    }
    return exitOrders;
  }

  // Second core (top-up): one $200 buy on a real dip — close at least
  // 50 bps under the EMA, RSI turning up, RSI under 50 — at least 60
  // bars after the first core filled. Same early-return shape as the
  // first core: no scalp is bought on a bar this signal fires.
  if (
    !s.core2In && !s.core2Waiting && s.core1In && s.core1FillBar >= 0 &&
    s.bars - s.core1FillBar >= PARAMS.core2GapBars &&
    close < ema * (1 - PARAMS.core2DipBps / 10000) && turning && rsi < 50
  ) {
    if (state.cash >= PARAMS.core2Notional) {
      s.core2Waiting = true;
      return [
        ...exitOrders,
        { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.core2Notional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'core2' },
      ];
    }
    return exitOrders;
  }

  // Cooldown after a scalp buy (zero in this configuration, kept for shape).
  if (s.cooldown > 0) {
    s.cooldown -= 1;
    return exitOrders;
  }

  // Dip scalp: strict RSI < 50 in an uptrend; loosened to RSI < 60 in an
  // uptrend, or RSI < 45 anywhere, while behind the pace of 1 fill per
  // 12 bars that the 20-trade guardrail needs. Once the top-up is in,
  // strict-only: with one scalp slot left, the loose signal would fill
  // it with the worst trades.
  const behind = s.fills < (s.bars / PARAMS.paceBars) * PARAMS.paceFactor;
  const sigStrict = uptrend && rsi < 50;
  const sigLoose = (uptrend && rsi < 60) || rsi < 45;
  const sig = s.core2In ? sigStrict : (behind ? sigLoose : sigStrict);
  if (sig && s.scalps.length < PARAMS.maxConc && state.cash >= PARAMS.scalpNotional) {
    s.scalpSeq += 1;
    return [
      ...exitOrders,
      { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.scalpNotional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 's' + String(s.scalpSeq) },
    ];
  }
  return exitOrders;
}

function onDone(state: BarsState): void {
  console.error('done: equity=' + state.equity.toString() + ' fills=' + s.fills + ' bars=' + s.bars);
}

await runBars({ onHello, onBatch, onDone });
