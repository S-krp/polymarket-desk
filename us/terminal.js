import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { once } from 'node:events';
import { createUSDesk } from './server.js';
import { assets } from './markets.js';
import { sizedKelly } from './risk.js';
import { strategyNames } from './strategies.js';

const input = process.stdin, output = process.stdout;
if (!input.isTTY || !output.isTTY) {
  console.error('Use npm run us in an interactive terminal, or npm run us:build && npm run us:web.');
  process.exit(1);
}
const desk = await createUSDesk({ port: 0, dist: null });
const server = desk.start();
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const tabs = ['Kelly', 'Research', '5-minute Crypto', 'Weather', 'Ledger', 'Risk'];
const colors = { mint: '94;228;196', ink: '225;238;242', soft: '139;166;177', line: '51;86;96', amber: '255;181;121' };
const paint = (s, color = 'ink') => `\x1b[38;2;${colors[color]}m${s}\x1b[0m`;
const clean = s => String(s ?? '—').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
const clip = (s, w) => Array.from(clean(s)).slice(0, w).join('').padEnd(w);
const cash = (n, digits = 2) => Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: digits }) : '—';
const pct = n => Number.isFinite(n) ? (100 * n).toFixed(2) + '%' : '—';
const quote = n => Number.isFinite(n) ? Number((100 * n).toFixed(6)) + '¢' : '—';
const clock = t => t ? new Date(t).toLocaleTimeString('en-GB') : '—';
const spark = values => {
  if (values.length < 2) return 'Not enough observations';
  const lo = Math.min(...values), hi = Math.max(...values);
  return values.map(v => '▁▂▃▄▅▆▇█'[Math.round((v - lo) / (hi - lo || 1) * 7)]).join('');
};
const fresh = b => b?.tradable && Number.isFinite(b.timestamp) && Math.abs(Date.now() - b.timestamp) <= 15000;

let tab = 0, asset = 'BTC', state, markets, selected, side, weatherList, weatherSlug, weather, crypto, data, notes, marks;
let notice = '', query = '', polling = false, editing = false, stopping = false, stream, streamSlug, books = {}, prints = [];
let entry = { probability: .65, limit: null, orderType: 'limit', budget: null, bankroll: null, takeProfit: null, stopLoss: null };
async function api(path, body) {
  const response = await fetch(base + '/api' + path, body == null ? undefined : { method: 'POST',
    headers: { origin: base, 'Content-Type': 'application/json', 'x-desk-token': state.token }, body: JSON.stringify(body) });
  const row = await response.json();
  if (!response.ok) throw new Error(row.error ?? 'The request was rejected.');
  return row;
}
function stopStream() {
  stream?.abort();
  stream = null;
  streamSlug = null;
  books = {};
  prints = [];
}
function watch(slug) {
  if (!slug || !state?.authenticatedFeed) { stopStream(); return; }
  if (streamSlug === slug) return;
  stopStream();
  streamSlug = slug;
  stream = new AbortController();
  const current = stream;
  (async () => {
    try {
      const response = await fetch(base + '/api/stream/' + slug, { signal: current.signal });
      if (!response.ok) return;
      let buffer = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) if (frame.startsWith('data: ') && current === stream) {
          const message = JSON.parse(frame.slice(6));
          if (message.disconnected) books = {};
          if (message.books) books = message.books;
          if (message.trade) prints = [message.trade, ...prints].slice(0, 5);
          render();
        }
      }
    } catch { /* Public REST remains available. */ }
    finally { if (current === stream) stopStream(); }
  })();
}

