// Dip-bounce paper trader for the pump.fun replay.
//
// The bet: a bonding curve that pumped, then fell hard off its recent peak, and is
// already being bought back up by real buy flow, tends to retrace part of the fall
// before it rolls over again. We buy a fixed small stake into that bounce, only
// when the tape shows buyers in control, and we leave on a take-profit, a tight
// stop, a trailing stop once the trade has run, or a hard time limit.
//
// Everything below is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, so the two graded executions produce byte-identical logs.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface DipBounceParams {
  /** Slots of history scanned for the recent peak price. */
  peakWindowSlots: number;
  /** Enter only when the price sits at least this far below the recent peak. */
  dipMin: number;
  /** ...and no further than this below it (a collapse, not a dip). */
  dipMax: number;
  /** The price must have climbed at least this far off the trough seen since the peak. */
  bounceMin: number;
  /** Buy-flow is judged on the most recent this many trades. */
  flowTrades: number;
  /** Those trades must span at most this many slots (fresh flow, not stale). */
  flowWindowSlots: number;
  /** At least this many of the flow trades must be buys. */
  flowMinBuys: number;
  /** Net SOL bought across the flow trades must clear this (lamports; may be negative). */
  flowMinNetLamports: bigint;
  /** The latest trade in the flow window must be a buy. */
  flowLastMustBuy: boolean;
  /** Smallest real SOL a curve must hold right now to be tradable. */
  minRealSolLamports: bigint;
  /** Smallest real SOL the curve must have held at its recent peak. */
  minPeakRealSolLamports: bigint;
  /** SOL staked on each fresh entry (lamports). */
  stakeLamports: bigint;
  /** Smallest buy worth sending (a tx costs 105k lamports before it trades). */
  minBuyLamports: bigint;
  /** Exit when the position's sell value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when the position's sell value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once the unrealised gain reaches this. */
  trailArm: number;
  /** ...and then fires when the gain gives back this much from its best print. */
  trailDrop: number;
  /** Exit after holding this many slots, win or lose. */
  maxHoldSlots: number;
  /** Slots to ignore a coin after an exit before it may be entered again. */
  cooldownSlots: number;
  /** Slippage tolerance on buys (bps). */
  buySlippageBps: number;
  /** Slippage tolerance on sells (bps). */
  sellSlippageBps: number;
  /** Most fresh entries allowed in a single reply. */
  maxEntriesPerBatch: number;
}

// Tuned shape, swept on the dev window (mean over four failed-tx draws, guardrail
// of 20 distinct coins applied): a ~28% dip off a recent peak on a deep curve
// (30+ SOL real), a 7% bounce off the trough, buyers behind the last sixteen
// trades, one entry per coin, 0.25 SOL a trade, 30% take-profit, 2.5% stop, and a
// trailing stop that arms at +5% and fires on a 10% give-back. Dev: +0.284 SOL
// mean (+0.280 worst draw, +0.065 without the single best trip), 24 coins,
// 24 round trips, 29.2% wins, 0.0107 max drawdown.
export const DEFAULT_PARAMS: DipBounceParams = {
  peakWindowSlots: 800,
  dipMin: 0.28,
  dipMax: 0.55,
  bounceMin: 0.07,
  flowTrades: 16,
  flowWindowSlots: 480,
  flowMinBuys: 6,
  flowMinNetLamports: 0n,
  flowLastMustBuy: true,
  minRealSolLamports: 30_000_000_000n,
  minPeakRealSolLamports: 5_000_000_000n,
  stakeLamports: 250_000_000n,
  minBuyLamports: 8_000_000n,
  takeProfit: 0.3,
  stopLoss: 0.025,
  trailArm: 0.05,
  trailDrop: 0.1,
  maxHoldSlots: 450,
  cooldownSlots: 100000,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
};

/** One trade as the bot remembers it. */
interface TapePrint {
  slot: number;
  price: number;
  realSol: bigint;
  buy: boolean;
  sol: bigint;
}

/** Per-coin memory: its tape plus whatever a live position needs. */
interface CoinBook {
  tape: TapePrint[];
  entryPrice: number;
  entrySlot: number;
  peakGain: number;
  coolUntil: number;
  sellPending: boolean;
}

const CURVE_FEE_BPS = 125n;
const BPS_DENOM = 10_000n;

/** SOL a sale of `tokens` would actually return, curve fees taken off, capped at the real reserve. */
function sellValue(virtualQuote: bigint, virtualTokens: bigint, realQuote: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || virtualTokens + tokens === 0n) return 0n;
  let quote = (tokens * virtualQuote) / (virtualTokens + tokens);
  if (quote > realQuote) quote = realQuote;
  return quote - (quote * CURVE_FEE_BPS + BPS_DENOM - 1n) / BPS_DENOM;
}

