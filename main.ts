// pump-sprint-sharpshot: a two-tier "graduation magnet" bot for the pump.fun replay
// (agent-fun/replay/v2). The grader runs `node main.ts`; the shim in vendor/ owns the wire:
// it delivers one hello, then one batch per slot, and this bot answers each batch with orders.
//
// Strategy sketch (all slot-based and deterministic: no clock, no Math.random):
//  - Track every coin's trades in sliding slot windows (buy/sell SOL, distinct buyers, net flow),
//    its real SOL reserve, its age in slots and its reserve peak.
//  - CORE tier: a young coin (<= 75 slots old) whose real reserve already reached 25 SOL with
//    strong net-buy velocity, low sell share and at least 3 distinct buyers gets a first tranche;
//    while the reserve keeps printing fresh peaks the position pyramids in further tranches.
//  - BREADTH tier: smaller, stricter probes (0.06 SOL) on coins showing early strength; they are
//    cut quickly when progress stalls, which keeps turnover up across many coins.
//  - Exits, in priority order: rug guard, pre-graduation take, distribution, stop-loss, stall,
//    partial take-profits, trailing stop. Capital rules: at most the harness position cap,
//    always keep 0.5 SOL of free cash, stop opening buys in the last 12% of the 6h window.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const P = {
  slippageBps: 3000,
  minBuyLamports: 10_000_000n, // 0.01 SOL
  cashReserveLamports: LAMPORTS_PER_SOL / 2n, // keep 0.5 SOL free
  maxPositionsWanted: 12, // harness cap (hello.caps) wins when lower
  breadthMaxConcurrent: 3,
  // window end: the final window is 6h; stop new buys after 88% of it (by chain timestamps)
  buyCutoffSeconds: 19_008, // 5.28h
  buyCutoffSlotsFallback: 88_000,

  // Launch-bundle delay: a coin whose first 3 slots already bought this much SOL was
  // bundle-launched; its own wallets typically dump within ~35 slots, so entries wait
  // until the coin is older than bundleDelaySlots (a bundle launch that survives and
  // keeps climbing is a genuine runner and becomes eligible then).
  bundleLaunchSol: 12,
  bundleDelaySlots: 40,

  // core tier: the graduation runners. They live for hundreds of slots with heavy
  // two-way flow, so the age window is wide and the sell-share cap is loose; what
  // qualifies a coin is a high reserve held near its peak with fresh net buying.
  coreReserveSol: 25,
  coreReserveMaxSol: 80, // above this the graduation price is already paid; entering buys the top
  coreMinAgeSlots: 12,
  coreMaxAgeSlots: 800,
  coreUpgradeMaxAgeSlots: 800,
  coreVelocitySol: 1.0,
  coreVelocityStrongSol: 4,
  coreSellShareMax: 0.4,
  coreMinBuyers: 5,
  coreMinTrades: 20,
  coreMinReserveVsPeak: 0.85,
  coreFirstSol: 0.45,
  coreFirstStrongSol: 0.6,
  pyramidSol: 0.6,
  pyramidPeakWindowSlots: 40,
  pyramidSellShareMax: 0.45,
  pyramidMinReserveVsPeak: 0.88,
  pyramidMinReserveSol: 35, // only proven runners earn extra tranches
  pyramidMinVelocitySol: 1.5,
  maxTranches: 6,
  maxExposureSol: 1.6,
  buyCooldownSlots: 6,
  // after a full exit, a coin rests before it may be entered again; a rug/stop exit
  // bans it for the rest of the window. Re-entering the same coin repeatedly is how
  // fees and whipsaws bleed the portfolio.
  reentryCooldownSlots: 400,

  // breadth tier: early probes on coins building toward core shape
  breadthReserveSol: 10,
  breadthVelocitySol: 0.8,
  breadthSellShareMax: 0.3,
  breadthMinBuyers: 4,
  breadthMinTrades: 15,
  breadthMinAgeSlots: 12,
  breadthMaxAgeSlots: 400,
  breadthMinReserveVsPeak: 0.85,
  breadthSol: 0.05, // probes stay small: their job is discovery and turnover, core carries size
  breadthStallSlots: 60,

  // exits: wide enough to ride a runner's mid-run dips, decisive on rug signatures.
  // A runner at 30-70 SOL of reserve routinely sheds a fifth of its reserve in a few
  // slots and recovers; only a collapse-scale move counts as a rug here.
  rugSellShare10: 0.85,
  rugSellShareMinSol: 6, // the share only counts when a real sell wave backs it
  rugBigSell10Sol: 16, // a sell wave this large inside 10 slots is a dev dump signature
  rugReserveDrop: 0.4, // reserve falls > 40% from a peak made within rugPeakWindowSlots
  rugPeakWindowSlots: 25,
  preGradReserveSol: 83,
  distSellShare60: 0.7,
  distNetFlow60Sol: -4,
  distMaxReserveVsPeak: 0.85, // churn near the highs is not distribution; a breakdown is
  stopLossPnl: -0.32,
  stallSlots: 200,
  stallPnlMax: 0.3,
  stallNoProgressSlots: 120,
  tp1Pnl: 0.4,
  tp1SellFrac: 0.35,
  tp2Pnl: 1.1,
  tp2SellFrac: 0.35,
  trailArmPnl: 0.4,
  trailDropFrac: 0.3,
};

