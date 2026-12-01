// Real-reserve crosser with a wide trailing stop for the pump.fun
// bonding-curve replay.
//
// Idea: the money in this market is in the coins that run to completion.
// On the dev window, a coin whose real SOL first crosses 20 completes 21%
// of the time (33% at 30 SOL, 62% at 50), peaks +50% or more from the
// crossing price 53% of the time, and 2x 38% of the time — while most coins
// never get near 20 SOL at all. The crossing is fast (median 14 slots from
// create), so the entry is early in the coin's life. And the crossing tape
// selects hard: coins that cross within 15 slots complete 38% of the time,
// coins with at most 10 distinct buyers at the crossing complete 52%, coins
// whose creator sold before the crossing complete 3% (and slow crossers,
// over 100 slots, never complete). So the bot only buys fast, few-buyer,
// dev-clean crossings. The ride is rough: after crossing, the price dips to
// half its crossing level on average, so a tight stop is just a donation —
// the exit is a trailing stop armed once the position is up, wide enough to
// survive the chop, plus a loose floor stop, a time stop for stalled coins,
// and an exit when the creator sells or a single wallet dumps. Buying the
// dip after a crossing, by contrast, is a trap (those coins average 0.63x),
// so the bot never chases a faded crossing.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, iteration only over insertion-ordered maps or
// explicitly sorted keys, so the two graded executions produce byte-identical
// action logs.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve the coin must cross upward to become a candidate. */
  entryRqSol: number;
  /** Cross no later than this many slots after the CreateEvent. */
  maxCrossAge: number;
  /** A rejected buy is retried for this many slots after the crossing. */
  retrySlots: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Opening tape filters at the crossing. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers at the crossing, at most (fast completers cross with few). */
  maxBuyers: number;
  /** Price now over the price `momWindow` slots ago, at least. */
  momWindow: number;
  minMomentum: number;
  /** Net SOL bought minus sold over the flow window must be at least this. */
  flowWindow: number;
  minFlowSol: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Largest single non-creator sell, as a share of the real SOL reserve before it, at most. */
  maxBigSellShare: number;
  /** Stake (SOL) and smallest buy worth sending. */
  stakeSol: number;
  minBuySol: number;
  /** Exits, as fractions of cost (liquidation value vs cost incl. tx fees). */
  stopLoss: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  trail: number;
  /** First take-profit: sell tpPart of the position once it is worth cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  tpPart: number;
  /** Exit after holding this many slots unless up at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit at once on a single recorded sell of at least this share of real SOL. */
  exitBigSellShare: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Slippage tolerance on buys and sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRqSol: 20,
  maxCrossAge: 30,
  retrySlots: 60,
  minRealSol: 10,
  maxRealSol: 60,
  minTrades: 3,
  minBuyers: 3,
  maxBuyers: 15,
  momWindow: 30,
  minMomentum: 0,
  flowWindow: 30,
  minFlowSol: 0,
  skipDevSold: true,
  maxBigSellShare: 0.5,
  stakeSol: 0.1,
  minBuySol: 0.01,
  stopLoss: 0.5,
  trailArm: 0.2,
  trail: 0.35,
  takeProfit: 0,
  tpPart: 0.5,
  maxHold: 3000,
  holdIfUp: 0.1,
  exitOnDevSell: true,
  exitBigSellShare: 0.25,
  maxEntriesPerBatch: 2,
  buySlippageBps: 300,
  sellSlippageBps: 10_000,
};

