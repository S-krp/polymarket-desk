import { amount, normalizeBookUS } from './markets.js';

export function readMarketFrame(message, market) {
  const row = JSON.parse(message);
  const data = row.marketData;
  if (data?.marketSlug === market.slug) {
    return { books: Object.fromEntries(market.outcomes.map(o => [o.id, {
      ...normalizeBookUS(data, market.slug, o.id.endsWith(':yes'), market), source: 'WS',
    }])) };
  }
  const trade = row.trade;
  if (trade?.marketSlug === market.slug) {
    const price = amount(trade.price), size = Number(trade.quantity?.value), time = Date.parse(trade.tradeTime);
    if (price > 0 && price < 1 && Number.isFinite(size) && size > 0 && Number.isFinite(time)) return { trade: { price, size, time } };
  }
  return null;
}

export function streamMarket(service, market, send) {
  let socket, stopped = false, retry, watchdog, lastFrame;
  function connect() {
    if (stopped) return;
    socket = service.socket();
    socket.onopen = () => {
      lastFrame = Date.now();
      for (const [requestId, subscriptionType] of [
        ['desk-book', 'SUBSCRIPTION_TYPE_MARKET_DATA'], ['desk-trades', 'SUBSCRIPTION_TYPE_TRADE'],
      ]) socket.send(JSON.stringify({ subscribe: { requestId, subscriptionType, marketSlugs: [market.slug] } }));
    };
    socket.onmessage = ({ data }) => {
      lastFrame = Date.now();
      try {
        const frame = readMarketFrame(data, market);
        if (frame) send(frame);
      } catch { /* Ignore malformed frames; REST remains available. */ }
    };
    socket.onclose = () => {
      clearInterval(watchdog);
      if (!stopped) { send({ disconnected: true }); retry = setTimeout(connect, 4000); }
    };
    lastFrame = Date.now();
    watchdog = setInterval(() => {
      if (Date.now() - lastFrame > 35000) socket.close();
    }, 10000);
  }
  connect();
  return () => { stopped = true; clearInterval(watchdog); clearTimeout(retry); socket?.close(); };
}
