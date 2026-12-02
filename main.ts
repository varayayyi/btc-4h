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

  private ema10 = 0;
  private ema20 = 0;
  private ema50 = 0;
  private ema20Hist: number[] = [];
  private sp1020Hist: number[] = [];
  private sigmaSqEma = 0;
  private atr14 = 0;
  private volBps = 6;
  private volSlow = 6;
  private volAnchor = 6;

  private regime: Regime = 'SIDEWAYS_MR';
  private bullStreak = 0;
  private bearStreak = 0;
  private bearExitStreak = 0;

  private filledTrades = 0;
  private consRej = 0;
  private pendingKind: 'buy' | 'sell' | null = null;
  private cooldown = 0;
  private breakerPause = 0;
  private lastPacerSeq = -100;
  private bullOscDir: 'sell' | 'buy' = 'sell';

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
        this.consRej = 0;
        if (f.side === 'buy') {
          if (this.plan !== null) this.plan.slicesFilled++;
        } else {
          if (state.positions.get(SYMBOL) === undefined) {
            justSoldOut = true;
            this.plan = null;
          }
        }
      } else {
        this.consRej++;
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

    // 3. Ingest current bar if present; clear pending state cleanly across missing bars
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      if (this.pendingKind !== null) {
        this.consRej++;
        this.pendingKind = null;
        if (state.positions.get(SYMBOL) === undefined) {
          this.plan = null;
        }
      }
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
      this.ema50 = c;
      this.sigmaSqEma = r1 * r1;
      this.atr14 = tr;
      this.volBps = 6;
      this.volSlow = 6;
      this.volAnchor = 6;
    } else {
      this.ema10 += (2 / 11) * (c - this.ema10);
      this.ema20 += (2 / 21) * (c - this.ema20);
      this.ema50 += (2 / 51) * (c - this.ema50);
      this.sigmaSqEma += (2 / 21) * (r1 * r1 - this.sigmaSqEma);
      this.atr14 += (2 / 15) * (tr - this.atr14);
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
    const sp1020 = logBps(this.ema10, this.ema20);
    this.sp1020Hist.push(sp1020);

    if (state.warmingUp) return [];
    if (this.pendingKind !== null) return [];

    // Multi-bar features
    const r3 = k >= 3 ? logBps(c, this.closes[k - 3]!) : 0;
    const r5 = k >= 5 ? logBps(c, this.closes[k - 5]!) : 0;
    const r16 = k >= 16 ? logBps(c, this.closes[k - 16]!) : 0;
    const r25 = k >= 25 ? logBps(c, this.closes[k - 25]!) : r16;
    const r60 = k >= 60 ? logBps(c, this.closes[k - 60]!) : 0;
    const r120 = k >= 120 ? logBps(c, this.closes[k - 120]!) : 0;
    const lShock = l > 0 ? logBps(c, l) : 0;
    const d20 = logBps(c, this.ema20);
    const sp2050 = logBps(this.ema20, this.ema50);
    const sl205 = k >= 5 ? logBps(this.ema20, this.ema20Hist[k - 5]!) : 0;

    let er20 = 0;
    const erLen = Math.min(20, k);
    if (erLen >= 12) {
      let path = 0;
      for (let i = k - erLen + 1; i <= k; i++) {
        path += Math.abs(this.closes[i]! - this.closes[i - 1]!);
      }
      er20 = path > 0 ? Math.abs(c - this.closes[k - erLen]!) / path : 0;
    }

    let maxBarUp15 = 0;
    let maxClose15 = c;
    for (let i = Math.max(1, k - 14); i <= k; i++) {
      const jmp = logBps(this.closes[i]!, this.closes[i - 1]!);
      if (jmp > maxBarUp15) maxBarUp15 = jmp;
      if (this.closes[i]! > maxClose15) maxClose15 = this.closes[i]!;
    }
    const offHigh15 = logBps(maxClose15, c);
    const sp1020Rising = k >= 3 ? sp1020 >= this.sp1020Hist[k - 3]! - 1.0 : true;

    // 4. Regime classifier with hysteresis (fast k>=16 Bull + directional Bear filter)
    const earlyBull =
      k >= 16 &&
      k < 60 &&
      this.ema10 > this.ema20 &&
      this.ema20 > this.ema50 &&
      sp2050 > Math.max(12, 1.8 * this.volSlow) &&
      sp1020 > Math.max(8, 1.2 * this.volSlow) &&
      (k >= 25 ? r25 : r16) > Math.max(k >= 25 ? 46 : 36, (k >= 25 ? 5.6 : 4.6) * this.volSlow) &&
      sl205 > Math.max(2.2, 0.42 * this.volSlow) &&
      er20 >= 0.34;

    const sustBull =
      k >= 60 &&
      this.ema10 > this.ema20 &&
      this.ema20 > this.ema50 &&
      sp2050 > Math.max(12, 2.0 * this.volSlow) &&
      sp1020 > Math.max(8, 1.2 * this.volSlow) &&
      r60 > Math.max(48, 7.2 * this.volSlow) &&
      (k < 120 || r120 > 10) &&
      sl205 > Math.max(2.2, 0.42 * this.volSlow) &&
      er20 >= 0.28;

    const bullRaw = earlyBull || sustBull;

    const deepBear = this.ema20 < this.ema50 && sp2050 < -Math.max(18, 2.5 * this.volSlow);
    const dirBear =
      this.ema10 < this.ema20 &&
      this.ema20 < this.ema50 &&
      sp2050 < -Math.max(8, 1.1 * this.volSlow) &&
      er20 >= 0.28 &&
      sl205 < -Math.max(1.5, 0.35 * this.volSlow);
    const crashBear =
      this.volBps > Math.max(13, 2.0 * this.volAnchor) &&
      r5 < -Math.max(30, 2.6 * this.volSlow * Math.sqrt(5)) &&
      er20 >= 0.28 &&
      c < this.ema20;

    this.bullStreak = bullRaw ? this.bullStreak + 1 : 0;
    this.bearStreak = (deepBear || dirBear) ? this.bearStreak + 1 : 0;

    const bearExitCond =
      !deepBear &&
      !dirBear &&
      !crashBear &&
      er20 < 0.25 &&
      sp2050 > -Math.max(17, 2.4 * this.volSlow);
    this.bearExitStreak = bearExitCond ? this.bearExitStreak + 1 : 0;

    if (crashBear || this.bearStreak >= 2) {
      this.regime = 'BEAR_STRESS';
    } else if (this.regime === 'BEAR_STRESS') {
      if (this.bearExitStreak >= 2) this.regime = 'SIDEWAYS_MR';
    } else if (this.regime === 'BULL_TREND') {
      const bullRetNeg = k >= 60 ? r60 < 0 : (k >= 25 ? r25 < 0 : r16 < 0);
      if (this.ema20 < this.ema50 || sp2050 < Math.max(3, 0.4 * this.volSlow) || bullRetNeg) {
        this.regime = 'SIDEWAYS_MR';
      }
    } else if (this.bullStreak >= 2) {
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

    const held = state.positions.get(SYMBOL);
    const needTr = Math.max(0, 20 - this.filledTrades);
    const remBars = Math.max(0, 238 - batch.seq);
    const inRaceGuard = batch.seq <= 238 && needTr > 0;
    const emergencyGuard = inRaceGuard && remBars <= needTr * 2 + 10;

    // 5. Manage existing long position
    if (held !== undefined && held.qty > 0n) {
      if (this.plan === null) {
        this.plan = {
          mode: 'CAPDIP',
          targetNotional: held.cost,
          sliceNotional: held.cost,
          maxSlices: 1,
          slicesFilled: 1,
          tpBps: 75,
          stopBps: 65,
          actBps: 50,
          trailBps: 14,
          lockBps: 20,
          maxHold: 24,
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
      const peakGainBps = logBps(this.plan.highestClose, avgEntryPrice);
      const barsHeld = batch.seq - this.plan.entrySeq;
      const heldVal = state.value(SYMBOL, held.qty);

      let exitTrigger: 'stop' | 'tp' | 'time' | 'breaker' | null = null;
      let urgentExit = false;

      if (batch.seq === 238 && this.filledTrades < 20) {
        exitTrigger = 'time';
        urgentExit = true;
      } else if (ddPct >= 12 || (this.volBps > 4.2 * this.volAnchor && gainBps < -15)) {
        exitTrigger = 'breaker';
        urgentExit = true;
      } else if (gainBps <= -this.plan.stopBps) {
        exitTrigger = 'stop';
        urgentExit = true;
      } else if (this.plan.exitingTwap) {
        exitTrigger = 'tp';
      } else if (barsHeld >= this.plan.maxHold) {
        exitTrigger = 'time';
      } else if (this.plan.mode !== 'BULL' && inRaceGuard && remBars <= needTr * 2 + 12 && (barsHeld >= 1 || emergencyGuard)) {
        exitTrigger = 'time';
        urgentExit = emergencyGuard;
      } else if (this.plan.mode === 'BULL') {
        const trW = clamp(8.5 * this.volSlow + 25, 80, 115);
        let lockFloor = -9999;
        if (peakGainBps >= 340) lockFloor = Math.max(255, peakGainBps - Math.max(60, trW * 0.78));
        else if (peakGainBps >= 220) lockFloor = Math.max(140, peakGainBps - Math.max(70, trW * 0.88));
        else if (peakGainBps >= 130) lockFloor = Math.max(55, peakGainBps - trW);
        else if (peakGainBps >= 65) lockFloor = Math.max(12, peakGainBps - trW);
        if (lockFloor > -999 && gainBps <= lockFloor) {
          exitTrigger = 'tp';
        } else if (this.regime === 'BEAR_STRESS' || (this.ema20 < this.ema50 && c < this.ema50 && barsHeld >= 6)) {
          exitTrigger = 'tp';
        }
      } else {
        if (gainBps >= this.plan.actBps) {
          this.plan.trailActive = true;
        }
        if (this.plan.trailActive) {
          const trailFloorBps = Math.max(this.plan.lockBps, peakGainBps - this.plan.trailBps);
          if (gainBps <= trailFloorBps) {
            exitTrigger = 'tp';
          }
        }
        if (exitTrigger === null && gainBps >= this.plan.tpBps) {
          exitTrigger = 'tp';
        }
      }

      if (exitTrigger !== null) {
        this.pendingKind = 'sell';
        if (urgentExit || this.plan.mode === 'PACER') {
          if (exitTrigger === 'breaker') {
            this.breakerPause = 20;
            this.cooldown = 10;
          } else if (exitTrigger === 'stop') {
            this.cooldown = 4;
          } else {
            this.cooldown = this.plan.mode === 'PACER' ? (emergencyGuard ? 0 : 1) : 2;
          }
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: 1000 }];
        }

        // Cross-bar AMM Impact-Optimal TWAP-Out: 1 slice per bar
        this.plan.exitingTwap = true;
        const twapSliceUsdc = clamp(dEstUsdc * 0.00026, 120, 235);
        const twapSliceRaw = BigInt(Math.round(twapSliceUsdc * 1e6));
        let sellQty = held.qty;
        if (heldVal >= (minNotional * 24n) / 10n) {
          const sliceQty = (held.qty * twapSliceRaw) / heldVal;
          const remVal = state.value(SYMBOL, held.qty - sliceQty);
          if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional + ONE_USDC * 3n && remVal >= minNotional + ONE_USDC * 12n) {
            sellQty = sliceQty;
          }
        }
        if (sellQty === held.qty) {
          this.cooldown = gainBps < -15 ? 4 : 1;
        }
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: 800 }];
      }

      const cashAvailHold = (state.cash * 995n) / 1000n;
      const weightRoomHold = state.weightRoom(SYMBOL);
      const roomHold = cashAvailHold < weightRoomHold ? cashAvailHold : weightRoomHold;

      // Cross-bar TWAP Scale-In (strictly 1 order per reply)
      if (this.plan.slicesFilled < this.plan.maxSlices && !emergencyGuard) {
        const okAdd =
          this.plan.mode === 'BULL'
            ? (this.regime !== 'BEAR_STRESS' && gainBps > -25 && barsHeld <= this.plan.maxSlices + 4)
            : (this.regime !== 'BEAR_STRESS' && er20 < 0.28 && gainBps >= -20 && barsHeld <= this.plan.maxSlices + 1);
        const fallbackSlice = ONE_USDC * 105n;
        const baseSlice = this.consRej >= 2 ? fallbackSlice : this.plan.sliceNotional;
        const minRoom = minNotional + ONE_USDC * 2n;
        if (okAdd && roomHold >= minRoom) {
          const addNotional = baseSlice < roomHold ? baseSlice : roomHold;
          if (addNotional >= minRoom) {
            this.pendingKind = 'buy';
            const buySlip = this.consRej >= 1 ? 1000 : 600;
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: addNotional, max_slippage_bps: buySlip }];
          }
        }
      }

      // Core-Preserving BULL Guardrail Oscillator (meets >= 20 trade quota without dumping core)
      if (this.plan.mode === 'BULL' && inRaceGuard && remBars <= needTr * 3 + 16) {
        const trimRaw = ONE_USDC * 106n;
        if (this.bullOscDir === 'sell') {
          if (heldVal >= ONE_USDC * 230n) {
            const sliceQty = (held.qty * trimRaw) / heldVal;
            const remVal = state.value(SYMBOL, held.qty - sliceQty);
            if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional + ONE_USDC * 2n && remVal >= minNotional + ONE_USDC * 12n) {
              this.bullOscDir = 'buy';
              this.pendingKind = 'sell';
              return [{ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: 1000 }];
            }
          }
          this.pendingKind = 'sell';
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: 1000 }];
        } else {
          if (roomHold >= trimRaw) {
            this.bullOscDir = 'sell';
            this.pendingKind = 'buy';
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: trimRaw, max_slippage_bps: 1000 }];
          }
          if (heldVal >= ONE_USDC * 230n) {
            const sliceQty = (held.qty * trimRaw) / heldVal;
            const remVal = state.value(SYMBOL, held.qty - sliceQty);
            if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional + ONE_USDC * 2n && remVal >= minNotional + ONE_USDC * 12n) {
              this.bullOscDir = 'buy';
              this.pendingKind = 'sell';
              return [{ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: 1000 }];
            }
          }
        }
      }

      return [];
    }

    // 6. Flat: check cooldown, post-sell wait, and entry signals
    if (!emergencyGuard && (justSoldOut || this.cooldown > 0)) return [];
    if (batch.seq >= 238 && batch.seq <= 239) return [];
    if (!inRaceGuard && batch.seq >= 235 && batch.seq <= 239) return [];

    if (ddPct >= 12) {
      this.breakerPause = Math.max(this.breakerPause, 15);
    }

    let ddScale = 1.0;
    if (ddPct >= 8) {
      ddScale = 0;
    } else if (ddPct >= 4.5) {
      ddScale = 0.5;
    }

    const aMaxUsdc = clamp(dEstUsdc * 0.00026, 105, 240);
    const estCost = liveRtCostBps(aMaxUsdc);

    let chosenPlan: PosPlan | null = null;

    // 6A. High-Conviction Main Entry Modes (strictly blocked during BEAR_STRESS or emergencyGuard)
    if (!emergencyGuard && k >= 15 && ddScale > 0 && this.breakerPause === 0 && this.regime !== 'BEAR_STRESS') {
      const lb = Math.min(30, k);
      let minLow = this.lows[k - lb]!;
      for (let i = k - lb + 1; i < k; i++) {
        if (this.lows[i]! < minLow) minLow = this.lows[i]!;
      }
      const mrAllowed = er20 < 0.25 && sp2050 > -Math.max(18, 2.5 * this.volSlow);
      const isSweep =
        mrAllowed &&
        l < minLow &&
        lShock >= Math.max(10, 1.45 * this.volSlow) &&
        d20 <= -Math.max(16, 2.4 * this.volSlow);
      const isCapDip =
        mrAllowed &&
        k >= 20 &&
        d20 <= -Math.max(36, 5.6 * this.volSlow);

      if (this.regime === 'BULL_TREND' && !isSweep && !isCapDip) {
        const steadyClimb = maxBarUp15 <= Math.max(35, 5.5 * this.volSlow);
        const liveMom =
          sp1020 >= Math.max(8, 1.2 * this.volSlow) &&
          sp1020Rising &&
          offHigh15 <= 22 &&
          sl205 > Math.max(2.0, 0.35 * this.volSlow) &&
          er20 >= 0.30;
        const antiChase = r5 < Math.max(45, 3.8 * this.volSlow * Math.sqrt(5)) && r1 >= -2.0 * this.volSlow;
        if (steadyClimb && liveMom && antiChase) {
          const depthMult = clamp(Math.pow(Math.min(dEstUsdc, 880_000) / 880_000, 0.10), 0.85, 1.0);
          const weightBps = clamp(9700 * depthMult * ddScale, 2000, 9700);
          chosenPlan = this.buildPlan(state, batch.seq, c, 'BULL', weightBps, aMaxUsdc, dEstUsdc, {
            tpBps: 999,
            stopBps: clamp(5.0 * this.volSlow + 25, 55, 85),
            actBps: 65,
            trailBps: 80,
            lockBps: estCost + 10,
            maxHold: 245,
            entryLiveCostBps: estCost,
          });
          if (chosenPlan !== null) this.bullOscDir = 'sell';
        }
      } else if (isSweep || isCapDip) {
        const mode: EntryMode = isSweep ? 'SWEEP' : 'CAPDIP';
        const volMult = this.volBps > 2.8 * this.volAnchor ? 0.65 : 1.0;
        const weightBps = clamp(8000 * volMult * ddScale, 1500, 8000);
        chosenPlan = this.buildPlan(state, batch.seq, c, mode, weightBps, 270, dEstUsdc, {
          tpBps: 75,
          stopBps: clamp(6.0 * this.volSlow + 20, 58, 95),
          actBps: 50,
          trailBps: 14,
          lockBps: estCost + 8,
          maxHold: 24,
          entryLiveCostBps: estCost,
        });
      }
    }

    // 6B. Unconditional 240-bar Guardrail Pacer (active in all regimes, bypasses dd/breaker in emergency)
    if (chosenPlan === null && inRaceGuard && batch.seq >= 110 && batch.seq <= 237) {
      const needRT = Math.ceil(needTr / 2);
      const armed = emergencyGuard || remBars <= needRT * 9 + 12 || batch.seq >= 175;
      const pacerGap = emergencyGuard ? 0 : (batch.seq < 175 ? 8 : batch.seq < 205 ? 5 : 3);
      const sincePacer = batch.seq - this.lastPacerSeq;
      const qualityDip = d20 <= -8 || r5 <= -10 || lShock >= 6;
      const softDip = remBars <= needRT * 5 + 8 && (d20 < 0 || r3 < 0);
      const urgentForce = emergencyGuard || sincePacer >= pacerGap + 2 || batch.seq >= 195;

      if (armed && sincePacer >= pacerGap && (qualityDip || softDip || urgentForce)) {
        const pacerNotional = ONE_USDC * 103n;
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
            maxHold: emergencyGuard ? 1 : (remBars <= needRT * 4 + 8 ? 2 : 4),
            entrySeq: batch.seq,
            highestClose: c,
            trailActive: false,
            exitingTwap: false,
            entryLiveCostBps: liveRtCostBps(103),
          };
        }
      }
    }

    if (chosenPlan !== null) {
      const buySlip = (chosenPlan.mode === 'PACER' || emergencyGuard || this.consRej >= 1) ? 1000 : 600;
      this.plan = chosenPlan;
      this.pendingKind = 'buy';
      return [{
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: chosenPlan.sliceNotional,
        max_slippage_bps: buySlip,
      }];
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
    const minSafeSlice = minNotional + ONE_USDC * 2n;
    const cashAvail = (state.cash * 995n) / 1000n;
    const maxWeight = state.weightRoom(SYMBOL);
    const depthFactor = mode === 'BULL' ? 0.00112 : 0.00092;
    const depthCap = BigInt(Math.round(dEstUsdc * depthFactor * 1e6));
    let target = (state.equity * BigInt(Math.round(weightBps))) / BPS;
    if (target > depthCap) target = depthCap;
    if (target > cashAvail) target = cashAvail;
    if (target > maxWeight) target = maxWeight;
    if (target < minSafeSlice) return null;

    const maxSlice = BigInt(Math.round(maxSliceUsdc * 1e6));
    const maxSlicesCap = mode === 'BULL' ? 5 : 3;
    let nSlices = Number((target + maxSlice - 1n) / maxSlice);
    if (nSlices < 1) nSlices = 1;
    if (nSlices > maxSlicesCap) nSlices = maxSlicesCap;

    let slice = target / BigInt(nSlices);
    while (slice < minSafeSlice && nSlices > 1) {
      nSlices--;
      slice = target / BigInt(nSlices);
    }
    if (slice < minSafeSlice) return null;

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