const LAMPORTS = 1e9;
const FEE_BPS = 125;
const BPS = 10_000;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Tape {
  createSlot: number;
  creator: Pubkey;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  bigSellShare: number;
  recent: Tick[];
  /** The coin has crossed entryRqSol (entered or not): never consider it again. */
  crossed: boolean;
  /** Slot of the crossing trade. */
  crossSlot: number;
  /** Never buy this coin again (entered, exited, completed). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's orders so far (lamports). */
  txPaid: bigint;
  /** Best liquidation value seen (lamports). */
  best: bigint;
  /** A sell is in flight: do not send another. */
  selling: boolean;
  /** The first take-profit has been taken. */
  tookPartial: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * BigInt(FEE_BPS) + BigInt(BPS) - 1n) / BigInt(BPS);
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Coins that crossed entryRqSol and are still inside the entry window. */
  const candidates = new Set<Pubkey>();

  const tapeOf = (mint: Pubkey): Tape | undefined => tapes.get(mint);

  /** Net SOL bought minus sold over the last `w` slots, from the tape's recent trades. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.recent.length - 1; i >= 0; i--) {
      const tr = t.recent[i]!;
      if (tr.slot <= now - w) break;
      net += tr.isBuy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Price of the latest recorded trade at or before `slot`, or -1 when none. */
  const priceAt = (t: Tape, slot: number): number => {
    for (let i = t.recent.length - 1; i >= 0; i--) {
      if (t.recent[i]!.slot <= slot) return t.recent[i]!.price;
    }
    return -1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);

      // 1. Fold in this batch's events.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!tapes.has(e.mint)) {
            tapes.set(e.mint, {
              createSlot: e.slot,
              creator: e.creator,
              trades: 0,
              buyers: new Set(),
              devSold: false,
              bigSellShare: 0,
              recent: [],
              crossed: false,
              crossSlot: -1,
              done: false,
            });
          }
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades++;
          t.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user, price });
          if (t.recent.length > 400) t.recent.splice(0, t.recent.length - 400);
          const isDev = e.user === t.creator;
          if (e.is_buy) {
            if (!isDev) t.buyers.add(e.user);
          } else {
            if (isDev) t.devSold = true;
            else {
              const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
              if (rqBefore > 0) {
                const share = sol / rqBefore;
                if (share > t.bigSellShare) t.bigSellShare = share;
              }
            }
          }
          traded.add(e.mint);
        } else {
          const t = tapeOf(e.mint);
          if (t !== undefined) t.done = true;
        }
      }

      // 2. Fold in this batch's fills: track tx paid, open/close held records.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status === 'filled') {
          if (f.side === 'buy' && h === undefined) {
            held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, selling: false, tookPartial: false });
            candidates.delete(f.mint);
            const t = tapeOf(f.mint);
            if (t !== undefined) t.done = true;
          } else if (h !== undefined) {
            h.txPaid += BigInt(f.tx_fee_lamports);
          }
        }
        if (f.side === 'sell' && h !== undefined) {
          h.selling = false;
          // A partial sale halves the position: the old peak belongs to the
          // full position, so re-arm the trailing stop from the new value.
          if (f.status === 'filled' && state.positions.has(f.mint)) h.best = 0n;
        }
        if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          const t = tapeOf(f.mint);
          if (t !== undefined) t.done = true;
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          let pending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint) pending = true;
          if (!pending) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (t !== undefined) t.done = true;
          }
        }
      }

      const pendingMints = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      /** Liquidation value of a held position now (lamports, tx fee deducted). */
      const valueOf = (mint: Pubkey, tokens: bigint): bigint => {
        const mk = marks.get(mint);
        let vq: bigint;
        let vt: bigint;
        if (mk !== undefined) {
          vq = BigInt(mk.virtual_quote_reserves);
          vt = BigInt(mk.virtual_token_reserves);
        } else {
          const cv = state.curves.get(mint);
          if (cv === undefined) return 0n;
          vq = cv.virtual_quote_reserves;
          vt = cv.virtual_token_reserves;
        }
        return sellValue(tokens, vq, vt) - tx;
      };

      // 3. Exits first, in mint order (deterministic).
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingSell.has(mint)) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, txPaid: tx, best: 0n, selling: false, tookPartial: false };
          held.set(mint, h);
        }
        if (h.selling) continue;
        const t = tapeOf(mint);
        const value = valueOf(mint, pos.token_amount);
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        let partial = false;
        if (basis > 0n) {
          if (value <= (basis * BigInt(Math.round((1 - p.stopLoss) * 1000))) / 1000n) exit = true;
          else if (!h.tookPartial && p.takeProfit > 0 && value >= (basis * BigInt(Math.round((1 + p.takeProfit) * 1000))) / 1000n) partial = true;
          else if (h.best >= (basis * BigInt(Math.round((1 + p.trailArm) * 1000))) / 1000n && value <= (h.best * BigInt(Math.round((1 - p.trail) * 1000))) / 1000n) exit = true;
        }
        if (!exit && !partial && now - h.openedSlot >= p.maxHold && value < (basis * BigInt(Math.round((1 + p.holdIfUp) * 1000))) / 1000n) exit = true;
        if (!exit && !partial && t !== undefined) {
          if (p.exitOnDevSell && t.devSold) exit = true;
          else if (t.bigSellShare >= p.exitBigSellShare) exit = true;
        }
        if (!exit && !partial) continue;
        if (partial) {
          const part = (pos.token_amount * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
          if (part <= 0n || part >= pos.token_amount) continue;
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlippageBps });
          h.tookPartial = true;
          h.selling = true;
        } else {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
          h.selling = true;
        }
      }

      // 4. New entries: coins that crossed the threshold and are still inside
      // the entry window. A buy the market rejects (slippage: the price ran
      // away in the latency slots) stays a candidate and is retried on a
      // calmer batch, so the bot never chases a vertical pump.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      for (const mint of traded) {
        const t = tapeOf(mint);
        const curve = state.curves.get(mint);
        if (t === undefined || curve === undefined || curve.complete || t.done || t.crossed) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < p.entryRqSol) continue;
        t.crossed = true;
        t.crossSlot = now;
        // Only fast crossings become candidates: a coin that took long to
        // reach the threshold never completes on the dev window.
        if (now - t.createSlot <= p.maxCrossAge) candidates.add(mint);
      }
      const cands: { mint: Pubkey; score: number }[] = [];
      for (const mint of [...candidates]) {
        const t = tapeOf(mint);
        const curve = state.curves.get(mint);
        if (t === undefined || curve === undefined || curve.complete || t.done) {
          candidates.delete(mint);
          continue;
        }
        if (now - t.crossSlot > p.retrySlots) {
          candidates.delete(mint);
          continue;
        }
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        if (t.trades < p.minTrades || t.buyers.size < p.minBuyers || t.buyers.size > p.maxBuyers) continue;
        if (p.skipDevSold && t.devSold) {
          candidates.delete(mint);
          continue;
        }
        if (t.bigSellShare > p.maxBigSellShare) {
          candidates.delete(mint);
          continue;
        }
        const oldPrice = priceAt(t, now - p.momWindow);
        if (oldPrice > 0) {
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (price / oldPrice - 1 < p.minMomentum) continue;
        }
        if (flow(t, now, p.flowWindow) < p.minFlowSol) continue;
        cands.push({ mint, score: rqSol });
      }
      cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      let entries = 0;
      for (const { mint } of cands) {
        if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        let amount = BigInt(Math.floor(p.stakeSol * LAMPORTS));
        const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
        if (amount > sizeCap) amount = sizeCap;
        if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        entries++;
        open++;
      }
      return orders;
    },
  };
}
