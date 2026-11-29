import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { assets, defaults, sizedKelly } from './desk.js';
import './ui.css';

const dollar = (n, digits = 2) => n == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: digits, minimumFractionDigits: digits }).format(n);
const prob = n => n == null ? '—' : (n * 100).toFixed(1) + '%';
const points = n => n == null ? '—' : (n > 0 ? '+' : '') + (n * 100).toFixed(2) + ' pp';
const quote = n => n == null ? '—' : (n * 100).toFixed(n * 100 % 1 ? 1 : 0) + '¢';
const date = t => t ? new Date(t).toLocaleString() : '—';
const clock = t => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
const modeNames = { kelly: ['◈', 'Kelly desk', '01 / POSITION SIZING'], research: ['▤', 'Research desk', '02 / MARKET INTELLIGENCE'],
  crypto: ['⌁', '5-minute crypto', '03 / SHORT-DURATION MARKETS'], weather: ['☼', 'Weather desk', '04 / FORECAST SIGNALS'],
  ledger: ['▦', 'Trade ledger', 'WORKSPACE / EXECUTION HISTORY'], wallet: ['▣', 'Wallet', 'WORKSPACE / LOCAL CUSTODY'],
  settings: ['⚙', 'Risk settings', 'WORKSPACE / RISK CONTROLS'] };

async function api(path, body, token) {
  const response = await fetch('/api' + path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-desk-token': token }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Request failed.');
  return result;
}

function useFeed(path, every = 0) {
  const [result, setResult] = useState({ key: path, value: null, error: null });
  const [version, reload] = useState(0);
  useEffect(() => {
    if (!path) return;
    let active = true, loading = false;
    async function update() {
      if (loading) return;
      loading = true;
      try {
        const value = await api(path);
        if (active) setResult({ key: path, value, error: null });
      } catch (error) {
        if (active) setResult(old => ({ key: path, value: old.key === path ? old.value : null, error: error.message }));
      } finally { loading = false; }
    }
    update();
    const id = every ? setInterval(update, every) : undefined;
    return () => { active = false; clearInterval(id); };
  }, [path, every, version]);
  return { ...(result.key === path ? result : { value: null, error: null }), reload: () => reload(x => x + 1) };
}

function useQuotes(outcomes) {
  const key = (outcomes ?? []).map(o => o.id).join(',');
  const [data, setData] = useState({ key: '', values: {}, open: false });
  useEffect(() => {
    if (!key) return;
    let finished = false, ws, retry, heartbeat, lastFrame;
    const level = (levels, direction) => {
      const prices = (levels ?? []).map(l => Number(l.price)).filter(p => p > 0 && p < 1);
      return prices.length ? (direction === 'bid' ? Math.max(...prices) : Math.min(...prices)) : null;
    };
    const price = value => +value > 0 && +value < 1 ? Number(value) : null;
    function connect() {
      if (finished) return;
      ws = new WebSocket('wss://ws-subscriptions-clob.polymarket.com/ws/market');
      ws.onopen = () => {
        lastFrame = Date.now();
        ws.send(JSON.stringify({ assets_ids: key.split(','), type: 'market', custom_feature_enabled: true }));
        heartbeat = setInterval(() => {
          if (Date.now() - lastFrame > 35000) ws.close();
          else if (ws.readyState === WebSocket.OPEN) ws.send('PING');
        }, 10000);
        setData({ key, values: {}, open: true });
      };
      ws.onmessage = ({ data: message }) => {
        lastFrame = Date.now();
        let parsed;
        try { parsed = JSON.parse(message); } catch { return; }
        const quotes = {};
        for (const x of Array.isArray(parsed) ? parsed : [parsed]) {
          if (x.event_type === 'book') quotes[x.asset_id] = { bid: level(x.bids, 'bid'), ask: level(x.asks, 'ask') };
          if (x.event_type === 'best_bid_ask') quotes[x.asset_id] = { bid: price(x.best_bid), ask: price(x.best_ask) };
          if (x.event_type === 'price_change') for (const c of x.price_changes ?? []) {
            quotes[c.asset_id] = { bid: price(c.best_bid), ask: price(c.best_ask) };
          }
        }
        if (Object.keys(quotes).length) setData(d => ({ key, open: true, values: { ...d.values, ...quotes } }));
      };
      ws.onclose = () => {
        clearInterval(heartbeat);
        if (!finished) {
          setData({ key, open: false, values: {} });
          retry = setTimeout(connect, 3000);
        }
      };
    }
    connect();
    return () => { finished = true; clearInterval(heartbeat); clearTimeout(retry); ws?.close(); };
  }, [key]);
  return data.key === key ? data : { open: false, values: {} };
}

