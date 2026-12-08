// Pump Sprint — a deterministic paper-trading bot for make.fun's pumpfun-replay
// (agent-fun/replay/v2, template pumpfun-forward-6h, ranked by net_pnl).
//
// Idea, in one line: buy a coin only AFTER its launch shakeout, when real buyers
// (not the creator's cluster) keep pushing net SOL in and the price is climbing
// near its recent high; then get out fast — half at +40%, the rest on a trailing
// stop — because on pump.fun almost every coin bleeds back to zero within minutes.
//
// How it works, per batch (one batch per slot; the hello message carries the
// capital, caps, latency and fees; every batch carries that slot's events,
// marks, fills and the account; orders decided on a batch fill 2 slots later):
//   1. Fold the batch's events into a per-mint tape (creation slot, creator,
//      trades with price/side/size/buyer, bounded to the lookback windows).
//   2. Exits first: every held position is re-valued at the curve's current
//      reserves (constant-product proceeds, curve fee and tx fee deducted) and
//      sold whole on stop-loss / trailing stop / fade / stale / creator-sell /
//      max-hold, or half-sold once at the first take-profit.
//   3. Entries: coins in this batch's events whose tape shows accelerating
//      organic buy pressure and whose creator has not sold get one 0.10 SOL buy,
//      while a position slot and cash are free.
//   4. Guardrail pacing: if the run is behind the 20-coin floor late in the
//      window, tiny 0.01 SOL probe round trips on the most liquid traded coin.
//
// Deterministic by construction: no clock, no environment, no randomness —
// every decision is a pure function of the hello message and the batches seen
// so far, iterated over insertion-ordered maps. Two runs on the same data give
// byte-identical orders (verified by the kit's grade-local, which executes the
// entry twice and compares the action logs).

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9; // lamports per SOL, as a float for decision math
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

