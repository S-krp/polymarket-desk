# Polymarket US Desk

A standalone Node.js desk for **Polymarket US**. It does not change or talk to the existing international desk. Both clients are local, start in paper mode, and need no funding or account for public data.

## Run

Use Node.js 24+ from the repository root:

```sh
nvm use
npm ci
npm test
npm run us                         # interactive terminal, 100×35 recommended
npm run us:build && npm run us:web  # open http://127.0.0.1:8788
```

Run **one** instance per data directory. The desk binds to loopback and is single-user; do not expose it through a proxy, port forward, or tunnel. Its separate local ledger and notes default to `./data/us/desk.json`. Existing top-level `npm start`, `npm run build`, and `npm run web` still run the international desk.

| Optional environment variable | Description |
| --- | --- |
| `US_PORT` | Web port (8788). Terminal uses an ephemeral port. |
| `US_DATA_DIR` | Override the US desk's state directory. Never point this at international data. |
| `POLYMARKET_KEY_ID`, `POLYMARKET_SECRET_KEY` | Approved US developer key ID and base64 Ed25519 secret. Optional for paper REST, required for US market streaming or live trading. Store these in your private environment, not in git or the browser. |

Use `us/env.example` as a reference for the optional root `.env`. Read-only socket subscriptions never enable execution. No Polygon keys, wallet funder, or international geoblock lookup are used.

## Workspace

- **Kelly:** find a market, choose a side, enter your probability and optional bankroll/spend cap, and place a market or limit order. Fee-adjusted edge must strictly exceed 8 points by default. The default stake is 15% of full Kelly before hard caps. Only one Kelly limit can rest; multiple filled lots in the same market are allowed.
- **Research:** book, traded notional when available, venue price history, recent trade stream or latest public REST print, and timestamped notes. A note can include a forecast; binary settled forecasts contribute to the Brier score. Fractional settlements are not counted as binary outcomes.
- **5-minute crypto:** discovers US five-minute series and reads their scheduled current and next events. A countdown, depth, price-to-beat, and timestamped reference index accompany the active window. A listed but unopened window is not tradable. An asset without an active five-minute listing never falls back to another horizon. The results tape only scores officially resolved binary windows returned by discovery; base rates describe that sample, not every window.
- **Strategies:** the six named momentum/odds/reversion entries, plus 1¢, 97–99¢ and depth-imbalance ideas. Arming requires an explicit action and an estimate for the strategy's chosen side. Entries obey the remaining-seconds window, edge and money limits; there is no one-trade-per-window rule. Paper runs first. RSI, momentum, SMA spread and depth skew are available; the reference-index feed supplies tick counts, not traded volume, so it is not used to fabricate a VWAP.
- **Weather:** today's or tomorrow's discovered daily high markets using verified NWS CLI station/bucket rules and GFS ensembles from Open-Meteo. The forecast is a model frequency, not verified edge. Unverified rules, incomplete ensembles, and empty books do not generate trades. Rain and low temperature contracts are not covered.
- **Ledger and risk:** each lot tracks its own side, size, entry, fee, and P&L. Cash-out walks the live bid book up to available depth and realizes net proceeds after fees. Crypto lots can have take-profit and stop-loss thresholds, checked on the server once per tick with an executable fresh quote. The paper equity curve shows starting virtual bankroll plus realized P&L. There are 20 open-lot/working-order slots in each mode. The circuit breaker counts gross losses per UTC day without applying winnings to the loss budget. **Kill** disarms all automation and live mode, cancels working paper tickets, and attempts to cancel all known live orders; it latches until reset.

Terminal: `1–6` switch desks, `s` search or choose an asset, `m` choose a market/event, `o` select an outcome, `e` edit, `p` place, `n` add a note, `a` arm/disarm a strategy, `c` cash out, `d` cancel, `l` switch mode, `x` kill/reset, `q` exit.

## Pricing and live execution