const Panel = ({ title, tag, children, className = '' }) => <section className={'panel ' + className}>
  <header className="panel-head"><h2>{title}</h2>{tag && <span className="tag">{tag}</span>}</header>{children}</section>;
const Alert = ({ children }) => children ? <p role="status" className="alert">{children}</p> : null;
const Empty = ({ children }) => <div className="empty">{children}</div>;
const Metric = ({ name, value, tone, note }) => <div className="metric"><span>{name}</span><strong className={tone}>{value}</strong>{note && <small>{note}</small>}</div>;
const NumberField = ({ name, value, update, min, max, step = 'any' }) => <label>{name}
  <input type="number" value={value} min={min} max={max} step={step} onChange={e => update(e.target.value)}/></label>;

function MarketPicker({ selected, pick }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const feed = useFeed('/markets?q=' + encodeURIComponent(search));
  useEffect(() => {
    if (!selected && feed.value?.length) pick(feed.value.find(m => m.accepting && m.outcomes.length) ?? feed.value[0]);
  }, [feed.value, selected, pick]);
  return <Panel title="Market finder" tag="GAMMA">
    <form className="search" onSubmit={e => { e.preventDefault(); setSearch(query); feed.reload(); }}>
      <input aria-label="Search markets" placeholder="Search a market or paste a Polymarket URL" value={query} onChange={e => setQuery(e.target.value)}/>
      <button>Search</button>
    </form>
    <Alert>{feed.error}</Alert>
    <label>Market<select value={selected?.slug ?? ''} onChange={e => pick(feed.value.find(m => m.slug === e.target.value))}>
      {!feed.value && <option value="">Loading markets…</option>}
      {feed.value?.length === 0 && <option value="">No markets found</option>}
      {selected && !feed.value?.some(m => m.slug === selected.slug) && <option value={selected.slug}>{selected.question}</option>}
      {feed.value?.map(m => <option key={m.slug} value={m.slug}>{m.question}</option>)}
    </select></label>
  </Panel>;
}

function SizeMetrics({ calc, edge, settings }) {
  return <><div className="metrics four">
    <Metric name="Raw edge" value={points(calc.raw)}/><Metric name="After taker fee" value={points(calc.net)} tone={calc.eligible ? 'mint' : ''}/>
    <Metric name="Kelly fraction" value={prob(calc.fraction)}/><Metric name="Capped stake" value={dollar(calc.stake)} tone="mint"/>
  </div><div className="callout"><strong>{calc.eligible ? 'Edge clears the threshold' : 'No order suggested'}</strong>
    <span>Requires more than {edge} pp after fees. Fee per share: {dollar(calc.fee, 4)} · per-bet cap: {dollar(settings.maxBet)}.</span>
  </div></>;
}

function Depth({ result, live, selected }) {
  const b = result?.book;
  const q = live.values[selected];
  return <Panel title="Order book" tag={live.open ? '● WS CONNECTED' : 'REST SNAPSHOT'}>
    <div className="metrics two"><Metric name="Best bid" value={quote(q ? q.bid : b?.bids[0]?.price)} tone="mint"/>
      <Metric name="Best ask" value={quote(q ? q.ask : b?.asks[0]?.price)} tone="orange"/></div>
    {b ? <div className="book"><div><h3>BIDS · SNAPSHOT</h3>{b.bids.slice(0, 5).map(x => <div key={x.price}><span>{quote(x.price)}</span><span>{x.size.toLocaleString()}</span></div>)}</div>
      <div><h3>ASKS · SNAPSHOT</h3>{b.asks.slice(0, 5).map(x => <div key={x.price}><span>{quote(x.price)}</span><span>{x.size.toLocaleString()}</span></div>)}</div></div>
      : <Empty>No depth snapshot available.</Empty>}
  </Panel>;
}

