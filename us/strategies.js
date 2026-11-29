export const strategyNames = ['btc_momentum', 'odds_favorite', 'btc_and_odds', 'btc_or_odds', 'contrarian', 'btc_mean_revert',
  'one_cent_sniper', 'resolution_sniper', 'orderbook_imbalance'];

export function cryptoSignal(strategy, { spot, target, up, down, seconds, imbalance }, settings = {}) {
  const { minSeconds = 0, maxSeconds = 120, delta = 15, favorite = .65, underdog = .20 } = settings;
  if (!Number.isFinite(seconds) || seconds < minSeconds || seconds > maxSeconds
    || ![up, down].every(p => p > 0 && p < 1)) return null;
  const move = Number.isFinite(spot) && Number.isFinite(target) ? spot - target : null;
  const signal = sign => {
    const price = sign === 1 ? up : down;
    const opposite = sign === 1 ? down : up;
    const momentum = move != null && sign * move >= delta;
    const favored = price >= favorite && price > opposite;
    switch (strategy) {
      case 'btc_momentum': return momentum || (move != null && sign * move > 0 && favored);
      case 'odds_favorite': return favored;
      case 'btc_and_odds': return momentum && favored;
      case 'btc_or_odds': return momentum || favored;
      case 'contrarian': return price <= underdog && opposite >= favorite;
      case 'btc_mean_revert': return move != null && sign * move <= -delta;
      case 'one_cent_sniper': return seconds <= 30 && price <= .01;
      case 'resolution_sniper': return seconds <= 30 && price >= .97 && price <= .99 && momentum;
      case 'orderbook_imbalance': return Number.isFinite(imbalance) && sign * imbalance >= .25;
      default: return false;
    }
  };
  const upSignal = signal(1), downSignal = signal(-1);
  return upSignal === downSignal ? null : upSignal ? 'Up' : 'Down';
}

const avg = values => values.reduce((sum, x) => sum + x, 0) / values.length;
export function microstructure(candles) {
  const valid = candles.filter(c => Number(c.close) > 0 && c.tickCount > 0);
  if (valid.length < 16) return null;
  const prices = valid.map(x => Number(x.close));
  const changes = prices.slice(-15).slice(1).map((p, i) => p - prices.at(i - 15));
  const gain = avg(changes.map(n => Math.max(0, n))), loss = avg(changes.map(n => Math.max(0, -n)));
  const last = prices.at(-1);
  return { rsi: loss ? 100 - 100 / (1 + gain / loss) : gain ? 100 : 50,
    momentum: last / prices.at(-6) - 1, smaSpread: avg(prices.slice(-5)) - avg(prices.slice(-15)) };
}

export function orderBookImbalance(book) {
  if (!book?.bids.length || !book?.asks.length) return null;
  const depth = levels => levels.slice(0, 5).reduce((sum, row) => sum + row.size, 0);
  const bids = depth(book.bids), asks = depth(book.asks);
  return (bids - asks) / (bids + asks);
}
