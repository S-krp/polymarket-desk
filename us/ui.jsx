import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { buyReview, kellyEdgeBlock, sizedKelly, settingsDefault } from './risk.js';
import { strategyNames } from './strategies.js';
import { bookAgeLabel, bookPollMs, feedMessage, freshBook as fresh } from './feed.js';
import './ui.css';

const tabs = [['kelly', '◈', 'Kelly'], ['research', '▤', 'Research'], ['crypto', '⌁', '5-minute Crypto'],
  ['weather', '☼', 'Weather'], ['ledger', '▦', 'Ledger'], ['risk', '⬡', 'Risk']];
const usd = (n, digits = 2) => Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: digits }) : '—';
const price = n => Number.isFinite(n) ? Number((n * 100).toFixed(6)) + '¢' : '—';
const pct = n => Number.isFinite(n) ? (n * 100).toFixed(2) + '%' : '—';
const clock = t => t ? new Date(t).toLocaleTimeString() : '—';

async function api(path, body, token) {
  const result = await fetch('/api' + path, body == null ? undefined : { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-desk-token': token }, body: JSON.stringify(body) });
  const json = await result.json();
  if (!result.ok) throw Object.assign(new Error(json.error ?? 'Request rejected.'), { retryAt: json.retryAt });
  return json;
}

function useFeed(path, interval = 0) {
  const [state, set] = useState({ path, value: null, error: null });
  const [revision, reload] = useState(0);
  useEffect(() => {
    if (!path) return;
    let active = true, busy = false, loaded = false, retryAt = 0;
    const update = async () => {
      if (busy || Date.now() < retryAt || document.hidden) return;
      busy = true;
      try { const value = await api(path); loaded = true; if (active) set({ path, value, error: null }); }
      catch (error) {
        retryAt = error.retryAt ?? 0;
        if (active) set({ path, value: null, error: error.message, issue: error });
      }
      finally { busy = false; }
    };
    update();
    const timer = interval ? setInterval(update, interval) : null;
    const resume = () => { if (interval || !loaded) update(); };
    document.addEventListener('visibilitychange', resume);
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', resume); };
  }, [path, interval, revision]);
  return { ...(state.path === path ? state : {}), reload: () => reload(n => n + 1) };
}

function useStream(slug, enabled) {
  const [stream, set] = useState({});
  useEffect(() => {
    if (!slug || !enabled) return;
    const events = new EventSource('/api/stream/' + slug);
    events.onmessage = e => {
      const frame = JSON.parse(e.data);
      set(prior => {
        const prev = prior.slug === slug ? prior : { slug, trades: [] };
        if (frame.disconnected) return { ...prev, books: null };
        if (frame.books) return { ...prev, books: frame.books };
        if (frame.trade) return { ...prev, trades: [frame.trade, ...prev.trades].slice(0, 12) };
        return prev;
      });
    };
    events.onerror = () => set(prior => ({ ...prior, books: null }));
    return () => events.close();
  }, [slug, enabled]);
  return enabled && stream.slug === slug ? stream : {};
}

const Box = ({ title, tag, children }) => <section className="box"><header><h2>{title}</h2>{tag && <span>{tag}</span>}</header>{children}</section>;
const Stat = ({ label, children }) => <div className="stat"><small>{label}</small><strong>{children}</strong></div>;
const Field = ({ label, children }) => <label>{label}{children}</label>;
const Msg = ({ children }) => children ? <p className="notice" role="status">{children}</p> : null;

function Spark({ series }) {
  const values = series.filter(Number.isFinite);
  if (values.length < 2) return <p className="muted">Not enough observations for a chart.</p>;
  const min = Math.min(...values), range = Math.max(...values) - min || 1;
  const points = values.map((v, i) => `${8 + i * 524 / (values.length - 1)},${79 - (v - min) * 66 / range}`).join(' ');
  return <svg className="spark" viewBox="0 0 540 91" role="img" aria-label="Historical series">
    <path d="M0 20H540 M0 45H540 M0 70H540" /><polyline points={points} /></svg>;
}

function Depth({ book, now, issue }) {
  const q = fresh(book, now) ? book : null;
  const bid = q?.bids[0], ask = q?.asks[0];
  return <Box title="Order book" tag={q ? q.source + ' · ' + bookAgeLabel(q, now) + ' · ' + clock(q.timestamp) : 'NO FRESH DATA'}>
    <div className="stats"><Stat label="Best bid">{price(bid?.price)}</Stat><Stat label="Best ask">{price(ask?.price)}</Stat>
      <Stat label="Spread">{price(bid && ask ? ask.price - bid.price : null)}</Stat></div>
    {q && <div className="depth">{[['Bids', q.bids], ['Asks', q.asks]].map(([name, levels]) => <div key={name}>
      <h3>{name} · contracts</h3>{levels.length ? levels.slice(0, 5).map((l, i) =>
        <div key={i}><span>{price(l.price)}</span><span>{l.size.toLocaleString()}</span></div>) : <p className="muted">Empty</p>}
    </div>)}</div>}
    <Msg>{q && (!ask || !bid) ? 'A side is empty. New orders are refused.' : !q
      ? feedMessage(issue, now) ?? (book ? 'Exchange book is stale or closed. Waiting for a fresh quote.' : 'Waiting for a fresh quote.') : null}</Msg>
  </Box>;
}

function Ticket({ desk, market, outcome, quote, state, now, act, event, modelProbability }) {
  const [orderType, setOrder] = useState(desk === 'kelly' ? 'limit' : 'market');
  const [prob, setProb] = useState('65'), [limit, setLimit] = useState('');
  const [budget, setBudget] = useState(''), [bank, setBank] = useState('');
  const [take, setTake] = useState(''), [stop, setStop] = useState('');
  const q = fresh(quote, now) ? quote : null;
  const tooOldForLive = q && !fresh(q, now, state.mode);
  const ask = q?.asks[0]?.price;
  const entry = orderType === 'limit' && limit !== '' ? Number(limit) / 100 : ask;
  const probability = modelProbability ?? (prob === '' ? NaN : Number(prob) / 100);
  const stakeCap = budget === '' ? undefined : Number(budget);
  const trading = desk !== 'research';
  const calc = entry > 0 && entry < 1 && probability >= 0 && probability <= 1
    ? sizedKelly({ settings: state.settings, limits: state.limits, price: entry, rate: market?.rate,
      bankroll: bank === '' ? undefined : Number(bank), budget: stakeCap, probability }) : {};
  const edgeBlock = kellyEdgeBlock(calc, state.settings.edge);
  const preview = trading && q?.bids.length && ask && calc.eligible && calc.stake > 0
    ? buyReview({ book: q, orderType, price: entry, rate: market.rate, mode: state.mode, calculate: price => sizedKelly({
      settings: state.settings, limits: state.limits, probability, price, rate: market.rate, budget: calc.stake,
    }) }) : null;
  const bounds = preview?.bounds;
  const side = market?.outcomes.find(item => item.id === outcome)?.name;
  const phrase = state.mode === 'live' ? 'SEND LIVE ORDER' : 'PLACE PAPER ORDER';
  const summary = bounds
    ? `${bounds.shares} contracts · price cap ${price(bounds.priceCap)} · total cap ${usd(bounds.totalCap, 10)} incl. fee` : '';
  return <Box title={trading ? 'Order ticket' : 'Thesis sizing'} tag="FEE-ADJUSTED">
    <div className="fields">
      {trading && <Field label="Type"><select value={orderType} onChange={e => setOrder(e.target.value)}><option value="limit">Limit</option><option value="market">Market</option></select></Field>}
      <Field label="Probability (%)"><input type="number" min="0" max="100" step=".1" value={modelProbability == null ? prob : (100 * modelProbability).toFixed(2)}
        readOnly={modelProbability != null} onChange={e => setProb(e.target.value)} /></Field>
      {trading && orderType === 'limit' && <Field label="Limit (¢)"><input type="number" min=".1" max="99.9" step=".1" value={limit} onChange={e => setLimit(e.target.value)}
        placeholder={ask == null ? '' : String(ask * 100)} /></Field>}
      {desk === 'kelly' && <Field label="Sizing bankroll ($)"><input type="number" min="1" placeholder={state.settings.bankroll} value={bank} onChange={e => setBank(e.target.value)} /></Field>}
      {trading && <Field label="Max spend ($)"><input type="number" min=".01" value={budget} placeholder={state.settings.maxBet} onChange={e => setBudget(e.target.value)} /></Field>}
      {desk === 'crypto' && <>
        <Field label="Take profit (%)"><input type="number" min=".01" value={take} onChange={e => setTake(e.target.value)} /></Field>
        <Field label="Stop loss (%)"><input type="number" min=".01" value={stop} onChange={e => setStop(e.target.value)} /></Field>
      </>}
    </div>
    <div className="stats"><Stat label="Raw edge">{pct(calc.raw)}</Stat><Stat label="Net edge">{pct(calc.net)}</Stat>
      <Stat label="Full Kelly">{pct(calc.fraction)}</Stat><Stat label="Taker fee / share">{price(calc.fee)}</Stat>
      {!edgeBlock && <Stat label="Capped stake">{usd(calc.stake)}</Stat>}</div>
    {edgeBlock && <Msg>No suggestion · {edgeBlock}</Msg>}
    {trading && tooOldForLive && <Msg>Live requires an order book at most 15s old. Wait for a fresh quote.</Msg>}
    {summary && <p>{summary}</p>}
    {trading && <button className="primary" disabled={!market?.accepting || !outcome || !bounds || state.killed || tooOldForLive || state.quoteBlocked}
      onClick={() => act('/trade', { desk, slug: market.slug, outcome, event,
        probability, orderType, limit: entry, budget: calc.stake, review: bounds, takeProfit: take === '' ? null : Number(take), stopLoss: stop === '' ? null : Number(stop),
        expectedMode: state.mode, confirm: phrase }, phrase, `${market.question}\nSide: ${side}\n${summary}`)}>Review & place {orderType === 'market' ? 'market' : 'limit'}</button>}
  </Box>;
}

function Market({ research, state, now, act }) {
  const [query, setQuery] = useState(''), [search, setSearch] = useState(''), [slug, setSlug] = useState(''), [side, setSide] = useState('');
  const [note, setNote] = useState(''), [forecast, setForecast] = useState('');
  const list = useFeed('/markets?q=' + encodeURIComponent(search), 0);
  const selected = (list.value ?? []).find(x => x.slug === slug) ?? (list.value ?? []).find(x => x.accepting) ?? list.value?.[0];
  const data = useFeed(selected ? '/market/' + selected.slug + '?outcome=' + encodeURIComponent(side) : null, bookPollMs);
  const m = data.value?.market ?? selected;
  const active = m?.outcomes.find(x => x.id === side) ?? m?.outcomes[0];
  const stream = useStream(m?.slug, state.authenticatedFeed);
  const ws = stream.books?.[active?.id];
  const q = fresh(ws, now) ? ws : data.value?.book;
  const notes = useFeed(research && m ? '/notes/' + m.slug : null, 3000);
  const history = data.value?.history ?? [];
  const trades = stream.trades?.length ? stream.trades : q?.lastTrade ? [q.lastTrade] : [];
  return <div className="grid"><div>
    <Box title="Market finder" tag="US GATEWAY">
      <form className="inline" onSubmit={e => { e.preventDefault(); setSearch(query); setSlug(''); setSide(''); list.reload(); }}>
        <input aria-label="Search markets" placeholder="Search markets or enter a slug" value={query} onChange={e => setQuery(e.target.value)} /><button>Search</button>
      </form>
      <select aria-label="Market" value={selected?.slug ?? ''} onChange={e => { setSlug(e.target.value); setSide(''); }}>
        {!list.value?.length && <option value="">No markets loaded</option>}
        {list.value?.map(m => <option key={m.slug} value={m.slug}>{m.question} · {m.slug}</option>)}</select>
      <Msg>{feedMessage(list.issue ?? data.issue, now)}</Msg>
      {m && <><h3 className="question">{m.question}</h3><div className="stats"><Stat label="Traded notional">{usd(q?.volume ?? m.volume)}</Stat><Stat label="Taker coefficient">{pct(m.rate)}</Stat></div>
        <Field label="Outcome"><select value={active?.id ?? ''} onChange={e => setSide(e.target.value)}>
          {m.outcomes.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field></>}
    </Box>
    <Ticket key={research ? 'research' : 'kelly'} desk={research ? 'research' : 'kelly'} market={m} outcome={active?.id} quote={q} state={state} now={now} act={act} />
    {research && <Box title="Research notes" tag={`BRIER ${state.calibration?.brier?.toFixed(4) ?? '—'} · N=${state.calibration?.count ?? 0}`}>
      <textarea aria-label="Note" placeholder="Write your thesis" value={note} onChange={e => setNote(e.target.value)} />
      <Field label="Optional forecast (%)"><input type="number" min="0" max="100" value={forecast} onChange={e => setForecast(e.target.value)} /></Field>
      <button disabled={!m || !note.trim()} onClick={async () => { if (await act('/notes', { slug: m.slug, text: note, outcome: active?.id,
        probability: forecast === '' ? null : Number(forecast) / 100 })) { setNote(''); setForecast(''); notes.reload(); } }}>Save timestamped note</button>
      <ul>{notes.value?.map(n => <li key={n.id}>{new Date(n.time).toLocaleString()} · {n.text}{n.probability != null && ' · ' + pct(n.probability)}</li>)}</ul>
    </Box>}
  </div><div><Depth book={q} now={now} issue={data.value?.bookIssue ?? data.issue} />
    <Box title="Price history" tag={history.length ? `LAST ${price(history.at(-1).p)} · ${clock(history.at(-1).t * 1000)}` : 'NO OBSERVATIONS'}>
      <Spark series={history.map(x => x.p)} />
    </Box>
    {research && <Box title="Recent trades" tag={stream.trades?.length ? 'STREAMED SINCE SUBSCRIBE' : 'LATEST REST PRINT'}><ul>{trades.map((t, i) =>
      <li key={i}>{clock(t.time)} · {price(active?.id?.endsWith(':yes') ? t.price : 1 - t.price)} · {t.size} contracts</li>)}</ul>
      {!trades.length && <p className="muted">{state.authenticatedFeed ? 'No streamed prints yet.' : 'No REST print is available. The trade stream requires US API credentials.'}</p>}</Box>}
  </div></div>;
}

function Crypto({ state, now, act }) {
  const [asset, setAsset] = useState('BTC'), [side, setSide] = useState('Up'), [rule, setRule] = useState(strategyNames[0]);
  const [p, setP] = useState('70'), [budget, setBudget] = useState('10'), [take, setTake] = useState('20'), [stop, setStop] = useState('15');
  const [min, setMin] = useState('10'), [max, setMax] = useState('120');
  const feed = useFeed('/crypto/' + asset, bookPollMs), d = feed.value;
  const m = now < Date.parse(d?.end) ? d?.market : null;
  const stream = useStream(m?.slug, state.authenticatedFeed);
  const outcome = m?.outcomes.find(o => o.name === side);
  const get = o => fresh(stream.books?.[o.id], now) ? stream.books[o.id] : d?.books[m.outcomes.indexOf(o)];
  const resolved = d?.tape.filter(x => x.result) ?? [], seconds = m ? Math.max(0, Math.ceil((Date.parse(d.end) - now) / 1000)) : null;
  const spotTime = now - d?.spotTime <= 20000 ? d?.spotTime : null;
  return <div className="grid"><div><Box title="Five-minute contracts" tag="EXCHANGE DISCOVERY">
    <div className="fields"><Field label="Asset"><select value={asset} onChange={e => setAsset(e.target.value)}>
      {['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE', 'BNB'].map(a => <option key={a}>{a}</option>)}</select></Field>
    <Field label="Outcome"><select value={side} onChange={e => setSide(e.target.value)}><option>Up</option><option>Down</option></select></Field></div>
    <Msg>{feedMessage(feed.issue ?? d?.discoveryIssue, now) ?? d?.unavailable ?? (d && !m ? 'Checking the new window…' : null)}</Msg>
    <div className="stats"><Stat label="Window remaining">{Number.isFinite(seconds) ? seconds + 's' : '—'}</Stat>
      <Stat label={'Price to beat · ' + clock(m && d?.from)}>{usd(m ? d?.target : null)}</Stat><Stat label={(d?.index ?? 'Reference') + ' · ' + clock(spotTime)}>{usd(spotTime ? d?.spot : null)}</Stat>
      <Stat label="Next listed window">{clock(d?.nextStart)}</Stat></div>
    <ul>{m?.outcomes.map(o => {
      const b = get(o), q = fresh(b, now) ? b : null;
      return <li key={o.id}>{o.name} · {price(q?.bids[0]?.price)} bid / {price(q?.asks[0]?.price)} ask · {clock(q?.timestamp)}</li>;
    })}</ul>
    </Box><Ticket desk="crypto" market={m} outcome={outcome?.id} quote={outcome && get(outcome)} state={state} now={now} act={act} />
    <Box title="Strategy controls" tag={state.automation ? 'ARMED' : 'DISARMED'}>
      <Field label="Entry rule"><select value={rule} onChange={e => setRule(e.target.value)}>{strategyNames.map(s => <option key={s}>{s}</option>)}</select></Field>
      <div className="fields">{[['Probability (%)', p, setP], ['Spend cap ($)', budget, setBudget], ['Take profit (%)', take, setTake],
        ['Stop loss (%)', stop, setStop], ['Min seconds left', min, setMin], ['Max seconds left', max, setMax]].map(([label, value, write]) =>
        <Field key={label} label={label}><input type="number" value={value} onChange={e => write(e.target.value)} /></Field>)}</div>
      <p className="muted">{state.automation?.message ?? (d?.signals?.[rule] ? 'Current signal: ' + d.signals[rule] : 'No current entry signal.')}</p>
      <button onClick={() => state.automation ? act('/automation', { stop: true }) : act('/automation', { asset, strategy: rule,
        probability: Number(p) / 100, budget: Number(budget), takeProfit: Number(take), stopLoss: Number(stop),
        minSeconds: Number(min), maxSeconds: Number(max), confirm: 'ARM ' + state.mode.toUpperCase() }, 'ARM ' + state.mode.toUpperCase())}>
        {state.automation ? 'Disarm strategy' : 'Arm strategy'}</button>
    </Box>
  </div><div><Depth book={outcome && get(outcome)} now={now} issue={d?.bookIssue ?? d?.discoveryIssue ?? feed.issue} />
    <Box title="Window results" tag={`UP RATE ${resolved.length ? pct(resolved.filter(t => t.result === 'Up').length / resolved.length) : '—'}`}>
      <ul>{d?.tape.map(t => <li key={t.start}>{clock(t.start)} · {t.result ?? 'Unresolved'}</li>)}</ul>
    </Box><Box title="Reference indicators" tag={clock(d?.spotTime)}>
      <div className="stats"><Stat label="RSI">{d?.indicators?.rsi?.toFixed(1) ?? '—'}</Stat>
        <Stat label="Momentum">{pct(d?.indicators?.momentum)}</Stat><Stat label="SMA spread">{usd(d?.indicators?.smaSpread)}</Stat>
        <Stat label="Book skew">{pct(d?.snapshot?.imbalance)}</Stat></div>
    </Box></div></div>;
}

function Weather({ state, now, act }) {
  const [slug, setSlug] = useState(''), [pick, setPick] = useState('');
  const events = useFeed('/weather'), event = slug || events.value?.[0]?.slug;
  const feed = useFeed(event ? '/weather/' + event + '?outcome=' + encodeURIComponent(pick) : null, bookPollMs);
  const d = feed.value, selection = d?.buckets.find(x => x.outcome === pick) ?? d?.buckets[0];
  const stream = useStream(selection?.market.slug, state.authenticatedFeed), ws = stream.books?.[selection?.outcome];
  const q = fresh(ws, now) ? ws : selection?.quote;
  return <div className="grid"><div><Box title="Daily high forecasts" tag="GFS ENSEMBLE + NWS">
    <select aria-label="Weather event" value={event ?? ''} onChange={e => { setSlug(e.target.value); setPick(''); }}>
      {events.value?.map(x => <option key={x.slug} value={x.slug}>{x.title}</option>)}</select>
    <Msg>{feedMessage(events.issue ?? feed.issue, now)}</Msg>
    {d && <><p className="muted">{d.date} · Settlement station {d.station} · {d.members} complete members</p>
      <table><thead><tr><th>Bucket</th><th>GFS</th><th>Yes ask</th><th>Updated</th></tr></thead><tbody>{d.buckets.map(x => {
        const b = x === selection ? q : x.quote, valid = fresh(b, now);
        return <tr key={x.market.slug}><td><button onClick={() => setPick(x.outcome)}>{x.label}</button></td>
          <td>{pct(x.probability)}</td><td>{price(valid ? b.asks[0]?.price : null)}</td><td>{valid ? clock(b.timestamp) : '—'}</td></tr>;
      })}</tbody></table></>}
    </Box>{selection && <Ticket desk="weather" market={selection.market} outcome={selection.outcome} event={event}
      quote={q} now={now} state={state} act={act} modelProbability={selection.probability} />}</div><Depth book={q} now={now} issue={selection?.bookIssue ?? feed.issue} /></div>;
}

function Ledger({ state, act }) {
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(state.trades.length / 15) - 1), currentPage = Math.min(page, lastPage);
  const rows = state.trades.slice(currentPage * 15, currentPage * 15 + 15);
  const ids = rows.filter(t => t.status === 'filled').map(t => t.id);
  const marks = useFeed(ids.length ? '/marks?ids=' + ids.join(',') : null, bookPollMs);
  return <><Box title="Paper equity" tag="REALIZED P&L"><Spark series={[state.settings.bankroll, ...(state.equity ?? []).map(x => x.equity)]} /></Box>
    <Box title="Orders and lots" tag={`${state.trades?.length ?? 0} RECORDS`}><div className="scroll"><table>
      <thead><tr><th>Market / lot</th><th>Mode</th><th>Status</th><th>Fill</th><th>Fees</th><th>Cost</th><th>P&L</th><th>Action</th></tr></thead>
      <tbody>{rows.map(t => <tr key={t.id}><td>{t.question}<small>{t.side} · {t.shares} · {clock(t.created)}</small></td>
        <td>{t.mode}</td><td>{t.exit && t.status === 'filled' ? 'Exit pending' : t.status}</td>
        <td>{price(t.fillPrice)}{t.filledAt && <small>{clock(t.filledAt)}</small>}{t.exitPrice != null && <small>Exit {price(t.exitPrice)} · {clock(t.settledAt)}</small>}</td>
        <td>{usd(t.fees, 8)}{t.exitFees != null && <small>Exit {usd(t.exitFees, 8)}</small>}</td>
        <td>{usd(t.cost)}</td><td>{usd(t.pnl ?? marks.value?.[t.id]?.pnl)}
          {marks.value?.[t.id] && <small>{price(marks.value[t.id].mark)} · {clock(marks.value[t.id].time)}</small>}</td>
        <td>{t.status === 'open' && <button onClick={() => act('/cancel', { id: t.id })}>Cancel</button>}
          {t.status === 'filled' && !t.exit && t.mode === state.mode && <button disabled={state.quoteBlocked} onClick={() => act('/close',
            { id: t.id, expectedMode: state.mode, confirm: 'CLOSE LIVE LOT' }, state.mode === 'live' ? 'CLOSE LIVE LOT' : null)}>Cash out</button>}</td>
      </tr>)}</tbody></table>{!rows.length && <p className="muted">No orders in this ledger.</p>}</div>
      {lastPage > 0 && <div className="inline"><button disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>Previous</button>
        <span>Page {currentPage + 1} of {lastPage + 1}</span><button disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>Next</button></div>}</Box></>;
}

function Risk({ state, act }) {
  const [draft, setDraft] = useState({});
  return <div className="grid"><Box title="Risk limits" tag={state.killed || state.limits.halted ? 'CIRCUIT OPEN' : 'CIRCUIT READY'}>
    <div className="fields">{Object.entries({ bankroll: 'Bankroll ($)', edge: 'Minimum edge (points)', maxBet: 'Max bet ($)',
      dailyLoss: 'Daily gross loss ($)', kellyFraction: 'Kelly multiplier (0–1)' }).map(([k, label]) =>
      <Field key={k} label={label}><input type="number" step="any" value={draft[k] ?? state.settings[k]}
        onChange={e => setDraft({ ...draft, [k]: e.target.value })} /></Field>)}</div>
    <button disabled={state.mode === 'live'} onClick={async () => { if (await act('/settings', { ...state.settings, ...draft })) setDraft({}); }}>Save risk limits</button>
  </Box><Box title="Execution controls" tag={state.mode.toUpperCase()}>
    <p>Paper is the startup default. Live requires your own approved US developer credentials in the server environment and explicit confirmation.</p>
    <div className="inline"><button disabled={state.mode === 'paper' && (!state.authenticatedFeed || state.killed)}
      onClick={() => state.mode === 'live' ? act('/mode', { confirm: 'PAPER' }) : act('/mode', { confirm: 'ENABLE LIVE' }, 'ENABLE LIVE')}>
      {state.mode === 'live' ? 'Disarm live' : 'Enable live'}</button>
      {state.killed && <button onClick={() => act('/kill', { confirm: 'RESET CIRCUIT' }, 'RESET CIRCUIT')}>Reset circuit</button>}</div>
    {state.pendingLive > 0 && <Msg>{state.pendingLive} live order(s) need reconciliation.</Msg>}
  </Box></div>;
}

function App() {
  const [tab, setTab] = useState('kelly'), [notice, setNotice] = useState(''), [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [executionRetryAt, setExecutionRetryAt] = useState(0);
  const stateFeed = useFeed('/state', 2500);
  const current = stateFeed.value ?? { mode: 'paper', settings: settingsDefault, limits: {}, trades: [] };
  const retryAt = Math.max(executionRetryAt, current.gatewayRetryAt ?? 0);
  const state = { ...current, quoteBlocked: retryAt > now };
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(timer); }, []);
  async function act(path, body, phrase, details) {
    if (!state.token || (busy && path !== '/kill')) return null;
    if ((path === '/trade' || path === '/close') && retryAt > Date.now()) return null;
    if (phrase && window.prompt((details ? details + '\n\n' : '') + 'Type ' + phrase + ' to confirm:') !== phrase) return null;
    setBusy(true);
    try {
      const result = await api(path, body, state.token);
      setNotice(path === '/trade' ? 'Order recorded: ' + result.status : 'Saved.');
      stateFeed.reload();
      return result;
    } catch (error) {
      if (error.retryAt) setExecutionRetryAt(error.retryAt);
      else setNotice(error.message);
      return null;
    }
    finally { setBusy(false); }
  }
  return <div className="layout"><aside><div className="logo">◈ <span>POLYMARKET<strong>US / DESK</strong></span></div>
    <div className="rail-label">WORKSPACE 01</div><nav>{tabs.map(([id, glyph, label]) => <button key={id} className={id === tab ? 'active' : ''} onClick={() => setTab(id)}><b>{glyph}</b>{label}</button>)}</nav>
    <footer>127.0.0.1 / LOCAL<br />US REGULATED VENUE</footer></aside><main>
      <div className="top"><div><small>TRADING WORKSTATION / US</small><h1>{tabs.find(t => t[0] === tab)?.[2]}</h1></div>
        <div className="top-actions"><span className={state.mode === 'live' ? 'badge live' : 'badge'}>● {state.mode.toUpperCase()}</span>
          <button className="danger" onClick={() => act('/kill', { confirm: 'KILL' }, 'KILL')}>Kill switch</button></div></div>
      <div className="summary stats"><Stat label="Risk room">{usd(state.limits.available)}</Stat><Stat label="Gross losses today">{usd(state.limits.losses)}</Stat>
        <Stat label="Reserved">{usd(state.limits.reserved)}</Stat><Stat label="Realized P&L">{usd(state.limits.pnl)}</Stat>
        <Stat label="Price feed">{state.authenticatedFeed ? 'WS + REST' : 'REST'}</Stat></div>
      <Msg>{stateFeed.error ?? (state.quoteBlocked ? feedMessage({ retryAt }, now) : notice)}</Msg>
      {(tab === 'kelly' || tab === 'research') && <Market key={tab} research={tab === 'research'} state={state} now={now} act={act} />}
      {tab === 'crypto' && <Crypto state={state} now={now} act={act} />}
      {tab === 'weather' && <Weather state={state} now={now} act={act} />}
      {tab === 'ledger' && <Ledger state={state} act={act} />}
      {tab === 'risk' && <Risk state={state} act={act} />}
    </main></div>;
}

createRoot(document.getElementById('root')).render(<App />);