US uses the official [public Gateway](https://docs.polymarket.us/api-reference/markets/get-market-book) and [market WebSocket](https://docs.polymarket.us/api-reference/websocket/markets). US WebSocket handshakes **require** Ed25519 credentials, so no-key paper mode polls public REST. Both clients prefer authenticated WS snapshots up to 15 seconds old, and show the real age of REST snapshots up to 30 seconds old, measured from the exchange timestamp rather than the poll. For No/Down, the YES venue book is complemented and the bid/ask sides swapped. Before any order or cash-out the engine requests a REST book without using its display cache; the venue's CDN can still return a cached snapshot. Paper accepts books up to 30 seconds old; live requires 15 seconds or less and refuses older, missing, or closed books without sending an order.

Display polling shares one REST snapshot per visible market across clients on the same local server. A rate-limited gateway is shown with a retry countdown; the desk respects `Retry-After` with jitter and will not use a cached display quote to place an order during the cooldown.

Paper buys walk the lowest asks first; paper sells start with the highest bids. Resting paper limits are full-fill-only book simulations, not a matching-engine queue model. Live “market” tickets use a **marketable fill-or-kill limit** at the last eligible price so execution is immediate or canceled without exceeding the absolute spend/slippage cap. Live limits are GTC. Live P&L is booked from verified aggregate quantity, price and commission; partial working orders keep their full reserve until terminal status. The [US fee schedule](https://docs.polymarket.us/fees) lists a standard API taker coefficient of **0.0695** in `contracts × coefficient × price × (1 − price)`. Sizing and paper use the gross taker formula and do not assume rebates. Live uses the reported aggregate commission rather than the paper estimate.

1. Obtain your own [US developer key](https://docs.polymarket.us/api-reference/authentication) after US account verification. Review eligibility and market-specific [restrictions](https://docs.polymarket.us/learn/trading/access-and-limits/trading-restrictions); only trade if authorized. The desk verifies credential/account access on the official API, not geography using the unrelated international endpoint. The venue enforces trading eligibility; a read-only account response is not proof that every market is permitted.
2. Start in paper, set limits, and trade without keys if desired. A completed paper position in the same desk is required before live crypto or weather entries. To opt in, use **Risk → Enable live** (terminal: `l`) and type `ENABLE LIVE`. Each manual live entry and exit requires its own confirmation. Strategies require a separate live arm confirmation.
3. Use a dedicated account. This desk forbids unknown external working orders, compares the selected US market's net exchange position to its own lots, and rejects opposite-side live lots that the exchange would offset. An ambiguous response keeps its reserve. Do not edit or delete the ledger to clear a live ambiguity; inspect the official account and reconcile before continuing.

The test suite signs with ephemeral test material and uses mocked live HTTP and market WS responses. Public REST and paper execution can be verified without making exchange orders. No real orders or funding are required to run the suite.

## Sources

Third-party repositories were read only, without installing, executing or importing their code or dependencies.

| Source | Contribution |
| --- | --- |
| [dexorynlabs/polymarket-trading-bots](https://github.com/dexorynlabs/polymarket-trading-bots) | Best-price-first, bounded immediate execution, and the 1¢ / near-resolution signals. No external wallet-following code or claims of profit. |
| [suislanchez/polymarket-kalshi-weather-bot](https://github.com/suislanchez/polymarket-kalshi-weather-bot) | 15% Kelly, forecast calibration, 20-lot paper bankroll and equity, and crypto indicators. |
| [tarpboi/Prediction-Markets-Trading-Bot-Toolkits](https://github.com/tarpboi/Prediction-Markets-Trading-Bot-Toolkits) | Isolated execution and signing, guarded dry run, reserved cost and a strategy menu adapted to the verified venue data. |
| [radioman/polymarket-arbitrage-trading-bot](https://github.com/radioman/polymarket-arbitrage-trading-bot) | Six rules, entry windows, TP/SL. Its one-bet cap, WebRTC bundle and referrals are excluded. |
| [S-krp/polymarket-desk](https://github.com/S-krp/polymarket-desk) | Existing math, virtual and live risk semantics, workspaces and weather model helper. |

[PolyWeather](https://github.com/yangyuan-zhen/PolyWeather) was an additional read-only reference for station-based forecasting. Copy/whale-following, cross-venue arbitrage, sports automation and resting market making are not enabled; they would need data or inventory controls beyond this US desk. The limited source review is not a security audit or a recommendation to run outside bots.
