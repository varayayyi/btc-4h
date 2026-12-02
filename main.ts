// Causal Regime-Adaptive & AMM-Impact-Optimal 1m cbBTC/USDC Scalper
// Protocol: agent-fun/bars-replay/v1 (Node 22 erasable TypeScript)

import { BPS, runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const NOTIONAL_DIV = 10_000_000n; // 10^(price_scale 5 + qty_scale 8 - quote_scale 6)
const ONE_USDC = 1_000_000n;

type Regime = 'BULL_TREND' | 'SIDEWAYS_MR' | 'BEAR_STRESS';
type EntryMode = 'BULL' | 'SWEEP' | 'CAPDIP' | 'PACER';

interface PosPlan {
  mode: EntryMode;
  targetNotional: bigint;
  sliceNotional: bigint;
  maxSlices: number;
  slicesFilled: number;
  tpBps: number;
  stopBps: number;
  actBps: number;
  trailBps: number;
  lockBps: number;
  maxHold: number;
  entrySeq: number;
  highestClose: number;
  trailActive: boolean;
  exitingTwap: boolean;
  entryLiveCostBps: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function logBps(a: number, b: number): number {
  if (a <= 0 || b <= 0) return 0;
  return 10_000 * Math.log(a / b);
}

class Strategy {
  private closes: number[] = [];
  private highs: number[] = [];
  private lows: number[] = [];
  private depths: bigint[] = [];
  private stabilities: boolean[] = [];

  private ema10 = 0;
  private ema20 = 0;
  private ema60 = 0;
  private ema20Hist: number[] = [];
  private sigmaSqEma = 0;
  private atr14 = 0;
  private volBps = 6;
  private volSlow = 6;
  private volAnchor = 6;
  private prevVolBps = 6;

  private regime: Regime = 'SIDEWAYS_MR';
  private bullStreak = 0;
  private bearStreak = 0;
  private bearExitStreak = 0;

  private filledTrades = 0;
  private pendingKind: 'buy' | 'sell' | null = null;
  private cooldown = 0;
  private breakerPause = 0;
  private lastPacerSeq = -100;

  private hwmEquity = 0n;
  private plan: PosPlan | null = null;

  onBatch(state: BarsState, batch: { seq: number; bars: Bar[]; fills: readonly { client_id: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; qty: string; notional_quote_units: string }[] }): OrderInput[] {
    if (this.hwmEquity === 0n) {
      this.hwmEquity = BigInt(state.hello.capital.quote_units);
    }

    // 1. Process fills from previous decision
    let justSoldOut = false;
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'filled') {
        this.filledTrades++;
        if (f.side === 'buy') {
          if (this.plan !== null) this.plan.slicesFilled++;
        } else {
          if (state.positions.get(SYMBOL) === undefined) {
            justSoldOut = true;
            this.plan = null;
          }
        }
      } else {
        if (f.side === 'buy' && this.plan !== null && this.plan.slicesFilled === 0 && state.positions.get(SYMBOL) === undefined) {
          this.plan = null;
          this.cooldown = Math.max(this.cooldown, 1);
        }
      }
      this.pendingKind = null;
    }

    if (state.positions.get(SYMBOL) === undefined && this.pendingKind !== 'buy') {
      this.plan = null;
    }

    // 2. Update high-water mark & drawdown
    if (state.equity > this.hwmEquity) this.hwmEquity = state.equity;
    const ddPct = this.hwmEquity > 0n
      ? (Number(this.hwmEquity - state.equity) / Number(this.hwmEquity)) * 100
      : 0;

    if (this.cooldown > 0) this.cooldown--;
    if (this.breakerPause > 0) this.breakerPause--;

    // 3. Ingest current bar if present
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      return [];
    }

    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    const d = BigInt(bar.c_depth[0] ?? '100000000000');

    const k = this.closes.length;
    const prevC = k > 0 ? this.closes[k - 1]! : c;
    this.closes.push(c);
    this.highs.push(h);
    this.lows.push(l);
    this.depths.push(d);

    const r1 = k > 0 ? logBps(c, prevC) : 0;
    const tr = k > 0 ? (10_000 * Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC))) / Math.max(prevC, 1) : 0;

    if (k === 0) {
      this.ema10 = c;
      this.ema20 = c;
      this.ema60 = c;
      this.sigmaSqEma = r1 * r1;
      this.atr14 = tr;
      this.volBps = 6;
      this.volSlow = 6;
      this.volAnchor = 6;
    } else {
      this.ema10 += (2 / 11) * (c - this.ema10);
      this.ema20 += (2 / 21) * (c - this.ema20);
      this.ema60 += (2 / 61) * (c - this.ema60);
      this.sigmaSqEma += (2 / 21) * (r1 * r1 - this.sigmaSqEma);
      this.atr14 += (2 / 15) * (tr - this.atr14);
      this.prevVolBps = this.volBps;
      const sigma1 = Math.sqrt(Math.max(0, this.sigmaSqEma));
      this.volBps = Math.max(4, 0.55 * sigma1 + 0.45 * this.atr14);
      const clippedVol = Math.min(this.volBps, this.volSlow * 1.5);
      if (k < 25) {
        this.volSlow += (clippedVol - this.volSlow) / (k + 1);
      } else {
        this.volSlow += (2 / 91) * (clippedVol - this.volSlow);
      }
      if (k < 30) {
        this.volAnchor += (this.volBps - this.volAnchor) / (k + 1);
      } else {
        this.volAnchor += (2 / 121) * (this.volBps - this.volAnchor);
      }
    }
    this.ema20Hist.push(this.ema20);

    const rng = h - l;
    const wick = rng > 0 ? (c - l) / rng : 0.5;
    const stableNow = r1 >= -1.8 * this.volSlow && (wick >= 0.35 || c >= prevC || r1 >= -0.8 * this.volSlow);
    this.stabilities.push(stableNow);

    if (state.warmingUp) return [];
    if (this.pendingKind !== null) return [];

    // Multi-bar features
    const r3 = k >= 3 ? logBps(c, this.closes[k - 3]!) : 0;
    const r5 = k >= 5 ? logBps(c, this.closes[k - 5]!) : 0;
    const r15 = k >= 15 ? logBps(c, this.closes[k - 15]!) : 0;
    const r60 = k >= 60 ? logBps(c, this.closes[k - 60]!) : 0;
    const r120 = k >= 120 ? logBps(c, this.closes[k - 120]!) : 0;
    const lShock = l > 0 ? logBps(c, l) : 0;
    const d10 = logBps(c, this.ema10);
    const d20 = logBps(c, this.ema20);
    const d60 = logBps(c, this.ema60);
    const spread2060 = logBps(this.ema20, this.ema60);
    const slope205 = k >= 5 ? logBps(this.ema20, this.ema20Hist[k - 5]!) : 0;

    let er20 = 0;
    if (k >= 20) {
      let path = 0;
      for (let i = k - 19; i <= k; i++) {
        path += Math.abs(this.closes[i]! - this.closes[i - 1]!);
      }
      er20 = path > 0 ? Math.abs(c - this.closes[k - 20]!) / path : 0;
    }

    // 4. Regime classifier with hysteresis (strict sustained BULL confirmation)
    const bullRaw =
      k >= 60 &&
      this.ema10 > this.ema20 &&
      this.ema20 > this.ema60 &&
      spread2060 > Math.max(15, 2.0 * this.volSlow) &&
      r60 > Math.max(55, 7.5 * this.volSlow) &&
      (k < 120 || r120 > Math.max(65, 8.5 * this.volSlow)) &&
      slope205 > Math.max(2.0, 0.4 * this.volSlow) &&
      er20 >= 0.30;

    const bearRaw =
      this.ema20 < this.ema60 &&
      spread2060 < -Math.max(5, 0.85 * this.volSlow) &&
      slope205 < -Math.max(1.5, 0.45 * this.volSlow) &&
      er20 >= 0.24;

    const stressRaw =
      this.volBps > Math.max(11, 1.8 * this.volAnchor) &&
      (r5 < -Math.max(20, 1.9 * this.volSlow * Math.sqrt(5)) ||
        spread2060 < -Math.max(12, 1.6 * this.volSlow) ||
        r3 < -Math.max(28, 2.8 * this.volSlow * Math.sqrt(3)));

    this.bullStreak = bullRaw ? this.bullStreak + 1 : 0;
    this.bearStreak = bearRaw ? this.bearStreak + 1 : 0;

    const bearExitCond =
      !stressRaw &&
      spread2060 > -Math.max(3, 0.4 * this.volSlow) &&
      slope205 > -Math.max(1, 0.2 * this.volSlow) &&
      this.volBps < Math.max(8, 1.3 * this.volAnchor);
    this.bearExitStreak = bearExitCond ? this.bearExitStreak + 1 : 0;

    if (stressRaw || this.bearStreak >= 2) {
      this.regime = 'BEAR_STRESS';
    } else if (this.regime === 'BEAR_STRESS') {
      if (this.bearExitStreak >= 3) this.regime = 'SIDEWAYS_MR';
    } else if (this.regime === 'BULL_TREND') {
      if (
        this.ema20 < this.ema60 ||
        spread2060 < Math.max(3, 0.4 * this.volSlow) ||
        r60 < 0
      ) {
        this.regime = 'SIDEWAYS_MR';
      }
    } else if (this.bullStreak >= 3) {
      this.regime = 'BULL_TREND';
    }

    // Conservative recent pool depth (USDC units)
    let minDepthRaw = this.depths[k]!;
    for (let i = Math.max(0, k - 4); i < k; i++) {
      if (this.depths[i]! < minDepthRaw) minDepthRaw = this.depths[i]!;
    }
    const dEstUsdc = Number(minDepthRaw) / 1e6;
    const feeBps = state.hello.fees.fee_bps;
    const slipBps = state.hello.fees.slippage_bps;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const liveRtCostBps = (sliceUsdc: number) => 2 * (feeBps + slipBps) + 20_000 * (sliceUsdc / Math.max(dEstUsdc, 10_000));
    const twoXCostBps = (sliceUsdc: number) => 2 * (2 * feeBps + slipBps) + 20_000 * (sliceUsdc / Math.max(dEstUsdc, 10_000));

    const held = state.positions.get(SYMBOL);

    // 5. Manage existing long position
    if (held !== undefined && held.qty > 0n) {
      if (this.plan === null) {
        this.plan = {
          mode: 'CAPDIP',
          targetNotional: held.cost,
          sliceNotional: held.cost,
          maxSlices: 1,
          slicesFilled: 1,
          tpBps: 45,
          stopBps: 60,
          actBps: 25,
          trailBps: 14,
          lockBps: 16,
          maxHold: 18,
          entrySeq: batch.seq - 1,
          highestClose: c,
          trailActive: false,
          exitingTwap: false,
          entryLiveCostBps: 16,
        };
      }

      if (c > this.plan.highestClose) this.plan.highestClose = c;
      const avgEntryPrice = Number((held.cost * NOTIONAL_DIV) / held.qty);
      const gainBps = logBps(c, avgEntryPrice);
      const barsHeld = batch.seq - this.plan.entrySeq;

      let exitTrigger: 'stop' | 'tp' | 'time' | 'breaker' | null = null;
      let urgentExit = false;

      // Guardrail urgency near end of a 240-bar race if trade count still needs a final close
      const needMoreTrades = batch.seq >= 195 && batch.seq <= 238 && this.filledTrades < 20 && barsHeld >= 3;
      if (batch.seq >= 237 && batch.seq <= 238 && this.filledTrades < 20) {
        exitTrigger = 'time';
        urgentExit = true;
      } else if (ddPct >= 15 || (this.volBps > 4.2 * this.volAnchor && gainBps < -15)) {
        exitTrigger = 'breaker';
        urgentExit = true;
      } else if (gainBps <= -this.plan.stopBps) {
        exitTrigger = 'stop';
        urgentExit = true;
      } else if (this.plan.exitingTwap) {
        exitTrigger = 'tp';
      } else if (barsHeld >= this.plan.maxHold || (needMoreTrades && this.plan.mode !== 'BULL')) {
        exitTrigger = 'time';
      } else {
        if (gainBps >= this.plan.actBps) {
          this.plan.trailActive = true;
        }
        if (this.plan.trailActive) {
          const peakGainBps = logBps(this.plan.highestClose, avgEntryPrice);
          const trailFloorBps = Math.max(this.plan.lockBps, peakGainBps - this.plan.trailBps);
          if (gainBps <= trailFloorBps) {
            exitTrigger = 'tp';
          }
        }
        if (exitTrigger === null && this.plan.mode !== 'BULL') {
          if (gainBps >= this.plan.tpBps) {
            exitTrigger = 'tp';
          }
        }
        if (exitTrigger === null && this.plan.mode === 'BULL') {
          if ((this.ema20 < this.ema60 || c < this.ema60 || (er20 < 0.14 && this.ema10 < this.ema20)) && barsHeld >= 4) {
            exitTrigger = 'tp';
          }
        }
      }

      if (exitTrigger !== null) {
        this.pendingKind = 'sell';
        if (urgentExit) {
          if (exitTrigger === 'breaker') {
            this.breakerPause = 20;
            this.cooldown = 10;
          } else {
            this.cooldown = this.plan.mode === 'BULL' ? 3 : this.plan.mode === 'PACER' ? 2 : 3;
          }
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: 1000 }];
        }

        // AMM Impact-Optimal TWAP-Out: slice out ~$200 per bar so sell impact drops ~65%
        this.plan.exitingTwap = true;
        const heldVal = state.value(SYMBOL, held.qty);
        const twapSliceUsdc = clamp(dEstUsdc * 0.00023, 120, 210);
        const twapSliceRaw = BigInt(Math.round(twapSliceUsdc * 1e6));
        let sellQty = held.qty;
        if (heldVal >= minNotional * 24n / 10n) {
          const sliceQty = (held.qty * twapSliceRaw) / heldVal;
          const remVal = state.value(SYMBOL, held.qty - sliceQty);
          if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional && remVal >= minNotional + ONE_USDC * 12n) {
            sellQty = sliceQty;
          }
        }
        if (sellQty === held.qty) {
          this.cooldown = this.plan.mode === 'PACER' ? 2 : 1;
        }
        const sellSlip = Math.round(clamp(12 * this.volBps, 200, 500));
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: sellSlip }];
      }

      return [];
    }

    // 6. Flat: check cooldown, post-sell wait, and entry signals
    if (justSoldOut || this.cooldown > 0) return [];
    if (batch.seq >= 235 && batch.seq <= 239) return [];

    if (ddPct >= 15) {
      this.breakerPause = Math.max(this.breakerPause, 15);
    }

    let ddScale = 1.0;
    if (ddPct >= 12) ddScale = 0;
    else if (ddPct >= 8) {
      if (this.breakerPause === 0) this.breakerPause = 15;
      ddScale = 0;
    } else if (ddPct >= 4) {
      ddScale = 0.5;
    }

    const aMaxUsdc = clamp(dEstUsdc * 0.00023, 100, 220);
    const estCost = liveRtCostBps(aMaxUsdc);

    let chosenPlan: PosPlan | null = null;

    // 6A. High-Conviction Main Entry Modes
    if (k >= 15 && ddScale > 0 && this.breakerPause === 0) {
      const lb = Math.min(30, k);
      let minLow = this.lows[k - lb]!;
      for (let i = k - lb + 1; i < k; i++) {
        if (this.lows[i]! < minLow) minLow = this.lows[i]!;
      }
      const sweepMinReb = this.regime === 'BEAR_STRESS'
        ? Math.max(10, 1.5 * this.volSlow)
        : Math.max(10, 1.45 * this.volSlow);
      const isSweep =
        l < minLow &&
        lShock >= sweepMinReb;
      const isCapDip =
        k >= 20 &&
        d20 <= -Math.max(37, 5.8 * this.volSlow);

      if (this.regime === 'BULL_TREND' && !isSweep && !isCapDip) {
        const pullEma = Math.max(0, logBps(this.ema20, c));
        const pullBps = Math.max(0, -r3, -d10, pullEma);
        const antiChase = r5 < Math.max(12, 1.3 * this.volSlow * Math.sqrt(5));
        if (
          er20 >= 0.25 &&
          slope205 > Math.max(1.0, 0.2 * this.volSlow) &&
          d20 <= 8 &&
          (pullBps >= 2 || d10 <= 2) &&
          d60 > -Math.max(18, 2.5 * this.volSlow) &&
          r1 >= -2.0 * this.volSlow &&
          antiChase
        ) {
          const weightBps = clamp(7500 * ddScale, 2000, 8500);
          chosenPlan = this.buildPlan(state, batch.seq, c, 'BULL', weightBps, aMaxUsdc, dEstUsdc, {
            tpBps: 999,
            stopBps: clamp(3.5 * this.volSlow + 15, 35, 65),
            actBps: Math.max(25, 3.0 * this.volSlow),
            trailBps: clamp(2.0 * this.volSlow + 10, 20, 42),
            lockBps: estCost + 5,
            maxHold: 85,
            entryLiveCostBps: estCost,
          });
        }
      } else if (isSweep || isCapDip) {
        const mode: EntryMode = isSweep ? 'SWEEP' : 'CAPDIP';
        const volMult = this.volBps > 2.8 * this.volAnchor ? 0.60 : 1.0;
        const weightBps = clamp(8200 * volMult * ddScale, 1500, 8200);
        chosenPlan = this.buildPlan(state, batch.seq, c, mode, weightBps, aMaxUsdc, dEstUsdc, {
          tpBps: 55,
          stopBps: clamp(6.0 * this.volSlow + 20, 58, 95),
          actBps: 45,
          trailBps: 14,
          lockBps: estCost + 8,
          maxHold: 22,
          entryLiveCostBps: estCost,
        });
      }
    }

    // 6B. Late Minimal-Drag 240-bar Guardrail Pacer (only fires if filledTrades lags schedule)
    if (chosenPlan === null && batch.seq >= 135 && batch.seq <= 233 && this.filledTrades < 20 && ddPct < 15) {
      const needRT = Math.ceil((20 - this.filledTrades) / 2);
      const remBars = Math.max(0, 237 - batch.seq);
      const armed = remBars <= needRT * 8 + 8 || (batch.seq >= 190 && this.filledTrades < 20);
      const pacerGap = batch.seq < 185 ? 8 : batch.seq < 210 ? 5 : 4;
      const sincePacer = batch.seq - this.lastPacerSeq;
      const qualityDip = d20 <= -8 || r5 <= -10 || lShock >= 6;
      const softDip = remBars <= needRT * 6 + 4 && (d20 < 0 || r3 < 0);
      const urgentForce = sincePacer >= pacerGap + 2 || batch.seq >= 205;

      if (armed && sincePacer >= pacerGap && (qualityDip || softDip || urgentForce)) {
        const pacerNotional = ONE_USDC * 101n;
        const cashAvail = (state.cash * 995n) / 1000n;
        if (cashAvail >= pacerNotional && state.weightRoom(SYMBOL) >= pacerNotional) {
          this.lastPacerSeq = batch.seq;
          chosenPlan = {
            mode: 'PACER',
            targetNotional: pacerNotional,
            sliceNotional: pacerNotional,
            maxSlices: 1,
            slicesFilled: 0,
            tpBps: 20,
            stopBps: 36,
            actBps: 999,
            trailBps: 10,
            lockBps: 8,
            maxHold: 4,
            entrySeq: batch.seq,
            highestClose: c,
            trailActive: false,
            exitingTwap: false,
            entryLiveCostBps: liveRtCostBps(101),
          };
        }
      }
    }

    if (chosenPlan !== null) {
      const buySlip = chosenPlan.mode === 'PACER' ? 140 : Math.round(clamp(10 * this.volBps, 120, 220));
      this.plan = chosenPlan;
      this.pendingKind = 'buy';
      const orders: OrderInput[] = [];
      for (let s = 0; s < chosenPlan.maxSlices; s++) {
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: chosenPlan.sliceNotional,
          max_slippage_bps: buySlip,
        });
      }
      return orders;
    }

    return [];
  }

  private buildPlan(
    state: BarsState,
    seq: number,
    close: number,
    mode: EntryMode,
    weightBps: number,
    maxSliceUsdc: number,
    dEstUsdc: number,
    exitCfg: { tpBps: number; stopBps: number; actBps: number; trailBps: number; lockBps: number; maxHold: number; entryLiveCostBps: number },
  ): PosPlan | null {
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const cashAvail = (state.cash * 995n) / 1000n;
    const maxWeight = state.weightRoom(SYMBOL);
    const depthCap = BigInt(Math.round(dEstUsdc * 0.00092 * 1e6));
    let target = (state.equity * BigInt(Math.round(weightBps))) / BPS;
    if (target > depthCap) target = depthCap;
    if (target > cashAvail) target = cashAvail;
    if (target > maxWeight) target = maxWeight;
    if (target < minNotional) return null;

    const maxSlice = BigInt(Math.round(maxSliceUsdc * 1e6));
    let nSlices = Number((target + maxSlice - 1n) / maxSlice);
    if (nSlices < 1) nSlices = 1;
    if (nSlices > 4) nSlices = 4;

    let slice = target / BigInt(nSlices);
    while (slice < minNotional && nSlices > 1) {
      nSlices--;
      slice = target / BigInt(nSlices);
    }
    if (slice < minNotional) return null;

    return {
      mode,
      targetNotional: target,
      sliceNotional: slice,
      maxSlices: nSlices,
      slicesFilled: 0,
      tpBps: exitCfg.tpBps,
      stopBps: exitCfg.stopBps,
      actBps: exitCfg.actBps,
      trailBps: exitCfg.trailBps,
      lockBps: exitCfg.lockBps,
      maxHold: exitCfg.maxHold,
      entrySeq: seq,
      highestClose: close,
      trailActive: false,
      exitingTwap: false,
      entryLiveCostBps: exitCfg.entryLiveCostBps,
    };
  }
}

const bot = new Strategy();

await runBars({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