function focus() {
  const m = tab === 2 ? crypto?.market : tab === 3 ? weather?.buckets.find(x => x.outcome === side)?.market ?? weather?.buckets[0]?.market : data?.market;
  const outcome = tab === 3 ? m?.outcomes.find(o => o.id.endsWith(':yes')) : m?.outcomes.find(x => x.id === side) ?? m?.outcomes[0];
  const snapshot = tab === 2 ? crypto?.books[m?.outcomes.indexOf(outcome)] : tab === 3
    ? weather?.buckets.find(b => b.outcome === outcome?.id)?.quote : data?.book;
  const ws = books[outcome?.id];
  return { m, outcome, book: fresh(ws) ? ws : fresh(snapshot) ? snapshot : null };
}
async function poll() {
  if (polling || stopping) return;
  polling = true;
  const before = tab;
  try {
    state = await api('/state');
    if (tab <= 1) {
      markets ??= await api('/markets?q=' + encodeURIComponent(query));
      selected ??= (markets.find(m => m.accepting) ?? markets[0])?.slug;
      const fetched = selected ? await api('/market/' + selected + '?outcome=' + encodeURIComponent(side ?? '')) : null;
      if (before === tab) {
        data = fetched;
        if (tab === 1 && selected) notes = await api('/notes/' + selected);
        watch(selected);
      }
    } else if (tab === 2) {
      const fetched = await api('/crypto/' + asset);
      if (before === tab) { crypto = fetched; watch(crypto.market?.slug); }
    } else if (tab === 3) {
      weatherList ??= await api('/weather');
      weatherSlug ??= weatherList[0]?.slug;
      const fetched = weatherSlug ? await api('/weather/' + weatherSlug) : null;
      if (before === tab) { weather = fetched; watch(focus().m?.slug); }
    } else {
      stopStream();
      if (tab === 4) marks = await api('/marks');
    }
  } catch (e) { notice = e.message; }
  finally { polling = false; render(); }
}