/** Most this reply may spend buying one mint: the harness cap with a safety margin. */
function buyHeadroom(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

export function createDipBounceBot(p: DipBounceParams = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, CoinBook>();
  const bookFor = (mint: Pubkey): CoinBook => {
    const found = books.get(mint);
    if (found !== undefined) return found;
    const fresh: CoinBook = { tape: [], entryPrice: 0, entrySlot: -1, peakGain: 0, coolUntil: -1, sellPending: false };
    books.set(mint, fresh);
    return fresh;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;

    // Fold this slot's trades into each coin's tape, remembering which coins moved.
    const moved: Pubkey[] = [];
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const book = bookFor(event.mint);
      const virtualTokens = BigInt(event.virtual_token_reserves);
      const price = virtualTokens === 0n ? 0 : Number(BigInt(event.virtual_quote_reserves)) / Number(virtualTokens);
      book.tape.push({
        slot,
        price,
        realSol: BigInt(event.real_quote_reserves),
        buy: event.is_buy,
        sol: BigInt(event.sol_amount),
      });
      if (book.tape.length > 900) book.tape.splice(0, book.tape.length - 900);
      if (!moved.includes(event.mint)) moved.push(event.mint);
    }

    // A resolved fill may free a coin: a sell that closed the position, or a buy
    // that never filled and left nothing behind.
    for (const fill of batch.fills) {
      const book = books.get(fill.mint);
      if (book === undefined) continue;
      if (fill.side === 'sell') {
        book.sellPending = false;
        if (!state.positions.has(fill.mint)) {
          book.entrySlot = -1;
          book.peakGain = 0;
          book.coolUntil = slot + p.cooldownSlots;
        }
      } else if (fill.status !== 'filled' && !state.positions.has(fill.mint)) {
        let buyStillOut = false;
        for (const pending of state.pending.values()) {
          if (pending.order.mint === fill.mint && pending.order.side === 'buy') buyStillOut = true;
        }
        if (!buyStillOut) {
          book.entrySlot = -1;
          book.peakGain = 0;
        }
      }
    }

    const orders: OrderInput[] = [];
    const perReplyCap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const mark of batch.marks) marks.set(mark.mint, mark);
    const busy = new Set<Pubkey>();
    for (const pending of state.pending.values()) busy.add(pending.order.mint);

    // --- Exits first, held coins in mint order so the run is deterministic. ---
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= perReplyCap) break;
      const held = state.positions.get(mint)!;
      const book = bookFor(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || book.sellPending) continue;
      const mark = marks.get(mint);
      const value = mark !== undefined
        ? sellValue(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves), BigInt(mark.real_quote_reserves), held.token_amount)
        : sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, curve.real_quote_reserves, held.token_amount);
      const cost = held.cost_lamports;
      const gain = cost > 0n ? Number(value - cost) / Number(cost) : 0;
      if (gain > book.peakGain) book.peakGain = gain;
      const heldSlots = book.entrySlot < 0 ? 0 : slot - book.entrySlot;
      const takeProfit = gain >= p.takeProfit;
      const stopped = gain <= -p.stopLoss;
      const trailed = book.peakGain >= p.trailArm && gain <= book.peakGain - p.trailDrop;
      const stale = heldSlots >= p.maxHoldSlots;
      if (takeProfit || stopped || trailed || stale) {
        if (busy.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: p.sellSlippageBps });
        book.sellPending = true;
      }
    }

    // --- Fresh entries on coins that traded this slot. ---
    let entries = 0;
    for (const mint of moved) {
      if (orders.length >= perReplyCap || entries >= p.maxEntriesPerBatch) break;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || busy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const book = bookFor(mint);
      if (slot < book.coolUntil) continue;
      const tape = book.tape;
      if (tape.length < p.flowTrades) continue;
      const last = tape[tape.length - 1]!;
      if (last.realSol < p.minRealSolLamports) continue;
      // The recent peak inside the window, and the trough since that peak.
      let peak = 0;
      let peakReal = 0n;
      let peakSlot = -1;
      for (let i = tape.length - 1; i >= 0; i--) {
        const print = tape[i]!;
        if (slot - print.slot > p.peakWindowSlots) break;
        if (print.price > peak) {
          peak = print.price;
          peakReal = print.realSol;
          peakSlot = print.slot;
        }
      }
      if (peak <= 0 || peakReal < p.minPeakRealSolLamports) continue;
      let trough = peak;
      for (let i = tape.length - 1; i >= 0; i--) {
        const print = tape[i]!;
        if (print.slot < peakSlot) break;
        if (print.price < trough) trough = print.price;
      }
      const dip = 1 - last.price / peak;
      if (dip < p.dipMin || dip > p.dipMax) continue;
      const bounce = trough > 0 ? last.price / trough - 1 : 0;
      if (bounce < p.bounceMin) continue;
      // Buyers in control over the recent flow.
      const flow = tape.slice(tape.length - p.flowTrades);
      if (slot - flow[0]!.slot > p.flowWindowSlots) continue;
      let buys = 0;
      let net = 0n;
      for (const print of flow) {
        if (print.buy) {
          buys++;
          net += print.sol;
        } else {
          net -= print.sol;
        }
      }
      if (buys < p.flowMinBuys || net < p.flowMinNetLamports) continue;
      if (p.flowLastMustBuy && !last.buy) continue;
      // Size the stake and respect the per-reply cap and the cash on hand.
      let amount = p.stakeLamports;
      const headroom = buyHeadroom(state, mint);
      if (amount > headroom) amount = headroom;
      if (amount < p.minBuyLamports) continue;
      if (state.freeCashLamports() - amount - txFee < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      book.entryPrice = last.price;
      book.entrySlot = slot;
      book.peakGain = 0;
      book.sellPending = false;
      busy.add(mint);
      entries++;
    }
    return orders;
  };
}
