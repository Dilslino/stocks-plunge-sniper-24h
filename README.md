# stocks-plunge-sniper-24h

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Dilslino/stocks-plunge-sniper-24h/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Dilslino/stocks-plunge-sniper-24h/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

Plunge-sniper bot for the [make.fun stocks race](https://make.fun/c/stocks-race-24h-20261202-0400?ref=5548afh3): it trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain bars, long only, starting from $1,000 USDC.

## Strategy

Buy a sharp plunge only once it has stopped falling, then take profit in two steps and cut the loss short.

- **Entry:** trailing 10-bar return ≤ −40 bps **and** trailing 3-bar return ≥ 0 (the plunge, then stabilisation). No chasing a falling knife. 15-bar cooldown after each full exit so a failed bounce is not re-bought immediately.
- **Size:** 25% of equity per entry; one scale-in of 10% if the symbol plunges again while held, capped at 35% of equity in any one symbol.
- **Exit:** sell half at +100 bps, sell the rest at +120 bps, stop out at −80 bps, or time-stop after 60 bars (1 hour — the bounce fades after that).
- **Why this shape:** on the dev window the stocks drift slowly upward while 1-minute noise is large, and every round trip costs ~30 bps in fee + slippage before price impact — frequent trading loses to fees (every actively-trading house baseline ends deep negative on dev). The bounce after a fast drop is the edge that survives the fee, so the bot trades rarely and holds up to 2 hours.

The bot is deterministic: float64 closes, no clock, no environment, no randomness. Every decision comes from the bars the harness sent; entry prices come from the fills it reports.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's `agent-fun/bars-replay/v1` SDK shim

## Dev grade (local)

Graded with the kit's `grade-local` on the frozen 24h dev window (1 Dec 04:00 UTC – 2 Dec 04:00 UTC), `--driver process` (the VM has no Docker daemon):

- **net PnL +7.192955 USDC** (return +0.72%, 90% interval +1.79 .. +13.19 USDC)
- **25 trades** over 3 symbols (NVDAX +4.79, TSLAX +1.81, QQQX +0.60, SPYX 0), win rate 0.64
- **max drawdown 0.35%**, fees 5.53 USDC (net PnL at 2x fees still +1.66 USDC)
- guardrails met; L1 regrade reproduced byte for byte; `result_sha256 bb016c558b8369e267f1d5209ab7928f58a57dc3f0f132edabcb37f8cfc395e1` (stable across repeated runs; the server's hash will differ — it grades under Docker with Node 22.23.4, this VM runs Node 24.22.1)
