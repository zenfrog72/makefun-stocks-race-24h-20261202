// Slow-sleeve bot for the 24h stocks race (bars-replay/v1).
//
// Shape: one position per symbol, at most two tranches in, wide
// volatility-scaled exits. Entries need a slow 240-bar uptrend and then
// either a breakout near the 240-bar high or a deep pullback against the
// 60-bar EMA. A pace-insurance layer (dip probes, then scheduled round
// trips) keeps the >=20-trade guardrail reachable on a flat day.
// Everything is deterministic: decisions depend only on bar data and
// account state, never on the clock or randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  warmupBars: 60,
  regimeWindow: 240,
  upEnterBps: 70,
  upExitBps: -30,
  downEnterBps: -140,
  downExitBps: 20,
  regimeConfirmBars: 3,
  entryWindow: 120,
  entryUpBps: 45,
  strong240Bps: 180,
  breakoutMinusBps: 15,
  breakoutMom60Bps: 40,
  pullbackDev60Bps: 55,
  neutralDipDevBps: 80,
  targetStrongUsd: 480,
  targetUpUsd: 340,
  addDevBps: -80,
  trailBps: 90,
  trailTightBps: 55,
  trailTightGainBps: 220,
  takeHalfBps: 200,
  hardStopBps: 170,
  timeStopBars: 420,
  timeStopGainBps: 60,
  cooldownBars: 45,
  cooldownLossBars: 90,
  minTradeUsd: 75,
  nightExitGainBps: 80,
  entryStartNyMin: 180, // 03:00 New York
  entryEndNyMin: 1140, // 19:00 New York
  nightExitNyMin: 1200, // 20:00 New York
  probeStartBar: 500,
  paceMinTrades: 22,
  probeDevBps: 50,
  probeTakeBps: 95,
  probeStopBps: 85,
  probeSizeUsd: 80,
  probeMaxCount: 12,
  probeGapBars: 20,
  probeTimeoutBars: 120,
  guaranteeStartBar: 1150,
  guaranteeSizeUsd: 80,
  guaranteeHoldBars: 6,
  guaranteeGapBars: 12,
  volRefBps: 6.0,
  buySlippageBps: 250,
  sellSlippageBps: 10000,
};

type Regime = 'up' | 'neu' | 'down';

interface SymTrack {
  closes: number[];
  rets: number[];
  ema60: number;
  hasEma: boolean;
  regime: Regime;
  pending: Regime | null;
  pendingCount: number;
  flips: number[];
  peak: number;
  coolUntil: number;
  entryBar: number;
  entryHigh: number;
  added: boolean;
  tookHalf: boolean;
  probeOn: boolean;
  epCost: bigint;
  epProceeds: bigint;
  breakoutBars: number[];
}

interface PlannedBuy {
  order: OrderInput;
  notional: bigint;
}

const portfolio = {
  totalFilled: 0,
  probesUsed: 0,
  lastProbeBar: -99,
  guarantee: null as { symbol: string; bar: number } | null,
  lastGuaranteeBar: -99,
  guaranteeRot: 0,
};

const tracks = new Map<string, SymTrack>();
let symbolOrder: string[] = [];

function trackFor(symbol: string): SymTrack {
  let tr = tracks.get(symbol);
  if (tr === undefined) {
    tr = {
      closes: [],
      rets: [],
      ema60: 0,
      hasEma: false,
      regime: 'neu',
      pending: null,
      pendingCount: 0,
      flips: [],
      peak: 0,
      coolUntil: -1,
      entryBar: -1,
      entryHigh: 0,
      added: false,
      tookHalf: false,
      probeOn: false,
      epCost: 0n,
      epProceeds: 0n,
      breakoutBars: [],
    };
    tracks.set(symbol, tr);
  }
  return tr;
}

// Volatility scale: trailing 480 one-minute log returns (bps), population
// stdev (via sumSquares) over a 6 bps reference, clamped so thresholds
// stay cost-aware.
function volScale(tr: SymTrack): number {
  const total = tr.rets.length;
  const n = Math.min(total, 480);
  if (n < 120) return 1.0;
  const start = total - n;
  let sum = 0;
  for (let i = start; i < total; i++) sum += tr.rets[i];
  const mean = sum / n;
  let sumSquares = 0;
  for (let i = start; i < total; i++) {
    const d = tr.rets[i] - mean;
    sumSquares += d * d;
  }
  const sd = Math.sqrt(sumSquares / n);
  return Math.min(1.5, Math.max(0.55, sd / CFG.volRefBps));
}

function momentumBps(tr: SymTrack, idx: number, lookback: number): number {
  const ref = idx < lookback ? tr.closes[0] : tr.closes[idx - lookback];
  return 10000 * (tr.closes[idx] / ref - 1);
}