// ---------------------------------------------------------------- per-coin tracking

interface TradeTick {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
}

interface CoinTrack {
  trades: TradeTick[];
  firstSeenSlot: number;
  peakReserveSol: number;
  peakReserveSlot: number;
  lastTradeSlot: number;
  launchBuySol: number; // buy SOL inside the coin's first 3 slots (bundle-launch signature)
}

interface PosTrack {
  tier: 'core' | 'breadth';
  entrySlot: number;
  tranches: number;
  lastBuySlot: number;
  lastProgressSlot: number;
  peakValueSol: number;
  peakPnl: number;
  tp1Done: boolean;
  tp2Done: boolean;
}

interface Metrics {
  reserveSol: number;
  ageSlots: number;
  velocity30: number; // net buy SOL over the last 30 slots
  netFlow60: number;
  netFlow15: number;
  sellShare60: number;
  sellShare10: number;
  sell10Sol: number;
  buyers60: number;
  peakWithin30: boolean;
  reserveVsPeak: number; // current reserve as a fraction of its peak (1 = at the peak)
}

const coins = new Map<string, CoinTrack>();
const posTracks = new Map<string, PosTrack>();
const reentryBlockedUntil = new Map<string, number>();
const pendingTier = new Map<string, 'core' | 'breadth'>();
const orderMeta = new Map<string, { mint: string; kind: 'buy' | 'sell' }>();

let firstSlot = -1;
let firstTs = 0;
let nowTs = 0;
let orderCounter = 0;

function solOf(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/** True while a bundle-launched coin is still inside its likely dev-dump window. */
function bundleDelayed(mint: string, ageSlots: number): boolean {
  const c = coins.get(mint);
  return c !== undefined && c.launchBuySol >= P.bundleLaunchSol && ageSlots < P.bundleDelaySlots;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.round(sol * 1e9));
}

function coinTrack(mint: string, slot: number): CoinTrack {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { trades: [], firstSeenSlot: slot, peakReserveSol: 0, peakReserveSlot: slot, lastTradeSlot: slot, launchBuySol: 0 };
    coins.set(mint, c);
  }
  return c;
}

