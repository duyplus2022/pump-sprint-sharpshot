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
  breadthMaxConcurrent: 2, // probes must never starve core runners of position slots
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
  coreReserveMaxSol: 38, // entering above this buys a top that already ran; pyramids carry the rest
  coreUpgradeReserveMaxSol: 65, // a held breadth probe may still upgrade higher up
  coreMinAgeSlots: 10,
  coreMaxAgeSlots: 1500, // real runners reach 25 SOL anywhere from ~150 to ~800 slots old
  coreUpgradeMaxAgeSlots: 1500,
  coreVelocitySol: 2.0,
  coreVelocityStrongSol: 4,
  coreSellShareMax: 0.3,
  coreMinBuyers: 5,
  coreMinTrades: 12,
  coreMinReserveVsPeak: 0.85,
  coreFirstSol: 0.3,
  coreFirstStrongSol: 0.3,
  pyramidSol: 0.6,
  pyramidPeakWindowSlots: 45,
  pyramidSellShareMax: 0.45,
  pyramidMinReserveVsPeak: 0.93,
  pyramidMinReserveSol: 25,
  pyramidMinVelocitySol: 0.5,
  pyramidMinPnl: 0.35, // never average down: extra tranches only on a position already in profit
  pyramidReserveExpansion: 1.35, // pyramids only once the reserve has expanded well past entry
  bundleEntryVelocitySol: 5, // bundle-launched coins must prove exceptional demand to enter core
  bundleEntryMinBuyers: 10,
  bundleEntryMaxAgeSlots: 400, // a bundle coin still grinding after 400 slots is a trap, not a runner
  bundleEntryMaxReserveSol: 35,
  maxTranches: 5,
  maxExposureSol: 3.3, // 0.3 first tranche + up to five 0.6 pyramids
  buyCooldownSlots: 15,
  bundleMaxExposureSol: 0.9, // bundle-launched coins rug harder; cap their size until proven
  bundlePyramidMinReserveSol: 35,
  buyRetryCooldownSlots: 15, // a slippage-rejected buy means the price ran away; do not chase it
  // after a full exit, a coin rests before it may be entered again; a rug/stop exit
  // bans it for the rest of the window. Re-entering the same coin repeatedly is how
  // fees and whipsaws bleed the portfolio.
  reentryCooldownSlots: 800,
  breadthReentryCooldownSlots: 150, // a stalled probe must not block the core entry it discovered
  upgradeReserveSol: 22, // a held, winning probe upgrades to core sizing just before the core mark
  upgradeMinPnl: 0.3,

  // breadth tier: early probes on coins building toward core shape
  breadthReserveSol: 8,
  breadthVelocitySol: 1.0,
  breadthSellShareMax: 0.15,
  breadthMinBuyers: 3,
  breadthMinTrades: 10,
  breadthMinAgeSlots: 10,
  breadthMaxAgeSlots: 400,
  breadthMinReserveVsPeak: 0.85,
  breadthSol: 0.06, // probes stay small: their job is discovery and turnover, core carries size
  breadthStallSlots: 45,

  // exits: wide enough to ride a runner's mid-run dips, decisive on rug signatures.
  // A runner at 30-70 SOL of reserve routinely sheds a fifth of its reserve in a few
  // slots and recovers; only a collapse-scale move counts as a rug here.
  rugSellShare10: 0.85,
  rugSellShareMinSol: 6, // the share only counts when a real sell wave backs it
  rugMaxReserveVsPeak: 0.95, // a sell wave absorbed at the highs is churn, not a rug
  rugBigSell10Sol: 16, // a sell wave this large inside 10 slots is a dev dump signature
  rugBigSellMaxReserveVsPeak: 0.92,
  rugReserveDrop: 0.4, // reserve falls > 40% from a peak made within rugPeakWindowSlots
  rugPeakWindowSlots: 25,
  preGradReserveSol: 83,
  distSellShare60: 0.55,
  distNetFlow60Sol: -0.8,
  distMaxReserveVsPeak: 0.88, // two-way flow near the highs is not distribution; a breakdown is
  distMinHeldSlots: 150, // a fresh entry's first shakeout is not distribution; the stop still guards it
  distHardReserveVsPeak: 0.8, // below this (or on a deep bleed) distribution is real, not a shakeout
  distHardNetFlow60Sol: -6,
  distBanReserveVsPeak: 0.65, // only a true breakdown bans re-entry; a shakeout may reclaim
  distReentryCooldownSlots: 250,
  stopLossPnl: -0.35,
  stallSlots: 150,
  stallPnlMax: 0.5,
  stallNoProgressSlots: 120, // a runner pausing 45 slots (~10s) is resting, not finished
  tp1Pnl: 0.7,
  tp1SellFrac: 0.35,
  tp2Pnl: 1.5,
  tp2SellFrac: 0.3,
  trailArmPnl: 0.7,
  trailDropFrac: 0.3,
  preCoreReserveSol: 20, // exceptional strength below the core mark still earns a core tranche
  preCoreVelocitySol: 4,
  preCoreSellShareMax: 0.25,
  preCoreMinBuyers: 8,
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
  entryReserveSol: number;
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
const buyBlockedUntil = new Map<string, number>();
const lastMissLog = new Map<string, number>();
const lastPyrLog = new Map<string, number>();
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
        // a size rejection is a sizing mismatch, not a runaway price: retry almost at once
        buyBlockedUntil.set(meta.mint, slot + (f.reason === 'max_order_size' ? 2 : P.buyRetryCooldownSlots));
        console.error(`buyfail slot=${slot} mint=${meta.mint.slice(0, 8)} status=${f.status} reason=${f.reason ?? ''}`);
      }
    }

    // --- sync position trackers with the account
    for (const [mint, holding] of state.positions) {
      if (!posTracks.has(mint)) {
        posTracks.set(mint, {
          tier: pendingTier.get(mint) ?? 'core',
          entrySlot: slot,
          entryReserveSol: solOf(state.curves.get(mint)?.real_quote_reserves ?? 0n),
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
      if (slot < (buyBlockedUntil.get(mint) ?? 0)) return false;
      const cap = state.maxBuyLamports(mint);
      if (cap < P.minBuyLamports) return false;
      // the harness measures its size cap on the reserve before this batch's trades,
      // a touch below the post-trade reserve the shim reports; stay 5% under the cap
      const safeCap = (cap * 95n) / 100n;
      let amount = lamportsOf(wantSol);
      if (amount > safeCap) amount = safeCap;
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
      let reason = '';

      // (1) rug guard: a sell wave only counts as a rug when the reserve has actually
      // broken down from its peak; whales selling into strength at the highs is churn
      if (m.sellShare10 >= P.rugSellShare10 && m.sell10Sol >= P.rugSellShareMinSol && m.netFlow15 <= -2 && m.reserveVsPeak < P.rugMaxReserveVsPeak) { sellAll = true; hardExit = true; reason = 'rug-ss10'; }
      if (m.sell10Sol >= P.rugBigSell10Sol && m.reserveVsPeak < P.rugBigSellMaxReserveVsPeak) { sellAll = true; hardExit = true; reason = 'rug-big'; }
      if (
        c !== undefined &&
        c.peakReserveSol > 0 &&
        slot - c.peakReserveSlot <= P.rugPeakWindowSlots &&
        reserveSol < c.peakReserveSol * (1 - P.rugReserveDrop)
      ) {
        sellAll = true;
        hardExit = true;
        reason = 'rug-drop';
      }
      // (2) pre-graduation: take the money before migration reprices everything
      if (reserveSol >= P.preGradReserveSol) { sellAll = true; reason = 'pregrad'; }
      // (3) distribution: sellers dominate, net flow bleeds, the reserve has broken
      // down from its peak, and the position is old enough that this is not the first
      // shakeout after entry (shakeouts recover; distributions persist)
      if (
        heldSlots >= P.distMinHeldSlots &&
        m.sellShare60 >= P.distSellShare60 &&
        m.netFlow60 <= P.distNetFlow60Sol &&
        m.reserveVsPeak < P.distMaxReserveVsPeak &&
        (m.reserveVsPeak < P.distHardReserveVsPeak || m.netFlow60 <= P.distHardNetFlow60Sol)
      ) { sellAll = true; hardExit = true; reason = 'dist'; }
      // (4) stop-loss
      if (priced && pnl <= P.stopLossPnl) { sellAll = true; hardExit = true; reason = 'stop'; }
      // (5) stall: held long enough without a real gain and the reserve has stopped
      // printing fresh peaks, so the run is over rather than merely slow (breadth stalls faster)
      if (priced && heldSlots >= P.stallSlots && pnl < P.stallPnlMax && slot - pt.lastProgressSlot >= P.stallNoProgressSlots) { sellAll = true; reason = 'stall'; }
      // a breadth probe that already ran belongs to the trail/TP rules, not the stall cut
      if (pt.tier === 'breadth' && slot - pt.lastProgressSlot >= P.breadthStallSlots && (!priced || (pnl < 0.3 && pt.peakPnl < P.trailArmPnl))) { sellAll = true; reason = 'breadth-stall'; }
      // (7) trailing stop once a large gain was on the table. Compare PnL ratios, not
      // absolute values: a partial take-profit shrinks the held value by design and must
      // not read as a collapse to the trail.
      if (
        priced &&
        pt.peakPnl >= P.trailArmPnl &&
        1 + pnl <= (1 + pt.peakPnl) * (1 - P.trailDropFrac)
      ) {
        sellAll = true;
        reason = 'trail';
      }

      if (sellAll) {
        console.error(
          `exit slot=${slot} mint=${mint.slice(0, 8)} tier=${pt.tier} why=${reason} pnl=${pnl.toFixed(3)} held=${heldSlots} noProg=${slot - pt.lastProgressSlot} res=${reserveSol.toFixed(1)} peakRes=${(c?.peakReserveSol ?? 0).toFixed(1)} ss10=${m.sellShare10.toFixed(2)} sell10=${m.sell10Sol.toFixed(1)} ss60=${m.sellShare60.toFixed(2)} net60=${m.netFlow60.toFixed(1)} peakPnl=${pt.peakPnl.toFixed(2)}`,
        );
        if (pushOrder({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: P.slippageBps })) {
          pendingSellMints.add(mint);
          const cooldown =
            reason === 'dist' && m.reserveVsPeak >= P.distBanReserveVsPeak
              ? P.distReentryCooldownSlots
              : hardExit
                ? 100_000
                : pt.tier === 'breadth'
                  ? P.breadthReentryCooldownSlots
                  : P.reentryCooldownSlots;
          reentryBlockedUntil.set(mint, slot + cooldown);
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
      const isBundle = (coins.get(mint)?.launchBuySol ?? 0) >= P.bundleLaunchSol;
      const exposureCap = isBundle ? P.bundleMaxExposureSol : P.maxExposureSol;
      if (spentSol >= exposureCap) continue;
      const reserveSol = solOf(curve.real_quote_reserves);
      const m = metrics(mint, slot, reserveSol, curve.created_slot);
      const c = coins.get(mint);

      if (pt.tier === 'breadth') {
        let probePnl = -1;
        if (curve.virtual_token_reserves > 0n && holding.cost_lamports > 0n) {
          probePnl = solOf((holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves) / solOf(holding.cost_lamports) - 1;
        }
        const upgradeable =
          probePnl >= P.upgradeMinPnl &&
          reserveSol >= P.upgradeReserveSol &&
          reserveSol < P.coreUpgradeReserveMaxSol &&
          m.ageSlots >= P.coreMinAgeSlots &&
          m.ageSlots <= P.coreUpgradeMaxAgeSlots &&
          m.velocity30 >= P.coreVelocitySol &&
          m.netFlow15 > 0 &&
          m.reserveVsPeak >= P.coreMinReserveVsPeak &&
          m.sellShare60 <= P.coreSellShareMax &&
          m.buyers60 >= P.coreMinBuyers &&
          !bundleDelayed(mint, m.ageSlots) &&
          (!isBundle ||
            (m.velocity30 >= P.bundleEntryVelocitySol &&
              m.buyers60 >= P.bundleEntryMinBuyers &&
              m.ageSlots <= P.bundleEntryMaxAgeSlots &&
              reserveSol <= P.bundleEntryMaxReserveSol));
        if (!upgradeable) continue;
        pt.tier = 'core';
        const firstTranche = m.velocity30 >= P.coreVelocityStrongSol ? P.coreFirstStrongSol : P.coreFirstSol;
        const topUp = Math.min(P.pyramidSol, Math.max(firstTranche - spentSol, P.pyramidSol / 2), exposureCap - spentSol);
        tryBuy(mint, topUp, 'core');
        continue;
      }

      if (pt.tp1Done) continue; // a position already banking profits does not buy back in
      const pyrMiss =
        reserveSol < pt.entryReserveSol * P.pyramidReserveExpansion ? 'expand' :
        !m.peakWithin30 ? 'peakwin' :
        reserveSol < (isBundle ? P.bundlePyramidMinReserveSol : P.pyramidMinReserveSol) ? 'res' :
        m.velocity30 < P.pyramidMinVelocitySol ? 'vel' :
        c !== undefined && c.peakReserveSol > 0 && reserveSol < c.peakReserveSol * P.pyramidMinReserveVsPeak ? 'rvp' :
        m.sellShare60 > P.pyramidSellShareMax ? 'ss' : '';
      if (pyrMiss !== '') {
        if (slot - (lastPyrLog.get(mint) ?? -1000) >= 50) {
          lastPyrLog.set(mint, slot);
          console.error(`pyrmiss slot=${slot} mint=${mint.slice(0, 8)} why=${pyrMiss} res=${reserveSol.toFixed(1)} vel30=${m.velocity30.toFixed(2)} ss60=${m.sellShare60.toFixed(2)} rvp=${m.reserveVsPeak.toFixed(2)} peakAge=${c !== undefined ? slot - c.peakReserveSlot : -1} tranches=${pt.tranches}`);
        }
        continue;
      }
      // only add to a position already in profit: pyramiding a loser is averaging down
      if (curve.virtual_token_reserves > 0n && holding.cost_lamports > 0n) {
        const valueSol = solOf((holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves);
        const pnlNow = valueSol / solOf(holding.cost_lamports) - 1;
        if (pnlNow < P.pyramidMinPnl) {
          if (slot - (lastPyrLog.get(mint) ?? -1000) >= 50) {
            lastPyrLog.set(mint, slot);
            console.error(`pyrmiss slot=${slot} mint=${mint.slice(0, 8)} why=pnl pnl=${pnlNow.toFixed(2)} res=${reserveSol.toFixed(1)} vel30=${m.velocity30.toFixed(2)} ss60=${m.sellShare60.toFixed(2)} rvp=${m.reserveVsPeak.toFixed(2)} peak30=${m.peakWithin30} tranches=${pt.tranches}`);
          }
          continue;
        }
      }
      const want = Math.min(P.pyramidSol, exposureCap - spentSol);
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
      if (m.reserveSol >= P.coreReserveSol && slot - (lastMissLog.get(mint) ?? -1000) >= 100) {
        lastMissLog.set(mint, slot);
        console.error(
          `corecand slot=${slot} mint=${mint.slice(0, 8)} age=${m.ageSlots} res=${m.reserveSol.toFixed(1)} vel30=${m.velocity30.toFixed(2)} net15=${m.netFlow15.toFixed(2)} ss60=${m.sellShare60.toFixed(2)} buyers=${m.buyers60} rvp=${m.reserveVsPeak.toFixed(2)} committed=${committed}`,
        );
      }
      if (m.reserveSol < P.preCoreReserveSol) continue;
      if (m.reserveSol >= P.coreReserveMaxSol) continue;
      if (m.ageSlots < P.coreMinAgeSlots) continue;
      if (m.ageSlots > P.coreMaxAgeSlots) continue;
      if (m.reserveSol < P.coreReserveSol) {
        // below the core mark only exceptional strength qualifies
        if (m.velocity30 < P.preCoreVelocitySol) continue;
        if (m.sellShare60 > P.preCoreSellShareMax) continue;
        if (m.buyers60 < P.preCoreMinBuyers) continue;
      } else {
        if (m.velocity30 < P.coreVelocitySol) continue;
        if (m.sellShare60 > P.coreSellShareMax) continue;
        if (m.buyers60 < P.coreMinBuyers) continue;
      }
      if (m.netFlow15 <= 0) continue;
      if (m.reserveVsPeak < P.coreMinReserveVsPeak) continue;
      if ((state.curves.get(mint)?.trades ?? 0) < P.coreMinTrades) continue;
      if (bundleDelayed(mint, m.ageSlots)) continue;
      const isBundle = (coins.get(mint)?.launchBuySol ?? 0) >= P.bundleLaunchSol;
      if (
        isBundle &&
        (m.velocity30 < P.bundleEntryVelocitySol ||
          m.buyers60 < P.bundleEntryMinBuyers ||
          m.ageSlots > P.bundleEntryMaxAgeSlots ||
          m.reserveSol > P.bundleEntryMaxReserveSol)
      )
        continue;
      const want = m.velocity30 >= P.coreVelocityStrongSol ? P.coreFirstStrongSol : P.coreFirstSol;
      if (tryBuy(mint, want, 'core')) {
        console.error(
          `entry slot=${slot} mint=${mint.slice(0, 8)} tier=core age=${m.ageSlots} res=${m.reserveSol.toFixed(1)} vel30=${m.velocity30.toFixed(2)} ss60=${m.sellShare60.toFixed(2)} buyers=${m.buyers60}`,
        );
      }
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