// New York minutes-of-day for a UTC close timestamp, fixed EST (UTC-5).
function nyMinutes(tMs: number): number {
  const totalMin = Math.floor(tMs / 60000) - 300;
  return ((totalMin % 1440) + 1440) % 1440;
}

function quoteDivOf(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

// Size a buy in dollars, clamped to the weight-cap headroom and to cash
// left after buys already queued in this reply. Null when the clamped
// amount falls below the minimum notional.
function planBuy(state: BarsState, symbol: string, dollars: number, queued: bigint): PlannedBuy | null {
  const heldQty = state.positions.get(symbol)?.qty ?? 0n;
  const heldValue = state.value(symbol, heldQty);
  const capValue = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10000n;
  const head = capValue - heldValue - queued;
  const quoteDiv = quoteDivOf(state);
  const amt = Math.min(dollars, Number(head) / quoteDiv, Number(state.cash - queued) / quoteDiv);
  if (amt * quoteDiv < Number(BigInt(state.hello.fees.min_notional_quote_units))) return null;
  const notional = BigInt(Math.trunc(amt * quoteDiv));
  return {
    order: { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: CFG.buySlippageBps },
    notional,
  };
}

function sellOrder(symbol: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: CFG.sellSlippageBps };
}

// Quantity worth roughly `dollars` at the latest close, rounded up so the
// sold slice reaches the requested dollar amount, never above holdings.
function qtyForDollars(state: BarsState, symbol: string, qty: bigint, dollars: number): bigint {
  const cur = state.value(symbol, qty);
  if (cur <= 0n) return qty;
  const want = BigInt(Math.trunc(dollars * quoteDivOf(state)));
  const q = (qty * want + cur - 1n) / cur;
  return q > qty ? qty : q;
}

