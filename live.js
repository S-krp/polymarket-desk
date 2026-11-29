import { fail } from './desk.js';
import { json } from './markets.js';

export async function assertRegion() {
  const region = await json('https://polymarket.com/api/geoblock', 15000);
  if (region.blocked !== false) throw fail('Polymarket does not allow live trading from this location.', 403);
}

export async function submitPreparedOrder(client, prepare, armed) {
  const { RequestRejectedError } = await import('@polymarket/client');
  let order;
  try { order = await prepare(); }
  catch { return { ok: false, error: 'The order could not be prepared; nothing was sent.' }; }
  if (!armed()) return { canceled: true };
  try { return await client.postOrder(order); }
  catch (error) {
    if (error instanceof RequestRejectedError && [400, 401, 403, 404, 405, 422].includes(error.status)) return { ok: false };
    throw error;
  }
}

export async function liveClient(key, wallet, rpc) {
  const [{ createSecureClient, OrderSide, OrderType, WalletType }, { privateKey }, { http }, { polygon }] = await Promise.all([
    import('@polymarket/client'), import('@polymarket/client/viem'), import('viem'), import('viem/chains'),
  ]);
  const signer = privateKey(key, { chain: polygon, transport: http(rpc) });
  const client = await createSecureClient({ signer, wallet: wallet ?? await signer.getAddress(),
    fetch: (url, init) => fetch(url, { ...init, signal: init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000) }) });
  return {
    async openOrders() {
      const result = [];
      const pages = client.account.walletType === WalletType.DEPOSIT_WALLET
        ? client.listWalletOpenOrders() : client.listOpenOrders();
      for await (const page of pages) result.push(...page.items);
      return result;
    },
    submit(trade, armed) {
      const prepare = () => trade.desk === 'kelly' ? client.createLimitOrder({
        assetId: trade.outcome, side: OrderSide.BUY, price: trade.limit, size: trade.shares,
      }) : client.createMarketOrder({
        assetId: trade.outcome, side: OrderSide.BUY, orderType: OrderType.FOK, maxPrice: trade.limit,
        amount: (Math.floor(trade.shares * trade.limit * 100) / 100).toFixed(2),
        maxSpend: (Math.floor(trade.cost * 1e6) / 1e6).toFixed(6),
      });
      return submitPreparedOrder(client, prepare, armed);
    },
    fetchOrder: orderId => client.fetchOrder({ orderId }),
    cancel: orderId => client.cancelOrder({ orderId }),
    approve: () => client.setupTradingApprovals(),
  };
}
