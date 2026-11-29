import { emitKeypressEvents } from 'node:readline';
import { createDesk } from './server.js';
import { assets, defaults, sizedKelly } from './desk.js';
import { cash } from './terminal-format.js';
import { createLiveStop } from './terminal-shutdown.js';

const input = process.stdin;
const output = process.stdout;
if (!input.isTTY || !output.isTTY) {
  console.error('Run npm start in an interactive terminal. For the optional browser UI: npm run build && npm run web.');
  process.exit(1);
}

const tabs = ['kelly', 'research', 'crypto', 'weather', 'ledger', 'wallet', 'settings'];
const names = { kelly: 'KELLY', research: 'RESEARCH', crypto: '5-MIN CRYPTO', weather: 'WEATHER',
  ledger: 'LEDGER', wallet: 'WALLET', settings: 'RISK' };
const titles = { kelly: 'Kelly sizing & execution', research: 'Market intelligence', crypto: 'Five-minute crypto',
  weather: 'Temperature signal', ledger: 'Execution ledger', wallet: 'Local Polygon wallet', settings: 'Risk settings' };
const theme = { ink: [222, 235, 229], muted: [133, 162, 152], mint: [126, 249, 191], aqua: [121, 216, 223],
  orange: [255, 172, 126], line: [54, 85, 76], surface: [14, 24, 24], highlight: [31, 64, 52], amber: [240, 213, 130] };
const fg = n => '\x1b[38;2;' + theme[n].join(';') + 'm';
const bg = n => '\x1b[48;2;' + theme[n].join(';') + 'm';
const styl = (text, color = 'ink', bold = false) => (bold ? '\x1b[1m' : '') + fg(color) + text + '\x1b[22m' + fg('ink');
const safe = value => String(value ?? '—').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
const plain = text => text.replace(/\x1b\[[0-9;]+m/g, '');
const clip = (text, width) => {
  const chars = Array.from(safe(text));
  return chars.length > width ? chars.slice(0, Math.max(0, width - 1)).join('') + '…' : chars.join('');
};
const pad = (x, n) => x + ' '.repeat(Math.max(0, n - Array.from(plain(x)).length));
const p = n => n == null ? '—' : (n * 100).toFixed(1) + '%';
const pp = n => n == null ? '—' : (n >= 0 ? '+' : '') + (n * 100).toFixed(2) + 'pp';
const cents = n => n == null ? '—' : Number((n * 100).toFixed(2)) + '¢';
const time = ms => ms ? new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
const chart = values => {
  const bars = '▁▂▃▄▅▆▇█';
  if (values.length < 2) return '—';
  const min = Math.min(...values), max = Math.max(...values);
  return values.map(x => bars[Math.max(0, Math.min(7, Math.round((x - min) / (max - min || 1) * 7)))]).join('');
};
const metric = (name, value, tone = 'mint') => styl(name, 'muted') + '  ' + styl(value, tone, true);
const rule = (n, char = '─') => char.repeat(Math.max(0, n));

function box(title, rows, width) {
  const name = ' ' + clip(title.toUpperCase(), width - 5) + ' ';
  return [
    styl('╭──', 'line') + styl(name, 'aqua', true) + styl(rule(width - 4 - name.length) + '╮', 'line'),
    ...rows.map(text => styl('│ ', 'line') + pad(text, width - 4) + styl(' │', 'line')),
    styl('╰' + rule(width - 2) + '╯', 'line'),
  ];
}

function columns(left, right, width) {
  const leftWidth = Math.floor((width - 2) * .55);
  const rightWidth = width - 2 - leftWidth;
  const a = left(leftWidth), b = right(rightWidth);
  return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => pad(a[i] ?? '', leftWidth) + '  ' + (b[i] ?? ''));
}

function humanRows(grid, widths) {
  return grid.map((row, i) => row.map((v, j) => {
    const [value, color] = Array.isArray(v) ? v : [v, i ? 'ink' : 'muted'];
    return pad(styl(clip(value, widths[j] - 1), color, !i), widths[j]);
  }).join(''));
}

const desk = await createDesk({ port: Number(process.env.PORT ?? 8787), dist: null });
const server = desk.start({ quiet: true });
try {
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
} catch (e) {
  console.error(e.code === 'EADDRINUSE' ? 'Port already in use. Stop the other desk (or set PORT to a free port).' : 'Could not start the local desk.');
  process.exit(1);
}
const origin = 'http://127.0.0.1:' + server.address().port;
let state = { mode: 'paper', settings: defaults, wallet: {}, limits: {}, trades: [] };
let view = 'kelly', asset = 'BTC', event, slug, outcome, search = '', found, marketInfo, crypto, weather, events, notes, balances;
let config = { probability: 65, limit: null, bankroll: null, side: 'Up', spend: 10 };
let notice = 'Paper mode is active. Press ? for keyboard help.', prompt, busy = false, help = false, quit = false, secret;
let exiting = false;
const liveStop = createLiveStop(() => api('/mode', { confirm: 'PAPER' }));
const stoppingMessage = 'Disabling live and canceling tracked open orders…';
let liveKey, socket, wsOpen = false, wsData = {}, wsLast = 0, polling = false;

