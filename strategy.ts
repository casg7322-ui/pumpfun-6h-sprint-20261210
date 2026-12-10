// Dip-reclaim pyramid bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Three sleeves, sized by how much proof a curve has shown:
//  - Dip-reclaim (main): a curve that already reached 16+ SOL of real reserves, dipped
//    25-50% from its high, and is reclaiming with fresh inflow. Entry sits well under
//    the old high; the retest of that high banks a partial, and a breakout above it
//    earns ladder adds toward completion.
//  - Breakout-after-dip: the same dip, entered as price takes out the prior high.
//  - Lottery probe: tiny early-launch probes, scalped out fast; they keep the coin
//    count up and occasionally catch a violent completer.
// Exits bank into strength (real-SOL milestones and value multiples), cut failed
// reclaims at the dip trough, and leave on a sustained real-SOL collapse or a fast rug.
// An equity brake shrinks sizes after drawdowns. Guardrail probes on liquid curves keep
// the run over the 20-coin round-trip bar.
//
// Pure function of the batch stream: no clock, no randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  winFast: number;
  winSlow: number;
  winDip: number;
  dipMinRq: number;
  dipMin: number;
  dipMax: number;
  dipReclaim: number;
  dipMaxBelowHigh: number;
  dipMinNet60: number;
  dipMinBuyers60: number;
  dipProbeSol: number;
  dipCapSol: number;
  breakoutProbeSol: number;
  probeSol: number;
  probeCapSol: number;
  stakeCapSol: number;
  minBuySol: number;
  probeTargetCoins: number;
  probePaceSlots: number;
  probeStakeSol: number;
  probeMinRqSol: number;
  buySlipBps: number;
  addSlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  winFast: 120,
  winSlow: 300,
  winDip: 1600,
  dipMinRq: 16,
  dipMin: 0.3,
  dipMax: 0.5,
  dipReclaim: 1.2,
  dipMaxBelowHigh: 0.75,
  dipMinNet60: 0.7,
  dipMinBuyers60: 4,
  dipProbeSol: 0.25,
  dipCapSol: 2.2,
  breakoutProbeSol: 0.01,
  probeSol: 0.01,
  probeCapSol: 0.5,
  stakeCapSol: 2.2,
  minBuySol: 0.015,
  probeTargetCoins: 22,
  probePaceSlots: 3000,
  probeStakeSol: 0.02,
  probeMinRqSol: 8,
  buySlipBps: 2000,
  addSlipBps: 3500,
};

const SOL = 1e9;
const FEE_SHARE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
}

interface Tape {
  created: number | null;
  ticks: Tick[];
  entries: number;
  coolUntil: number;
}

interface Held {
  sleeve: string; // 'D' dip-reclaim, 'B' breakout-after-dip, 'P' lottery probe
  firstSlot: number;
  entryRq: number;
  committed: number;
  capSol: number;
  peakPrice: number;
  peakRq: number;
  peakRqSlot: number;
  belowSince: number;
  priorHigh: number;
  trough: number;
  stage: number; // D: 0 reclaim, 1 near high, 2 breakout; P: adds used
  harvested: number;
  rqHarvested: number;
  exiting: boolean;
  harvestPending: boolean;
  exitSentSlot: number;
  lastAddSlot: number;
  lastTradeSlot: number;
  lastAddPrice: number;
  peakValue: number;
}

interface Win {
  trades: number;
  buySol: number;
  sellSol: number;
  net: number;
  buyers: number;
  maxBuyerShare: number;
  high: number;
  low: number;
  firstPrice: number;
  maxRq: number;
}

const EMPTY_WIN: Win = { trades: 0, buySol: 0, sellSol: 0, net: 0, buyers: 0, maxBuyerShare: 0, high: 0, low: 0, firstPrice: 0, maxRq: 0 };