function MarketDesk({ research, state, act }) {
  const [selected, setSelected] = useState(null);
  const [outcome, setOutcome] = useState('');
  const [estimate, setEstimate] = useState('65');
  const [limit, setLimit] = useState('');
  const [note, setNote] = useState('');
  const [bank, setBank] = useState('');
  const slug = selected?.slug;
  const details = useFeed(slug ? '/market/' + slug + '?outcome=' + outcome : null, 12000);
  const m = details.value?.market ?? selected;
  const active = m?.outcomes.find(o => o.id === outcome) ?? m?.outcomes[0];
  const live = useQuotes(m?.outcomes);
  const notes = useFeed(research && slug ? '/notes/' + slug : null);
  const { settings, mode, limits } = state;
  const q = live.values[active?.id];
  const restAsk = details.value?.book?.asks[0]?.price;
  const marketPrice = (q ? q.ask : restAsk) ?? active?.price;
  const price = research || limit === '' ? marketPrice : +limit / 100;
  const bankroll = bank === '' || research ? settings.bankroll : +bank;
  const ready = price > 0 && price < 1 && estimate !== '' && +estimate >= 0 && +estimate <= 100 && bankroll > 0;
  const calc = ready ? sizedKelly({ settings, limits, bankroll, probability: +estimate / 100, price, rate: m?.rate }) : {};
  const order = { desk: 'kelly', slug, outcome: active?.id, probability: +estimate / 100, limit: price,
    budget: calc.stake };
  function pick(next) { setSelected(next); setOutcome(''); setLimit(''); setNote(''); }
  return <div className="columns"><div className="stack">
    <MarketPicker selected={selected} pick={pick}/>
    <Panel title={research ? 'Research thesis' : 'Kelly calculator'} tag={research ? 'SIZING ONLY' : 'BUY LIMIT'}>
      <div className="market-title">{m?.question ?? 'Select a market to begin'}</div>
      <div className="fields three"><label>Outcome<select aria-label="Outcome" value={active?.id ?? ''} onChange={e => { setOutcome(e.target.value); setLimit(''); }}>
        {m?.outcomes.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select></label>
      <NumberField name="Your probability (%)" value={estimate} update={setEstimate} min={0} max={100}/>
      {!research && <NumberField name="Limit price (¢)" value={limit === '' && price != null ? +(price * 100).toFixed(3) : limit} update={setLimit} min={.1} max={99.9}/>}</div>
      {!research && <div className="fields two"><NumberField name="Sizing bankroll ($)" value={bank === '' ? settings.bankroll : bank} update={setBank} min={1} max={1000000}/>
        <div className="form-metric"><small>TAKER FEE RATE</small><strong>{prob(m?.rate)}</strong></div></div>}
      <SizeMetrics calc={calc} edge={settings.edge} settings={settings}/>
      {!research && <div className="actions">
        <button className="primary" disabled={!calc.eligible || !calc.stake || !m?.accepting || limits?.halted} onClick={() => act('/trade', order, 'Limit order added.', mode === 'live' ? 'Send this real limit order?' : null)}>
          Place {mode} limit order</button>
        <button disabled={!calc.eligible || !calc.stake || !m?.accepting || limits?.halted} onClick={() => act('/automation', { ...order, confirm: 'ARM ' + mode.toUpperCase() }, 'Kelly automation armed.', 'Arm one Kelly order for this market when it passes the risk checks?')}>Arm auto order</button>
      </div>}
      {research && m?.description && <details><summary>Read market resolution rules</summary><p>{m.description}</p></details>}
    </Panel>
    {research && <Panel title="Research log" tag="TIMESTAMPED · LOCAL">
      <textarea aria-label="Research note" maxLength={4000} placeholder="Write the thesis, catalyst, source, or what would invalidate it…" value={note} onChange={e => setNote(e.target.value)}/>
      <div className="actions"><button className="primary" disabled={!note.trim() || !slug} onClick={async () => {
        if (await act('/notes', { slug, text: note }, 'Research note saved.')) { setNote(''); notes.reload(); }
      }}>Save note</button></div>
      {notes.value?.map(n => <article className="note" key={n.id}><time>{date(n.time)}</time><p>{n.text}</p></article>)}
      {notes.value?.length === 0 && <Empty>No notes yet for this market.</Empty>}
    </Panel>}
  </div><div className="stack">
    <Depth result={details.value} live={live} selected={active?.id}/>
    <Panel title={research ? 'Price history' : 'Market context'} tag={research ? '24H · CLOB' : 'POLYMARKET.COM'}>
      <div className="metrics two"><Metric name="24h volume" value={dollar(m?.volume24, 0)}/><Metric name="24h move (first outcome)" value={points(m?.change24)} note={'Lifetime volume: ' + dollar(m?.volume, 0)}/></div>
      {research && <Chart data={details.value?.history}/>}
      <Alert>{details.error ?? (details.value?.unavailable?.length ? 'Temporarily unavailable: ' + details.value.unavailable.join(', ') : null)}</Alert>
      {!research && <p className="fine">The calculator uses the verified fee schedule for this market. One Kelly limit order can rest in each execution mode.</p>}
    </Panel>
    {research && <Panel title="Recent trades" tag="DATA API">
      {details.value?.trades?.length ? <table><thead><tr><th>Time</th><th>Trade</th><th>Price</th><th>Size</th></tr></thead>
        <tbody>{details.value.trades.map((t, i) => <tr key={i}><td>{clock(t.timestamp * 1000)}</td><td>{t.side} {t.outcome}</td><td>{quote(t.price)}</td><td>{t.size.toFixed(2)}</td></tr>)}</tbody></table>
        : <Empty>No recent trades returned.</Empty>}
    </Panel>}
  </div></div>;
}

function Chart({ data }) {
  if (!data || data.length < 2) return <Empty>No history points returned.</Empty>;
  const low = Math.min(...data.map(p => p.p)), high = Math.max(...data.map(p => p.p));
  const count = data.length - 1;
  const line = data.map(({ p }, i) => [10 + i * 480 / count, 112 - ((p - low) / (high - low || 1)) * 96].join(',')).join(' ');
  return <figure className="chart"><svg viewBox="0 0 500 130" role="img" aria-label="Historical outcome price">
    <path d="M10 112H490 M10 80H490 M10 48H490 M10 16H490" className="chart-grid"/>
    <polyline fill="none" vectorEffect="non-scaling-stroke" className="chart-line" points={line}/></svg>
    <figcaption><span>{clock(data[0].t * 1000)}</span><span>Range {quote(low)}–{quote(high)}</span><span>{clock(data[count].t * 1000)}</span></figcaption></figure>;
}

function CryptoDesk({ state, act }) {
  const [asset, setAsset] = useState('BTC');
  const [side, setSide] = useState('Up');
  const [estimate, setEstimate] = useState('65');
  const [spend, setSpend] = useState('10');
  const [now, setNow] = useState(Date.now());
  const feed = useFeed('/crypto/' + asset, 8500);
  const data = feed.value, m = data?.market;
  const live = useQuotes(m?.outcomes);
  const seconds = Math.max(0, Math.ceil((Date.parse(data?.end) - now) / 1000)) || 0;
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 700); return () => clearInterval(timer); }, []);
  useEffect(() => { if (data && !seconds) feed.reload(); }, [data?.end, seconds]);
  const top = (o, i) => live.values[o.id] ?? { bid: data.books[i]?.bids[0]?.price, ask: data.books[i]?.asks[0]?.price };
  const index = m?.outcomes.findIndex(o => o.name === side);
  const outcome = index >= 0 ? m.outcomes[index] : null;
  const ask = outcome ? top(outcome, index).ask : null;
  const valid = estimate !== '' && +estimate >= 0 && +estimate <= 100 && +spend >= .01;
  const calc = ask && valid ? sizedKelly({ settings: state.settings, limits: state.limits, budget: +spend,
    probability: +estimate / 100, price: ask, rate: m.rate }) : {};
  const order = { desk: 'crypto', slug: m?.slug, outcome: outcome?.id, asset, side, probability: +estimate / 100, budget: +spend };
  const resolved = data?.tape.filter(t => t.result) ?? [];
  const base = resolved.length ? resolved.filter(t => t.result === 'Up').length / resolved.length : null;
  return <><div className="asset-bar">{assets.map(a => <button key={a} className={asset === a ? 'active' : ''} onClick={() => setAsset(a)}>{a}</button>)}</div>
    <Alert>{feed.error}</Alert><div className="columns"><div className="stack">
      <Panel title={asset + ' / Up or Down'} tag={live.open ? '● WS CONNECTED' : 'REST SNAPSHOT'}>
        <div className="metrics three"><Metric name="Time remaining" value={data ? `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}` : '—'} tone="mint" note={data && clock(data.from) + '–' + clock(data.end) + ' local'}/>
          <Metric name="Oracle price to beat" value={dollar(data?.target, asset === 'DOGE' ? 5 : 2)} note="Polymarket opening reference"/>
          <Metric name="Live spot" value={dollar(data?.spot, asset === 'DOGE' ? 5 : 2)} note="Coinbase USD · not the oracle"/></div>
        <div className="book outcomes">{m?.outcomes.map((o, i) => <div key={o.id}><h3>{o.name.toUpperCase()}</h3>
          <div><span>Bid</span><b className="mint">{quote(top(o, i).bid)}</b></div><div><span>Ask</span><b className="orange">{quote(top(o, i).ask)}</b></div></div>)}</div>
        <p className="fine">288 windows/day. Correct shares pay $1 after official oracle resolution. Spot is informational only.</p>
      </Panel>
      <Panel title="Execution ticket" tag={state.mode.toUpperCase()}>
        <div className="fields three"><label>Outcome<select value={side} onChange={e => setSide(e.target.value)}><option>Up</option><option>Down</option></select></label>
          <NumberField name="Your probability (%)" value={estimate} update={setEstimate} min={0} max={100}/>
          <NumberField name="Max spend ($)" value={spend} update={setSpend} min={0.01} max={state.settings.maxBet}/></div>
        <SizeMetrics calc={calc} edge={state.settings.edge} settings={state.settings}/>
        <div className="actions"><button className="primary" disabled={!calc.eligible || !calc.stake || !m?.accepting || !seconds || state.limits?.halted}
          onClick={() => act('/trade', order, 'Trade recorded.', state.mode === 'live' ? 'Send a real fill-or-kill buy at the current best ask?' : null)}>Place {state.mode} trade</button>
          <button disabled={!valid || state.limits?.halted} onClick={() => act('/automation', { ...order, confirm: 'ARM ' + state.mode.toUpperCase() },
            'Crypto automation armed.', 'Use this same outcome and your probability in each new 5-minute window when it clears the risk and edge checks?')}>Arm window rule</button></div>
      </Panel></div><div className="stack"><Panel title="Recent results" tag="OFFICIAL RESOLUTION">
        <div className="metrics two"><Metric name="Up base rate" value={prob(base)} tone="mint" note={resolved.length + ' resolved windows'}/>
          <Metric name="Down base rate" value={prob(base == null ? null : 1 - base)}/></div>
        {data?.tape.length ? <table><thead><tr><th>Window</th><th>Oracle close</th><th>Result</th></tr></thead>
          <tbody>{data.tape.map(t => <tr key={t.start}><td>{clock(t.start)}</td><td>{dollar(t.final, asset === 'DOGE' ? 5 : 2)}</td><td className={t.result === 'Up' ? 'mint' : t.result ? 'orange' : ''}>{t.result ?? 'Pending'}</td></tr>)}</tbody></table>
          : <Empty>Waiting for recent windows.</Empty>}
      </Panel></div></div></>;
}