async function api(path, payload) {
  const response = await fetch(origin + '/api' + path, payload === undefined ? { signal: AbortSignal.timeout(30000) } : {
    method: 'POST', signal: AbortSignal.timeout(90000),
    headers: { origin, 'content-type': 'application/json', 'x-desk-token': state.token }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Request failed.');
  return result;
}

function subscribe(ids) {
  const key = ids.join(',');
  if (key === liveKey && socket && (socket.readyState === 0 || (socket.readyState === 1 && Date.now() - wsLast < 35000))) return;
  liveKey = key;
  const old = socket;
  socket = undefined; wsData = {}; wsOpen = false;
  old?.close();
  if (!key) return;
  const ws = new WebSocket('wss://ws-subscriptions-clob.polymarket.com/ws/market');
  socket = ws;
  const val = n => +n > 0 && +n < 1 ? +n : null;
  ws.onopen = () => {
    if (socket !== ws) return;
    wsLast = Date.now();
    wsOpen = true;
    ws.send(JSON.stringify({ assets_ids: ids, type: 'market', custom_feature_enabled: true }));
  };
  ws.onmessage = ({ data }) => {
    if (socket !== ws) return;
    wsLast = Date.now();
    let messages;
    try { messages = JSON.parse(data); } catch { return; }
    for (const m of Array.isArray(messages) ? messages : [messages]) {
      if (m.event_type === 'price_change') for (const q of m.price_changes ?? []) {
        wsData[q.asset_id] = { bid: val(q.best_bid), ask: val(q.best_ask) };
      }
      if (m.event_type === 'best_bid_ask') wsData[m.asset_id] = { bid: val(m.best_bid), ask: val(m.best_ask) };
      if (m.event_type === 'book') {
        const [bids, asks] = ['bids', 'asks'].map(side => (m[side] ?? []).map(r => val(r.price)).filter(x => x != null));
        wsData[m.asset_id] = { bid: bids.length ? Math.max(...bids) : null, ask: asks.length ? Math.min(...asks) : null };
      }
    }
  };
  ws.onclose = () => { if (socket === ws) { socket = undefined; wsOpen = false; wsData = {}; } };
}

async function poll(force = false) {
  if (polling || quit) return;
  polling = true;
  const tab = view;
  try {
    state = await api('/state');
    if (tab === 'kelly' || tab === 'research') {
      if (!found) found = await api('/markets?q=' + encodeURIComponent(search));
      if (!slug && found.length) slug = (found.find(m => m.accepting && m.outcomes.length) ?? found[0]).slug;
      if (!slug) return;
      const selected = slug;
      const depth = await api('/market/' + selected + '?outcome=' + (outcome ?? ''));
      if (selected !== slug || view !== tab) return;
      marketInfo = depth;
      subscribe(depth.market.outcomes.map(o => o.id));
      if (tab === 'research') notes = await api('/notes/' + selected);
    } else if (tab === 'crypto') {
      const symbol = asset;
      const value = await api('/crypto/' + symbol);
      if (symbol !== asset || view !== tab) return;
      crypto = value;
      subscribe(value.market?.outcomes.map(o => o.id) ?? []);
    } else if (tab === 'weather') {
      if (!events || force) events = await api('/weather');
      event ??= events[0]?.slug;
      if (!event) return;
      const selected = event;
      const value = await api('/weather/' + selected);
      if (selected !== event || view !== tab) return;
      weather = value;
      subscribe(value.buckets.map(b => b.outcome).filter(Boolean));
    } else {
      subscribe([]);
      if (tab === 'wallet' && state.wallet.address && (force || !balances || Date.now() - balances.at > 30000)) {
        balances = { value: await api('/wallet/balances').catch(() => null), at: Date.now() };
      }
    }
  } catch (e) { if (view === tab) notice = e.message; }
  finally { polling = false; render(); }
}

function look() {
  if (view === 'crypto') {
    const m = crypto?.market;
    const index = m?.outcomes.findIndex(o => o.name === config.side) ?? -1;
    const o = index >= 0 ? m.outcomes[index] : null;
    const price = (o && wsData[o.id] ? wsData[o.id].ask : crypto?.books[index]?.asks[0]?.price);
    return { m, o, price, calc: calc(m?.rate, price, undefined, config.spend) };
  }
  const m = marketInfo?.market, o = m?.outcomes.find(x => x.id === marketInfo?.selected);
  const q = o && wsData[o.id];
  const price = (view === 'kelly' ? config.limit : null) ?? ((q ? q.ask : marketInfo?.book?.asks[0]?.price) ?? o?.price);
  return { m, o, price, calc: calc(m?.rate, price, view === 'kelly' ? config.bankroll ?? undefined : undefined) };
}

function calc(rate, price, bankroll, budget) {
  return price > 0 && price < 1 ? sizedKelly({ settings: state.settings, limits: state.limits, bankroll, budget,
    probability: config.probability / 100, price, rate }) : {};
}

function sizingRows(c, price) {
  return [metric('Probability', p(config.probability / 100), 'aqua') + '    ' + metric('Price', cents(price), 'aqua'),
    metric('Raw edge ', pp(c.raw), 'ink') + '    ' + metric('Net edge', pp(c.net), c.eligible ? 'mint' : 'orange'),
    metric('Kelly    ', p(c.fraction)) + '    ' + metric('Capped stake', cash(c.stake)),
    metric('Fee/share', cash(c.fee, 5), 'muted') + '    ' + metric('Edge floor', state.settings.edge + 'pp', 'muted'),
    styl(c.eligible ? '◆ Clears the fee-adjusted edge threshold' : '◇ No order suggested', c.eligible ? 'mint' : 'orange')];
}

function marketPanels(w) {
  const { m, o, price, calc: c } = look();
  const b = marketInfo?.book;
  const quotes = o && wsData[o.id];
  const history = marketInfo?.history ?? [];
  return columns(l => [
    ...box('01 / MARKET & THESIS', [
      styl(clip(m?.question ?? 'Loading live markets from Gamma…', l - 4), 'ink', true),
      metric('Outcome', safe(o?.name), 'aqua') + '    ' + metric('24h volume', cash(m?.volume24, 0), 'aqua'),
      metric('24h move', pp(m?.change24), 'muted') + '     ' + metric('Taker rate', p(m?.rate), 'muted'),
    ], l), '',
    ...box(view === 'kelly' ? '02 / KELLY TICKET' : '02 / THESIS SIZING', sizingRows(c, price), l),
    ...(view !== 'research' ? [] : ['', ...box('03 / RESEARCH LOG', notes?.length ? notes.slice(0, 4).map(n =>
      styl(time(n.time) + ' ', 'aqua') + clip(n.text, l - 12)) : [styl('No saved notes. Press n to record the thesis.', 'muted')], l)]),
  ], r => [
    ...box('CLOB DEPTH / ' + (wsOpen ? 'WS LIVE' : 'REST SNAPSHOT'), [
      metric('BID', cents(quotes ? quotes.bid : b?.bids[0]?.price)) + '    ' +
        metric('ASK', cents(quotes ? quotes.ask : b?.asks[0]?.price), 'orange'),
      ...humanRows([['BID', 'SIZE', 'ASK', 'SIZE'], ...Array.from({ length: 5 }, (_, i) => [
        [cents(b?.bids[i]?.price), 'mint'], b?.bids[i]?.size.toFixed(2) ?? '—',
        [cents(b?.asks[i]?.price), 'orange'], b?.asks[i]?.size.toFixed(2) ?? '—',
      ])], [Math.floor((r - 4) / 4), Math.floor((r - 4) / 4), Math.floor((r - 4) / 4), Math.floor((r - 4) / 4)]),
    ], r), '',
    ...box('24H PRICE HISTORY', [
      styl(chart(history.slice(-(r - 4)).map(x => +x.p)), 'mint'),
      styl(history.length ? `${time(history[0].t * 1000)} → ${time(history.at(-1).t * 1000)} · last ${cents(history.at(-1).p)}` : 'Waiting for CLOB history…', 'muted'),
      ...(view !== 'research' ? [] : (marketInfo?.trades ?? []).slice(0, 3).map(t =>
        styl(time(t.timestamp * 1000) + ' ', 'muted') + clip(t.side + ' ' + t.outcome + '  ' + cents(t.price), r - 11))),
    ], r),
  ], w);
}

function windowLeft() {
  const s = Math.max(0, Math.ceil((Date.parse(crypto?.end) - Date.now()) / 1000)) || 0;
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

function cryptoPanels(w) {
  const { m, price, calc: c } = look();
  const resolved = crypto?.tape.filter(x => x.result) ?? [];
  const base = side => resolved.length ? resolved.filter(x => x.result === side).length / resolved.length : null;
  return columns(l => [
    ...box(asset + ' / ACTIVE WINDOW · ' + (wsOpen ? 'WS LIVE' : 'REST SNAPSHOT'), [
      metric('COUNTDOWN', crypto ? windowLeft() : '—') + '    ' + metric('LOCAL WINDOW', time(crypto?.from) + '–' + time(crypto?.end), 'aqua'),
      metric('Oracle price to beat', cash(crypto?.target, asset === 'DOGE' ? 5 : 2), 'aqua'),
      metric('Coinbase live spot ', cash(crypto?.spot, asset === 'DOGE' ? 5 : 2), 'muted'),
      ...((m?.outcomes ?? []).map((o, i) => {
        const q = wsData[o.id] ?? { bid: crypto.books[i]?.bids[0]?.price, ask: crypto.books[i]?.asks[0]?.price };
        return metric(o.name.toUpperCase().padEnd(4), 'BID ' + cents(q.bid)) + '   ' + styl('ASK ' + cents(q.ask), 'orange', true);
      })),
    ], l), '',
    ...box('KELLY TICKET · ' + config.side.toUpperCase() + ' · CAP ' + cash(config.spend), sizingRows(c, price), l),
  ], r => [
    ...box('ORACLE RESULTS TAPE', [
      metric('UP', p(base('Up'))) + '    ' + metric('DOWN', p(base('Down')), 'orange'),
      styl(resolved.length + ' resolved windows · $1 per winning share', 'muted'),
      ...humanRows([['WINDOW', 'ORACLE CLOSE', 'RESULT'], ...(crypto?.tape ?? []).slice(0, 12).map(t => [
        time(t.start), cash(t.final, asset === 'DOGE' ? 5 : 2), [t.result ?? 'Pending', t.result === 'Up' ? 'mint' : t.result ? 'orange' : 'muted'],
      ])], [9, Math.max(13, r - 24), 10]),
      styl(chart(resolved.slice().reverse().map(x => x.final).filter(Number.isFinite)), 'aqua'),
    ], r),
  ], w);
}

const weatherCalc = b => {
  const q = wsData[b.outcome] ?? b;
  return { ...b, ...q, calc: q.ask > 0 ? sizedKelly({ settings: state.settings, limits: state.limits,
    probability: b.probability, price: q.ask, rate: b.market.rate }) : {} };
};

function weatherPanels(w) {
  const rows = (weather?.buckets ?? []).map(weatherCalc);
  const widths = [5, Math.floor((w - 40) * .36), 12, 10, 10, 12, 13];
  while (widths.reduce((a, b) => a + b, 0) > w - 4) {
    const i = widths.findIndex(x => x === Math.max(...widths));
    widths[i]--;
  }
  return [
    ...box('GAMMA × OPEN-METEO / ' + (wsOpen ? 'WS LIVE' : 'REST SNAPSHOT'), [
      styl(clip(weather?.title ?? 'Finding official station markets…', w - 4), 'ink', true),
      metric('STATION', weather?.station ?? '—') + '    ' + metric('LOCAL DATE', weather?.date ?? '—', 'aqua') + '    ' +
        metric('MEMBERS', String(weather?.members ?? '—'), 'aqua'),
      styl('GFS ensemble frequencies are not calibrated; settlement uses station observations.', 'muted'),
    ], w), '',
    ...box('FORECAST vs. YES ORDER BOOK', humanRows([
      ['#', 'BUCKET', 'MODEL', 'BID', 'ASK', 'NET EDGE', 'CAPPED STAKE'],
      ...rows.map((b, i) => [i + 1, b.market.bucket, p(b.probability), cents(b.bid), cents(b.ask),
        [pp(b.calc.net), b.calc.eligible ? 'mint' : 'muted'], cash(b.calc.stake)]),
    ], widths), w),
  ];
}

function ledgerPanels(w) {
  const widths = [Math.max(14, w - 61), 7, 9, 10, 12, 12, 7];
  return box('PAPER + LIVE / ALL ORDERS', state.trades.length ? humanRows([
    ['MARKET / OUTCOME', 'MODE', 'TIME', 'COST', 'STATUS', 'P&L', 'ROW'],
    ...state.trades.slice(0, Math.max(4, (output.rows || 40) - 16)).map((t, i) => [
      t.question + ' / ' + t.side, t.mode, time(t.created), cash(t.cost), t.status,
      [cash(t.pnl), t.pnl < 0 ? 'orange' : 'mint'], i + 1,
    ]),
  ], widths) : [styl('Nothing in the ledger yet. Place a paper order on a trading desk.', 'muted')], w);
}

function walletPanels(w) {
  const wallet = state.wallet;
  return [
    ...box('POLYGON / CHAIN 137', [
      metric('KEYSTORE', wallet.address ? wallet.unlocked ? 'UNLOCKED' : 'LOCKED' : 'NOT CREATED', wallet.unlocked ? 'orange' : 'mint'),
      metric('ADDRESS ', wallet.address ?? '—', 'aqua'),
      metric('pUSD    ', balances?.value?.pUSD ?? '—') + '     ' + metric('POL', balances?.value?.POL ?? '—', 'aqua'),
      ...(balances && !balances.value ? [styl('RPC unavailable; configure POLYGON_RPC_URL or try b to refresh.', 'orange')] : []),
      styl('Encrypted Web3 V3 keystore; no recovery without your password.', 'muted'),
      styl('Transfers and approvals are irreversible and may spend Polygon gas.', 'orange'),
    ], w),
    ...(secret ? ['', ...box('PRIVATE KEY / VISIBLE TEMPORARILY', [styl(clip(secret, w - 4), 'orange', true), styl('Press Esc to hide. Never share or screenshot this key.', 'muted')], w)] : []),
  ];
}

function settingsPanels(w) {
  const s = state.settings;
  return box('GLOBAL SERVER-SIDE RISK LIMITS', [
    metric('BANKROLL ', cash(s.bankroll)),
    metric('NET EDGE ', s.edge + 'pp (strictly greater)'),
    metric('PER BET  ', cash(s.maxBet)),
    metric('DAILY CAP', cash(s.dailyLoss)),
    styl('The UTC loss limit counts gross losses and reserves all unsettled exposure.', 'muted'),
    styl('Switch to paper before changing any limits.', 'muted'),
  ], w);
}

const keys = {
  kelly: 'f search · m market · o outcome · e inputs · p place limit · a automate',
  research: 'f search · m market · o outcome · e probability · n write note',
  crypto: '[ ] asset · o side · e estimate & spend · p trade · a arm window rule',
  weather: '[ ] event · p buy bucket · a arm strongest bucket',
  ledger: 'c cancel open order',
  wallet: 'g generate · i import · u unlock · k lock · b balances · v export · t transfer · s approve',
  settings: 'e edit bankroll, edge, per-bet and daily loss limits',
};

function render() {
  if (quit) return;
  const w = Math.max(20, Math.min(152, (output.columns || 100) - 2));
  const h = (output.rows || 40) - 1;
  const row = (x, color = 'ink') => styl(clip(x, w), color);
  if (w < 82 || h < 24) {
    output.write('\x1b[H\x1b[2J' + row('Resize terminal: 84 columns × 25 rows min.', 'orange') + '\r\n' + row('q quit · Ctrl+C exit', 'muted'));
    return;
  }
  const mode = state.mode.toUpperCase();
  const nav = tabs.map((tab, i) => tab === view ? bg('highlight') + styl(' ' + (i + 1) + ' ' + names[tab] + ' ', 'mint', true) + bg('surface')
    : styl(' ' + (i + 1) + ' ' + names[tab] + ' ', 'muted')).join(' ');
  const banner = styl(' ◆ POLYMARKET', 'mint', true) + styl(' / TRADING DESK', 'ink', true) + styl('  ·  INTERNATIONAL', 'muted');
  const right = styl('● ' + mode + (state.limits.halted ? ' / HALTED' : '') + '  ' + time(Date.now()) + ' ', mode === 'LIVE' ? 'orange' : 'mint', true);
  const summary = metric('BANK', cash(state.settings.bankroll, 0)) + '    ' + metric('RISK AVAILABLE', cash(state.limits.available)) + '    ' +
    metric('P&L', cash(state.limits.pnl), state.limits.pnl < 0 ? 'orange' : 'mint') + '    ' + metric('LOSS', cash(state.limits.losses, 0) + '/' + cash(state.settings.dailyLoss, 0), 'amber');
  const header = [pad(banner, w - plain(right).length) + right, styl(rule(w), 'line'), nav, '',
    styl(' ' + titles[view].toUpperCase(), 'ink', true),
    ' ' + summary, ''];
  let body;
  if (help) {
    body = box('KEYBOARD / WORKSPACE GUIDE', [
      ...tabs.map((tab, i) => styl((i + 1) + ' ' + names[tab].padEnd(13) + ' ', 'aqua', true) + clip(keys[tab], w - 20)),
      '', row('l switch paper/live · Ctrl+L emergency live stop · x stop automation · Esc dismiss prompt/help/export · q quit', 'muted'),
      row('Use arrow keys in selections; Enter confirms; masked fields are never logged.', 'muted'),
    ], w);
  } else body = view === 'kelly' || view === 'research' ? marketPanels(w) : view === 'crypto' ? cryptoPanels(w)
    : view === 'weather' ? weatherPanels(w) : view === 'ledger' ? ledgerPanels(w)
      : view === 'wallet' ? walletPanels(w) : settingsPanels(w);
  const auto = state.automation ? ` · AUTO ${state.automation.desk.toUpperCase()}: ${state.automation.message}` : '';
  const status = state.pendingLive && state.mode === 'paper' ? '  ·  LIVE ORDERS NEED REVIEW' : '';
  const footer = [styl(rule(w), 'line'), row((busy && !prompt ? 'Working… ' : '') + (liveStop.pending ? stoppingMessage : notice) + auto + status, status ? 'orange' : 'amber'),
    row(prompt ? promptDisplay(w) : keys[view], 'aqua'),
    row(prompt ? 'ENTER confirm  ·  ESC cancel' : '1–7 switch views  ·  l live/paper  ·  x stop auto  ·  ? help  ·  q quit', 'muted')];
  const fit = Math.max(0, h - header.length - footer.length);
  const lines = [...header, ...body.slice(0, fit), ...Array(Math.max(0, fit - body.length)).fill(''), ...footer];
  output.write('\x1b[H' + bg('surface') + fg('ink') + lines.map(line => '\x1b[2K' + line).join('\r\n') + '\x1b[0m');
}

function promptDisplay(w) {
  if (prompt.options) {
    const key = safe(prompt.options[prompt.index]?.label);
    return prompt.label + '  ‹ ' + clip(key, Math.max(14, w - prompt.label.length - 22)) + ' ›  [' + (prompt.index + 1) + '/' + prompt.options.length + ']';
  }
  const value = prompt.mask ? '•'.repeat(prompt.value.length) : safe(prompt.value);
  return prompt.label + ' > ' + Array.from(value).slice(-(w - prompt.label.length - 7)).join('') + '▏';
}

const canceled = Symbol('cancelled');
function ask(label, { value = '', mask = false, options = null } = {}) {
  return new Promise((resolve, reject) => {
    if (options && !options.length) return reject(new Error('No selectable rows.'));
    prompt = { label, value: String(value), replace: !!String(value), mask, options, index: 0, resolve, reject };
    render();
  });
}
function onPrompt(ch, key) {
  const x = prompt;
  if (key.name === 'escape') { prompt = null; x.reject(canceled); return; }
  if (key.name === 'return') { prompt = null; x.resolve(x.options ? x.options[x.index].value : x.value); return; }
  if (x.options) {
    if (['right', 'down', 'tab'].includes(key.name)) x.index = (x.index + 1) % x.options.length;
    if (['left', 'up'].includes(key.name)) x.index = (x.index + x.options.length - 1) % x.options.length;
  } else if (key.name === 'backspace') { x.value = Array.from(x.value).slice(0, -1).join(''); x.replace = false; }
  else if (ch && !key.ctrl && !key.meta && !/[\p{Cc}\p{Cf}]/u.test(ch)) {
    x.value = ((x.replace ? '' : x.value) + ch).slice(0, x.mask ? 256 : 4000);
    x.replace = false;
  }
  render();
}
const choose = (label, options) => ask(label, { options });
async function confirm(label) {
  if ((await ask(label + ' (type YES)')) !== 'YES') throw canceled;
}
const pass = () => ask('Wallet password', { mask: true });
async function entered(label, value, min, max) {
  const s = await ask(label, { value: value ?? '' });
  if (!s.trim() || !Number.isFinite(+s) || +s < min || +s > max) throw new Error(label + ' must be ' + min + '–' + max + '.');
  return +s;
}
const options = (values, label = x => x) => values.map(x => ({ value: x, label: label(x) }));

function go(tab) {
  view = tab; help = false; secret = undefined;
  config.limit = null;
  marketInfo = null;
  notes = undefined;
  subscribe([]);
  poll(true);
}

async function marketAction(ch) {
  if (ch === 'f' || ch === 'm') {
    if (ch === 'f') {
      search = await ask('Search title, slug, or event URL', { value: search });
      found = await api('/markets?q=' + encodeURIComponent(search));
    }
    const picked = await choose('Select a market', options(found ?? [], m => m.question));
    slug = picked.slug; outcome = undefined; config.limit = null; marketInfo = null; notes = undefined;
    return 'Market selected.';
  }
  if (ch === 'o') {
    const o = await choose('Select outcome', options(marketInfo?.market.outcomes ?? [], x => x.name));
    outcome = o.id; config.limit = null;
    return 'Outcome: ' + safe(o.name);
  }
  if (ch === 'e') {
    const { price } = look();
    const probability = await entered('Probability %', config.probability, 0, 100);
    if (view === 'kelly') {
      const limit = await entered('Limit price in cents', price == null ? null : +(price * 100).toFixed(3), .1, 99.9);
      const bankroll = await entered('Sizing bankroll in $', config.bankroll ?? state.settings.bankroll, 1, 1000000);
      Object.assign(config, { limit: limit / 100, bankroll });
    }
    config.probability = probability;
    return 'Sizing inputs updated.';
  }
  if (view === 'research' && ch === 'n' && slug) {
    const text = await ask('Research note');
    await api('/notes', { slug, text });
    return 'Timestamped note saved.';
  }
  if (view === 'kelly' && ['p', 'a'].includes(ch)) {
    const { m, o, price, calc: c } = look();
    if (!m?.accepting || !o || !c.eligible || !c.stake) throw new Error('No eligible limit order at this price and risk budget.');
    const order = { desk: 'kelly', slug: m.slug, outcome: o.id, probability: config.probability / 100,
      limit: price, budget: c.stake };
    return execute(ch, order, 'Kelly ' + safe(o.name) + ' at ' + cents(price));
  }
}

async function execute(key, order, label) {
  const mode = state.mode;
  if (key === 'a') {
    await confirm('Arm ' + mode.toUpperCase() + ' ' + label);
    await api('/automation', { ...order, confirm: 'ARM ' + mode.toUpperCase() });
    return 'Automation armed.';
  }
  if (mode === 'live') await confirm('Spend real pUSD: ' + label);
  const trade = await api('/trade', { ...order, expectedMode: mode, confirm: mode === 'live' ? 'SEND LIVE ORDER' : undefined });
  return mode.toUpperCase() + ' ' + trade.status + ' · ' + safe(trade.side) + ' · ' + cash(trade.cost);
}

async function cryptoAction(ch) {
  if (ch === '[' || ch === ']') {
    asset = assets[(assets.indexOf(asset) + (ch === ']' ? 1 : assets.length - 1)) % assets.length];
    crypto = undefined;
    subscribe([]);
    return 'Following ' + asset + '.';
  }
  if (ch === 'o') { config.side = await choose('Select outcome', options(['Up', 'Down'])); return 'Outcome: ' + config.side; }
  if (ch === 'e') {
    const probability = await entered('Probability %', config.probability, 0, 100);
    const spend = await entered('Maximum spend in $', config.spend, .01, state.settings.maxBet);
    Object.assign(config, { probability, spend });
    return 'Crypto ticket updated.';
  }
  if (['p', 'a'].includes(ch)) {
    const { m, o, calc: c } = look();
    if (ch === 'p' && (!m?.accepting || !o || !c.eligible || !c.stake)) throw new Error('No eligible ticket at this price and risk budget.');
    return execute(ch, { desk: 'crypto', slug: m?.slug, outcome: o?.id, asset, side: config.side,
      probability: config.probability / 100, budget: config.spend }, asset + ' ' + config.side + ' window order');
  }
}

async function weatherAction(ch) {
  if ((ch === '[' || ch === ']') && events?.length) {
    const i = events.findIndex(e => e.slug === event);
    event = events[(i + (ch === ']' ? 1 : events.length - 1)) % events.length].slug;
    weather = undefined;
    subscribe([]);
    return 'Loading forecast and buckets.';
  }
  if (ch === 'a' && event) return execute(ch, { desk: 'weather', event, probability: 0 }, 'weather best-bucket rule');
  if (ch === 'p') {
    const b = await choose('Select eligible bucket', options((weather?.buckets ?? []).map(weatherCalc).filter(b => b.market.accepting && b.calc.eligible && b.calc.stake),
      b => b.market.bucket + ' · edge ' + pp(b.calc.net) + ' · ask ' + cents(b.ask)));
    return execute(ch, { desk: 'weather', event, slug: b.market.slug, outcome: b.outcome, probability: b.probability }, safe(b.market.bucket));
  }
}

async function walletAction(ch) {
  if (ch === 'b') { balances = undefined; return 'Refreshing Polygon balances.'; }
  if (ch === 'g' || ch === 'i') {
    if (state.wallet.address) throw new Error('A local keystore already exists.');
    const imported = ch === 'i' ? await ask('0x private key', { mask: true }) : undefined;
    const password = await pass();
    if ((await ask('Repeat password', { mask: true })) !== password) throw new Error('Passwords do not match.');
    await api('/wallet/create', { password, imported });
    return 'Encrypted wallet saved. Press u to unlock it.';
  }
  if (ch === 'u') { await api('/wallet/unlock', { password: await pass() }); return 'Wallet unlocked.'; }
  if (ch === 'k') { secret = undefined; await api('/wallet/lock', {}); return 'Wallet locked. Live mode disabled.'; }
  if (ch === 'v') {
    await confirm('Reveal your private key for 20 seconds');
    const x = await api('/wallet/export', { password: await pass(), confirm: 'EXPORT PRIVATE KEY' });
    secret = x.privateKey;
    setTimeout(() => { secret = undefined; render(); }, 20000).unref();
    return 'Private key shown locally. Press Esc to hide.';
  }
  if (ch === 't') {
    const recipient = await ask('Polygon recipient address');
    const asset = await choose('Transfer asset', options(['pUSD', 'POL']));
    const amount = await ask('Amount');
    const preview = await api('/wallet/transfer/preview', { recipient, asset, amount });
    await confirm('Send ' + preview.amount + ' ' + preview.asset + ' to ' + preview.recipient);
    const tx = await api('/wallet/transfer/send', { id: preview.id, password: await pass(), confirm: 'SEND TRANSFER' });
    return 'Transfer broadcast: ' + tx.hash;
  }
  if (ch === 's') {
    await confirm('Set up trading approvals and spend Polygon gas');
    await api('/wallet/approvals', { password: await pass(), confirm: 'APPROVE TRADING' });
    return 'Trading approvals submitted.';
  }
}

async function action(ch) {
  if (ch === 'l') {
    await confirm('Enable LIVE trading with real pUSD');
    await api('/mode', { confirm: 'ENABLE LIVE' });
    return 'Live enabled. Automation is not armed.';
  }
  if (ch === 'x') { await api('/automation', { stop: true }); return 'Automation stopped.'; }
  if (view === 'kelly' || view === 'research') return marketAction(ch);
  if (view === 'crypto') return cryptoAction(ch);
  if (view === 'weather') return weatherAction(ch);
  if (view === 'wallet') return walletAction(ch);
  if (view === 'ledger' && ch === 'c') {
    const order = await choose('Choose open order', options(state.trades.filter(t => t.status === 'open'), t => t.mode + ' · ' + t.question));
    if (order.mode === 'live') await confirm('Cancel this real order');
    await api('/cancel', { id: order.id });
    return 'Order canceled.';
  }
  if (view === 'settings' && ch === 'e') {
    const s = state.settings;
    const bankroll = await entered('Bankroll in $', s.bankroll, 1, 1000000);
    const edge = await entered('Minimum net edge in points', s.edge, 8, 99);
    const maxBet = await entered('Max per bet in $', s.maxBet, .01, 1000000);
    const dailyLoss = await entered('Daily loss cap in $', s.dailyLoss, .01, 1000000);
    await api('/settings', { bankroll, edge, maxBet, dailyLoss });
    return 'Risk limits saved.';
  }
}

function restore() {
  if (quit) return;
  quit = true;
  input.setRawMode(false);
  secret = undefined;
  socket?.close();
  output.write('\x1b[0m\x1b[?25h\x1b[?1049l');
}

async function exit() {
  if (exiting || quit) return;
  exiting = true;
  const stopping = liveStop.waitForExit(state.token && (state.mode === 'live' || state.pendingLive));
  if (stopping) {
    render();
    try {
      const result = await stopping;
      restore();
      if (result.pendingLive) console.error('Live orders need reconciliation. Check your Polymarket account.');
    } catch {
      exiting = false;
      notice = 'Quit canceled: could not confirm live shutdown. Check your Polymarket account.';
      render();
      return;
    }
  } else restore();
  server.close();
  process.exit(0);
}

async function stopLive() {
  if (liveStop.pending) return;
  if (prompt) onPrompt(null, { name: 'escape' });
  const stopping = liveStop.request();
  render();
  try {
    const result = await stopping;
    state = { ...state, mode: result.mode, pendingLive: result.pendingLive, automation: null };
    notice = 'Live stopped. Check the ledger for any unresolved orders.';
  } catch (error) { notice = error.message; }
  finally { poll(); render(); }
}

output.write('\x1b[?1049h\x1b[?25l\x1b[2J');
emitKeypressEvents(input);
input.setRawMode(true);
input.resume();
input.on('keypress', (ch, key = {}) => {
  if (quit || exiting) return;
  if (state.token && ((ch === 'l' && !prompt && state.mode === 'live') || (key.ctrl && key.name === 'l'))) {
    stopLive();
    return;
  }
  if (key.ctrl && key.name === 'c') {
    if (prompt) onPrompt(ch, { name: 'escape' });
    else if (!busy || liveStop.pending) exit();
    return;
  }
  if (prompt) { onPrompt(ch, key); return; }
  if (ch === 'q' && liveStop.pending) { exit(); return; }
  if (busy) return;
  if (key.name === 'escape') { secret = undefined; help = false; render(); return; }
  if (ch === '?') { help = !help; render(); return; }
  if (ch === 'q') { exit(); return; }
  if (/^[1-7]$/.test(ch ?? '')) { go(tabs[+ch - 1]); render(); return; }
  if (!state.token || help) return;
  busy = true;
  action(ch).then(result => { if (result) notice = result; })
    .catch(error => { notice = error === canceled ? 'Canceled.' : error.message; })
    .finally(() => { busy = false; poll(); render(); });
});
process.on('exit', restore);
process.once('SIGTERM', exit);
output.on('resize', render);
setInterval(render, 500);
setInterval(() => poll(), 5500);
setInterval(() => { if (socket?.readyState === 1) socket.send('PING'); }, 10000);
poll();
render();