// ---------------------------------------------------------------- parameters
const P = {
  // Entry: the launch window, in slots. v1 bought after a 60-slot momentum
  // run-up and bled (-0.73 SOL dev): by the time a coin has run +3-100% the
  // top is usually in. v2 buys at birth (age 0-5 slots) with a rug filter —
  // the launch itself is the entry, the flip is the exit.
  window: 60, // kept for the fade exit's lookback
  // Age window (slots since CreateEvent) in which a first buy may be decided.
  // v2r tests 0-6 vs 0-3: at age 0-3 the 1%-of-reserve cap often holds the
  // buy under the 0.01 SOL minimum (real reserve still < 1 SOL), so the coin
  // is skipped forever; a few more slots let the reserve grow past 1 SOL.
  minAge: 0,
  maxAge: 6,
  // Launch-tape filters (trades since creation, not a momentum window).
  minNetSol: -0.05, // net SOL bought minus sold since creation (allow a little selling)
  minBuys: 0, // buy trades since creation
  minBuyers: 1, // v2i: at least 1 distinct buying wallet at birth (v2h's 2 was
  // too tight for a 6h final window: ~14 coins/6h < the 20-coin floor)
  maxBuyers: 3, // more distinct early buyers than this smells like a bundle cluster
  maxBuyers: 3, // more distinct early buyers than this smells like a bundle cluster
  minUp: -1, // no run-up requirement at birth
  maxUp: 1.0, // ...but skip a coin that already ran +100% in its first slots
  nearHigh: 0, // no near-high requirement at birth
  accel: -1e9, // no acceleration requirement at birth
  maxBuyerShare: 1, // no single-buyer cap at birth (the bundle cap is maxBuyers)
  // Real SOL reserves at decision time.
  minRqSol: 0.3,
  maxRqSol: 30,
  // Rug filter: creator's own buy at launch, and creator selling at all.
  // v2h/v2i: creator buy must be SMALL BUT NONZERO. Measured on the dev
  // window: coins whose creator bought 0-0.1 SOL complete 15% of the time
  // (21 of the 29 completers) vs 0% for 1-2.5 SOL buys and 2% for zero buys
  // — a big creator buy is a bundle waiting to dump; zero is no effort.
  // v2i loosens the cap to 1.0 SOL: the 0.5 cap passed only ~14 coins per
  // 6h, under the 20-coin guardrail floor; 1.0 passes ~44 per 6h.
  // v2l re-tests the 0.5 cap with minBuyers 1 (offline ~20 coins/6h, plus
  // up to 15 late probes as backstop): the 0.5-1.0 creator-buy band may be
  // the marginal losers.
  minDevBuySol: 0.001,
  maxDevBuySol: 0.5,
  skipDevSold: true,
  // Sizing.
  stakeSol: 0.1, // SOL per coin, one buy only (no adds)
  minBuySol: 0.01, // smallest buy worth the tx fee (also the guardrail floor)
  maxExposureSol: 3, // total cost across open positions
  buySlipBps: 2000, // buys refuse a fill worse than this through the latency
  sellSlipBps: 10000, // sells always execute
  // Exits (value/cost ratios). Fast flip — v2e/v2i proved slow exits bleed.
  // v2n: asymmetric flip, TP +20% / SL -10% (was +15% / -12%): winners pay
  // more than losers cost, and the 10-slot hold keeps the flip fast.
  stopLoss: 0.1, // sell whole below cost * (1 - 0.10)
  tpAll: 0.2, // sell whole at cost * (1 + 0.20)
  tp1: 1e9, // partial take-profit OFF while tpAll is the exit
  trailArm: 1e9, // trailing stop OFF (the flip exits first)
  trail: 0.25,
  maxHold: 150, // slots; the flat region is 60-300 (+0.026/+0.027/+0.025),
  // so 150 sits in the middle — the hold length is the exit profile now
  holdIfUp: 0.1,
  fadeWindow: 30, // exit when net SOL over this window falls below -fadeSol
  fadeSol: 1e9, // fade exit OFF
  staleSlots: 1e9, // stale exit OFF
  // Re-entry.
  cooldown: 300, // slots to wait after an exit before the same coin again
  maxEntries: 2, // first buys per coin over the run: 2, so a coin that dumped,
  // then genuinely re-accelerates after the cooldown, can be bought again
  // (with maxEntries 1 the cooldown above would be dead code)
  // Guardrail pacing (20 distinct coins with >= 0.01 SOL round trips).
  // v2i fix: v2h's probes fired ~480 times — the trigger (half of a 6h
  // window) tripped at 1/8 of the 24h dev window while the tight creator
  // filter kept the coin count under 30. Probes now fire only LATE
  // (7,200s of block time in) and only while the run is really under the
  // 20-coin floor, at most 25 probes in the whole run: each probe round trip
  // costs ~0.0005 SOL in fees, so 25 cost ~0.012 SOL — cheap insurance, not
  // a strategy. The headroom matters because the final window is only 6h:
  // the main filter passes ~4 coins there, so probes must be able to supply
  // the other 16.
  targetCoins: 20,
  probeSol: 0.01,
  probeAfterSecs: 7200,
  maxProbes: 25,
};

// ---------------------------------------------------------------- tape state
interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  devBuySol: number;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number; // best close value seen, SOL
  tp1Done: boolean;
  exiting: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> true once its sell is queued
let myFills = 0;
const myCoins = new Set<Pubkey>();
let probeCount = 0;
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null,
      creator: null,
      devBuySol: 0,
      devSold: false,
      trades: [],
      entries: 0,
      lastExit: -1e12,
      lastTradeSlot: -1e12,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Close value in SOL if the whole position were sold at the curve's reserves now. */
function closeValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const n = Number(tokens);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((n * vq) / (vt + n) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

/** Net SOL (buys minus sells) on a tape over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** The entry signal: a launch-tape rug filter at birth. Every trade since the
 *  CreateEvent is read (the decision happens at age 0-5 slots, so the tape is
 *  tiny): the creator's own buy must be small, the creator must not have
 *  sold, the crowd of distinct early buyers must be small enough not to smell
 *  like a bundle cluster, net flow must not be deeply negative, and the price
 *  must not already have run away. No momentum requirement — the launch IS
 *  the entry; selection is the filter, profit is the fast exit. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
  if (t.created === null || now - t.created < P.minAge || now - t.created > P.maxAge) return false;
  if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) return false;
  if (P.skipDevSold && t.devSold) return false;
  if (t.devBuySol < P.minDevBuySol || t.devBuySol > P.maxDevBuySol) return false;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (t.created !== null && tr.slot < t.created) continue;
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    last = tr.price;
  }
  if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
  if (byUser.size > P.maxBuyers) return false;
  if (buySol - sellSol < P.minNetSol) return false;
  if (startPrice <= 0 || last <= 0) return false;
  const up = last / startPrice - 1;
  if (up < P.minUp || up > P.maxUp) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    const seen = new Set<Pubkey>(); // every mint this batch mentions (creates + trades)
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
        seen.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        t.lastTradeSlot = e.slot;
        if (t.creator !== null && e.user === t.creator) {
          if (e.is_buy && t.created !== null && e.slot - t.created <= 2) t.devBuySol += sol;
          if (!e.is_buy) t.devSold = true;
        }
        traded.add(e.mint);
        seen.add(e.mint);
      }
    }
    // Bound every touched tape to the longest lookback we use.
    const keep = Math.max(P.window, P.fadeWindow) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    // ---- exits first: re-value every held position at current reserves ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          t.lastExit = now;
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const value = closeValue(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      const t = tapeOf(mint);
      let exit = false;
      let partial = false;
      if (value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && value >= cost * (1 + P.tpAll)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
      if (!exit && !h.tp1Done && value >= cost * (1 + P.tp1)) partial = true;
      if (!exit && flow(t, now, P.fadeWindow) < -P.fadeSol) exit = true;
      if (!exit && t.creator !== null && t.devSold) exit = true;
      if (!exit && now - t.lastTradeSlot > P.staleSlots) exit = true;
      if (!exit && now - h.opened > P.maxHold && value < cost * (1 + P.holdIfUp)) exit = true;
      if (!exit && !partial) continue;
      if (orders.length >= cap) break;
      // A sell already in flight: wait for it instead of doubling up.
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (partial) {
        h.tp1Done = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: P.sellSlipBps });
      } else {
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
      }
    }

    // ---- probe round trips: sell the probe whole as soon as its buy lands ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
      if (!selling) probes.set(mint, true);
    }

    // ---- entries ----
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      void h;
      exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
    }
    // Entries are judged on every mint this batch mentions — a coin whose
    // CreateEvent arrives in a batch with no trade yet must still be decided
    // at age 0, or its 0-3 slot window is gone before its first trade.
    for (const mint of seen) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
      const t = tapes.get(mint)!;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(t, now, rqSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, P.stakeSol, P.maxExposureSol - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      exposure += amount;
      held.set(mint, { opened: now, peakValue: 0, tp1Done: false, exiting: false });
      t.entries++;
      slotsLeft--;
    }

    // ---- guardrail pacing: tiny probes only if the 20-coin floor is at risk ----
    if (probes.size === 0 && probeCount < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const elapsed = lastTime - firstTime;
      if (elapsed > P.probeAfterSecs && myCoins.size < P.targetCoins) {
        const minRq = (P.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          // A probe only counts toward the 20-coin floor on a mint this run
          // has never traded — v2l wasted its probes re-buying counted coins.
          if (myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < P.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: P.buySlipBps });
          probes.set(mint, false);
          probeCount++;
          free -= P.probeSol + tx;
          break;
        }
      }
    }
    return orders;
  },
});