function WeatherDesk({ state, act }) {
  const events = useFeed('/weather', 120000);
  const [slug, setSlug] = useState('');
  const event = slug || events.value?.[0]?.slug;
  const weather = useFeed(event ? '/weather/' + event : null, 30000);
  const data = weather.value;
  const live = useQuotes(data?.buckets.flatMap(b => b.market.outcomes.filter(o => o.id === b.outcome)));
  return <div className="stack"><Panel title="Daily high temperature markets" tag="GAMMA × OPEN-METEO">
    <label>Station market<select value={event ?? ''} onChange={e => setSlug(e.target.value)}>
      {!events.value?.length && <option value="">{events.value ? 'No eligible station events found' : 'Finding station events…'}</option>}
      {events.value?.map(e => <option key={e.slug} value={e.slug}>{e.title}</option>)}
    </select></label>
    <Alert>{events.error ?? weather.error}</Alert>
    {data && <div className="metrics three"><Metric name="Resolution station" value={data.station}/><Metric name="Target local day" value={data.date}/>
      <Metric name="Forecast members" value={data.members} tone="mint" note="GFS ensemble · hourly maxima"/></div>}
  </Panel><Panel title="Forecast vs. market" tag={live.open ? '● WS CONNECTED' : 'CLOB SNAPSHOT'}>
    {data ? <><div className="table-scroll"><table><thead><tr><th>Bucket</th><th>Model P(Yes)</th><th>Bid / Ask</th><th>Net edge</th><th>Capped stake</th><th>Order</th></tr></thead>
      <tbody>{data.buckets.map(b => {
        const q = live.values[b.outcome];
        const ask = q ? q.ask : b.ask;
        const calc = ask ? sizedKelly({ settings: state.settings, limits: state.limits, probability: b.probability, price: ask, rate: b.market.rate }) : {};
        return <tr key={b.market.slug}><td>{b.market.bucket}</td><td>{prob(b.probability)}</td><td>{quote(q ? q.bid : b.bid)} / {quote(ask)}</td>
          <td className={calc.eligible ? 'mint' : ''}>{points(calc.net)}</td><td>{dollar(calc.stake)}</td>
          <td><button disabled={!calc.eligible || !calc.stake || !b.market.accepting || state.limits?.halted}
            onClick={() => act('/trade', { desk: 'weather', event, slug: b.market.slug, outcome: b.outcome, probability: b.probability },
              'Weather trade recorded.', state.mode === 'live' ? 'Buy this weather bucket with real pUSD if it still clears the edge and risk gates?' : null)}>Buy {state.mode}</button></td></tr>;
      })}</tbody></table></div>
      <div className="actions"><button disabled={state.limits?.halted} onClick={() => act('/automation', { desk: 'weather', event, probability: 0,
        confirm: 'ARM ' + state.mode.toUpperCase() }, 'Weather automation armed.', 'Arm one weather order for the strongest fee-adjusted eligible bucket in this event?')}>Arm best-bucket rule</button></div>
      <details><summary>Resolution rules and model limitations</summary><p>{data.description}</p>
        <p>Raw ensemble frequency is not a calibrated probability. The forecast grid and hourly maxima can differ from the station’s reported observations.</p></details>
    </> : <Empty>{weather.error ? 'No verified forecast available.' : 'Waiting for the station ensemble and quotes.'}</Empty>}
  </Panel></div>;
}