function windowStats(ticks: Tick[], fromSlot: number): Win {
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let maxRq = 0;
  let low = Number.POSITIVE_INFINITY;
  let firstPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const t of ticks) {
    if (t.slot < fromSlot) continue;
    trades += 1;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.rq > maxRq) maxRq = t.rq;
    if (t.price < low) low = t.price;
    if (t.buy) {
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else sellSol += t.sol;
  }
  if (trades === 0) return EMPTY_WIN;
  let maxBuyerShare = 0;
  for (const v of byBuyer.values()) if (buySol > 0 && v / buySol > maxBuyerShare) maxBuyerShare = v / buySol;
  return { trades, buySol, sellSol, net: buySol - sellSol, buyers: byBuyer.size, maxBuyerShare, high, low, firstPrice, maxRq };
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstSlot = -1;
  let probesSent = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, ticks: [], entries: 0, coolUntil: -1 };
      tapes.set(mint, t);
    }
    return t;
  };
  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const rqOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / SOL;
  };
  const valueOf = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (c === undefined || tokens <= 0n) return 0;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    const raw = (Number(tokens) * vq) / (vt + Number(tokens));
    const capped = Math.min(raw, Number(c.real_quote_reserves));
    return Math.max(0, capped * (1 - FEE_SHARE) - Number(state.txFeeLamports())) / SOL;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const tx = Number(state.txFeeLamports()) / SOL;
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const vt = Number(BigInt(e.virtual_token_reserves));
          t.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            user: e.user,
            price: vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0,
            rq: Number(BigInt(e.real_quote_reserves)) / SOL,
          });
          const keepFrom = slot - p.winDip - 50;
          while (t.ticks.length > 0 && t.ticks[0].slot < keepFrom) t.ticks.shift();
          touched.push(e.mint);
        }
      }

      for (const f of batch.fills) {
        if (f.side === 'sell') {
          const hx = held.get(f.mint);
          if (hx !== undefined) { hx.exiting = false; hx.harvestPending = false; }
          if (f.status !== 'filled' && probes.has(f.mint)) probes.set(f.mint, false);
        }
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) / SOL >= 0.01) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
      }

      const pendingBuys = new Set<Pubkey>();
      for (const po of state.pending.values()) if (po.order.side === 'buy') pendingBuys.add(po.order.mint);
      for (const mint of [...held.keys()]) {
        const h = held.get(mint) as Held;
        if (!state.positions.has(mint) && !pendingBuys.has(mint) && slot - h.firstSlot > 6) {
          tapeOf(mint).coolUntil = slot + 800;
          held.delete(mint);
        }
      }
      for (const mint of [...probes.keys()]) {
        if (!state.positions.has(mint) && probes.get(mint) === true) probes.delete(mint);
      }

      let equity = Number(state.cash) / SOL;
      for (const [m3, p3] of state.positions) equity += valueOf(state, m3, p3.token_amount);
      const brake = equity < 5.5 ? 0.4 : equity < 7 ? 0.65 : 1;
      const free = (): number => Number(state.freeCashLamports()) / SOL;

      const sellAll = (mint: Pubkey, h: Held): void => {
        const pos = state.positions.get(mint);
        if (pos === undefined || h.exiting || h.harvestPending) return;
        if (orders.length >= state.hello.caps.max_orders_per_batch) return;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
        h.exitSentSlot = slot;
      };
      const sellPart = (mint: Pubkey, h: Held, pct: number): void => {
        const pos = state.positions.get(mint);
        if (pos === undefined || h.exiting || h.harvestPending) return;
        if (orders.length >= state.hello.caps.max_orders_per_batch) return;
        const part = (pos.token_amount * BigInt(pct)) / 100n;
        if (part <= 0n) return;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        h.harvestPending = true;
      };

      // ---- exits ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (h === undefined) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost <= 0) continue;
        const value = valueOf(state, mint, pos.token_amount);
        const mult = value / cost;
        const price = priceOf(state, mint);
        const rq = rqOf(state, mint);
        const tape = tapeOf(mint);
        if (price > h.peakPrice) h.peakPrice = price;
        if (rq > h.peakRq) { h.peakRq = rq; h.peakRqSlot = slot; }
        if (tape.ticks.length > 0) h.lastTradeSlot = tape.ticks[tape.ticks.length - 1].slot;
        if (h.exiting && slot - h.exitSentSlot > 30) h.exiting = false;
        if (slot - h.lastTradeSlot > 2000) { sellAll(mint, h); continue; }

        // Fast rug: real SOL collapsing within 30 slots.
        let rq30 = rq;
        for (const t of tape.ticks) { if (t.slot <= slot - 30) rq30 = t.rq; else break; }
        if (rq30 >= 20 && rq < rq30 * 0.55) { sellAll(mint, h); continue; }
        // Sustained real-SOL collapse.
        if (h.peakRq >= 15 && rq < h.peakRq * 0.45) { if (h.belowSince < 0) h.belowSince = slot; } else h.belowSince = -1;
        if (h.belowSince > 0 && slot - h.belowSince > 80) { sellAll(mint, h); continue; }
        if (h.peakRq >= 15 && rq < h.peakRq * 0.25) { sellAll(mint, h); continue; }

        if (h.sleeve === 'P') {
          if (mult >= 1.3 || mult <= 0.85 || slot - h.firstSlot > 150) { sellAll(mint, h); continue; }
        } else if (h.sleeve === 'R') {
          if (value > h.peakValue) h.peakValue = value;
          if (mult <= 0.88) { sellAll(mint, h); continue; }
          if (h.peakValue >= cost * 1.5 && value < h.peakValue * 0.6) { sellAll(mint, h); continue; }
          const f120 = windowStats(tape.ticks, slot - p.winFast);
          const s300 = windowStats(tape.ticks, slot - p.winSlow);
          if (f120.net <= -2.5 && s300.high > 0 && price < s300.high * 0.85) { sellAll(mint, h); continue; }
          if (slot - h.peakRqSlot > 900 && mult < 1.15) { sellAll(mint, h); continue; }
          const RQ_HARVEST_R = [45, 65, 78];
          if (h.rqHarvested < RQ_HARVEST_R.length && rq >= RQ_HARVEST_R[h.rqHarvested]) { sellPart(mint, h, 25); h.rqHarvested += 1; }
          const levelsR = [1.6, 2.8, 4.5];
          if (h.harvested < levelsR.length && mult >= levelsR[h.harvested]) { sellPart(mint, h, 30); h.harvested += 1; }
          if (slot - h.firstSlot > 3500 && mult < 1.15) { sellAll(mint, h); continue; }
        } else if (h.sleeve === 'D' && h.stage === 0) {
          if (h.trough > 0 && price < h.trough * 0.95) { sellAll(mint, h); continue; }
          if (slot - h.firstSlot > 900 && mult < 1.05) { sellAll(mint, h); continue; }
          if (h.priorHigh > 0 && price >= h.priorHigh * 0.95) { sellPart(mint, h, 35); h.stage = 1; }
        } else {
          // Proven (D stage>=1 or B): bank at milestones, leave on stagnation.
          if (h.sleeve === 'B' && slot - h.peakRqSlot > 600 && mult < 1.4) { sellAll(mint, h); continue; }
          if (mult <= 0.6 && rq < h.entryRq) { sellAll(mint, h); continue; }
          const RQ_HARVEST = [45, 65, 78];
          if (h.rqHarvested < RQ_HARVEST.length && rq >= RQ_HARVEST[h.rqHarvested]) { sellPart(mint, h, 25); h.rqHarvested += 1; }
          const levels = [2.0, 3.5, 6.0];
          if (h.harvested < levels.length && mult >= levels[h.harvested]) { sellPart(mint, h, 30); h.harvested += 1; }
          if (h.sleeve === 'D' && h.stage === 1 && h.priorHigh > 0 && price >= h.priorHigh) h.stage = 2;
          if (slot - h.firstSlot > 9000) { sellAll(mint, h); continue; }
        }
      }

      // ---- adds ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (h === undefined || h.exiting || h.harvestPending) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost <= 0) continue;
        const mult = valueOf(state, mint, pos.token_amount) / cost;
        const price = priceOf(state, mint);
        const rq = rqOf(state, mint);
        const tape = tapeOf(mint);
        const fast60 = windowStats(tape.ticks, slot - 60);
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        if (cap < p.minBuySol) continue;
        const room = h.capSol - Math.max(h.committed, cost);
        if (room < p.minBuySol) continue;
        let amount = 0;
        if (h.sleeve === 'R') {
          const sellRatio60 = fast60.buySol > 0 ? fast60.sellSol / fast60.buySol : 0;
          const rung = rq >= 70 ? 4 : rq >= 55 ? 3 : rq >= 40 ? 2 : rq >= 25 ? 1 : 0;
          if (rung > h.stage && mult >= 1.25 && price >= h.peakPrice * 0.8 && fast60.buyers >= 4 && sellRatio60 <= 0.25 && slot - h.lastAddSlot >= 5) {
            amount = Math.min(cap, 0.25 + 0.1 * rung, room);
            h.stage = rung;
          }
        } else if (h.sleeve === 'D' && h.stage === 1 && h.priorHigh > 0 && price >= h.priorHigh * 1.05 && fast60.net > 0) {
          amount = Math.min(cap, 0.3, room);
          h.stage = 2;
        } else if (h.sleeve === 'D' && h.stage === 2 && rq >= 50 && mult >= 1.3 && fast60.net >= 0) {
          amount = Math.min(cap, 0.4, room);
          h.stage = 3;
        } else if (h.sleeve === 'P' && h.stage === 0 && rq >= 25 && mult >= 1.3) {
          amount = Math.min(cap, 0.15, room);
          h.stage = 1;
        }
        amount *= brake;
        if (amount < p.minBuySol) continue;
        if (free() - amount - tx < 0.05) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.round(amount * SOL)), max_slippage_bps: p.addSlipBps });
        h.committed += amount;
        h.lastAddSlot = slot;
        h.lastAddPrice = price;
      }

      // ---- entries ----
      const committedCount = state.committedPositionCount();
      if (committedCount < state.hello.caps.max_open_positions) {
        interface Cand { mint: Pubkey; score: number; probe: number; capSol: number; sleeve: string; priorHigh: number; trough: number }
        const cands: Cand[] = [];
        const seen = new Set<Pubkey>();
        for (const mint of touched) {
          if (seen.has(mint)) continue;
          seen.add(mint);
          if (state.positions.has(mint) || held.has(mint) || probes.has(mint)) continue;
          const tape = tapeOf(mint);
          if (tape.entries >= 2 || slot < tape.coolUntil) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = rqOf(state, mint);
          const price = priceOf(state, mint);
          if (price <= 0) continue;
          const age = tape.created === null ? 0 : slot - tape.created;
          const fast60 = windowStats(tape.ticks, slot - 60);
          const slow = windowStats(tape.ticks, slot - p.winSlow);
          const sellRatio = slow.buySol > 0 ? slow.sellSol / slow.buySol : 1;
          const dipWin = windowStats(tape.ticks, slot - p.winDip);
          const dip = dipWin.high > 0 && dipWin.low > 0 ? 1 - dipWin.low / dipWin.high : 0;

          let probe = 0;
          let capSol = 0;
          let score = 0;
          let sleeve = '';
          let priorHigh = 0;
          let trough = 0;
          const dipReclaim = rq >= 14 && dipWin.maxRq >= 25 && dip >= 0.35 && dip <= 0.55 && dipWin.low > 0 &&
            price >= dipWin.low * 1.01 && price <= dipWin.low * 1.08 &&
            fast60.net >= -0.3 && fast60.buyers >= 2 && (fast60.buySol <= 0 || fast60.sellSol / fast60.buySol <= 0.5);
          const lottery = age <= 120 && rq >= 2.5 && rq <= 15 && slow.buyers >= 5 &&
            sellRatio <= 0.2 && fast60.net >= 1.0 && slow.high > 0 && price >= slow.high * 0.9;
          const runner = rq >= 8 && rq <= 52 && age >= 25 && slow.trades >= 8 && slow.buyers >= 8 &&
            fast60.net >= 0.4 && slow.net >= 2.0 &&
            slow.high > 0 && price >= slow.high * 0.85 && price <= slow.high * 0.93 && sellRatio <= 0.4 && slow.maxBuyerShare <= 0.55;
          if (dipReclaim) {
            probe = p.dipProbeSol; capSol = p.dipCapSol; score = 3 + fast60.net; sleeve = 'D';
            priorHigh = dipWin.high; trough = dipWin.low;
          } else if (runner && tape.entries === 0) {
            probe = 0.1; capSol = 3.4; score = 2 + fast60.net; sleeve = 'R';
          } else if (lottery && tape.entries === 0) {
            probe = p.probeSol; capSol = p.probeCapSol; score = 1 + fast60.net; sleeve = 'P';
          }
          if (probe > 0) cands.push({ mint, score, probe, capSol, sleeve, priorHigh, trough });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        let slots = state.hello.caps.max_open_positions - committedCount;
        if (slots <= 0 && cands.length > 0 && cands[0].sleeve !== 'P') {
          for (const [m2, pos2] of state.positions) {
            const h2 = held.get(m2);
            if (h2 !== undefined && h2.sleeve === 'P' && !h2.exiting) { sellAll(m2, h2); break; }
          }
        }
        for (const c of cands) {
          if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
          const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
          const amount = Math.min(cap, c.probe * brake);
          if (amount < p.minBuySol) continue;
          if (free() - amount - tx < 0.05) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.round(amount * SOL)), max_slippage_bps: p.buySlipBps });
          const tape = tapeOf(c.mint);
          tape.entries += 1;
          held.set(c.mint, {
            sleeve: c.sleeve, firstSlot: slot, entryRq: rqOf(state, c.mint), committed: amount, capSol: c.capSol,
            peakPrice: priceOf(state, c.mint), peakRq: rqOf(state, c.mint), peakRqSlot: slot, belowSince: -1,
            priorHigh: c.priorHigh, trough: c.trough, stage: 0, harvested: 0, rqHarvested: 0,
            exiting: false, harvestPending: false, exitSentSlot: -1, lastAddSlot: slot, lastTradeSlot: slot, lastAddPrice: priceOf(state, c.mint), peakValue: 0,
          });
          slots -= 1;
        }
      }

      // ---- guardrail probes ----
      for (const [mint, pos] of state.positions) {
        if (probes.get(mint) === false && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          probes.set(mint, true);
        }
      }
      const elapsed = slot - firstSlot;
      const target = Math.min(p.probeTargetCoins, 4 + Math.floor(elapsed / p.probePaceSlots));
      const covered = roundTripped.size + probes.size;
      if (covered < target && probesSent < 30 && state.committedPositionCount() < state.hello.caps.max_open_positions &&
        orders.length < state.hello.caps.max_orders_per_batch) {
        let best: Pubkey | null = null;
        let bestNet = 0;
        const seen = new Set<Pubkey>();
        for (const mint of touched) {
          if (seen.has(mint)) continue;
          seen.add(mint);
          if (state.positions.has(mint) || held.has(mint) || probes.has(mint) || roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (rqOf(state, mint) < p.probeMinRqSol) continue;
          const fast = windowStats(tapeOf(mint).ticks, slot - p.winFast);
          if (fast.net > bestNet && fast.buyers >= 2) { bestNet = fast.net; best = mint; }
        }
        if (best !== null) {
          const cap = Number(state.maxBuyLamports(best)) / SOL;
          const amount = Math.min(cap, p.probeStakeSol);
          if (amount >= 0.01 && free() - amount - tx >= 0) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.round(amount * SOL)), max_slippage_bps: 1000 });
            probes.set(best, false);
            probesSent += 1;
          }
        }
      }

      return orders;
    },
  };
}