// One symbol's decision for this bar: regime update first, then probe
// management, exits/adds when holding, entries when flat.
function decideSymbol(
  state: BarsState,
  symbol: string,
  tr: SymTrack,
  j: number,
  queued: bigint,
  tMs: number,
): OrderInput[] {
  const idx = tr.closes.length - 1;
  const c = tr.closes[idx];
  const k = volScale(tr);

  // Slow regime: 240-bar momentum with hysteresis and a 3-bar confirm.
  const m240 = momentumBps(tr, idx, CFG.regimeWindow);
  const upIn = Math.max(CFG.upEnterBps * k, 25);
  const upOut = CFG.upExitBps * k;
  const dnIn = Math.min(CFG.downEnterBps * k, -60);
  const dnOut = CFG.downExitBps * k;
  let raw: Regime;
  if (tr.regime === 'up') {
    raw = m240 <= dnIn ? 'down' : m240 <= upOut ? 'neu' : 'up';
  } else if (tr.regime === 'down') {
    raw = m240 >= upIn ? 'up' : m240 >= dnOut ? 'neu' : 'down';
  } else {
    raw = m240 >= upIn ? 'up' : m240 <= dnIn ? 'down' : 'neu';
  }
  if (raw !== tr.regime) {
    if (tr.pending === raw) {
      tr.pendingCount += 1;
    } else {
      tr.pending = raw;
      tr.pendingCount = 1;
    }
    if (tr.pendingCount >= CFG.regimeConfirmBars) {
      tr.regime = raw;
      tr.pending = null;
      tr.pendingCount = 0;
      tr.flips.push(j);
    }
  } else {
    tr.pending = null;
    tr.pendingCount = 0;
  }

  let recentFlips = 0;
  for (const f of tr.flips) if (j - f <= 480) recentFlips += 1;
  const chop = recentFlips >= 3;
  const strong = m240 >= Math.max(CFG.strong240Bps * k, 90);
  const dev60 = 10000 * (c / tr.ema60 - 1);
  const mom60 = momentumBps(tr, idx, 60);
  let hi240 = c;
  const hiStart = Math.max(0, idx - 239);
  for (let i = hiStart; i <= idx; i++) if (tr.closes[i] > hi240) hi240 = tr.closes[i];
  const upBar = idx >= 1 && c > tr.closes[idx - 1];

  const pos = state.positions.get(symbol);
  const qty = pos?.qty ?? 0n;
  const info = state.symbols.get(symbol);
  const qtyDiv = 10 ** (info ? info.qty_scale : 8);
  const costUsd = Number(pos?.cost ?? 0n) / quoteDivOf(state);
  const qtyTok = Number(qty) / qtyDiv;
  const gain = qty > 0n && qtyTok > 0 ? 10000 * (c / (costUsd / qtyTok) - 1) : 0;
  const curVal = qtyTok * c;
  if (qty > 0n && c > tr.peak) tr.peak = c;

  const mins = nyMinutes(tMs);
  const entryOk = mins >= CFG.entryStartNyMin && mins < CFG.entryEndNyMin;

  // Pace probes run on their own tight take/stop/timeout rules.
  if (tr.probeOn) {
    if (qty === 0n) {
      tr.probeOn = false;
    } else {
      if (gain >= CFG.probeTakeBps || gain <= -CFG.probeStopBps || j - tr.entryBar >= CFG.probeTimeoutBars) {
        return [sellOrder(symbol, qty)];
      }
      return [];
    }
  }

  if (qty > 0n) {
    if (gain <= -Math.max(CFG.hardStopBps * k, 110)) return [sellOrder(symbol, qty)];
    if (tr.regime === 'down') return [sellOrder(symbol, qty)];
    const trailBase = gain >= CFG.trailTightGainBps ? CFG.trailTightBps : CFG.trailBps;
    const trail = Math.max(trailBase * k, 65);
    if (gain > 10 && tr.peak > 0 && 10000 * (c / tr.peak - 1) <= -trail) {
      return [sellOrder(symbol, qty)];
    }
    if (!tr.tookHalf && gain >= Math.max(CFG.takeHalfBps * k, 150) && curVal >= 2 * CFG.minTradeUsd) {
      tr.tookHalf = true;
      return [sellOrder(symbol, qtyForDollars(state, symbol, qty, curVal / 2))];
    }
    if (j - tr.entryBar >= CFG.timeStopBars && gain < CFG.timeStopGainBps) {
      return [sellOrder(symbol, qty)];
    }
    if (mins >= CFG.nightExitNyMin && gain < CFG.nightExitGainBps) {
      return [sellOrder(symbol, qty)];
    }
    // One add: a deeper pullback, or trend confirmation above the entry high.
    if (!tr.added && entryOk && tr.regime === 'up') {
      const deep = dev60 <= CFG.addDevBps * k && upBar;
      const confirm = c > tr.entryHigh && gain >= 25;
      if (deep || confirm) {
        tr.added = true;
        const planned = planBuy(state, symbol, 0.4 * (strong ? CFG.targetStrongUsd : CFG.targetUpUsd), queued);
        return planned ? [planned.order] : [];
      }
    }
    return [];
  }

  // Flat: entries only inside the session window and outside cooldown.
  if (!entryOk || j <= tr.coolUntil) return [];

  const entryUp =
    tr.regime === 'up' ||
    (tr.regime === 'neu' && momentumBps(tr, idx, CFG.entryWindow) >= Math.max(CFG.entryUpBps * k, 25));
  if (entryUp) {
    let boRecent = 0;
    for (const b of tr.breakoutBars) if (j - b <= 480) boRecent += 1;
    const breakout =
      c >= hi240 * (1 - CFG.breakoutMinusBps / 10000) && mom60 >= CFG.breakoutMom60Bps * k && boRecent < 2;
    const pullback =
      dev60 <= -Math.max(CFG.pullbackDev60Bps * k, 30) * (chop ? 1.4 : 1.0) && upBar && m240 >= 60 * k;
    if (breakout || pullback) {
      let target = strong ? CFG.targetStrongUsd : CFG.targetUpUsd;
      if (symbol === 'SPYX') target *= 0.6;
      if (chop) target *= 0.5;
      const planned = planBuy(state, symbol, 0.6 * target, queued);
      if (planned) {
        tr.entryBar = j;
        tr.entryHigh = hi240;
        if (breakout) tr.breakoutBars.push(j);
        return [planned.order];
      }
    }
    return [];
  }

  // Neutral regime: only very deep dips, at reduced size.
  if (tr.regime === 'neu') {
    if (dev60 <= -Math.max(CFG.neutralDipDevBps * k, 40) && upBar) {
      const planned = planBuy(state, symbol, 0.4 * CFG.targetUpUsd, queued);
      if (planned) {
        tr.entryBar = j;
        tr.entryHigh = hi240;
        return [planned.order];
      }
    }
  }

  // Pace probes: small dip buys while the trade count is behind pace.
  if (
    j >= CFG.probeStartBar &&
    portfolio.totalFilled < CFG.paceMinTrades &&
    portfolio.probesUsed < CFG.probeMaxCount &&
    j - portfolio.lastProbeBar >= CFG.probeGapBars &&
    tr.regime !== 'down' &&
    m240 > -100 * k
  ) {
    if (dev60 <= -Math.max(CFG.probeDevBps * k, 28) && upBar) {
      const planned = planBuy(state, symbol, CFG.probeSizeUsd, queued);
      if (planned) {
        portfolio.probesUsed += 1;
        portfolio.lastProbeBar = j;
        tr.probeOn = true;
        tr.entryBar = j;
        return [planned.order];
      }
    }
  }
  return [];
}

