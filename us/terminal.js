import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { once } from 'node:events';
import { createUSDesk } from './server.js';
import { assets } from './markets.js';
import { buyOrderTerms, getFill, kellyEdgeBlock, sizedKelly } from './risk.js';
import { strategyNames } from './strategies.js';
import { bookAgeLabel, bookPollMs, feedMessage, freshBook as fresh } from './feed.js';
import { terminalInputGuard, terminalStatePoll } from './terminal-state.js';
import { clean, clip, columns, fitTerminalFrame, meter, metric, orderReviewFrame, pad, paint, panel, priceTick, trace } from './terminal-view.js';

const input = process.stdin, output = process.stdout;
if (!input.isTTY || !output.isTTY) {
  console.error('Use npm run us in an interactive terminal, or npm run us:build && npm run us:web.');
  process.exit(1);
}
const keyboard = terminalInputGuard();
const desk = await createUSDesk({ port: 0, dist: null });
const server = desk.start();
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const tabs = ['Kelly', 'Research', '5-minute Crypto', 'Weather', 'Ledger', 'Risk'];
const cash = (n, digits = 2) => Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: digits }) : '—';
const pct = n => Number.isFinite(n) ? (100 * n).toFixed(2) + '%' : '—';
const quote = n => Number.isFinite(n) ? Number((100 * n).toFixed(6)) + '¢' : '—';
const clock = t => t ? new Date(t).toLocaleTimeString('en-GB') : '—';

