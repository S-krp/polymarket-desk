import { createPrivateKey, sign } from 'node:crypto';
import { fail } from '../desk.js';

const api = 'https://api.polymarket.us';
const wsPath = '/v1/ws/markets';
const money = value => ({ value: String(Number(value.toFixed(10))), currency: 'USD' });
const amount = value => value?.currency === 'USD' && typeof value.value === 'string' && value.value.trim()
  ? Number(value.value) : NaN;

export function usSigner(keyId, secretKey, now = Date.now) {
  if (!keyId || typeof secretKey !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(secretKey)) {
    throw fail('Configure your own Polymarket US API key ID and base64 secret locally.', 403);
  }
  const secret = Buffer.from(secretKey, 'base64');
  if (![32, 64].includes(secret.length)) throw fail('Invalid Polymarket US API secret format.', 403);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), secret.subarray(0, 32)]),
    format: 'der', type: 'pkcs8' });
  secret.fill(0);
  return (method, path) => {
    const timestamp = String(now());
    return { 'X-PM-Access-Key': keyId, 'X-PM-Timestamp': timestamp,
      'X-PM-Signature': sign(null, Buffer.from(timestamp + method + path), key).toString('base64') };
  };
}

function intent(trade) {
  return `ORDER_INTENT_${trade.action === 'sell' ? 'SELL' : 'BUY'}_${trade.outcome.endsWith(':yes') ? 'LONG' : 'SHORT'}`;
}

export function usOrder(trade) {
  return { marketSlug: trade.slug, intent: intent(trade), type: 'ORDER_TYPE_LIMIT',
    price: money(trade.outcome.endsWith(':yes') ? trade.limit : 1 - trade.limit), quantity: trade.shares,
    tif: trade.orderType === 'market' ? 'TIME_IN_FORCE_FILL_OR_KILL' : 'TIME_IN_FORCE_GOOD_TILL_CANCEL',
    synchronousExecution: trade.orderType === 'market' };
}

export function parseUSOrder(row, trade, orderId) {
  const states = new Map([
    ['ORDER_STATE_NEW', 'open'], ['ORDER_STATE_PENDING_NEW', 'open'], ['ORDER_STATE_PARTIALLY_FILLED', 'open'],
    ['ORDER_STATE_PENDING_RISK', 'open'], ['ORDER_STATE_PENDING_CANCEL', 'open'],
    ['ORDER_STATE_FILLED', 'filled'], ['ORDER_STATE_CANCELED', 'canceled'], ['ORDER_STATE_EXPIRED', 'expired'],
    ['ORDER_STATE_REJECTED', 'rejected'],
  ]);
  const status = states.get(row?.state);
  const sizeMatched = row?.cumQuantity;
  if (!status || row.id !== orderId || row.marketSlug !== trade.slug || row.intent !== intent(trade)
    || !Number.isFinite(sizeMatched) || sizeMatched < 0 || sizeMatched > trade.shares + 1e-8
    || (status === 'filled' && Math.abs(sizeMatched - trade.shares) > 1e-8)) throw fail('Unrecognized US order status.', 502);
  if (!sizeMatched) return { status, sizeMatched };
  const yesPrice = amount(row.avgPx);
  const fillPrice = trade.outcome.endsWith(':yes') ? yesPrice : Number((1 - yesPrice).toFixed(10));
  const fees = amount(row.commissionNotionalTotalCollected);
  if (!(fillPrice > 0 && fillPrice < 1) || !Number.isFinite(fees)) throw fail('US order did not return verified fill economics.', 502);
  return { status, sizeMatched, fillPrice, fees };
}

export function usLiveClient(keyId, secretKey, fetcher = fetch) {
  const headers = usSigner(keyId, secretKey);
  async function request(method, path, body, query = '') {
    const response = await fetcher(api + path + query, { method, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { ...headers(method, path), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!response.ok) throw fail(`Polymarket US API request failed (${response.status}).`, response.status === 403 ? 403 : 502);
    return response.json();
  }
  return {
    async balances() {
      const result = await request('GET', '/v1/account/balances');
      if (!Array.isArray(result.balances)) throw fail('US account authentication could not be verified.', 502);
      return result.balances;
    },
    async positions(slug) {
      const result = await request('GET', '/v1/portfolio/positions', undefined, '?' + new URLSearchParams({ market: slug }));
      if (result.nextCursor || result.eof === false || result.positions === null || typeof result.positions !== 'object'
        || Array.isArray(result.positions)) throw fail('Unrecognized US positions.', 502);
      return result.positions;
    },
    async openOrders() {
      const result = await request('GET', '/v1/orders/open');
      if (!Array.isArray(result.orders) || !result.orders.every(row => typeof row.id === 'string')) throw fail('Unrecognized US open orders.', 502);
      return result.orders;
    },
    async submit(trade, armed) {
      const body = usOrder(trade);
      if (!armed()) return { canceled: true };
      const row = await request('POST', '/v1/orders', body);
      if (typeof row.id !== 'string' || !row.id.trim()) throw fail('US order response did not include an order ID.', 502);
      return { ok: true, orderId: row.id };
    },
    async fetchOrder(orderId, trade) {
      const { order } = await request('GET', `/v1/order/${encodeURIComponent(orderId)}`);
      return parseUSOrder(order, trade, orderId);
    },
    cancel: (orderId, trade) => request('POST', `/v1/order/${encodeURIComponent(orderId)}/cancel`, { marketSlug: trade.slug }),
    socket: () => new WebSocket('wss://api.polymarket.us' + wsPath, { headers: headers('GET', wsPath) }),
  };
}