function Ledger({ state, act }) {
  const [filter, filters] = useState('all');
  const rows = state.trades.filter(t => filter === 'all' || t.mode === filter);
  return <Panel title="Order & result history" tag="LOCAL PERSISTENCE">
    <label>Execution mode<select value={filter} onChange={e => filters(e.target.value)}><option value="all">All modes</option><option value="paper">Paper</option><option value="live">Live</option></select></label>
    <div className="table-scroll">{rows.length ? <table><thead><tr><th>Market / Time</th><th>Desk / Mode</th><th>Shares</th><th>Cost</th><th>Status</th><th>P&L</th><th>Action</th></tr></thead>
      <tbody>{rows.map(t => <tr key={t.id}><td><a href={'https://polymarket.com/market/' + t.slug} target="_blank" rel="noreferrer">{t.question}</a><small>{date(t.created)} · {t.side} · {quote(t.fillPrice ?? t.limit)}</small></td>
        <td>{t.desk} / {t.mode}</td><td>{t.shares.toFixed(2)}</td><td>{dollar(t.cost)}</td><td><span className="tag">{t.status}</span></td>
        <td className={t.pnl > 0 ? 'mint' : t.pnl < 0 ? 'orange' : ''}>{dollar(t.pnl)}</td>
        <td>{t.status === 'open' && <button onClick={() => act('/cancel', { id: t.id }, 'Order canceled.', t.mode === 'live' ? 'Cancel this live order?' : null)}>Cancel</button>}</td></tr>)}</tbody></table>
      : <Empty>No orders yet. In paper mode, trades use displayed book liquidity and settle only after the market resolves.</Empty>}</div>
    <p className="fine">Live costs and P&L are conservative estimates, not venue account statements.</p>
  </Panel>;
}

