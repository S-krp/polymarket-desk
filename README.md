# Polymarket Desk

A live terminal trading dashboard for **polymarket.com**, the international platform, not Polymarket US. Runs on your own computer with paper trading on by default. It needs no paid API, account, or wallet for paper mode.

![Five-minute BTC dashboard in paper mode, with live Up/Down quotes, a capped Kelly ticket, and the oracle results tape](docs/screenshots/crypto.png)

[Run locally](#run-locally) · [Dashboard tour](#dashboard-tour) · [Keyboard shortcuts](#keyboard-shortcuts)

## Run locally

Use Node.js 24+ and npm. From the repository:

```sh
nvm use                 # if you use nvm; install Node 24 first
npm ci
npm test
npm start
```

Use an interactive terminal with at least **84 columns × 25 rows**; 120 × 38 is more comfortable. The footer lists the current view's keys. Prompts use arrow keys to choose options and Enter to submit. Typing replaces a prefilled value.

The browser dashboard is optional: run `npm run build && npm run web` and open **http://127.0.0.1:8787**. Run a single instance; stop the terminal app before launching the web app. Both use the same data and loopback backend. Do not expose it through a proxy, container port, or tunnel. It has no multiuser authentication and anyone with local machine access could operate it. Outbound connections go to public market/forecast feeds, the wallet RPC, and the CLOB when live is enabled.

Copy `.env.example` to `.env` only if you want to customize settings:

| Variable | Purpose |
| --- | --- |
| `PORT` | Loopback port, default 8787. |
| `DATA_DIR` | Local directory for orders and notes (`desk.json`) and encrypted wallet (`wallet.json`); default `./data`. |
| `POLYGON_RPC_URL` | Polygon mainnet RPC (chain 137). Defaults to viem's Polygon RPC; change it if the shared endpoint is unavailable. |
| `POLYMARKET_PRIVATE_KEY` | Optional existing signer from the local process environment, used only if no local keystore exists. Prefer the encrypted wallet; never commit a key. |
| `POLYMARKET_WALLET_ADDRESS` | Optional existing account/funder address for the environment signer; defaults to the signer's EOA. Set the actual Deposit Wallet address for an already deployed Deposit Wallet. |

## Dashboard tour

All seven views were captured in paper mode with public market data, an example research note, one simulated fill, and no wallet configured.

### 1. Kelly

Enter a probability and limit price to see raw and fee-adjusted edge, the Kelly fraction, and the capped stake alongside live order book depth.

![Kelly sizing ticket, live CLOB depth, and price history](docs/screenshots/kelly.png)

### 2. Research

Review market activity and price history, size a thesis, and save timestamped notes. This desk does not submit orders.

![Market intelligence view with a thesis sizing ticket, research log, and recent trades](docs/screenshots/research.png)

### 3. Five-minute crypto

Watch the active window countdown, Up/Down quotes, oracle opening reference, and recent results. The ticket shows the stake after spend and risk caps.

![Five-minute BTC window with bid and ask prices, countdown, and recent oracle results](docs/screenshots/crypto.png)

### 4. Weather

Compare Open-Meteo ensemble frequencies with the Yes order book for each temperature bucket. The view shows the settlement station, net edge, and capped stake.

![Weather forecast and Yes order book for each NYC temperature bucket](docs/screenshots/weather.png)

### 5. Ledger

Review paper and live orders, including mode, cost, status, and P&L when available.

![Execution ledger showing a simulated BTC fill](docs/screenshots/ledger.png)

### 6. Wallet

Manage the local encrypted Polygon keystore and check pUSD and POL balances when a wallet is configured.

![Polygon wallet view before a keystore has been created](docs/screenshots/wallet.png)

### 7. Risk

Review the bankroll, minimum net edge, per-bet limit, and daily loss cap. Edit these settings in paper mode.

![Risk settings showing bankroll, edge threshold, per-bet limit, and daily cap](docs/screenshots/risk.png)

### Keyboard shortcuts

| Where | Keys |
| --- | --- |
| Any view | `1` Kelly · `2` Research · `3` Crypto · `4` Weather · `5` Ledger · `6` Wallet · `7` Risk |
| Any view | `l` switch paper/live (enabling live requires confirmation) · `Ctrl+L` disable live · `x` stop automation · `?` toggle help · `q` quit |
| Prompts | Arrow keys select an option · `Enter` confirms · `Esc` cancels |
| Kelly | `f` search · `m` choose market · `o` choose outcome · `e` edit inputs · `p` place limit · `a` arm automation |
| Research | `f` search · `m` choose market · `o` choose outcome · `e` edit probability · `n` write note |
| Crypto | `[` / `]` cycle assets · `o` choose side · `e` edit estimate and spend · `p` trade · `a` arm window rule |
| Weather | `[` / `]` cycle events · `p` buy bucket · `a` arm strongest-bucket rule |
| Ledger | `c` cancel open order |
| Wallet | `g` generate · `i` import · `u` unlock · `k` lock · `b` refresh balances · `v` export · `t` transfer · `s` set up approvals |
| Risk | `e` edit bankroll, edge threshold, per-bet limit, and daily loss cap |

## Desks

- **Kelly desk** — choose a market and outcome, enter a probability, bankroll, and limit price. See raw and fee-adjusted edge, the full Kelly fraction, and the capped stake. Only one Kelly limit may be open in each execution mode.
- **Research desk** — search by title, market slug, or Polymarket event link. Inspect order book, 24-hour volume and price change (first outcome), selected outcome history, and recent trades. Size the thesis with Kelly and write timestamped notes stored by market. Research doesn't submit orders.
- **5-minute crypto** — BTC, ETH, SOL, XRP, DOGE, HYPE and BNB. Find the current window, watch the countdown and live Up/Down quotes, and compare Polymarket's oracle opening reference with Coinbase spot (an informational proxy, **not** the settlement feed). The previous 12 available windows comprise the results tape and simple Up/Down base rates; unresolved entries do not count. A winning share pays $1 only after official resolution.
- **Weather desk** — discovers current/next-day daily highs on Gamma for configured settlement stations (NYC, Chicago, Miami, Seattle, Atlanta, London, Amsterdam, Paris, Tokyo, Seoul). It checks the market rules for the station code, bins each complete Open-Meteo GFS ensemble member's local-day maximum into the exact market buckets, and compares the frequency with the Yes ask. This is an uncalibrated model, not proof of edge: gridded hourly forecasts can differ from observed settlement highs, and ensemble members are correlated. Unsupported stations or unverified rules do not get a signal.

Sources: [Kelly / Polymarket Scans](https://x.ai/bot/x_TnIafQbUyz5XbDGMz20) (unavailable directly; used the [directory](https://hft.md/grok-bots/) listing), [Polly](https://x.ai/bot/MvgLJbHeHFjc7J9D419_J), and [Poly](https://x.ai/bot/SsueZlvfIofQlAnhk_bod). Weather research: [GFS ensemble weather bot](https://github.com/suislanchez/polymarket-kalshi-weather-bot) compares ensemble probabilities against prices and sizes with fractional Kelly; [PolyWeather](https://github.com/yangyuan-zhen/PolyWeather) emphasizes settlement-station observations. This project uses those ideas, not their code, and does not claim their signal calibration. Forecast source: [Open-Meteo Ensemble API](https://open-meteo.com/en/docs/ensemble-api).

### Pricing, fills and risk

Gamma supplies discovery and per-market fee schedules, CLOB supplies books and price history, and Data API supplies recent trades. Both dashboards subscribe directly to the [public CLOB market WebSocket](https://docs.polymarket.com/api-reference/wss/market); the order engine always reads a fresh REST snapshot instead of trusting displayed prices.

The [official fee schedule](https://docs.polymarket.com/trading/fees) defines the taker charge `shares × rate × price × (1 − price)`. The rate is read from [market metadata](https://docs.polymarket.com/market-data/market-details#trading-fees), not guessed from a category. If metadata explicitly says no fees, the rate is zero; an unknown fee schedule blocks sizing and execution. Maker fees are zero, but the calculator conservatively treats buys as taker trades. All-in cost per share is `c = price + taker fee per share`; raw edge is `p − price`, net edge is `p − c`, full Kelly is `max(0, (p − c)/(1 − c))`, and stake is bankroll times that fraction. Net edge must **strictly exceed** the configured threshold (8 points by default; can be raised).

The displayed stake and the server's order sizing cap full Kelly at the bankroll, per-bet limit, remaining risk room, and any lower ticket spend limit. The server recalculates against fresh quotes and the current ledger for every manual or automated order. Paper fills require sufficient displayed ask liquidity at or inside the price limit; this is a conservative fill model, not exchange queue simulation. An unfilled Kelly order rests locally and is rechecked. After the scheduled end, the desk polls for resolution about every 10 seconds, bypassing Gamma's CDN cache and checking the official CLOB market if Gamma hasn't reported the result. It never settles from Coinbase or closing quotes. The ledger separates paper and live P&L. Live P&L estimates use conservative costs, not account statements. Check actual orders, fills and payouts in your Polymarket account; the desk does not redeem winning positions automatically.

The risk engine reserves the full cost of all unsettled exposure, applies one per-bet cap across the trading desks, and counts **gross** realized losses since midnight UTC without netting winnings. It rejects orders that could combine to exceed the daily cap. When the loss cap is hit, the engine disarms automation and attempts to cancel outstanding live desk orders. Unknown live responses fail closed and retain their reserves. If a live order cannot be reconciled, inspect its status via Polymarket before considering any further trading; the app does not automatically release an ambiguous reserve. Do not share the wallet with another bot or trade on it outside this app, or run more than one instance. External fills are not counted in the local loss ledger.

### US geoblock

Polymarket.com blocks live trading from the United States. Its geoblock API returned `{"blocked":true,"country":"US"}` in our check. The app refuses to enable live mode or place live orders from a blocked location and has no workaround. Paper mode is still available.

### Wallet and live mode

1. Run paper tests. For **live crypto and weather**, settle at least one paper order in that desk before starting live there. The app always starts in paper; automation rules are not saved or rearmed on restart.
2. In **Wallet**, generate a new EOA or import an existing private key into the local scrypt/AES Web3 V3 keystore. Unlock with your password. The password and plaintext key are not written to disk or sent to external services. While unlocked, signing uses the key in memory. Export is explicit, password-confirmed, and clears from the UI after 20 seconds or navigation. Back up the encrypted file and password separately; do not share the plaintext key.
3. If you elect to fund it, use **Polygon** mainnet only (137): send [pUSD trading collateral](https://docs.polymarket.com/concepts/pusd) to the displayed wallet address and provide some **POL for gas**. Check both balances and use **Set up approvals**, which uses the official SDK's `setupTradingApprovals()` for the exchange approvals and may spend POL. An EOA uses signature type **0**: the SDK is passed the signer address as the wallet, so it does not deploy a Deposit Wallet. If using an established Deposit Wallet with an environment signer, supply its address, already funded and approved; the SDK resolves signature type **3**. The SDK performs L1 signing and derives L2 credentials locally. See [wallets and auth](https://docs.polymarket.com/trading/wallets-auth) and [TypeScript SDK](https://docs.polymarket.com/getting-started/typescript).
4. Set risk limits, then explicitly **Enable live**. The application checks Polymarket's geoblock endpoint and does not send orders from a blocked location. A real manual order needs its own confirmation. To enable auto-ordering, separately arm a rule on the desk: one Kelly order at your entered limit; repeat the chosen crypto side/probability once per eligible 5-minute window; or one strongest eligible weather bucket for the selected event. Crypto and weather live buys are fill-or-kill with a maximum execution price and spend. No external signals or trades are hidden behind activation.
5. **Disable live** (terminal: **Ctrl+L**) is the kill switch, which also disarms automation and attempts to cancel tracked live orders. It remains available while an order request is pending. Check for any remaining live orders in the ledger and at the exchange before closing the app or locking the wallet; a program exit cannot guarantee cancellation. A wallet transfer requires a validated Polygon recipient and amount, a preview, password re-entry, and an explicit send confirmation. Transfers are on-chain and can spend POL gas even though order execution is in paper mode.

Tests are offline and do not sign or submit orders, approvals, or transfers. The terminal or browser dashboard and public feeds can be verified in paper mode without funding any wallet.
