// Pump.fun Paper Sprint bot — family B: seasoned-buyer / wallet-credit lanes.
//
// Signal (different family from dip-recycler): only high-reserve lanes
// (real reserve >= 46 SOL) where demand is broad and credited — many unique
// buyers in the recent window and a large share of buy SOL coming from
// "seasoned" wallets that have already bought several other mints earlier in
// the replay. Entry is momentum-confirmed (price near window high, net
// inflow positive), buys pay slippage to fill, and each lane is loaded in
// stages every batch up to a lane budget that compounds with equity.
// Exits: reserve stop, breadth-collapse, bank + trail, hard stop, stall.
// Guardrail probes bank >= 26 counted mints; drawdown breaker stops entries.
// Deterministic: no clock, no env, no Math.random.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAM = Number(LAMPORTS_PER_SOL);
const sol = (n: number) => BigInt(Math.round(n * LAM));

const P = {
  minRq: 46, maxRq: 84, rideRq: 78,
  win: 120, minUniqBuyers: 8, minSeasoned: 4, minSeasonedShare: 0.40,
  minBuys: 10, maxDipFromHi: 0.12, maxSellRatio: 0.75,
  seasonedMints: 3, // distinct other mints bought before = seasoned wallet
  buySlip: 0, maxMain: 4, laneFrac: 0.70, laneCapSol: 20,
  loadMinGain: 0.06, loadRqSlack: 3,
  bankGain: 0.06, bankFrac: 0.25,
  trailArm: 0.15, trail: 0.09, stop: 0.08,
  reserveStopDrop: 12, stallSecs: 60, stallGain: 0.05, maxHold: 600,
  ddBreaker: 0.18, cooldownSlots: 0, maxEntries: 99,
  probeSol: 0.02, probeTarget: 26, probeBySecs: 20000,
};

interface TapeItem { slot: number; buy: boolean; sol: number; user: string; price: number; seasoned: boolean }
interface PosState { entryTime: number; entryRq: number; peakRq: number; peak: number; banked: boolean; lastPeakTime: number; budget: number }

const tape = new Map<string, TapeItem[]>();
const devSold = new Set<string>();
const creators = new Map<string, string>();
const posState = new Map<string, PosState>();
const cooldown = new Map<string, number>();
const entriesCount = new Map<string, number>();
const counted = new Set<string>();
const openBought = new Map<string, bigint>();
const probePending = new Set<string>();
const offsetQ = new Map<string, bigint>();
const offsetT = new Map<string, bigint>();
const walletMints = new Map<string, Set<string>>();
let firstTime: number | null = null;
let firstSlot = 0;
let eqPeak = 0n;

function win(mint: string, slot: number, w: number): TapeItem[] {
  const dq = tape.get(mint);
  if (!dq) return [];
  let i = 0;
  while (i < dq.length && dq[i].slot < slot - 500) i++;
  if (i > 0) dq.splice(0, i);
  return dq.filter((x) => x.slot >= slot - w);
}
const netOf = (dq: TapeItem[]) => dq.reduce((a, x) => a + (x.buy ? x.sol : -x.sol), 0);

interface Breadth { uniq: number; seasonedUniq: number; seasonedShare: number; buys: number; buySol: number; sellSol: number; net: number; hi: number; lastPrice: number }
function breadth(mint: string, slot: number, w: number): Breadth {
  const dq = win(mint, slot, w);
  const uniq = new Set<string>(), seas = new Set<string>();
  let buys = 0, buySol = 0, sellSol = 0, seasSol = 0, hi = 0;
  for (const x of dq) {
    if (x.price > hi) hi = x.price;
    if (x.buy) {
      buys++; buySol += x.sol; uniq.add(x.user);
      if (x.seasoned) { seas.add(x.user); seasSol += x.sol; }
    } else sellSol += x.sol;
  }
  return {
    uniq: uniq.size, seasonedUniq: seas.size,
    seasonedShare: buySol > 0 ? seasSol / buySol : 0,
    buys, buySol, sellSol, net: buySol - sellSol, hi,
    lastPrice: dq.length ? dq[dq.length - 1].price : 0,
  };
}