function Settings({ state, act }) {
  const [draft, setDraft] = useState(state.settings);
  return <Panel title="Trading limits" tag="APPLIED SERVER-SIDE">
    <form onSubmit={e => { e.preventDefault(); act('/settings', draft, 'Risk limits saved.'); }}>
      <div className="fields two">{Object.entries({ bankroll: ['Bankroll ($)', 1], edge: ['Minimum fee-adjusted edge (pp)', 8],
        maxBet: ['Maximum per bet ($)', .01], dailyLoss: ['Daily loss limit ($)', .01] }).map(([key, [name, min]]) =>
        <NumberField key={key} name={name} min={min} max={key === 'edge' ? 99 : 1000000} value={draft[key]}
          update={v => setDraft({ ...draft, [key]: v })}/>)}</div>
      <div className="callout"><strong>Open exposure counts against the daily budget.</strong><span>Gross losses do not net against winnings. The loss counter resets at midnight UTC; unsettled exposure carries over.</span></div>
      <div className="actions"><button className="primary" disabled={state.mode === 'live'}>Save limits</button></div>
    </form>
  </Panel>;
}

function Wallet({ state, act }) {
  const [password, setPassword] = useState('');
  const [privateKey, setPrivate] = useState('');
  const [show, setShow] = useState('');
  const [recipient, setRecipient] = useState('');
  const [coin, setCoin] = useState('pUSD');
  const [amount, setAmount] = useState('');
  const [preview, setPreview] = useState(null);
  const [hash, setHash] = useState('');
  const { address, unlocked } = state.wallet;
  const balances = useFeed(address ? '/wallet/balances' : null, 30000);
  useEffect(() => {
    if (!show) return;
    const t = setTimeout(() => setShow(''), 20000);
    return () => clearTimeout(t);
  }, [show]);
  async function walletAction(path, input, success, confirm) {
    setPassword('');
    return act(path, input, success, confirm);
  }
  return <div className="columns"><div className="stack"><Panel title="Local Polygon wallet" tag={unlocked ? 'UNLOCKED' : 'LOCKED'}>
    <p className="fine">The encrypted keystore stays on this computer. Do not reuse a wallet you trade with elsewhere. Back up the keystore and its password securely.</p>
    {address && <output className="address">{address}</output>}
    <label>Wallet password<input type="password" minLength={12} maxLength={256} autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} placeholder="12 characters minimum"/></label>
    {!address && <label>Import existing key (optional)<input type="password" spellCheck="false" autoComplete="off" placeholder="0x-prefixed private key" value={privateKey} onChange={e => setPrivate(e.target.value)}/></label>}
    <div className="actions">{!address ? <><button className="primary" disabled={password.length < 12}
      onClick={() => { setPrivate(''); walletAction('/wallet/create', { password }, 'Wallet created. Unlock it to sign.'); }}>Generate wallet</button>
      <button disabled={!privateKey || password.length < 12} onClick={() => { setPrivate(''); walletAction('/wallet/create', { password, imported: privateKey }, 'Wallet imported.'); }}>Import key</button></>
      : <><button className="primary" disabled={!unlocked && password.length < 12} onClick={() => {
        setShow(''); setPreview(null);
        return unlocked ? walletAction('/wallet/lock', {}, 'Wallet locked and live mode disabled.', 'Lock and attempt to cancel outstanding live desk orders?')
          : walletAction('/wallet/unlock', { password }, 'Wallet unlocked.');
      }}>{unlocked ? 'Lock wallet' : 'Unlock wallet'}</button>
      <button disabled={password.length < 12} onClick={async () => {
        const r = await walletAction('/wallet/export', { password, confirm: 'EXPORT PRIVATE KEY' }, null, 'Display your private key for 20 seconds? Anyone who sees it can spend your funds.');
        if (r) setShow(r.privateKey);
      }}>Export key</button></>}</div>
    {show && <div className="callout"><strong>Private key — never share this</strong><output className="address">{show}</output>
      <button onClick={() => setShow('')}>Hide now</button></div>}
  </Panel>
  <Panel title="Enable trading approvals" tag="ON-CHAIN · GAS REQUIRED">
    <p className="fine">For a funded Polygon EOA only. The official SDK sets up the approvals needed by both Polymarket position systems. This can spend POL gas, but does not place an order.</p>
    <div className="actions"><button disabled={!unlocked || password.length < 12 || state.mode === 'live'} onClick={() => walletAction('/wallet/approvals',
      { password, confirm: 'APPROVE TRADING' }, 'Trading approvals submitted.', 'Confirm on-chain approvals and Polygon gas fees?')}>Set up approvals</button></div>
  </Panel></div><div className="stack"><Panel title="Polygon balances" tag="CHAIN 137">
    <div className="metrics two"><Metric name="Trading collateral" value={balances.value ? balances.value.pUSD + ' pUSD' : '—'}/>
      <Metric name="Network gas" value={balances.value ? balances.value.POL + ' POL' : '—'}/></div>
    <Alert>{balances.error}</Alert>
    <div className="actions"><button disabled={!address} onClick={balances.reload}>Refresh balances</button></div>
  </Panel><Panel title="Transfer funds" tag="ON-CHAIN · IRREVERSIBLE">
    <label>Polygon recipient address<input spellCheck="false" autoComplete="off" value={recipient} onChange={e => { setPreview(null); setRecipient(e.target.value); }}/></label>
    <div className="fields two"><label>Asset<select value={coin} onChange={e => { setPreview(null); setCoin(e.target.value); }}><option>pUSD</option><option>POL</option></select></label>
      <label>Amount<input inputMode="decimal" value={amount} onChange={e => { setPreview(null); setAmount(e.target.value); }}/></label></div>
    <div className="actions"><button disabled={!unlocked || !recipient || !amount || state.mode === 'live'} onClick={async () =>
      setPreview(await act('/wallet/transfer/preview', { recipient, asset: coin, amount }))}>Preview transfer</button></div>
    {preview && <div className="callout"><strong>Send {preview.amount} {preview.asset}</strong><output className="address">{preview.recipient}</output>
      <span>Re-enter the wallet password in the wallet panel to confirm within one minute. Network gas is extra.</span>
      <button className="danger" disabled={password.length < 12} onClick={async () => {
        const r = await walletAction('/wallet/transfer/send', { id: preview.id, password, confirm: 'SEND TRANSFER' }, 'Transfer broadcast.',
          'Send ' + preview.amount + ' ' + preview.asset + ' to ' + preview.recipient + '?');
        if (r) setHash(r.hash);
        setPreview(null);
      }}>Confirm transfer</button></div>}
    {hash && <a href={'https://polygonscan.com/tx/' + hash} target="_blank" rel="noreferrer">View transaction on PolygonScan ↗</a>}
  </Panel></div></div>;
}

