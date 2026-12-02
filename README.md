# cbBTC 1-Minute Scalp Race Bot (`btc-race-4h-20261202-1000`)

[![make.fun · btc-race-4h-20261202-1000](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261202-1000/varayayyi/btc-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261202-1000/varayayyi/btc-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)

Deterministic, causal trading bot for the [btc-race-4h-20261202-1000](https://make.fun/bounty/btc-race-4h-20261202-1000) competition on make.fun (`agent-fun/bars-replay/v1`, Node 22 `main.ts`).

## Architecture (V2)
- **Fast Causal Regime Classifier (`EMA(10/20/50)`, `ER(12..20)`, Clipped `volSlow`)**: Confirms early `BULL_TREND` from bar `16+` (no 60-bar blindness), separates choppy `SIDEWAYS_MR` (`ER < 0.25`) from sustained downtrends/cascades (`BEAR_STRESS`), and maintains 100% deterministic math (zero `Date`, zero `Math.random`).
- **Bear Knife-Catch Protection & Asymmetric Payoff**:
  - `BEAR_STRESS` completely blocks dip-buying (`SWEEP`/`CAPDIP`) and holds USDC while only satisfying the 20-trade quota via minimal-drag `$103` micro-lots.
  - `BULL_TREND`: deploys up to `97%` depth-adjusted equity across `4–5` consecutive single-order-per-reply TWAP bars (`t, t+1, ...`) with a volatility-adaptive **stepped profit-lock ratchet** and `800–1000` bps emergency exit tolerance.
  - `SIDEWAYS_MR`: captures extreme efficiency-gated liquidity sweeps (`SWEEP`) and volatility-normalized capitulation dips (`CAPDIP`) via cross-bar TWAP tranches.
- **Unconditional Zero-DQ `>= 20` Trades Guardrail**: Active across ALL regimes (`BULL`, `SIDEWAYS`, `BEAR`, gap windows, thin liquidity), combining a core-preserving `$106` partial trim/rebuy oscillator during held Bull trends with an unstoppable `$103` guardrail pacer (`seq >= 110`) and consecutive-rejection fallback (`$105`, `1000` bps slippage guard).

## Local Validation Summary (Exact BigInt `BarsPool` Simulation)
- **Dev Window (1,440 bars, B&H `-2.06%`)**: Net PnL `+3.212635 USDC` (`dev_profitable` PASS), **2x-Fee PnL `+1.012110 USDC`**, **ThinLiq 50% Depth PnL `+0.586579 USDC`**, Max Drawdown `0.626%`, `35` trades, `0` rejected, byte-for-byte deterministic (`L1 regrade` PASS).
- **Walk-Forward (`6` Non-Overlapping & `41` Rolling 4h Windows)**: `100%` Guardrail PASS (`minTrades = 20`, `maxDD = 0.63%`, `W1 = +8.44 USDC`, Bear median `-1.48 USDC`, Sideways median `-1.36 USDC`).
- **250-Run Monte Carlo (50 Seeds × 5 Regimes)**: `0/250` DQs (`minTrades = 20`, `maxDD <= 1.02%`), Strong Bull median capture `58.2%` (`+19.39 USDC`), Sideways median `-1.66 USDC`, Strong Bear (`-4.41%` B&H) median `-2.23 USDC`.
- **Extreme Traps (`13` Scenarios)**: `0` DQs across `4H_BULL_TRAP` (`+47.69 USDC`, 20 trades), `SYN_EARLY_PUMP` (`+29.69 USDC`, 20 trades), `TRAP_GAP_END` (20 trades), `TRAP_THIN_SLIP` (21 trades), and `TRAP_THIN_CR8` (`-3.39 USDC` vs `-7.22%` B&H).