let tab = 0, asset = 'BTC', state, markets, selected, side, weatherList, weatherSlug, weather, crypto, data, notes, marks;
let notice = '', query = '', polling = false, editing = false, stopping = false, stream, streamSlug, books = {}, prints = [], pollIssue;
let entry = { probability: .65, limit: null, orderType: 'limit', budget: null, bankroll: null, takeProfit: null, stopLoss: null };
let ticks = {};
let reviewedTicket;
let executionRetryAt = 0;
const viewport = () => `${tab}:${output.columns}:${output.rows}`;
const quoteRetryAt = () => Math.max(executionRetryAt, state?.gatewayRetryAt ?? 0);
async function api(path, body) {
  const response = await fetch(base + '/api' + path, body == null ? undefined : { method: 'POST',
    headers: { origin: base, 'Content-Type': 'application/json', 'x-desk-token': state.token }, body: JSON.stringify(body) });
  const row = await response.json();
  if (!response.ok) throw Object.assign(new Error(row.error ?? 'The request was rejected.'), { retryAt: row.retryAt });
  return row;
}
const refreshState = terminalStatePoll(() => api('/state'), current => { state = current; }, error => { notice = error.message; });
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
  const bucket = tab === 3 ? weather?.buckets.find(x => x.outcome === side) ?? weather?.buckets[0] : null;
  const m = tab === 2 ? (Date.now() < Date.parse(crypto?.end) ? crypto?.market : null) : tab === 3 ? bucket?.market : data?.market;
  const outcome = tab === 3 ? m?.outcomes.find(o => o.id.endsWith(':yes')) : m?.outcomes.find(x => x.id === side) ?? m?.outcomes[0];
  const snapshot = tab === 2 ? crypto?.books[m?.outcomes.indexOf(outcome)] : tab === 3
    ? weather?.buckets.find(b => b.outcome === outcome?.id)?.quote : data?.book;
  const ws = books[outcome?.id];
  const issue = (tab === 2 ? crypto?.bookIssue ?? crypto?.discoveryIssue : tab === 3 ? bucket?.bookIssue : data?.bookIssue) ?? pollIssue;
  return { m, outcome, book: fresh(ws) ? ws : fresh(snapshot) ? snapshot : null, snapshot, issue };
}
async function poll() {
  if (stopping) return;
  await refreshState();
  if (!state || stopping) return;
  render();
  if (polling || stopping || (pollIssue?.retryAt ?? 0) > Date.now()) return;
  polling = true;
  const before = tab;
  try {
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
      const fetched = weatherSlug ? await api('/weather/' + weatherSlug + '?outcome=' + encodeURIComponent(side ?? '')) : null;
      if (before === tab) { weather = fetched; watch(focus().m?.slug); }
    } else {
      stopStream();
      if (tab === 4) {
        const ids = state.trades.slice(0, 15).filter(t => t.status === 'filled').map(t => t.id);
        marks = ids.length ? await api('/marks?ids=' + ids.join(',')) : {};
      }
    }
    if (before === tab) pollIssue = null;
  } catch (e) { if (before === tab) pollIssue = e; }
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
  reviewedTicket = null;
  const now = Date.now();
  const width = Math.max(1, Math.min(148, (output.columns || 108) - 1)), height = Math.max(1, (output.rows || 38) - 1);
  const compact = width < 78;
  const short = height < 28;
  const rows = [];
  const box = (title, lines) => rows.push(...panel(title, lines, width));
  const mode = state?.mode === 'live' ? paint(' ● LIVE ', 'amber', 'down') : paint(' ● PAPER ', 'mint', 'up');
  const rowGap = '   ';
  const circuitOpen = state?.killed || state?.limits.halted;
  const circuit = paint(circuitOpen ? '■ CIRCUIT OPEN' : '● CIRCUIT READY', circuitOpen ? 'rose' : 'mint');
  const header = width < 24 ? [paint('◈ PM US', 'mint') + ' ' + mode]
    : [pad(paint(' ◈ POLYMARKET US', 'mint', 'panel') + (compact ? '' : paint(' / EXECUTION DESK', 'cyan', 'panel')),
      width - columns(mode)) + mode,
    tabs.map((t, i) => paint(` ${i + 1} ${compact ? ['K', 'R', '5m', 'W', 'L', 'X'][i] : t.toUpperCase()} `,
      tab === i ? 'mint' : 'soft', tab === i ? 'active' : '')).join(''),
    [metric('ROOM', cash(state?.limits.available)),
      ...(!compact ? [metric('RESERVED', cash(state?.limits.reserved), 'cyan'), metric('GROSS LOSS', cash(state?.limits.losses), 'amber')] : []),
      circuit].join(rowGap)];
  if (width < 24) {
    output.write('\x1b[H\x1b[2J' + [...header, notice ? paint(notice, 'amber') : '', paint('1–6 desks · q quit', 'cyan')]
      .slice(0, height).map(line => clip(line, width)).join('\r\n'));
    return;
  }
  const message = quoteRetryAt() > now ? feedMessage({ retryAt: quoteRetryAt() }, now)
    : tab >= 4 ? feedMessage(pollIssue, now) ?? notice : notice;
  const footer = [...(message ? [paint('  ' + clean(message), 'amber')] : []),
    paint(compact ? '  1–6 desks · s search · e edit · p place' : '  1–6 desks · s search / asset · m market · o side · e edit · p place · n note · a strategy', 'cyan'),
    paint(compact ? '  c cash out · x kill · q quit' : '  c cash out · d cancel · l mode · x kill switch · q quit', 'soft')];
  let ticketLayout;
  const appendTicket = (lines, bordered, sideLabel) => {
    if (bordered) box('FEE-ADJUSTED TICKET', lines);
    else rows.push(...lines);
    ticketLayout = { end: rows.length, required: [sideLabel, ...lines], width: width - (bordered ? 4 : 0) };
  };
  const draw = () => {
    const { lines, ticketVisible } = fitTerminalFrame(header, rows, footer, height, ticketLayout);
    output.write('\x1b[H' + lines.map(line => '\x1b[2K' + clip(line, width)).join('\r\n') + '\x1b[J');
    if (ticketVisible) reviewedTicket = viewport();
  };
  if (tab < 4) {
    const { m, outcome, book, probability, calc, ref } = ticket();
    const bid = book?.bids[0]?.price, ask = book?.asks[0]?.price;
    const { snapshot, issue } = focus();
    const marketLabel = m?.question ?? (tab === 2 ? crypto?.unavailable ?? 'Checking for the current exchange window…' : 'Discovering Polymarket US markets…');
    const sideLabel = metric('SIDE', clean(outcome?.name ?? '—'));
    const spot = now - crypto?.spotTime <= 20000 ? crypto?.spot : null;
    const position = outcome?.id;
    ticks.bid = priceTick(ticks.bid, bid, 'bid:' + position, now);
    ticks.ask = priceTick(ticks.ask, ask, 'ask:' + position, now);
    ticks.spot = priceTick(ticks.spot, tab === 2 ? spot : null, 'spot:' + asset, now);
    const flash = (label, rendered, tick, tone) => metric(label, tick.until > now && tick.change
      ? paint(tick.change > 0 ? '▲ ' + rendered : '▼ ' + rendered, tick.change > 0 ? 'mint' : 'rose', tick.change > 0 ? 'up' : 'down')
      : rendered, tone);
    const timeLeft = m && tab === 2 ? Math.max(0, Date.parse(crypto.end) - now) / 1000 : null;
    const clockLeft = timeLeft == null ? '—' : `${Math.floor(timeLeft / 60)}:${String(Math.floor(timeLeft % 60)).padStart(2, '0')}`;
    const bbo = [flash('BID', quote(bid), ticks.bid, 'mint'), flash('ASK', quote(ask), ticks.ask, 'rose'),
      metric('SPR', quote(bid != null && ask != null ? ask - bid : null), 'cyan')].join('  ');
    const bookStatus = bid == null || ask == null
      ? feedMessage(issue, now) ?? (snapshot ? 'Book stale, closed, or one side empty.' : 'No fresh quote. Execution blocked.') : null;
    const bookTime = book ? book.source + ' · ' + bookAgeLabel(book, now) + ' @ ' + clock(book.timestamp) : 'NO FRESH DATA';
    const cap = [metric('CAP', cash(calc.stake), 'violet'), metric('FEE/SH', quote(calc.fee), 'amber')].join('  ');
    const edgeBlock = kellyEdgeBlock(calc, state?.settings.edge);
    const noSuggestion = edgeBlock ? 'No suggestion · ' + edgeBlock : null;
    if (height < 22) {
      rows.push(paint(clean(marketLabel), 'cyan'), sideLabel + '  ' + paint(bookTime, 'soft'), bbo);
      if (bookStatus?.includes(', retrying') && columns(bookStatus) > width) {
        const [reason, retry] = bookStatus.split(', ');
        rows.push(paint(reason + ',', 'amber'), paint(retry, 'amber'));
      } else if (bookStatus) rows.push(paint(bookStatus, 'amber'));
      appendTicket([metric(entry.orderType.toUpperCase(), quote(ref), 'cyan'), cap,
        ...(noSuggestion ? (columns(noSuggestion) <= width ? [noSuggestion] : ['No suggestion', edgeBlock])
          .map(line => paint(line, 'amber')) : [])], false, sideLabel);
      if (tab === 2) rows.push(metric(asset + ' LEFT', clockLeft, 'amber') + '  ' + meter(timeLeft / 300, 6, 'violet')
        + '  ' + metric('NEXT', clock(crypto?.nextStart), 'cyan'),
      flash('INDEX', cash(spot), ticks.spot, 'cyan') + '  ' + paint('@ ' + clock(spot == null ? null : crypto?.spotTime), 'soft'),
      metric('TO BEAT', cash(m ? crypto?.target : null), 'amber'));
      draw();
      return;
    }
    const marketLines = [paint(clean(marketLabel), 'ink'), [sideLabel,
      metric('NOTIONAL', cash(book?.volume ?? m?.volume), 'cyan'), metric('TAKER', pct(m?.rate), 'amber')].join(rowGap)];
    if (tab === 2) {
      marketLines.push([metric(asset + ' LEFT', clockLeft, timeLeft < 20 ? 'rose' : 'amber'),
        meter(timeLeft / 300, compact ? 7 : 18, timeLeft < 20 ? 'rose' : 'violet'),
        metric('NEXT', clock(crypto?.nextStart), 'cyan')].join('  '));
      marketLines.push([flash('INDEX', cash(spot), ticks.spot, 'cyan'), paint('@ ' + clock(spot == null ? null : crypto?.spotTime), 'soft'),
        metric('TO BEAT', cash(m ? crypto?.target : null), 'amber')].join('  '));
    }
    if (tab === 3) marketLines.push(metric('NWS', weather?.station ?? '—') + rowGap + metric('GFS MEMBERS', weather?.members ?? 0, 'violet'));
    box(tabs[tab] + ' / MARKET', marketLines);
    appendTicket([[metric(entry.orderType.toUpperCase(), quote(ref), 'cyan'), metric('P', pct(probability)),
      metric('RAW', pct(calc.raw), 'soft'), metric('NET', pct(calc.net), calc.eligible ? 'mint' : 'amber')].join('  '),
    cap, ...(noSuggestion ? [paint(noSuggestion, 'amber')] : []),
    ...(!compact ? [metric('KELLY', pct(calc.fraction) + ' × ' + pct(state?.settings.kellyFraction), 'violet')] : [])],
    true, sideLabel);
    if (tab === 2 && !short) rows.push(metric('STRATEGY', state?.automation?.strategy ?? 'DISARMED', 'cyan') + ' · '
      + clean(state?.automation?.message ?? 'No active rule'));
    const two = width >= 105 && !short;
    const depthWidth = two ? Math.floor((width - 2) / 2) : width;
    const sideWidth = width - depthWidth - 2;
    const depths = [...(book?.bids ?? []).slice(0, 5), ...(book?.asks ?? []).slice(0, 5)];
    const maxSize = Math.max(1, ...depths.map(l => l.size));
    const qty = n => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const levelWidth = Math.floor((depthWidth - 7) / 2), barWidth = Math.max(0, levelWidth - 20);
    const level = (q, tone) => q ? paint(pad(quote(q.price) + ' × ' + qty(q.size), Math.min(19, levelWidth)), tone)
      + (barWidth ? ' ' + meter(q.size / maxSize, barWidth, tone) : '') : paint('—', 'soft');
    const depthRows = [
      bbo,
      ...(book ? [pad(paint('BID DEPTH', 'mint'), levelWidth) + ' │ ' + paint('ASK DEPTH', 'rose'),
        ...Array.from({ length: Math.min(short ? 2 : 5, Math.max(book.bids.length, book.asks.length)) }, (_, i) =>
          pad(level(book.bids[i], 'mint'), levelWidth) + ' │ ' + level(book.asks[i], 'rose'))] : []),
      ...(bookStatus?.includes(', retrying') && columns(bookStatus) > depthWidth - 4
        ? bookStatus.split(', ').map(line => paint(line, 'amber'))
        : [bookStatus ? paint(bookStatus, 'amber') : paint('✓ Fresh REST required before each order', 'soft')])];
    const history = data?.history ?? [];
    const series = tab === 2 ? (crypto?.candles ?? []).map(c => Number(c.close)) : history.map(x => x.p);
    const chartTitle = tab === 2 ? 'REFERENCE INDEX / ' + clock(spot == null ? crypto?.candles?.at(-1)?.timestamp * 1000 : crypto?.spotTime)
      : 'PRICE HISTORY / ' + (history.length ? quote(history.at(-1).p) + ' @ ' + clock(history.at(-1).t * 1000) : 'NO OBSERVATIONS');
    const tape = (crypto?.tape ?? []).filter(t => t.result);
    const base = tape.length ? tape.filter(t => t.result === 'Up').length / tape.length : null;
    const chartRows = w => [...trace(series, w - 4, compact ? 2 : 3, tab === 2 ? 'violet' : 'cyan'),
      ...(tab === 2 ? [metric('UP BASE RATE', pct(base)) + '  ' + paint('N=' + tape.length, 'soft'),
        (crypto?.tape ?? []).slice(0, Math.max(1, Math.floor((w - 4) / 9))).map(t => paint(
          clock(t.start).slice(0, 5) + (t.result === 'Up' ? ' ▲' : t.result === 'Down' ? ' ▼' : ' ·'),
          t.result === 'Up' ? 'mint' : t.result === 'Down' ? 'rose' : 'soft')).join('  ')] : [])];
    const bookTitle = 'ORDER BOOK / ' + bookTime;
    if (two && tab !== 3) {
      const a = panel(bookTitle, depthRows, depthWidth), b = panel(chartTitle, chartRows(sideWidth), sideWidth);
      for (let i = 0; i < Math.max(a.length, b.length); i++) rows.push(pad(a[i] ?? '', depthWidth) + '  ' + (b[i] ?? ''));
    } else {
      box(bookTitle, depthRows);
      if (!short && tab !== 3) box(chartTitle, chartRows(width));
    }
    if (tab === 1) box('NOTES / RECENT PRINTS', [
      `BRIER ${state?.calibration.brier?.toFixed(4) ?? '—'} · N=${state?.calibration.count ?? 0}`,
      ...(notes ?? []).slice(0, 3).map(n => `${clock(n.time)}  ${clean(n.text)}`),
      ...(prints.length ? prints : book?.lastTrade ? [book.lastTrade] : []).map(t =>
        `${clock(t.time)}  ${quote(outcome?.id.endsWith(':yes') ? t.price : 1 - t.price)} × ${t.size}`),
    ]);
  } else if (tab === 4) {
    const equity = [state?.settings.bankroll, ...(state?.equity ?? []).map(x => x.equity)].filter(Number.isFinite);
    box('PAPER EQUITY / REALIZED P&L', [metric('VIRTUAL EQUITY', cash(equity.at(-1)), 'violet'),
      ...trace(equity, width - 4, compact ? 2 : 4, 'violet')]);
    box('ORDER LEDGER', (state?.trades ?? []).slice(0, 15).map(t =>
      `${t.mode}  ${t.status}  ${t.side} × ${t.shares}  FILL ${quote(t.fillPrice)} @ ${clock(t.filledAt ?? t.created)}  FEE ${cash(t.fees, 8)}  COST ${cash(t.cost)}  P&L ${cash(t.pnl ?? marks?.[t.id]?.pnl)}  ${clean(t.question)}`));
  } else {
    box('RISK SETTINGS', [`Bankroll ${cash(state?.settings.bankroll)}   Max bet ${cash(state?.settings.maxBet)}   Daily gross cap ${cash(state?.settings.dailyLoss)}`,
      `Minimum net edge ${state?.settings.edge ?? '—'} points   Kelly multiplier ${pct(state?.settings.kellyFraction)}`,
      `Pending live reconciliations ${state?.pendingLive ?? 0}   Feed ${state?.authenticatedFeed ? 'Authenticated WS + REST' : 'Public REST'}`]);
  }
  draw();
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

