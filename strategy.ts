// Hump Rider: a paper bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis, from the dev window (24h, 1222 coins): a coin's price is a hump. It lifts off its
// create price as buyers arrive, then decays back to almost exactly 1.00x of it once the
// holders have sold out (final price quantiles p10-p90 all sit at ~1.00x). Half of all coins
// peak at 1.24x or more, 23% peak at 2x or more, 12% at 3x or more. So the trade is to buy
// near the base of the hump, while the lift is young and buy flow is still positive, and to
// sell into the rise — never to chase the top and ride the decay back down.
//
// That is why the pilot momentum bot loses ~everything here: it buys after a 5%+ rise on
// mature curves and pyramids up to 2 SOL into the top of the hump, then rides the decay to
// 1.00x. This bot does the opposite: first buys are small and early (price 1.03-1.40x of
// create, real SOL already over ~1.25 so the 1%-of-reserve cap still allows a >=0.01 SOL
// round trip), adds only while the price keeps stepping up and net flow stays positive,
// and exits on a take-profit ladder, a trailing stop, a decay exit back toward entry, a
// hard stop, a creator sale, or a time limit — whichever comes first.
//
// Fees decide the sizing: a round trip pays 95+30 bps of curve fees each way plus 105k
// lamports of tx fees per order, so a buy smaller than ~0.01 SOL is mostly fees, and a
// take-profit below ~+25% over cost barely clears them. Buys therefore start at 0.012 SOL
// at minimum and the first take-profit sits at +35%.
//
// Deterministic by construction: no clock, no environment reads, no unseeded randomness;
// iteration only over insertion-ordered maps fed by the batch stream, so the two graded
// executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry price multiple over the create price: low end (the base of the hump). */
  minMult: number;
  /** Entry price multiple: high end (never chase a coin that already ran this far). */
  maxMult: number;
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Lookback (slots) for the entry flow window. */
  flowWindow: number;
  /** Buys in the flow window. */
  minBuys: number;
  /** Distinct buying wallets in the flow window. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) over the flow window. */
  minNetSol: number;
  /** Real SOL reserve a coin must hold at entry (so the 1% cap allows >= 0.01 SOL). */
  minRqSol: number;
  /** First buy (SOL). */
  firstBuySol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Each pyramid add (SOL). */
  addSol: number;
  /** Most SOL of cost in one position. */
  maxTotalSol: number;
  /** Add only while the price is at least this far above the last buy's decision price. */
  addStep: number;
  /** Add only while the price multiple is below this (never add near the top). */
  addMaxMult: number;
  /** Add only while net SOL over the flow window stays positive. */
  addMinNetSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** First take-profit: sell this share of the position once value reaches cost * (1 + tp1). */
  tp1: number;
  tp1Share: number;
  /** Trailing stop: exit once value falls this far below its peak (after arming). */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Decay exit: once the position peaked above cost * (1 + trailArm), exit if value falls back below cost * (1 + decayExit). */
  decayExit: number;
  /** Hard stop against cost. */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most new entries per batch. */
  maxEntriesPerBatch: number;
  /** Exit at once when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Exit at once on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Guardrail pacing (see below): target coins / fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minMult: 1.03,
  maxMult: 1.4,
  minAge: 3,
  flowWindow: 20,
  minBuys: 3,
  minBuyers: 4,
  minNetSol: 0.02,
  minRqSol: 1.25,
  firstBuySol: 0.05,
  minBuySol: 0.012,
  addSol: 0.08,
  maxTotalSol: 0.5,
  addStep: 0.04,
  addMaxMult: 2.0,
  addMinNetSol: 0,
  buySlipBps: 1500,
  tp1: 0.35,
  tp1Share: 0.5,
  trail: 0.1,
  trailArm: 0.12,
  decayExit: 0.03,
  stopLoss: 0.1,
  maxHold: 2500,
  cooldown: 300,
  maxEntries: 2,
  maxEntriesPerBatch: 2,
  exitOnDevSell: true,
  bigSellSol: 1000,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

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
  /** Price (virtual SOL / virtual tokens) at creation. */
  p0: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  /**
   * True once the coin has been enterable (in the entry multiple band with enough real
   * SOL and flow) on an earlier batch: a coin that was enterable and not entered then
   * is stale — its breakout already happened without us — so it is never chased later.
   */
  crossed: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Decision price (vq/vt) of the last buy sent. */
  lastBuyPrice: number;
  /** Value (SOL) the position peaked at, used by the trailing stop. */
  tookTp: boolean;
  exiting: boolean;
  /** Entry price multiple over the create price, and the highest multiple seen since. */
  entryMult: number;
  peakMult: number;
  exitReason: string;
}

