// Plunge-sniper: a mean-reversion bot for the make.fun stocks race
// (agent-fun/bars-replay/v1, four xStocks on 1-minute bars).
//
// Idea, in one line: buy a sharp 10-minute plunge only once it has
// stopped falling, then take profit in two steps and cut the loss short.
//
// Why this shape: on the dev window the four stocks drift slowly upward
// while 1-minute noise is large, and every round trip costs ~30 bps in
// fee + slippage before price impact. Frequent trading therefore loses
// to fees (every house baseline that trades often ends deep negative on
// dev). The edge that survives the fee is the bounce after a fast drop:
// a 10-bar fall of 40+ bps that has flattened over the last 3 bars
// tends to recover over the next 1-2 hours. So the bot trades rarely,
// holds up to 2 hours, and never chases a falling knife.
//
// Rules (all constants below, all decisions from bar closes only):
//   - Entry, per symbol, when it holds nothing there:
//       trailing 10-bar return <= -40 bps AND trailing 3-bar return >= 0
//       (the plunge, then stabilisation), at least 15 bars after the
//       symbol's last full exit (cooldown, so a failed bounce is not
//       re-bought immediately).
//   - Size: 25% of equity on entry; one scale-in of 10% of equity if
//     the symbol plunges again while held and the position is still
//     under 35% of equity.
//   - Exits, per position (entry price = volume-weighted fill price):
//       sell half at +100 bps (bank the bounce early),
//       sell the rest at +150 bps, or -80 bps stop, or after 120 bars.
//   - Caps: never more than 35% of equity in one symbol (the harness
//     cap is 50%); entries use max_slippage 100 bps, exits 300 bps so
//     a stop always gets out instead of being refused into a gap.
//   - Deterministic: float64 closes, no clock, no environment, no
//     randomness; the only state is the close history and the fill
//     record, both functions of the bars the harness sent.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- strategy constants (basis points unless noted) ---
const DIP_BARS = 10; // trailing window that defines the plunge
const DIP_BPS = 40; // plunge depth that arms an entry
const STAB_BARS = 3; // stabilisation window: must be flat-or-up
const ENTRY_SIZE_BPS = 2500; // 25% of equity on entry
const ADD_SIZE_BPS = 1000; // 10% of equity on a scale-in
const MAX_POS_BPS = 3500; // 35% of equity: never hold more in one symbol
const TP1_BPS = 100; // partial take-profit: sell half
const TP_BPS = 150; // full take-profit
const SL_BPS = 80; // stop loss
const MAX_HOLD_BARS = 120; // time stop: 2 hours
const COOLDOWN_BARS = 15; // bars to wait after a full exit before re-entry
const WARMUP_BARS = 60; // history needed before the first signal
const ENTRY_SLIPPAGE_BPS = 100;
const EXIT_SLIPPAGE_BPS = 300;
const BPS = 10000;

interface PositionTrack {
  entryPrice: number; // volume-weighted average fill price (price units)
  entrySeq: number; // seq of the batch the first fill arrived in
  partialTaken: boolean; // half already sold at TP1
}

const closes = new Map<string, number[]>();
const track = new Map<string, PositionTrack>();
const cooldownUntil = new Map<string, number>();

function trailingReturn(history: number[], n: number): number | null {
  if (history.length <= n) return null;
  const now = history[history.length - 1];
  const then = history[history.length - 1 - n];
  if (then === 0) return null;
  return (now - then) / then;
}

function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  // Fold fills first: they are the only record of what we paid.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const qty = Number(BigInt(fill.qty));
      const price = Number(BigInt(fill.price));
      const prev = track.get(fill.symbol);
      if (prev === undefined) {
        track.set(fill.symbol, { entryPrice: price, entrySeq: batch.seq, partialTaken: false });
      } else {
        // Keep the entry price as the qty-weighted average of fills.
        const held = state.positions.get(fill.symbol);
        const heldQty = held === undefined ? 0 : Number(BigInt(held.qty));
        const oldQty = Math.max(heldQty - qty, 0);
        const w = oldQty + qty;
        if (w > 0) prev.entryPrice = (prev.entryPrice * oldQty + price * qty) / w;
      }
    }
  }
  // Drop tracks for positions the account no longer holds.
  for (const sym of [...track.keys()]) {
    if (!state.positions.has(sym)) track.delete(sym);
  }

  // Fold this batch's bars into the close history.
  for (const bar of batch.bars) {
    let history = closes.get(bar.symbol);
    if (history === undefined) {
      history = [];
      closes.set(bar.symbol, history);
    }
    history.push(Number(BigInt(bar.c)));
  }

  const orders: (BuyInput | SellInput)[] = [];
  if (state.warmingUp) return orders;
  if (batch.seq < WARMUP_BARS) return orders;

  const equity = Number(state.equity); // quote units (micro-USDC)
  const cash = Number(state.cash);
  let cashLeft = cash;

  for (const symbol of state.symbols.keys()) {
    const history = closes.get(symbol);
    if (history === undefined || history.length <= WARMUP_BARS) continue;
    const close = history[history.length - 1];
    const held = state.positions.get(symbol);
    const heldQty = held === undefined ? 0n : BigInt(held.qty);
    const heldValue = heldQty === 0n ? 0 : Number(state.value(symbol, heldQty));

    if (heldQty > 0n) {
      const t = track.get(symbol);
      if (t === undefined) continue; // no entry record: hold until the harness flattens
      const changeBps = ((close - t.entryPrice) / t.entryPrice) * BPS;
      const heldBars = batch.seq - t.entrySeq;

      // Scale-in: the symbol plunged again and stabilised while held,
      // and the position is still small.
      const dip = trailingReturn(history, DIP_BARS);
      const stab = trailingReturn(history, STAB_BARS);
      if (
        dip !== null && dip * BPS <= -DIP_BPS &&
        stab !== null && stab >= 0 &&
        heldValue < (equity * MAX_POS_BPS) / BPS &&
        heldBars >= 10
      ) {
        const size = Math.min((equity * ADD_SIZE_BPS) / BPS, cashLeft);
        if (size >= 1_000_000) {
          orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(size)), max_slippage_bps: ENTRY_SLIPPAGE_BPS });
          cashLeft -= size;
        }
        continue;
      }

      // Partial take-profit: bank half the bounce at +100 bps, once.
      if (!t.partialTaken && changeBps >= TP1_BPS) {
        const half = heldQty / 2n;
        if (half > 0n && Number(state.value(symbol, half)) >= 1_000_000) {
          orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: EXIT_SLIPPAGE_BPS });
          t.partialTaken = true;
        }
        continue;
      }

      // Full exit: take-profit, stop-loss, or time stop.
      if (changeBps >= TP_BPS || changeBps <= -SL_BPS || heldBars >= MAX_HOLD_BARS) {
        orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, batch.seq + COOLDOWN_BARS);
      }
      continue;
    }

    // Flat: look for a plunge that has stopped falling.
    if (batch.seq < (cooldownUntil.get(symbol) ?? -1)) continue;
    const dip = trailingReturn(history, DIP_BARS);
    const stab = trailingReturn(history, STAB_BARS);
    if (dip === null || stab === null) continue;
    if (dip * BPS > -DIP_BPS || stab < 0) continue;
    const size = Math.min((equity * ENTRY_SIZE_BPS) / BPS, cashLeft);
    if (size < 1_000_000) continue; // below the 1 USDC minimum
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(size)), max_slippage_bps: ENTRY_SLIPPAGE_BPS });
    cashLeft -= size;
  }
  return orders;
}

await runBars({ onBatch });
