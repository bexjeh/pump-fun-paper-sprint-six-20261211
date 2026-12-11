// Dip-buying reversion bot for the pump.fun paper sprint.
//
// Idea: a fresh pump.fun curve usually spikes soon after creation and then
// pulls back. This bot waits for a coin that first ran up hard, then fell
// 35% off its own recent high, then bounced 5% off its trough while
// buy-side flow returned over the last 480 slots. It buys one small fixed
// stake, and exits on a 15% take-profit, a 5% stop-loss, a trailing exit
// once a run arms it, or a 450-slot hold cap. One buy per coin and at most
// five coins held at once, so no single bad coin can sink the book.
//
// The bot is fully deterministic: every decision comes from the batches the
// harness delivers, never from the clock, the environment, or randomness.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ knobs

/** SOL spent on each buy (0.05 SOL). */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;
/** Smallest buy worth sending: the guardrail counts round trips from 0.01 SOL. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Wide-open slippage so a fill is never refused for a two-slot price move. */
const MAX_SLIPPAGE_BPS = 10_000;
/** Buy once the price sits this far under its recent peak (basis points). */
const DIP_BPS = 3500;
/** The peak must clear the first-seen price by at least this much: only buy
 *  coins that actually ran up before they pulled back. */
const PUMP_MIN_BPS = 5000;
/** Sell once the price clears the entry by this much. */
const TAKE_PROFIT_BPS = 1500;
/** The trailing exit arms once the price clears the entry by this much. */
const TRAIL_ARM_BPS = 1000;
/** Once armed, sell when the price falls this far under its post-entry peak. */
const TRAIL_BPS = 800;
/** Sell once the price falls this far under the entry. */
const STOP_LOSS_BPS = 500;
/** Sell whatever is left after this many slots in a position. */
const MAX_HOLD_SLOTS = 450;
/** The peak must be this recent, or the coin has been bleeding too long. */
const PEAK_WINDOW_SLOTS = 1200;
/** Ignore curves with almost no trading yet. */
const MIN_TRADES = 10;
/** Buy only after the price has bounced this far off its trough since the
 *  peak: never catch the knife while it is still falling. */
const BOUNCE_BPS = 500;
/** Recent-flow window for the buy-side confirmation, in slots. */
const FLOW_WINDOW_SLOTS = 480;
/** Buy only when buy-side SOL volume is at least this share of recent flow. */
const FLOW_BUY_MIN_BPS = 5000;

const BPS = 10_000;

// ------------------------------------------------------------------ memory

interface CoinMemory {
  /** Price (SOL per token) when the coin was first seen. */
  firstPrice: number;
  /** Highest price seen since creation. */
  peakPrice: number;
  /** Slot the peak was set on. */
  peakSlot: number;
  /** Lowest price seen since the peak was set. */
  troughPrice: number;
  /** True once a buy has been sent for this coin (one buy per coin). */
  bought: boolean;
}

interface EntryInfo {
  /** Entry price in SOL per token, fees included. */
  price: number;
  /** Slot the buy filled on. */
  slot: number;
  /** Highest price seen since the buy filled. */
  peak: number;
}

const memory = new Map<string, CoinMemory>();
const entries = new Map<string, EntryInfo>();

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
}

/** Recent trades per coin, for the buy-side flow check. */
const flow = new Map<string, FlowTrade[]>();

/** Current price of a curve in SOL per token, from its virtual reserves. */
function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // Learn entry prices from buy fills that just landed.
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      if (fill.side === "buy") {
        const tokens = BigInt(fill.token_amount);
        const quote = BigInt(fill.quote_lamports);
        if (tokens > 0n) {
          const entryPrice = Number(quote) / Number(tokens);
          entries.set(fill.mint, { price: entryPrice, slot: fill.slot, peak: entryPrice });
        }
      } else {
        entries.delete(fill.mint);
      }
    }

    // Exits first: selling frees a slot for a new buy in the same reply.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const entry = entries.get(mint);
      if (entry === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > entry.peak) entry.peak = price;
      // Fixed take-profit, or the trailing exit once the run has armed it.
      const up = price >= entry.price * (1 + TAKE_PROFIT_BPS / BPS);
      const trail =
        entry.peak >= entry.price * (1 + TRAIL_ARM_BPS / BPS) &&
        price <= entry.peak * (1 - TRAIL_BPS / BPS);
      const down = price <= entry.price * (1 - STOP_LOSS_BPS / BPS);
      const stale = state.slot - entry.slot >= MAX_HOLD_SLOTS;
      if (up || trail || down || stale) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // Entries: one pass over this batch's coins, in chain order.
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    // Record this batch's trades for the flow check.
    for (const event of batch.events) {
      if (event.event !== "TradeEvent") continue;
      let list = flow.get(event.mint);
      if (list === undefined) {
        list = [];
        flow.set(event.mint, list);
      }
      list.push({ slot: state.slot, buy: event.is_buy, sol: Number(BigInt(event.sol_amount)) / 1e9 });
      if (list.length > 300) list.splice(0, list.length - 300);
    }
    for (const event of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = event.mint;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      let mem = memory.get(mint);
      if (mem === undefined) {
        mem = { firstPrice: price, peakPrice: price, peakSlot: state.slot, troughPrice: price, bought: false };
        memory.set(mint, mem);
      }
      if (price > mem.peakPrice) {
        mem.peakPrice = price;
        mem.peakSlot = state.slot;
        mem.troughPrice = price;
      } else if (price < mem.troughPrice) {
        mem.troughPrice = price;
      }
      if (mem.bought) continue;
      if (curve.trades < MIN_TRADES) continue;
      if (mem.peakPrice < mem.firstPrice * (1 + PUMP_MIN_BPS / BPS)) continue;
      if (state.slot - mem.peakSlot > PEAK_WINDOW_SLOTS) continue;
      if (price > mem.peakPrice * (1 - DIP_BPS / BPS)) continue;
      if (price < mem.troughPrice * (1 + BOUNCE_BPS / BPS)) continue;
      // Flow confirmation: buyers must be returning, not sellers exiting.
      const trades = flow.get(mint);
      if (trades !== undefined) {
        let buySol = 0;
        let sellSol = 0;
        const floor = state.slot - FLOW_WINDOW_SLOTS;
        for (const t of trades) {
          if (t.slot < floor) continue;
          if (t.buy) buySol += t.sol;
          else sellSol += t.sol;
        }
        const total = buySol + sellSol;
        if (total <= 0 || buySol * BPS < total * FLOW_BUY_MIN_BPS) continue;
      }

      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (slots <= 0 || free < amount + tx) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      mem.bought = true;
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