export interface StrategyStats {
  entries: number;
  entryMultSum: number;
  entryMultMax: number;
  exits: { stop: number; trail: number; decay: number; time: number; dev: number; bigSell: number; tp1: number };
  adds: number;
  trips: { mint: string; entryMult: number; peakMult: number; reason: string }[];
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot & { stats: StrategyStats } {
  const stats: StrategyStats = {
    entries: 0,
    entryMultSum: 0,
    entryMultMax: 0,
    exits: { stop: 0, trail: 0, decay: 0, time: 0, dev: 0, bigSell: 0, tp1: 0 },
    adds: 0,
    trips: [],
  };
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.flowWindow, 100) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, p0: 0, trades: [], entries: 0, lastExit: -1e12, devSold: false, crossed: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net SOL (buys minus sells), buy count and distinct buyers over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): { net: number; buys: number; buyers: number } => {
    let net = 0;
    let buys = 0;
    const byUser = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (tr.buy) {
        net += tr.sol;
        buys++;
        byUser.add(tr.user);
      } else {
        net -= tr.sol;
      }
    }
    return { net, buys, buyers: byUser.size };
  };

  /**
   * What selling `tokens` against (vq, vt) would actually pay after curve fees (SOL).
   * The payout is capped by the curve's real SOL: the virtual reserves can price tokens
   * far above the real SOL left in the curve (a drained coin still quotes its create
   * price), and no sale can take out more real SOL than the curve holds.
   */
  const sellValue = (tokens: number, vq: number, vt: number, rqSol: number, tx: number): number => {
    if (tokens <= 0 || vt + tokens <= 0) return 0;
    let q = (tokens * vq) / (vt + tokens);
    const capQ = rqSol * LAMPORTS;
    if (q > capQ) q = capQ;
    return (q / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  /**
   * Most tokens that may be sold in one order against (vq, vt, rq): the quote the sale
   * takes out must stay below the curve's real SOL, or the harness rejects the order with
   * max_order_size — and a rejected full-size sell retried every batch would spam forever.
   * Selling more is done as several orders, each inside the cap.
   */
  const sellCapTokens = (tokens: number, vq: number, vt: number, rqSol: number): number => {
    const capQ = rqSol * 0.9 * LAMPORTS;
    if (vq <= capQ) return tokens;
    const maxT = (capQ * vt) / (vq - capQ);
    return Math.max(0, Math.floor(maxT));
  };

  /**
   * Sell up to `tokens` as orders, each inside the real-reserve cap — but at most ONE
   * order per call: a chunk that fills drains the curve's real SOL, so further chunks
   * sized from the same reserves would be rejected. The caller sends one chunk per
   * batch and the next batch's fresh marks size the next chunk.
   */
  const sellOrders = (mint: Pubkey, tokens: bigint, vq: number, vt: number, rqSol: number, room: number): OrderInput[] => {
    if (room <= 0 || rqSol <= 0) return [];
    const capT = sellCapTokens(Number(tokens), vq, vt, rqSol);
    const piece = capT > 0 && Number(tokens) > capT ? capT : Number(tokens);
    if (piece <= 0) return [];
    return [{ side: 'sell', mint, token_amount: BigInt(Math.floor(piece)), max_slippage_bps: 10_000 }];
  };

  const bot: Bot & { stats: StrategyStats } = {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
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
          t.p0 = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
          if (t.creator !== null && e.user === t.creator && !e.is_buy) t.devSold = true;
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
      const priceOf = (mint: Pubkey): { vq: number; vt: number; rqSol: number } | null => {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        return { vq, vt, rqSol };
      };

      // Exits first (held positions, in first-opened order).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) {
              t.lastExit = now;
              t.crossed = false;
              stats.trips.push({ mint, entryMult: h.entryMult, peakMult: h.peakMult, reason: h.exitReason });
            } else t.entries--;
          }
          continue;
        }
        h.filled = true;
        const px = priceOf(mint);
        if (px === null) continue;
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let value = sellValue(tokens, px.vq, px.vt, px.rqSol, tx);
        if (value > h.peakValue) h.peakValue = value;
        const t = tapeOf(mint);
        if (t.p0 > 0) {
          const mult = px.vq / px.vt / t.p0;
          if (mult > h.peakMult) h.peakMult = mult;
        }
        let exit = h.exiting;
        let reason: keyof StrategyStats['exits'] | null = null;
        // Hard stop.
        if (!exit && value < cost * (1 - p.stopLoss)) { exit = true; reason = 'stop'; }
        // Creator sold, or one big dump: leave at once.
        if (!exit && p.exitOnDevSell && t.devSold) { exit = true; reason = 'dev'; }
        if (!exit && bigSell.has(mint)) { exit = true; reason = 'bigSell'; }
        // Take profit ladder: sell tp1Share of the position once value reaches cost * (1 + tp1).
        if (!exit && !h.tookTp && value >= cost * (1 + p.tp1)) {
          if (!pendingByMint.has(mint) && orders.length < cap) {
            const part = BigInt(Math.floor(tokens * p.tp1Share));
            if (part > 0n && part < pos.token_amount) {
              orders.push(...sellOrders(mint, part, px.vq, px.vt, px.rqSol, cap - orders.length));
              h.tookTp = true;
              h.peakValue = value * (1 - p.tp1Share);
              stats.exits.tp1++;
              continue;
            }
            if (part >= pos.token_amount) {
              orders.push(...sellOrders(mint, pos.token_amount, px.vq, px.vt, px.rqSol, cap - orders.length));
              h.tookTp = true;
              h.exiting = true;
              stats.exits.tp1++;
              if (orders.length >= cap) break;
              continue;
            }
          }
        }
        // Trailing stop once armed, and the decay exit once the run gave itself back.
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) { exit = true; reason = 'trail'; }
        if (!exit && !h.tookTp && h.peakValue >= cost * (1 + p.trailArm) && value < cost * (1 + p.decayExit)) { exit = true; reason = 'decay'; }
        // Time limit.
        if (!exit && now - h.opened > p.maxHold) { exit = true; reason = 'time'; }
        if (!exit) continue;
        if (reason !== null) {
          stats.exits[reason]++;
          h.exitReason = reason;
        }
        h.exiting = true;
        // A position whose capped payout no longer covers one tx fee is not worth
        // selling: the harness writes it off for free at the end. Stop trying.
        if (value <= 0) {
          held.delete(mint);
          tapeOf(mint).lastExit = now;
          stats.trips.push({ mint, entryMult: h.entryMult, peakMult: h.peakMult, reason: 'abandoned' });
          continue;
        }
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push(...sellOrders(mint, pos.token_amount, px.vq, px.vt, px.rqSol, cap - orders.length));
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (state.curves.get(mint)?.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        const px = priceOf(mint);
        if (px === null) continue;
        orders.push(...sellOrders(mint, pos.token_amount, px.vq, px.vt, px.rqSol, cap - orders.length));
        if (!selling) probes.set(mint, true);
      }

      // Pyramid adds and new entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let entries = 0;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const px = priceOf(mint);
        if (px === null) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = px.vq / px.vt;
        if (h !== undefined) {
          // Pyramid into a rising price only: the last buy stepped up, flow still positive,
          // the multiple still below the top, and the position not underwater.
          if (h.exiting || !h.filled) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (cost >= p.maxTotalSol - p.minBuySol) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (t.p0 <= 0 || price / t.p0 > p.addMaxMult) continue;
          if (flow(t, now, p.flowWindow).net < p.addMinNetSol) continue;
          const value = sellValue(Number(pos.token_amount), px.vq, px.vt, px.rqSol, tx);
          if (value < cost * 0.97) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
          let amount = Math.min(p.addSol, capSol, p.maxTotalSol - cost);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          h.lastBuyPrice = price;
          stats.adds++;
          continue;
        }
        // New entry: the base of the hump, on the first batch the coin is enterable.
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (t.created === null || t.p0 <= 0 || now - t.created < p.minAge) continue;
        if (t.devSold) continue;
        const mult = price / t.p0;
        if (mult < p.minMult || mult > p.maxMult) continue;
        if (px.rqSol < p.minRqSol) continue;
        const fl = flow(t, now, p.flowWindow);
        if (fl.buys < p.minBuys || fl.buyers < p.minBuyers || fl.net < p.minNetSol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
        let amount = Math.min(p.firstBuySol, capSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        // First enterable batch only: a coin that was buyable before and not entered
        // has already had its breakout without us; never chase it. Capacity limits
        // (slots, entries per batch) also consume the one chance.
        if (t.crossed) continue;
        t.crossed = true;
        if (entries >= p.maxEntriesPerBatch || slotsLeft <= 0 || mainLeft <= 0) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { opened: now, peakValue: 0, filled: false, lastBuyPrice: price, tookTp: false, exiting: false, entryMult: mult, peakMult: mult, exitReason: 'harness' });
        t.entries++;
        stats.entries++;
        stats.entryMultSum += mult;
        if (mult > stats.entryMultMax) stats.entryMultMax = mult;
        slotsLeft--;
        mainLeft--;
        entries++;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 1.5 * 100) continue;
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
  bot.stats = stats;
  return bot;
}
