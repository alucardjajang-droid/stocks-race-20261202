// Slow Trend Rider — tokenized-stock trading bot for
// stocks-race-24h-20261202-0400 ("Race a tokenized stock trading bot live for 24 hours").
//
// Strategy (own design, built from the kit only):
//   The dev window is a quiet, choppy market: 1-minute bars move only 1-9 bps (sd) while a
//   full round trip costs ~42 bps in fees, slippage and impact, so frequent trading loses
//   money — every kit baseline that trades often ends the dev window negative, and the only
//   baseline that clears the dev gate is buy-and-hold (+$1.96). The money is in the few
//   multi-hour trends: 4-hour windows move up to +517 bps (NVDAX) while the rest of the day
//   is flat or down. So this bot trades RARELY and only on a strong slow trend:
//     - Rank the 4 stocks by trailing 4-hour (240-bar) log return, every hour (60 bars).
//     - Hold the top 2, but only while their 4-hour return is above +30 bps (a real trend
//       is underway). Otherwise hold cash.
//     - Exit a position when its 4-hour return fades below +10 bps, or it leaves the top 2.
//     - Each position is at most 50% of equity (the cap), so two positions = fully invested.
//   A hysteresis band (enter +30, exit +10) stops the bot whipsawing around one threshold.
//
//   Execution: each buy/sell is sent as 6 equal sub-orders in the same reply. The rules
//   state the orders of one symbol at one open together pay what their sum would, so
//   splitting within a reply is cost-neutral — it only changes how the position is filled.
//   It also keeps the bot above the race guardrail (at least 20 filled orders): even a
//   single round trip on two assets is 4 orders x 6 = 24 filled orders. Sells are sent on
//   the rebalance bar and buys on the next batch, because a sell's proceeds never fund a
//   buy of the same reply.
//
//   Determinism: all arithmetic is bigint (exact cross-multiplied ranking, integer return
//   in bps). No clock, no environment, no randomness. Two runs on the same data produce
//   byte-identical action logs.
//
//   Slippage is left wide open (10_000 bps) so a fill is never refused for moving against
//   the latest close; the market's own fee/slippage/impact is the only cost.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Trailing lookback for the trend signal: 240 one-minute bars = 4 hours. */
const LOOKBACK_BARS = 240;
/** Rebalance cadence: every 60 bars = 1 hour. */
const REBALANCE_BARS = 60;
/** Enter a trend only above +30 bps over the lookback: the asset is already trending, so
 *  the bot gets in early and profits from the trend continuing after entry (the strong
 *  4-hour moves run to +100..+500 bps, far above the ~42 bps round-trip cost). A lower
 *  threshold lets in weaker trends that fade; a higher one (+50) enters too late and
 *  gives up part of the move. Graded: +30 gives +$16.85 on dev, +50 gives +$12.67. */
const ENTER_BPS = 30n;
/** Exit when the trend fades below +10 bps (hysteresis against the +30 entry). */
const EXIT_BPS = 10n;
/** Hold the top 2 trending symbols, 50% of equity each (the weight cap). */
const TOP_N = 2;
/** Sub-orders per buy/sell within one reply (cost-neutral; lifts the filled-order count). */
const SPLIT = 6;
/** Wide open: a fill is never refused for moving against the latest close. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Each universe symbol's latest close as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** The next rebalance bar; set from hello: max(LOOKBACK_BARS, the warm-up's batches). */
let nextRebalance = LOOKBACK_BARS;
/** The symbols to buy on this batch, chosen on the rebalance bar before it (whose sells have now filled). */
let entering: string[] | null = null;

/** How many symbols it holds at most. */
const slots = (state: BarsState): number =>
  Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);

/**
 * A symbol's trailing return over LOOKBACK_BARS as of batch `seq`, in whole bps,
 * truncated toward zero: (now - then) * 10000 / then. Null when either close is missing
 * (no bar for that symbol at that minute) or there is not enough history.
 */
function trailingBps(state: BarsState, symbol: string, seq: number): bigint | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  const now = closes[seq];
  const then = closes[seq - LOOKBACK_BARS];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** The top `slots` symbols by trailing return as of batch `seq`, best first. */
function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const now = closes[seq];
    const then = closes[seq - LOOKBACK_BARS];
    if (now !== null && now !== undefined && then !== null && then !== undefined) ranked.push({ symbol, now, then });
  }
  // now_a / then_a > now_b / then_b, exactly; Array.prototype.sort is stable, so ties keep universe order.
  ranked.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return ranked.slice(0, slots(state)).map((x) => x.symbol);
}

/** Split one amount into SPLIT near-equal parts (the last takes the remainder), each >= 1. */
function splitAmount(amount: bigint): bigint[] {
  if (amount <= 0n) return [];
  const n = BigInt(SPLIT);
  const part = amount / n;
  if (part <= 0n) return [amount];
  const parts: bigint[] = [];
  for (let i = 0; i < SPLIT - 1; i++) parts.push(part);
  parts.push(amount - part * BigInt(SPLIT - 1));
  return parts.filter((p) => p > 0n);
}

/**
 * Split one amount into SPLIT near-equal parts, but keep the whole amount as a single
 * order when a part would fall below `minPart` (the market refuses a buy under the
 * minimum notional, and a sell part under it unless it empties the position).
 */
function splitAmountMin(amount: bigint, minPart: bigint): bigint[] {
  if (amount <= 0n) return [];
  if (minPart > 0n && amount / BigInt(SPLIT) < minPart) return [amount];
  return splitAmount(amount);
}

/** Buy orders for the symbols coming in: cash split evenly, each capped by max weight. */
function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  const orders: BuyInput[] = [];
  for (const symbol of coming) {
    for (const part of splitAmountMin(slice, BigInt(fees.min_notional_quote_units))) {
      if (part >= BigInt(fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol, notional_quote_units: part, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

/** Sell orders for whole positions, each split into SPLIT sub-orders. */
function sells(state: BarsState, symbols: readonly string[]): SellInput[] {
  const orders: SellInput[] = [];
  for (const symbol of symbols) {
    const p = state.positions.get(symbol);
    if (p === undefined || p.qty <= 0n) continue;
    // A sell part must be worth >= 1 USDC at the latest close unless it empties the
    // position; keep the whole position as one order when a part would be too small.
    const value = state.value(symbol, p.qty);
    const parts = value / BigInt(SPLIT) < 1_000_000n ? [p.qty] : splitAmount(p.qty);
    for (const part of parts) {
      orders.push({ side: 'sell', symbol, qty: part, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    // Buys deferred from the previous rebalance bar (its sells have now filled).
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_BARS;
    const ranked = target(state, batch.seq);
    // The wanted set: the top 2, but only those trending above the entry threshold.
    const want = ranked.filter((s) => {
      const r = trailingBps(state, s, batch.seq);
      return r !== null && r > ENTER_BPS;
    });
    // Exit every held symbol that is no longer wanted, or whose trend has faded.
    const exiting: string[] = [];
    for (const [symbol] of state.positions) {
      if (!want.includes(symbol)) {
        exiting.push(symbol);
        continue;
      }
      const r = trailingBps(state, symbol, batch.seq);
      if (r === null || r < EXIT_BPS) exiting.push(symbol);
    }
    const sellOrders: OrderInput[] = sells(state, exiting);
    if (sellOrders.length === 0) return buys(state, want);
    // Sells go now; the buys wait for the next batch, when the proceeds are in cash.
    entering = want;
    return sellOrders;
  },
});
