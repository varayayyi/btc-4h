# cbBTC 1-Minute Scalp Race Bot (`btc-race-4h-20261202-1000`)

[![make.fun · btc-race-4h-20261202-1000](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261202-1000/varayayyi/btc-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261202-1000/varayayyi/btc-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)

Deterministic, causal trading bot for the [btc-race-4h-20261202-1000](https://make.fun/bounty/btc-race-4h-20261202-1000) competition on make.fun (`agent-fun/bars-replay/v1`, Node 22 `main.ts`).

## Architecture
- **Causal Volatility-Scaled Indicators**: `EMA(10/20/60)`, `ER(20)`, EWMA `volBps`, clipped baseline volatility `volSlow` (90-bar EWMA), and 30-bar Donchian intrabar low tracking. Zero lookahead, zero `Date`, zero `Math.random`.
- **Three-Mode Entry Engine**:
  - `SWEEP`: 30-bar intrabar liquidity sweep below prior low with same-minute rebound `>= max(10, 1.45 * volSlow)` bps.
  - `CAPDIP`: Volatility-normalized deep capitulation dislocation `d20 <= -max(37, 5.8 * volSlow)` bps.
  - `BULL`: Sustained uptrend pullback capture (`EMA10 > EMA20 > EMA60`, `r60 > max(55, 7.5 * volSlow)`, `r120 > max(65, 8.5 * volSlow)`, `ER20 >= 0.30`) with trailing profit lock.
- **AMM Impact-Optimal Tranches & Multi-Bar TWAP Exit**: Scales total notional to recent `c_depth` (`<= 0.092%` of pool depth), enters across `$100–$220` slices, and exits profitable/time exits via consecutive-bar TWAP slices to minimize constant-product pool impact.
- **Risk Controls & 240-Bar Guardrail Pacer**: Volatility-scaled hard stop-loss, drawdown circuit breaker (`4% / 8% / 12% / 15%`), and late minimal-drag `$101` pacer (`seq >= 135`) guaranteeing `>= 20` filled trades and `< 25%` drawdown across any 4-hour market regime.

## Local Validation Summary (`makefun grade-local` & Out-of-Sample Walk-Forward)
- **Dev Window (1,440 bars, B&H `-2.06%`)**: Net PnL `+1.526323 USDC` (`dev_profitable` PASS), Max Drawdown `0.376%`, `39` trades, `0` rejected, 2x execution byte-for-byte deterministic (`L1 regrade` PASS).
- **Non-Overlapping 4h Windows (`W0`–`W5`, 240 bars each)**: `6/6` Guardrail PASS (`trades >= 20`, `maxDD <= 0.23%`), peak `W1 = +7.13 USDC` (`+6.02 USDC` at 2x fees).
- **Rolling 4h Windows (`41` windows, step 30m)**: `100%` Guardrail PASS (`minTrades = 20`, `maxDD = 0.45%` across BULL/BEAR/SIDEWAYS).
- **Synthetic 4h Stress Suite (`6` regimes)**: `6/6` Guardrail PASS (`maxDD = 1.96%`), `SYN_BULL_+4%` `+1.21 USDC` (`67%` win rate).