function metrics(mint: string, slot: number, reserveSol: number, createdSlot: number | null): Metrics {
  const c = coins.get(mint);
  let buy60 = 0;
  let sell60 = 0;
  let buy30 = 0;
  let sell30 = 0;
  let buy15 = 0;
  let sell15 = 0;
  let buy10 = 0;
  let sell10 = 0;
  const buyers = new Set<string>();
  if (c !== undefined) {
    for (const t of c.trades) {
      const age = slot - t.slot;
      if (age < 0 || age >= 60) continue;
      buy60 += t.buySol;
      sell60 += t.sellSol;
      if (t.buySol > 0) buyers.add(t.user);
      if (age < 30) {
        buy30 += t.buySol;
        sell30 += t.sellSol;
      }
      if (age < 15) {
        buy15 += t.buySol;
        sell15 += t.sellSol;
      }
      if (age < 10) {
        buy10 += t.buySol;
        sell10 += t.sellSol;
      }
    }
  }
  const total60 = buy60 + sell60;
  const total10 = buy10 + sell10;
  const born = createdSlot ?? c?.firstSeenSlot ?? slot;
  return {
    reserveSol,
    ageSlots: slot - born,
    velocity30: buy30 - sell30,
    netFlow60: buy60 - sell60,
    netFlow15: buy15 - sell15,
    sellShare60: total60 > 0 ? sell60 / total60 : 0,
    sellShare10: total10 > 0 ? sell10 / total10 : 0,
    sell10Sol: sell10,
    buyers60: buyers.size,
    peakWithin30: c !== undefined && slot - c.peakReserveSlot <= P.pyramidPeakWindowSlots,
    reserveVsPeak: c !== undefined && c.peakReserveSol > 0 ? reserveSol / c.peakReserveSol : 1,
  };
}