function ticket() {
  const { m, outcome, book } = focus();
  const bucket = tab === 3 ? weather?.buckets.find(row => row.market.slug === m?.slug) : null;
  const ref = entry.orderType === 'limit' && Number.isFinite(entry.limit) && tab !== 1 ? entry.limit : book?.asks[0]?.price;
  const probability = bucket?.probability ?? entry.probability;
  const calc = ref > 0 && ref < 1 && m && state ? sizedKelly({ settings: state.settings, limits: state.limits,
    rate: m.rate, probability, price: ref, budget: entry.budget ?? undefined, bankroll: entry.bankroll ?? undefined }) : {};
  return { m, outcome, book, probability, calc, ref };
}
function render() {
  if (editing || stopping) return;
  const width = Math.min(145, output.columns || 108), inner = width - 4;
  const rows = [];
  const box = (title, lines) => {
    const header = '── ' + clean(title) + ' ';
    rows.push(paint('╭' + header + '─'.repeat(Math.max(0, width - 2 - header.length)) + '╮', 'line'));
    for (const line of lines) rows.push(paint('│ ', 'line') + paint(clip(line, inner), 'ink') + paint(' │', 'line'));
    rows.push(paint('╰' + '─'.repeat(width - 2) + '╯', 'line'));
  };
  rows.push(paint('  ◈  P O L Y M A R K E T   U S    /    EXECUTION DESK', 'mint'));
  rows.push(paint('     LIVE EXCHANGE DATA   ·   LOCAL WORKSPACE   ·   ' + (state?.mode ?? 'paper').toUpperCase(), 'soft'), '');
  rows.push(tabs.map((t, i) => paint(` ${i + 1} ${t.toUpperCase()} `, tab === i ? 'mint' : 'soft')).join(''));
  box('RISK MONITOR', [`ROOM ${cash(state?.limits.available)}   RESERVED ${cash(state?.limits.reserved)}   GROSS LOSS ${cash(state?.limits.losses)}   ${state?.killed || state?.limits.halted ? 'CIRCUIT OPEN' : 'CIRCUIT READY'}`]);
  if (tab < 4) {
    const { m, outcome, book, probability, calc, ref } = ticket();
    const marketLabel = m?.question ?? (tab === 2 ? crypto?.unavailable : 'Discovering Polymarket US markets…');
    box(tabs[tab] + ' / MARKET', [marketLabel,
      `OUTCOME ${outcome?.name ?? '—'}   TRADED NOTIONAL ${cash(book?.volume ?? m?.volume)}   FEE COEFFICIENT ${pct(m?.rate)}`,
      ...(tab === 2 ? [`${asset}  ${clock(crypto?.from)}–${clock(crypto?.end)}   LEFT ${crypto?.end ? Math.max(0, Math.ceil((Date.parse(crypto.end) - Date.now()) / 1000)) + 's' : '—'}   TO BEAT ${cash(crypto?.target)}   INDEX ${cash(crypto?.spot)} @ ${clock(crypto?.spotTime)}`,
        `RESULTS ${crypto?.tape.map(x => clock(x.start) + ' ' + (x.result ?? '—')).join(' · ') || '—'}`,
        `STRATEGY ${state?.automation?.strategy ?? 'DISARMED'} · ${state?.automation?.message ?? 'No active rule'}`] : []),
      ...(tab === 3 ? [`NWS ${weather?.station ?? '—'} · GFS ${weather?.members ?? 0} ensemble members   ${weather?.date ?? ''}`,
        ...((weather?.buckets ?? []).map(b => `${b.label}   GFS ${pct(b.probability)}   ASK ${quote(fresh(b.quote) ? b.quote.asks[0]?.price : null)} @ ${clock(fresh(b.quote) ? b.quote.timestamp : null)}`))] : [])]);
    const bid = book?.bids[0]?.price, ask = book?.asks[0]?.price;
    box(`ORDER BOOK / ${book ? book.source + ' @ ' + clock(book.timestamp) : 'NO FRESH DATA'}`, [
      `BID ${quote(bid)}     ASK ${quote(ask)}     SPREAD ${quote(bid != null && ask != null ? ask - bid : null)}`,
      ...Array.from({ length: 3 }, (_, i) => `  ▰ ${quote(book?.bids[i]?.price)} × ${book?.bids[i]?.size ?? '—'}    ▱ ${quote(book?.asks[i]?.price)} × ${book?.asks[i]?.size ?? '—'}`),
      `${bid == null || ask == null ? 'Execution blocked: empty side or missing quote' : 'Every order refreshes REST before execution'}`,
    ]);
    box('FEE-ADJUSTED TICKET', [`${entry.orderType.toUpperCase()} ${quote(ref)}   P ${pct(probability)}   RAW ${pct(calc.raw)}   NET ${pct(calc.net)}   FEE/SHARE ${quote(calc.fee)}`,
      `FULL KELLY ${pct(calc.fraction)} × ${pct(state?.settings.kellyFraction)}   CAP ${cash(calc.stake)}   ${calc.eligible ? 'EDGE CLEARED' : 'NO SUGGESTION'}`]);
    if (tab < 2) {
      const history = data?.history ?? [];
      box('PRICE HISTORY / ' + (history.length ? quote(history.at(-1).p) + ' @ ' + clock(history.at(-1).t * 1000) : 'NO OBSERVATIONS'),
        [spark(history.slice(-80).map(x => x.p))]);
    }
    if (tab === 1) box('NOTES / RECENT PRINTS', [
      `BRIER ${state?.calibration.brier?.toFixed(4) ?? '—'} · N=${state?.calibration.count ?? 0}`,
      ...(notes ?? []).slice(0, 3).map(n => `${clock(n.time)}  ${n.text}`),
      ...(prints.length ? prints : book?.lastTrade ? [book.lastTrade] : []).map(t =>
        `${clock(t.time)}  ${quote(outcome?.id.endsWith(':yes') ? t.price : 1 - t.price)} × ${t.size}`),
    ]);
  } else if (tab === 4) {
    box('PAPER EQUITY / REALIZED P&L', [spark([state?.settings.bankroll, ...(state?.equity ?? []).slice(-79).map(x => x.equity)].filter(Number.isFinite))]);
    box('ORDER LEDGER', (state?.trades ?? []).slice(0, 15).map(t =>
      `${t.mode}  ${t.status}  ${t.side} × ${t.shares}  FILL ${quote(t.fillPrice)} @ ${clock(t.filledAt ?? t.created)}  FEE ${cash(t.fees, 8)}  COST ${cash(t.cost)}  P&L ${cash(t.pnl ?? marks?.[t.id]?.pnl)}  ${t.question}`));
  } else {
    box('RISK SETTINGS', [`Bankroll ${cash(state?.settings.bankroll)}   Max bet ${cash(state?.settings.maxBet)}   Daily gross cap ${cash(state?.settings.dailyLoss)}`,
      `Minimum net edge ${state?.settings.edge ?? '—'} points   Kelly multiplier ${pct(state?.settings.kellyFraction)}`,
      `Pending live reconciliations ${state?.pendingLive ?? 0}   Feed ${state?.authenticatedFeed ? 'Authenticated WS + REST' : 'Public REST'}`]);
  }
  if (notice) rows.push(paint('  ' + clip(notice, width - 2), 'amber'));
  rows.push(paint('  1–6 desks · s search / asset · m market/contract · o outcome · e edit · p place · n note · a strategy', 'soft'),
    paint('  c cash out · d cancel · l mode · x kill switch · q quit', 'soft'));
  const maxLines = output.rows || 38;
  const visible = rows.length > maxLines ? [...rows.slice(0, maxLines - 2), ...rows.slice(-2)] : rows;
  output.write('\x1b[H\x1b[2J' + visible.join('\r\n'));
}

