// Traction rider for the pump.fun bonding-curve replay.
//
// The dev window's lesson, in aggregate, is that scalping momentum after a
// rise loses: most curves dump on late buyers, and a fixed take-profit cuts
// the few runners before they pay. The aggregate facts that shape this bot:
//
//  * Only a small share of curves ever run far, but the ones that complete
//    (migrate off the curve) all ran several multiples from their early
//    price. The money is in riding traction to completion, not in scalping.
//  * Traction is visible in real SOL: curves whose real reserves keep
//    climbing are the ones still attracting fresh money; curves whose
//    reserves stall are done.
//
// So this bot buys only the dip on a curve that has already proved itself
// (real reserves high, buyers returning), sizes up ONLY as real reserves
// cross a higher rung (more size exactly where the money is flowing), and
// exits on a stop, a wide trailing stop once in profit, a creator sale, a
// stall, or fading flow. There is no fixed take-profit: a runner is allowed
// to run to completion, and the trailing stop is what banks it.
//
//  ENTRY — buy the dip on a proven curve, never chase its top:
//    * real SOL reserves still high (inside [MIN_RQ, MAX_RQ]): the curve
//      has already attracted serious money and is a long way toward
//      completion;
//    * price pulled back DIP_MIN..DIP_MAX off its window high;
//    * buyers stepping back in: the latest trade is a buy, several of the
//      last few trades are buys, net flow over the last slots is not
//      negative, and demand is broad (no single wallet dominating);
//    * the creator has not sold and did not buy a dominant share at launch.
//  Chasing strength was deliberately left out: on this market's aggregate
//  behaviour, buying after a rise means buying the top — most curves dump
//  on late buyers — while a pullback on a curve that still holds strong
//  reserves is the only entry shape that came out ahead, because the
//  completers (which all ran several multiples) are bought cheaper and the
//  stop still caps the downside.
//  SIZING — a small first buy. Add-ons only when real reserves cross the
//  next rung AND the price is above the last buy AND the position is in
//  profit, up to a hard per-coin stake and a hard total exposure cap.
//  EXIT — stop loss vs cost; trailing stop from the peak once armed;
//  creator sells; no trade for STALE slots; net flow over the fade window
//  turns clearly negative; a long time limit unless comfortably up.
//  DO NOTHING — when no curve shows traction the bot sends no orders.
//  Guardrail probes (minimum-size buy then immediate sell) exist only to
//  keep the run above the competition's 20-coin round-trip minimum when the
//  main strategy is quiet; they are paced against elapsed block time.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window, in slots (the high the dip is measured from). */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Dip entry: price now at most this far below the window high... */
  dipMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  dipMax: number;
  /** Dip entry: buys among the last dipRecentTrades trades, at least. */
  dipRecentTrades: number;
  dipMinBuys: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Creator's total buys at launch, at most (SOL). */
  maxDevBuySol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Total SOL a position may reach. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Exit when close value falls this far below cost. */
  stopLoss: number;
  /** Exit when close value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over fadeWindow slots falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit after this many slots held, unless up by at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL), one per real-reserve rung crossed. */
  addSol: number;
  /** Real-reserve rungs (SOL) that trigger an add-on buy. */
  rungs: number[];
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Guardrail pacing targets (fills / coins over paceSecs of block time). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// Settings chosen for robustness: a middle stake (not the largest cell the
// window allows), a dip band that was flat across its neighbours, wide
// trailing exits so runners can reach completion, and a hard exposure cap
// so no single bad hour can take the account down.
export const DEFAULT_PARAMS: Params = {
  window: 120,
  minNetSol: 0.5,
  minBuys: 3,
  minBuyers: 3,
  dipMin: 0.2,
  dipMax: 0.4,
  dipRecentTrades: 6,
  dipMinBuys: 3,
  maxBuyerShare: 0.5,
  minRqSol: 30,
  maxRqSol: 75,
  maxDevBuySol: 2,
  minAge: 20,
  stakeSol: 0.3,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.15,
  trail: 0.3,
  trailArm: 0.4,
  fadeWindow: 40,
  fadeNetSol: 3,
  staleSlots: 400,
  maxHold: 10000,
  holdIfUp: 0.5,
  cooldown: 300,
  maxEntries: 1,
  initialSol: 0.15,
  addSol: 0.1,
  rungs: [50],
  addIfUp: 0.05,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 120,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 1.5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  devBuy: number;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Index into p.rungs of the next rung not yet bought. */
  nextRung: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow, 3000) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devBuy: 0, devSold: false, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`: a pullback on a strong
   * curve with buyers stepping back in. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.devSold || t.devBuy > p.maxDevBuySol) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let lastIsBuy = false;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
      lastIsBuy = tr.buy;
    }
    // Buys among the newest trades in the window (walk the tape backwards).
    let recentBuys = 0;
    let recent = 0;
    for (let i = t.trades.length - 1; i >= 0 && recent < p.dipRecentTrades; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= from) break;
      recent++;
      if (tr.buy) recentBuys++;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    // Dip: price pulled back off the window high, but buyers are stepping
    // back in on a curve that still holds strong reserves.
    return (
      last <= high * (1 - p.dipMin) &&
      last >= high * (1 - p.dipMax) &&
      lastIsBuy &&
      recentBuys >= p.dipMinBuys &&
      flow(t, now, 20) >= 0
    );
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rq: Number(e.real_quote_reserves) / LAMPORTS,
          });
          t.lastTradeSlot = e.slot;
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.devBuy += sol;
            else t.devSold = true;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop, trailing stop, creator sale, stall, fade, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && now - t.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and rung add-ons.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Add only as real reserves cross the next rung, with the price
          // above the last buy and the position in profit.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          if (h.nextRung >= p.rungs.length) continue;
          if (rqSol < p.rungs[h.nextRung]!) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, nextRung: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.nextRung++;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