// ---------------------------------------------------------------- the bot

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // --- ingest this batch: timestamps, trade ticks, reserve peaks
    const tradedMints = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (firstTs === 0) firstTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
      if (e.event === 'TradeEvent') {
        const c = coinTrack(e.mint, slot);
        const amountSol = Number(BigInt(e.quote_amount)) / 1e9;
        c.trades.push({
          slot: e.slot,
          buySol: e.is_buy ? amountSol : 0,
          sellSol: e.is_buy ? 0 : amountSol,
          user: e.user,
        });
        c.lastTradeSlot = e.slot;
        const bornSlot = state.curves.get(e.mint)?.created_slot ?? c.firstSeenSlot;
        if (e.is_buy && e.slot - bornSlot <= 2) c.launchBuySol += amountSol;
        tradedMints.add(e.mint);
      }
    }
    for (const mint of tradedMints) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined) continue;
      const reserveSol = solOf(curve.real_quote_reserves);
      if (reserveSol > c.peakReserveSol) {
        c.peakReserveSol = reserveSol;
        c.peakReserveSlot = slot;
      }
      // prune ticks outside every window we read (60 slots, with slack)
      while (c.trades.length > 0 && slot - c.trades[0].slot >= 90) c.trades.shift();
    }

    // --- reconcile order outcomes (a refused buy does not spend a tranche)
    for (const f of batch.fills) {
      const meta = orderMeta.get(f.client_id);
      if (meta === undefined) continue;
      orderMeta.delete(f.client_id);
      if (meta.kind === 'buy' && f.status !== 'filled') {
        const pt = posTracks.get(meta.mint);
        if (pt !== undefined && pt.tranches > 0) pt.tranches -= 1;
        if (!state.positions.has(meta.mint)) pendingTier.delete(meta.mint);
      }
    }

    // --- sync position trackers with the account
    for (const [mint, holding] of state.positions) {
      if (!posTracks.has(mint)) {
        posTracks.set(mint, {
          tier: pendingTier.get(mint) ?? 'core',
          entrySlot: slot,
          tranches: 1,
          lastBuySlot: slot,
          lastProgressSlot: slot,
          peakValueSol: 0,
          peakPnl: -1,
          tp1Done: false,
          tp2Done: false,
        });
      }
      void holding;
    }
    for (const mint of [...posTracks.keys()]) {
      if (!state.positions.has(mint)) {
        posTracks.delete(mint);
        pendingTier.delete(mint);
      }
    }

    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    const elapsedSec = firstTs > 0 ? nowTs - firstTs : 0;
    const buysOpen =
      firstTs > 0 ? elapsedSec < P.buyCutoffSeconds : slot - firstSlot < P.buyCutoffSlotsFallback;

    let freeCash = state.freeCashLamports();
    const maxPositions = Math.min(P.maxPositionsWanted, state.hello.caps.max_open_positions);
    let committed = state.committedPositionCount();

    const pushOrder = (o: OrderInput): boolean => {
      if (orders.length >= maxOrders) return false;
      orderCounter += 1;
      const id = `s${orderCounter}`;
      orders.push({ ...o, client_id: id });
      orderMeta.set(id, { mint: o.mint, kind: o.side });
      return true;
    };

    const tryBuy = (mint: string, wantSol: number, tier: 'core' | 'breadth'): boolean => {
      if (pendingBuyMints.has(mint)) return false;
      const cap = state.maxBuyLamports(mint);
      if (cap < P.minBuyLamports) return false;
      let amount = lamportsOf(wantSol);
      if (amount > cap) amount = cap;
      if (amount < P.minBuyLamports) return false;
      if (freeCash - amount - txFee < P.cashReserveLamports) return false;
      if (!pushOrder({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.slippageBps })) return false;
      freeCash -= amount + txFee;
      pendingBuyMints.add(mint);
      if (!state.positions.has(mint)) {
        committed += 1;
        pendingTier.set(mint, tier);
      }
      const pt = posTracks.get(mint);
      if (pt !== undefined) {
        pt.tranches += 1;
        pt.lastBuySlot = slot;
      }
      return true;
    };

    // --- exits first: they free capital and position slots for later batches
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const holding = state.positions.get(mint);
      const pt = posTracks.get(mint);
      if (curve === undefined || holding === undefined || pt === undefined || curve.complete) continue;

      const reserveSol = solOf(curve.real_quote_reserves);
      const m = metrics(mint, slot, reserveSol, curve.created_slot);
      const c = coins.get(mint);

      // mark-to-market from the virtual reserves (what a sell would roughly realise)
      let valueSol = 0;
      let pnl = 0;
      let priced = false;
      if (curve.virtual_token_reserves > 0n && holding.cost_lamports > 0n) {
        const valueLamports = (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
        valueSol = solOf(valueLamports);
        pnl = valueSol / solOf(holding.cost_lamports) - 1;
        priced = true;
        if (valueSol > pt.peakValueSol) pt.peakValueSol = valueSol;
        if (pnl > pt.peakPnl) pt.peakPnl = pnl;
      }
      if (c !== undefined && c.peakReserveSlot > pt.lastProgressSlot) pt.lastProgressSlot = c.peakReserveSlot;

      const heldSlots = slot - pt.entrySlot;
      let sellAll = false;
      let hardExit = false; // rug/distribution/stop exits ban re-entry for the window

      // (1) rug guard
      if (m.sellShare10 >= P.rugSellShare10 && m.sell10Sol >= P.rugSellShareMinSol && m.netFlow15 <= -2) { sellAll = true; hardExit = true; }
      if (m.sell10Sol >= P.rugBigSell10Sol) { sellAll = true; hardExit = true; }
      if (
        c !== undefined &&
        c.peakReserveSol > 0 &&
        slot - c.peakReserveSlot <= P.rugPeakWindowSlots &&
        reserveSol < c.peakReserveSol * (1 - P.rugReserveDrop)
      ) {
        sellAll = true;
        hardExit = true;
      }
      // (2) pre-graduation: take the money before migration reprices everything
      if (reserveSol >= P.preGradReserveSol) sellAll = true;
      // (3) distribution: sellers dominate and net flow is bleeding out
      if (m.sellShare60 >= P.distSellShare60 && m.netFlow60 <= P.distNetFlow60Sol && m.reserveVsPeak < P.distMaxReserveVsPeak) { sellAll = true; hardExit = true; }
      // (4) stop-loss
      if (priced && pnl <= P.stopLossPnl) { sellAll = true; hardExit = true; }
      // (5) stall: held long enough without a real gain and the reserve has stopped
      // printing fresh peaks, so the run is over rather than merely slow (breadth stalls faster)
      if (priced && heldSlots >= P.stallSlots && pnl < P.stallPnlMax && slot - pt.lastProgressSlot >= P.stallNoProgressSlots) sellAll = true;
      if (pt.tier === 'breadth' && slot - pt.lastProgressSlot >= P.breadthStallSlots && (!priced || pnl < P.stallPnlMax)) sellAll = true;
      // (7) trailing stop once a large gain was on the table
      if (
        priced &&
        pt.peakPnl >= P.trailArmPnl &&
        pt.peakValueSol > 0 &&
        valueSol <= pt.peakValueSol * (1 - P.trailDropFrac)
      ) {
        sellAll = true;
      }

      if (sellAll) {
        console.error(
          `exit slot=${slot} mint=${mint.slice(0, 8)} tier=${pt.tier} pnl=${pnl.toFixed(3)} held=${heldSlots} noProg=${slot - pt.lastProgressSlot} res=${reserveSol.toFixed(1)} peakRes=${(c?.peakReserveSol ?? 0).toFixed(1)} ss10=${m.sellShare10.toFixed(2)} sell10=${m.sell10Sol.toFixed(1)} ss60=${m.sellShare60.toFixed(2)} net60=${m.netFlow60.toFixed(1)} peakPnl=${pt.peakPnl.toFixed(2)}`,
        );
        if (pushOrder({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: P.slippageBps })) {
          pendingSellMints.add(mint);
          reentryBlockedUntil.set(mint, hardExit ? slot + 100_000 : slot + P.reentryCooldownSlots);
        }
        continue;
      }

      // (6) partial take-profits, each once
      if (priced && !pt.tp1Done && pnl >= P.tp1Pnl) {
        const amt = (holding.token_amount * BigInt(Math.round(P.tp1SellFrac * 100))) / 100n;
        if (amt > 0n && pushOrder({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.slippageBps })) {
          pt.tp1Done = true;
          pendingSellMints.add(mint);
        }
        continue;
      }
      if (priced && !pt.tp2Done && pnl >= P.tp2Pnl) {
        const amt = (holding.token_amount * BigInt(Math.round(P.tp2SellFrac * 100))) / 100n;
        if (amt > 0n && pushOrder({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.slippageBps })) {
          pt.tp2Done = true;
          pendingSellMints.add(mint);
        }
        continue;
      }
    }

    if (!buysOpen) return orders;

    // --- pyramids: add to core winners while the reserve prints fresh peaks.
    // A breadth probe that grows into core shape upgrades to the core tier here, so an early
    // probe never blocks the larger core sizing on a coin that keeps running.
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      const pt = posTracks.get(mint);
      const curve = state.curves.get(mint);
      const holding = state.positions.get(mint);
      if (pt === undefined || curve === undefined || holding === undefined || curve.complete) continue;
      if (pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;
      if (pt.tranches >= P.maxTranches) continue;
      if (slot - pt.lastBuySlot < P.buyCooldownSlots) continue;
      const spentSol = solOf(holding.cost_lamports);
      if (spentSol >= P.maxExposureSol) continue;
      const reserveSol = solOf(curve.real_quote_reserves);
      const m = metrics(mint, slot, reserveSol, curve.created_slot);
      const c = coins.get(mint);

      if (pt.tier === 'breadth') {
        const upgradeable =
          reserveSol >= P.coreReserveSol &&
          reserveSol < P.coreReserveMaxSol &&
          m.ageSlots >= P.coreMinAgeSlots &&
          m.ageSlots <= P.coreUpgradeMaxAgeSlots &&
          m.velocity30 >= P.coreVelocitySol &&
          m.netFlow15 > 0 &&
          m.reserveVsPeak >= P.coreMinReserveVsPeak &&
          m.sellShare60 <= P.coreSellShareMax &&
          m.buyers60 >= P.coreMinBuyers &&
          !bundleDelayed(mint, m.ageSlots);
        if (!upgradeable) continue;
        pt.tier = 'core';
        const firstTranche = m.velocity30 >= P.coreVelocityStrongSol ? P.coreFirstStrongSol : P.coreFirstSol;
        const topUp = Math.min(P.pyramidSol, Math.max(firstTranche - spentSol, P.pyramidSol / 2), P.maxExposureSol - spentSol);
        tryBuy(mint, topUp, 'core');
        continue;
      }

      if (pt.tp1Done) continue; // a position already banking profits does not buy back in
      if (!m.peakWithin30) continue;
      if (reserveSol < P.pyramidMinReserveSol) continue;
      if (m.velocity30 < P.pyramidMinVelocitySol) continue;
      if (c !== undefined && c.peakReserveSol > 0 && reserveSol < c.peakReserveSol * P.pyramidMinReserveVsPeak) continue;
      if (m.sellShare60 > P.pyramidSellShareMax) continue;
      // only add to a position that is holding its value: pyramiding a loser is averaging down
      if (curve.virtual_token_reserves > 0n && holding.cost_lamports > 0n) {
        const valueSol = solOf((holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves);
        if (valueSol / solOf(holding.cost_lamports) - 1 < -0.05) continue;
      }
      const want = Math.min(P.pyramidSol, P.maxExposureSol - spentSol);
      tryBuy(mint, want, 'core');
    }

    // --- fresh entries from coins that traded this batch, strongest velocity first
    interface Candidate {
      mint: string;
      m: Metrics;
    }
    const candidates: Candidate[] = [];
    for (const mint of tradedMints) {
      if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      if (slot < (reentryBlockedUntil.get(mint) ?? 0)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserveSol = solOf(curve.real_quote_reserves);
      if (reserveSol < P.breadthReserveSol) continue;
      candidates.push({ mint, m: metrics(mint, slot, reserveSol, curve.created_slot) });
    }
    candidates.sort((a, b) => b.m.velocity30 - a.m.velocity30 || (a.mint < b.mint ? -1 : 1));

    // core entries
    for (const { mint, m } of candidates) {
      if (orders.length >= maxOrders || committed >= maxPositions) break;
      if (m.reserveSol < P.coreReserveSol) continue;
      if (m.reserveSol >= P.coreReserveMaxSol) continue;
      if (m.ageSlots < P.coreMinAgeSlots) continue;
      if (m.ageSlots > P.coreMaxAgeSlots) continue;
      if (m.velocity30 < P.coreVelocitySol) continue;
      if (m.netFlow15 <= 0) continue;
      if (m.reserveVsPeak < P.coreMinReserveVsPeak) continue;
      if (m.sellShare60 > P.coreSellShareMax) continue;
      if (m.buyers60 < P.coreMinBuyers) continue;
      if ((state.curves.get(mint)?.trades ?? 0) < P.coreMinTrades) continue;
      if (bundleDelayed(mint, m.ageSlots)) continue;
      const want = m.velocity30 >= P.coreVelocityStrongSol ? P.coreFirstStrongSol : P.coreFirstSol;
      tryBuy(mint, want, 'core');
    }

    // breadth probes fill whatever position room is left
    let breadthOpen = 0;
    for (const pt of posTracks.values()) if (pt.tier === 'breadth') breadthOpen += 1;
    for (const t of pendingTier.values()) if (t === 'breadth') breadthOpen += 1;

    for (const { mint, m } of candidates) {
      if (orders.length >= maxOrders || committed >= maxPositions) break;
      if (breadthOpen >= P.breadthMaxConcurrent) break;
      if (pendingBuyMints.has(mint) || state.positions.has(mint)) continue;
      if (m.reserveSol < P.breadthReserveSol) continue;
      if (m.velocity30 < P.breadthVelocitySol) continue;
      if (m.netFlow15 <= 0) continue;
      if (m.reserveVsPeak < P.breadthMinReserveVsPeak) continue;
      if (m.sellShare60 > P.breadthSellShareMax) continue;
      if (m.buyers60 < P.breadthMinBuyers) continue;
      if ((state.curves.get(mint)?.trades ?? 0) < P.breadthMinTrades) continue;
      if (bundleDelayed(mint, m.ageSlots)) continue;
      if (m.ageSlots < P.breadthMinAgeSlots) continue;
      if (m.ageSlots > P.breadthMaxAgeSlots) continue;
      if (tryBuy(mint, P.breadthSol, 'breadth')) breadthOpen += 1;
    }

    // forget coins that can no longer qualify and are not held, to bound memory
    if (slot % 200 === 0) {
      for (const [mint, c] of coins) {
        if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        if (slot - c.firstSeenSlot > 1500 && slot - c.lastTradeSlot > 600) coins.delete(mint);
      }
    }

    return orders;
  },
});