async function ask(rl, label, fallback = '') {
  return (await rl.question(paint(label + (fallback === '' ? '' : ' [' + fallback + ']') + ': ', 'mint'))).trim() || fallback;
}
async function pick(rl, values, format) {
  if (!values?.length) throw new Error('No candidates are available.');
  values.forEach((value, i) => output.write(`${i + 1}. ${clean(format(value))}\n`));
  const index = Number(await ask(rl, 'Select a number')) - 1;
  if (!Number.isInteger(index) || !values[index]) throw new Error('No selection.');
  return values[index];
}
async function command(key) {
  editing = true;
  input.setRawMode(false);
  output.write('\x1b[?25h\x1b[H\x1b[2J');
  const rl = createInterface({ input, output, terminal: true });
  try {
    if (key === 's' && tab <= 1) {
      query = await ask(rl, 'Search markets');
      markets = selected = side = data = null;
    } else if (key === 's' && tab === 2) {
      asset = await pick(rl, assets, a => a); crypto = side = null;
    } else if (key === 'm' && tab <= 1) {
      selected = (await pick(rl, markets, m => m.question + ' · ' + m.slug)).slug;
      side = data = null;
    } else if (key === 'm' && tab === 3) {
      weatherSlug = (await pick(rl, weatherList, e => e.title)).slug; weather = side = null;
    } else if (key === 'o') {
      side = tab === 3 ? (await pick(rl, weather?.buckets, x => x.label)).outcome
        : (await pick(rl, focus().m?.outcomes, x => x.name)).id;
    } else if (key === 'e' && tab === 5) {
      const settings = {};
      for (const [k, current] of Object.entries(state.settings)) settings[k] = Number(await ask(rl, k, String(current)));
      await api('/settings', settings); notice = 'Risk settings saved.';
    } else if (key === 'e' && tab < 4) {
      const fields = { probability: Number(await ask(rl, 'Probability (%)', String(entry.probability * 100))) / 100 };
      if (tab !== 1) {
        fields.orderType = await ask(rl, 'market or limit', entry.orderType);
        const limit = await ask(rl, 'Limit in cents, blank to use current ask', entry.limit == null ? '' : String(entry.limit * 100));
        fields.limit = limit === '' ? null : Number(limit) / 100;
        const budget = await ask(rl, 'Optional dollar spend ceiling', entry.budget == null ? '' : String(entry.budget));
        fields.budget = budget === '' ? null : Number(budget);
      }
      if (tab === 0) {
        const bankroll = await ask(rl, 'Optional sizing bankroll', entry.bankroll == null ? '' : String(entry.bankroll));
        fields.bankroll = bankroll === '' ? null : Number(bankroll);
      }
      if (tab === 2) {
        for (const [k, label] of [['takeProfit', 'Take profit (%)'], ['stopLoss', 'Stop loss (%)']]) {
          const value = await ask(rl, label, entry[k] == null ? '' : String(entry[k]));
          fields[k] = value === '' ? null : Number(value);
        }
      }
      if (Object.values(fields).some(x => typeof x === 'number' && !Number.isFinite(x))
        || (fields.orderType && !['market', 'limit'].includes(fields.orderType))) throw new Error('Invalid ticket value.');
      entry = { ...entry, ...fields };
    } else if (key === 'p' && [0, 2, 3].includes(tab)) {
      const { m, outcome, calc, ref, probability, book } = ticket();
      if (!m?.accepting || !outcome || !book?.asks.length || !book?.bids.length || !calc.eligible || !(calc.stake > 0)) throw new Error('Ticket has no eligible executable order.');
      const confirm = state.mode === 'live' ? 'SEND LIVE ORDER' : 'PLACE PAPER ORDER';
      if (await ask(rl, 'Type ' + confirm) !== confirm) return;
      const row = await api('/trade', { ...entry, probability, limit: ref, budget: calc.stake, slug: m.slug, outcome: outcome.id,
        desk: ['kelly', '', 'crypto', 'weather'][tab], expectedMode: state.mode, event: weatherSlug, confirm });
      notice = 'Order ' + row.status + (row.fillPrice != null ? ' · ' + quote(row.fillPrice) + ' · fee ' + cash(row.fees, 8) : '');
    } else if (key === 'n' && tab === 1) {
      const { m, outcome } = focus();
      if (!m) throw new Error('Choose a market first.');
      const text = await ask(rl, 'Research note'), p = await ask(rl, 'Optional forecast probability (%)');
      await api('/notes', { slug: m.slug, outcome: outcome?.id, text, probability: p === '' ? null : Number(p) / 100 });
      notice = 'Research note saved.';
    } else if (key === 'a' && tab === 2) {
      if (state.automation) { await api('/automation', { stop: true }); return; }
      const strategy = await pick(rl, strategyNames, name => name), confirm = 'ARM ' + state.mode.toUpperCase();
      if (await ask(rl, 'Type ' + confirm) !== confirm) return;
      await api('/automation', { strategy, asset, confirm, probability: Number(await ask(rl, 'Probability (%)', '70')) / 100,
        budget: Number(await ask(rl, 'Spend cap ($)', '10')), takeProfit: Number(await ask(rl, 'Take profit (%)', '20')),
        stopLoss: Number(await ask(rl, 'Stop loss (%)', '15')), minSeconds: Number(await ask(rl, 'Min seconds left', '10')),
        maxSeconds: Number(await ask(rl, 'Max seconds left', '120')) });
    } else if (key === 'l') {
      const confirm = state.mode === 'live' ? 'PAPER' : 'ENABLE LIVE';
      if (await ask(rl, 'Type ' + confirm) === confirm) await api('/mode', { confirm });
    } else if (key === 'x') {
      const confirm = state.killed ? 'RESET CIRCUIT' : 'KILL';
      if (await ask(rl, 'Type ' + confirm) === confirm) await api('/kill', { confirm });
    } else if (key === 'c' || key === 'd') {
      const row = await pick(rl, state.trades.filter(t => key === 'd' ? t.status === 'open'
        : t.status === 'filled' && !t.exit && t.mode === state.mode), t => t.mode + ' · ' + t.side + ' · ' + t.question);
      if (key === 'd') await api('/cancel', { id: row.id });
      else {
        const confirm = state.mode === 'live' ? 'CLOSE LIVE LOT' : 'CLOSE PAPER LOT';
        if (await ask(rl, 'Type ' + confirm) === confirm) await api('/close', { id: row.id, expectedMode: state.mode, confirm });
      }
    }
  } catch (error) { notice = error.message; }
  finally {
    rl.close();
    if (!stopping) {
      input.setRawMode(true);
      output.write('\x1b[?25l');
      editing = false;
      render();
      poll();
    }
  }
}
async function quit() {
  if (stopping) return;
  stopping = true;
  clearInterval(updates);
  stopStream();
  input.setRawMode(false);
  output.write('\x1b[?25h\x1b[?1049l');
  try { await desk.shutdown(); } finally { input.pause(); server.close(); }
}
emitKeypressEvents(input);
input.setRawMode(true);
output.write('\x1b[?1049h\x1b[?25l');
input.on('keypress', (str, key) => {
  if (stopping) return;
  if (key?.ctrl && key.name === 'c') { quit(); return; }
  if (editing) return;
  if (str === 'q') { quit(); return; }
  if (/^[1-6]$/.test(str)) {
    tab = Number(str) - 1; side = null; notice = ''; stopStream();
    entry = { ...entry, orderType: tab <= 1 ? 'limit' : 'market', limit: null };
    render();
    poll();
  } else if (state && ['s', 'm', 'o', 'e', 'p', 'n', 'a', 'l', 'x', 'c', 'd'].includes(str)) command(str);
});
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
output.on('resize', render);
const updates = setInterval(() => { render(); poll(); }, 2500);
render();
poll();