// Scheduled guarantee round trips: the last-resort pace layer. Buys a
// small lot on a rotating flat symbol and sells it a few bars later;
// core exits may close it sooner.
function guaranteeStep(state: BarsState, j: number, queued: bigint): OrderInput[] {
  if (portfolio.guarantee !== null) {
    const g = portfolio.guarantee;
    const q = state.positions.get(g.symbol)?.qty ?? 0n;
    if (q === 0n) {
      portfolio.guarantee = null;
    } else if (j - g.bar >= CFG.guaranteeHoldBars) {
      portfolio.guarantee = null;
      portfolio.lastGuaranteeBar = j;
      return [sellOrder(g.symbol, q)];
    } else {
      return [];
    }
  }
  if (j < CFG.guaranteeStartBar || portfolio.totalFilled >= CFG.paceMinTrades) return [];
  if (j - portfolio.lastGuaranteeBar < CFG.guaranteeGapBars) return [];
  const rotation = ['SPYX', 'QQQX', 'TSLAX', 'NVDAX'];
  for (let i = 0; i < 4; i++) {
    const sym = rotation[(portfolio.guaranteeRot + i) % 4];
    const q = state.positions.get(sym)?.qty ?? 0n;
    const tr = tracks.get(sym);
    if (q === 0n && tr !== undefined && !tr.probeOn) {
      const planned = planBuy(state, sym, CFG.guaranteeSizeUsd, queued);
      if (planned) {
        portfolio.guaranteeRot += 1;
        portfolio.guarantee = { symbol: sym, bar: j };
        portfolio.lastGuaranteeBar = j;
        return [planned.order];
      }
    }
  }
  return [];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (symbolOrder.length === 0) symbolOrder = [...state.symbols.keys()];
    const j = batch.seq;

    const barBySymbol = new Map<string, Batch['bars'][number]>();
    for (const b of batch.bars) barBySymbol.set(b.symbol, b);

    // Fold this bar's closes into history and the 60-bar EMA.
    for (const sym of symbolOrder) {
      const bar = barBySymbol.get(sym);
      if (bar === undefined) continue;
      const tr = trackFor(sym);
      const info = state.symbols.get(sym);
      const priceDiv = 10 ** (info ? info.price_scale : 7);
      const c = Number(BigInt(bar.c)) / priceDiv;
      if (tr.closes.length > 0) {
        tr.rets.push(Math.log(c / tr.closes[tr.closes.length - 1]) * 1e4);
      }
      tr.closes.push(c);
      if (!tr.hasEma) {
        tr.ema60 = c;
        tr.hasEma = true;
      } else {
        tr.ema60 = tr.ema60 + (2 / 61) * (c - tr.ema60);
      }
    }

    // Account for fills that landed at this bar's open. Episode cost is
    // cash spent on buys; episode proceeds are sell value net of fees.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      portfolio.totalFilled += 1;
      const tr = trackFor(f.symbol);
      if (f.side === 'buy') {
        tr.epCost += BigInt(f.notional_quote_units);
      } else {
        tr.epProceeds += state.value(f.symbol, BigInt(f.qty), BigInt(f.price)) - BigInt(f.fee_quote_units);
      }
    }

    // A symbol that just went flat starts its cooldown; losing episodes
    // cool down longer.
    for (const sym of symbolOrder) {
      const tr = trackFor(sym);
      const q = state.positions.get(sym)?.qty ?? 0n;
      if (q === 0n && tr.epCost > 0n) {
        const lost = tr.epProceeds < tr.epCost;
        tr.coolUntil = j + (lost ? CFG.cooldownLossBars : CFG.cooldownBars);
        tr.epCost = 0n;
        tr.epProceeds = 0n;
        tr.peak = 0;
        tr.added = false;
        tr.tookHalf = false;
        tr.entryBar = -1;
        tr.probeOn = false;
      }
    }

    if (j < CFG.warmupBars || state.warmingUp) return [];

    const orders: OrderInput[] = [];
    let queued = 0n;
    for (const sym of symbolOrder) {
      if (!barBySymbol.has(sym)) continue;
      const out = decideSymbol(state, sym, trackFor(sym), j, queued, batch.t);
      for (const o of out) {
        orders.push(o);
        if (o.side === 'buy') queued += BigInt(o.notional_quote_units);
      }
    }
    for (const o of guaranteeStep(state, j, queued)) orders.push(o);
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