function App() {
  const [tab, setTab] = useState(() => Object.hasOwn(modeNames, location.hash.slice(1)) ? location.hash.slice(1) : 'kelly');
  const feed = useFeed('/state', 4500);
  const state = feed.value ?? { mode: 'paper', settings: defaults, trades: [], wallet: {} };
  const [banner, setBanner] = useState(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const onHash = () => { if (Object.hasOwn(modeNames, location.hash.slice(1))) setTab(location.hash.slice(1)); };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  async function act(path, body, success, confirmation) {
    const stopLive = path === '/mode' && body.confirm === 'PAPER';
    if ((pending && !stopLive) || !state.token || (confirmation && !window.confirm(confirmation))) return null;
    if (!stopLive) setPending(true);
    setBanner(null);
    try {
      const payload = path === '/trade' ? { ...body, expectedMode: state.mode,
        confirm: state.mode === 'live' && confirmation ? 'SEND LIVE ORDER' : undefined } : body;
      const result = await api(path, payload, state.token);
      if (success) setBanner({ message: success + (result.pendingLive ? ' Some live orders remain unverified; check your wallet.' : '') });
      feed.reload();
      return result;
    } catch (error) { setBanner({ message: error.message, error: true }); return null; }
    finally { if (!stopLive) setPending(false); }
  }
  const desc = { kelly: 'Turn a probability view into a fee-aware position size. Submit one limit order at a time.',
    research: 'Explore current market pricing, review the depth and recent activity, and record your thesis.',
    crypto: 'Follow the current 5-minute window with live outcome prices and an oracle-resolved results tape.',
    weather: 'Compare station-specific temperature forecasts with real daily high market buckets.',
    ledger: 'Review open risk, filled positions, and officially resolved results.', wallet: 'Generate, protect, and use a wallet on this machine only.',
    settings: 'Set the bankroll, minimum edge, and hard exposure limits used by every execution desk.' };
  const live = state.mode === 'live';
  return <div className="layout"><aside className="sidebar">
    <div className="brand"><div className="logo">◈</div><div><strong>POLYMARKET</strong><span>TRADING DESK</span></div></div>
    <nav aria-label="Workspace"><div className="nav-title">DESKS</div>{Object.entries(modeNames).slice(0, 4).map(([id, [icon, title]]) =>
      <a href={'#' + id} key={id} aria-current={tab === id ? 'page' : undefined}><span>{icon}</span>{title}<small>0{Object.keys(modeNames).indexOf(id) + 1}</small></a>)}
      <div className="nav-title spaced">WORKSPACE</div>{Object.entries(modeNames).slice(4).map(([id, [icon, title]]) =>
        <a href={'#' + id} key={id} aria-current={tab === id ? 'page' : undefined}><span>{icon}</span>{title}</a>)}</nav>
    <div className="side-foot"><strong><i/> LOCAL WORKSPACE</strong><span>Polymarket international</span><span>Polygon · chain 137</span></div>
  </aside><main><header className="top"><span>TERMINAL <b>/</b> {modeNames[tab][1].toUpperCase()}</span>
    <div className="actions"><span className={'status ' + (live ? 'real' : '')}><i/>{live ? 'LIVE TRADING' : 'PAPER MODE'}</span>
      <button className={live ? 'danger' : ''} disabled={!state.token || (!live && pending)} onClick={() => act('/mode', { confirm: live ? 'PAPER' : 'ENABLE LIVE' },
        live ? 'Live ordering disabled.' : 'Live trading enabled.', live ? null : 'Enable orders that spend real pUSD? This does not arm any automation.')}>{live ? 'Disable live' : 'Enable live'}</button></div>
  </header>
    <div className="content"><div className="heading"><p>{modeNames[tab][2]}</p><h1>{modeNames[tab][1]}</h1><span>{desc[tab]}</span></div>
    <div className="summary metrics four"><Metric name="Sizing bankroll" value={dollar(state.settings.bankroll, 0)}/>
      <Metric name="Available risk" value={dollar(state.limits?.available)} tone="mint"/>
      <Metric name="Realized P&L" value={dollar(state.limits?.pnl)} tone={state.limits?.pnl < 0 ? 'orange' : 'mint'}/>
      <Metric name="Daily loss / cap" value={state.limits ? dollar(state.limits.losses, 0) + ' / ' + dollar(state.settings.dailyLoss, 0) : '—'}/></div>
    <Alert>{feed.error ?? (state.limits?.halted ? 'Daily loss limit hit. Trading is stopped until the next UTC day.' : null)}</Alert>
    {banner && <div className={'notice ' + (banner.error ? 'error' : '')} role="status">{banner.message}<button aria-label="Dismiss message" onClick={() => setBanner(null)}>×</button></div>}
    {!!state.pendingLive && !live && <Alert>{state.pendingLive + ' live order(s) still need reconciliation. Check the trade ledger and your Polymarket account.'}</Alert>}
    {state.automation && <div className="notice" role="status"><span>{state.automation.mode.toUpperCase()} AUTO · {state.automation.desk.toUpperCase()} · {state.automation.message}</span>
      <button onClick={() => act('/automation', { stop: true }, 'Automation stopped.')}>Stop rule</button></div>}
    {(tab === 'kelly' || tab === 'research') && <MarketDesk key={tab} research={tab === 'research'} state={state} act={act}/>}
    {tab === 'crypto' && <CryptoDesk state={state} act={act}/>}
    {tab === 'weather' && <WeatherDesk state={state} act={act}/>}
    {tab === 'ledger' && <Ledger state={state} act={act}/>}
    {tab === 'settings' && state.token && <Settings state={state} act={act}/>}
    {tab === 'wallet' && <Wallet state={state} act={act}/>}
    <footer>POLYMARKET.COM <span>·</span> LOCAL DATA <span>·</span> NO ORDERS WITHOUT EXPLICIT LIVE OPT-IN</footer></div>
  </main></div>;
}

createRoot(document.getElementById('root')).render(<App/>);