async function confirmOrder(title, review, prompt) {
  const resized = new Error('Resize to review order');
  const size = viewport();
  const frame = orderReviewFrame(title, review, prompt, output.columns - 1, output.rows);
  if (!frame) throw resized;
  const accepted = await new Promise((resolve, reject) => {
    const opened = performance.now();
    const onResize = () => {
      input.off('keypress', onKey);
      reject(resized);
    };
    const onKey = (_, key) => {
      const answer = keyboard.orderAnswer(key, performance.now() - opened);
      if (answer === undefined) return;
      input.off('keypress', onKey);
      output.off('resize', onResize);
      resolve(answer);
    };
    input.on('keypress', onKey);
    output.once('resize', onResize);
    output.write('\x1b[H\x1b[2J' + frame.join('\r\n'));
  });
  if (size !== viewport()) throw resized;
  return accepted && !stopping;
}

async function command(key) {
  if ((key === 'p' || key === 'c') && quoteRetryAt() > Date.now()) { render(); return; }
  if (key === 'p') {
    if (![0, 2, 3].includes(tab)) return;
    if (reviewedTicket !== viewport()) {
      notice = 'Resize to see ticket';
      render();
      return;
    }
  }
  editing = true;
  let rl;
  if (key !== 'p') {
    input.setRawMode(false);
    output.write('\x1b[?25h\x1b[H\x1b[2J');
    rl = createInterface({ input, output, terminal: true });
  }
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
    } else if (key === 'p') {
      const { m, outcome, calc, ref, probability, book } = ticket();
      if (!m?.accepting || !outcome || !book?.asks.length || !book?.bids.length || !calc.eligible || !(calc.stake > 0))
        throw new Error(feedMessage(focus().issue) ?? 'Ticket has no eligible executable order.');
      const expectedMode = state.mode;
      if (!fresh(book, Date.now(), expectedMode)) throw new Error('Live requires an order book at most 15s old. Wait for a fresh quote.');
      const { orderType } = entry;
      const terms = buyOrderTerms({ book, orderType, price: ref, calculate: price => sizedKelly({
        settings: state.settings, limits: state.limits, probability, price, rate: m.rate, budget: calc.stake,
      }) });
      if (!(terms.shares >= Math.max(book.min, .01))) throw new Error('The ticket cannot cover the market minimum.');
      const fill = getFill(terms.asks, terms.shares, terms.limit, m.rate);
      if (orderType === 'market' && !fill) throw new Error('Not enough liquidity for a full fill at the checked prices.');
      const review = [`Market: ${clean(m.question)}`, `Side: ${clean(outcome.name)}`,
        `${orderType === 'limit' ? 'Limit price' : 'Market price cap (estimate)'}: ${quote(terms.limit)}`,
        ...(fill ? [`Estimated contracts: ${terms.shares}`, `Estimated average fill price (VWAP): ${quote(fill.fillPrice)}`,
          `Estimated taker fee: ${cash(fill.fees, 8)}`, `Estimated total stake (incl. fee): ${cash(fill.cost, 8)}`]
          : [`Order contracts: ${terms.shares}`, 'No full-fill estimate at this limit; the order may rest.',
            `Maximum reserved stake (incl. fee): ${cash(terms.cost, 8)}`]),
        `Spend cap: ${cash(calc.stake)}`,
        'The desk rechecks a fresh book before sending. Estimates can change.'];
      const sideName = clean(outcome.name);
      const amount = fill ? cash(fill.cost, 8) + ' total' : cash(terms.cost, 8) + ' max';
      const prompt = `BUY ${sideName} @≤${quote(terms.limit)} · ${amount} · confirm? [y/N]`;
      if (!await confirmOrder(expectedMode + ' order review', review, prompt)) return;
      const confirm = expectedMode === 'live' ? 'SEND LIVE ORDER' : 'PLACE PAPER ORDER';
      const row = await api('/trade', { ...entry, probability, limit: ref, budget: calc.stake, slug: m.slug, outcome: outcome.id,
        desk: ['kelly', '', 'crypto', 'weather'][tab], expectedMode, event: weatherSlug, confirm });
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
      if (await ask(rl, 'Type ' + confirm) === confirm) {
        await api('/mode', { confirm });
        await refreshState();
      }
    } else if (key === 'x') {
      const confirm = state.killed ? 'RESET CIRCUIT' : 'KILL';
      if (await ask(rl, 'Type ' + confirm) === confirm) {
        await api('/kill', { confirm });
        await refreshState();
      }
    } else if (key === 'c' || key === 'd') {
      const row = await pick(rl, state.trades.filter(t => key === 'd' ? t.status === 'open'
        : t.status === 'filled' && !t.exit && t.mode === state.mode), t => t.mode + ' · ' + t.side + ' · ' + t.question);
      if (key === 'd') await api('/cancel', { id: row.id });
      else {
        const confirm = state.mode === 'live' ? 'CLOSE LIVE LOT' : 'CLOSE PAPER LOT';
        if (await ask(rl, 'Type ' + confirm) === confirm) await api('/close', { id: row.id, expectedMode: state.mode, confirm });
      }
    }
  } catch (error) {
    if (error.retryAt) executionRetryAt = error.retryAt;
    else notice = error.message;
  }
  finally {
    rl?.close();
    if (!stopping) {
      input.setRawMode(true);
      input.resume();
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
  clearInterval(animation);
  stopStream();
  input.setRawMode(false);
  output.write('\x1b[?2004l\x1b[?25h\x1b[?1049l');
  try { await desk.shutdown(); } finally { input.pause(); server.close(); }
}
emitKeypressEvents(input);
input.setRawMode(true);
output.write('\x1b[?1049h\x1b[?2004h\x1b[?25l');
input.on('keypress', (str, key) => {
  if (stopping || keyboard.isPaste(key)) return;
  if (key?.ctrl && key.name === 'c') { quit(); return; }
  if (editing) return;
  if (str === 'q') { quit(); return; }
  if (/^[1-6]$/.test(str)) {
    tab = Number(str) - 1; side = null; notice = ''; pollIssue = null; stopStream();
    entry = { ...entry, orderType: tab <= 1 ? 'limit' : 'market', limit: null };
    render();
    poll();
  } else if (state && ['s', 'm', 'o', 'e', 'p', 'n', 'a', 'l', 'x', 'c', 'd'].includes(str)) command(str);
});
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
output.on('resize', render);
const updates = setInterval(poll, bookPollMs);
const animation = setInterval(render, 250);
render();
poll();