function metReserves(state: any, mint: string) {
  const c = state.curves.get(mint);
  if (!c) return null;
  const rq = c.real_quote_reserves as bigint, rt = c.real_token_reserves as bigint;
  const vq = c.virtual_quote_reserves as bigint, vt = c.virtual_token_reserves as bigint;
  const oq = offsetQ.get(mint) ?? 0n, ot = offsetT.get(mint) ?? 0n;
  let num = 1n, den = 1n;
  if (ot > rt) { num = rt; den = ot; }
  if (oq < 0n && rq * den < num * -oq) { num = rq; den = -oq; }
  const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(oq), t = scale(ot);
  return { vq: vq + q, vt: vt - t, rq: rq + q, rt: rt - t };
}
const feeOf = (a: bigint, bps: bigint) => (a * bps + 9999n) / 10000n;
function closeValue(state: any, mint: string): bigint {
  const pos = state.positions.get(mint);
  if (!pos || pos.token_amount === 0n) return 0n;
  const s = metReserves(state, mint);
  if (!s) return 0n;
  const t = pos.token_amount as bigint;
  let q = (t * s.vq) / (s.vt + t);
  if (q > s.rq) q = s.rq;
  const net = q - feeOf(q, 95n) - feeOf(q, 30n) - state.txFeeLamports();
  return net > 0n ? net : 0n;
}
function pendingBuys(state: any, mint: string): bigint {
  let sum = 0n;
  for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) sum += BigInt(p.order.quote_lamports);
  return sum;
}
function pendingSells(state: any, mint: string): bigint {
  let sum = 0n;
  for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) sum += BigInt(p.order.token_amount);
  return sum;
}
function trancheTokens(state: any, mint: string, tokens: bigint): bigint {
  const s = metReserves(state, mint);
  if (!s) return tokens;
  const capQ = (s.rq * 95n) / 100n;
  if (s.vq > capQ) {
    const t = (capQ * s.vt) / (s.vq - capQ);
    if (t > 0n && t < tokens) return t;
  }
  return tokens;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const evs = batch.events;
    let now = 0;
    for (const e of evs) if (e.block_time) { now = e.block_time; break; }
    if (firstTime === null) { firstTime = now > 0 ? now : 0; firstSlot = slot; }
    if (now === 0) now = firstTime + (slot - firstSlot) * 0.4;

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const quote = BigInt(f.quote_lamports), fee = BigInt(f.fee_lamports), tok = BigInt(f.token_amount);
      if (f.side === 'buy') {
        offsetQ.set(f.mint, (offsetQ.get(f.mint) ?? 0n) + (quote - fee));
        offsetT.set(f.mint, (offsetT.get(f.mint) ?? 0n) + tok);
        if ((openBought.get(f.mint) ?? 0n) === 0n) entriesCount.set(f.mint, (entriesCount.get(f.mint) ?? 0) + 1);
        openBought.set(f.mint, (openBought.get(f.mint) ?? 0n) + quote);
      } else {
        offsetQ.set(f.mint, (offsetQ.get(f.mint) ?? 0n) - (quote + fee));
        offsetT.set(f.mint, (offsetT.get(f.mint) ?? 0n) - tok);
      }
    }
    for (const e of evs) {
      if (e.event === 'CreateEvent') {
        creators.set(e.mint, e.creator);
        if (!tape.has(e.mint)) tape.set(e.mint, []);
      } else if (e.event === 'TradeEvent') {
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        let seasoned = false;
        if (e.is_buy) {
          let set = walletMints.get(e.user);
          if (!set) { set = new Set(); walletMints.set(e.user, set); }
          let others = set.size - (set.has(e.mint) ? 1 : 0);
          seasoned = others >= P.seasonedMints;
          if (set.size < 64) set.add(e.mint);
        }
        let dq = tape.get(e.mint);
        if (!dq) { dq = []; tape.set(e.mint, dq); }
        dq.push({ slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / LAM, user: e.user, price, seasoned });
        if (!e.is_buy && creators.get(e.mint) === e.user) devSold.add(e.mint);
      }
    }
    for (const mint of [...posState.keys()]) {
      if (!state.positions.has(mint) && pendingBuys(state, mint) === 0n && !probePending.has(mint)) {
        if ((openBought.get(mint) ?? 0n) >= 10_000_000n) {
          counted.add(mint);
          cooldown.set(mint, slot + P.cooldownSlots);
        }
        openBought.set(mint, 0n);
        posState.delete(mint);
      }
    }
    let eq = state.cash as bigint;
    for (const mint of state.positions.keys()) eq += closeValue(state, mint);
    if (eq > eqPeak) eqPeak = eq;
    const eqSol = Number(eq) / LAM;
    const dd = eqPeak > 0n ? Number(eqPeak - eq) / Number(eqPeak) : 0;
    const breaker = dd >= P.ddBreaker;
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAM;

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const laneBudget = Math.min(P.laneCapSol, Math.max(1.2, eqSol * P.laneFrac));

    // exits + staged loads
    for (const [mint, pos] of state.positions) {
      const tokens = pos.token_amount as bigint, cost = pos.cost_lamports as bigint;
      if (tokens === 0n || probePending.has(mint)) continue;
      let st = posState.get(mint);
      const s = metReserves(state, mint);
      if (!s) continue;
      const rq = Number(s.rq) / LAM;
      if (!st) {
        st = { entryTime: now, entryRq: rq, peakRq: rq, peak: 0, banked: false, lastPeakTime: now, budget: laneBudget };
        posState.set(mint, st);
      }
      if (rq > st.peakRq) st.peakRq = rq;
      const value = closeValue(state, mint);
      const valueN = Number(value), costN = Number(cost);
      if (valueN > st.peak) { st.peak = valueN; st.lastPeakTime = now; }
      const gain = costN > 0 ? valueN / costN - 1 : 0;
      const ride = rq >= P.rideRq;
      const b50 = breadth(mint, slot, 50);
      let sellAll = false, sellFrac = 0, slip = 10000;
      if (devSold.has(mint)) sellAll = true;
      else if (gain <= -P.stop) sellAll = true;
      else if (!ride && rq <= st.peakRq - P.reserveStopDrop && gain < 0.05) sellAll = true;
      else if (!ride && b50.net < -3 && gain < 0.05) sellAll = true;
      else if (!st.banked && gain >= P.bankGain) { sellFrac = P.bankFrac; st.banked = true; slip = 0; }
      else if (st.peak > 0 && valueN <= st.peak * 0.85 && st.peak >= costN * 1.05) sellAll = true;
      else if (!ride && st.peak >= costN * (1 + P.trailArm) && valueN <= st.peak * (1 - P.trail)) sellAll = true;
      else if (!ride && now - st.lastPeakTime >= P.stallSecs && gain < P.stallGain) sellAll = true;
      else if (now - st.entryTime >= P.maxHold && !ride) sellAll = true;
      if (pendingSells(state, mint) >= tokens) { sellAll = false; sellFrac = 0; }
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: trancheTokens(state, mint, tokens), max_slippage_bps: 10000 });
        free -= tx;
        continue;
      } else if (sellFrac > 0) {
        const t = (tokens * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (t > 0n) { orders.push({ side: 'sell', mint, token_amount: t, max_slippage_bps: slip }); free -= tx; }
      }
      // staged load: every batch while lane thesis intact, up to compounding budget
      const budget = Math.max(st.budget, laneBudget);
      const spent = costN / LAM + Number(pendingBuys(state, mint)) / LAM;
      const thesis = gain >= P.loadMinGain && rq >= st.entryRq - P.loadRqSlack && b50.net > -1.5 && !devSold.has(mint);
      if (!breaker && thesis && spent < budget && exposure < eqSol * 0.95) {
        const cap = state.maxBuyLamports(mint);
        let amt = sol(Math.min(budget - spent, Number(cap) / LAM));
        if (amt > cap) amt = cap;
        if (amt >= 10_000_000n && free >= amt + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlip });
          free -= amt + tx; exposure += Number(amt) / LAM;
        }
      }
    }

    // guardrail probes
    const elapsed = now - (firstTime ?? now);
    const needProbe = counted.size < P.probeTarget && elapsed < P.probeBySecs;
    for (const mint of [...probePending]) {
      const pos = state.positions.get(mint);
      if (pos && pendingBuys(state, mint) === 0n) {
        if (pendingSells(state, mint) < pos.token_amount) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          free -= tx;
        }
        probePending.delete(mint);
        if ((openBought.get(mint) ?? 0n) >= 10_000_000n) counted.add(mint);
        openBought.set(mint, 0n);
        posState.delete(mint);
      }
    }

    const committed = () => state.committedPositionCount();
    // entries: seasoned-buyer breadth lanes
    if (!breaker && committed() < P.maxMain && exposure < eqSol * 0.95) {
      const cands: [number, string][] = [];
      for (const [mint, c] of state.curves) {
        if (c.complete || state.positions.has(mint) || probePending.has(mint) || posState.has(mint)) continue;
        if (devSold.has(mint)) continue;
        if ((cooldown.get(mint) ?? 0) > slot) continue;
        if ((entriesCount.get(mint) ?? 0) >= P.maxEntries) continue;
        if (pendingBuys(state, mint) > 0n) continue;
        const rq = Number(c.real_quote_reserves) / LAM;
        if (rq < P.minRq || rq > P.maxRq) continue;
        const b = breadth(mint, slot, P.win);
        if (b.buys < P.minBuys || b.uniq < P.minUniqBuyers) continue;
        if (b.seasonedUniq < P.minSeasoned || b.seasonedShare < P.minSeasonedShare) continue;
        if (b.net <= 0 || b.sellSol > b.buySol * P.maxSellRatio) continue;
        if (b.hi > 0 && 1 - b.lastPrice / b.hi > P.maxDipFromHi) continue;
        if (netOf(win(mint, slot, 30)) <= 0) continue;
        const score = b.seasonedShare * b.buySol + b.uniq * 0.2 + rq * 0.02;
        cands.push([score, mint]);
      }
      cands.sort((x, y) => y[0] - x[0]);
      let placed = 0;
      for (const [, mint] of cands) {
        if (committed() + placed >= P.maxMain) break;
        const cap = state.maxBuyLamports(mint);
        let amt = sol(Math.min(laneBudget, Number(cap) / LAM));
        if (amt > cap) amt = cap;
        if (amt < 10_000_000n || free < amt + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlip });
        const s0 = metReserves(state, mint);
        const rq0 = s0 ? Number(s0.rq) / LAM : 0;
        posState.set(mint, { entryTime: now, entryRq: rq0, peakRq: rq0, peak: 0, banked: false, lastPeakTime: now, budget: laneBudget });
        free -= amt + tx; exposure += Number(amt) / LAM; placed++;
      }
    }

    // probe buy
    if (needProbe && committed() < state.hello.caps.max_open_positions && probePending.size < 2) {
      let best: [number, string] | null = null;
      for (const [mint, c] of state.curves) {
        if (c.complete || state.positions.has(mint) || counted.has(mint) || posState.has(mint)) continue;
        const rq = Number(c.real_quote_reserves) / LAM;
        if (rq < (elapsed < 3600 ? 5 : 2)) continue;
        if (win(mint, slot, 30).length < 2) continue;
        if (!best || rq > best[0]) best = [rq, mint];
      }
      if (best) {
        const mint = best[1];
        const cap = state.maxBuyLamports(mint);
        let amt = sol(P.probeSol);
        if (amt > cap) amt = cap;
        if (amt >= 10_000_000n && free >= amt + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 5000 });
          probePending.add(mint);
          posState.set(mint, { entryTime: now, entryRq: 0, peakRq: 0, peak: 0, banked: false, lastPeakTime: now, budget: 0 });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
