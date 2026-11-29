import { fail } from '../desk.js';
import { modelMaxima } from '../weather.js';
import { displayBook, event, events, json, marketUS } from './markets.js';

const stations = {
  KNYC: [40.779, -73.969, 'America/New_York'],
  KSFO: [37.619, -122.375, 'America/Los_Angeles'],
  KMIA: [25.796, -80.287, 'America/New_York'],
  KMDW: [41.786, -87.752, 'America/Chicago'],
  KLAX: [33.942, -118.408, 'America/Los_Angeles'],
  KPHL: [39.872, -75.241, 'America/New_York'],
};

export function weatherRange(description) {
  let match = description.match(/be between (-?\d+)F and (-?\d+)F\?/);
  if (match && +match[1] <= +match[2]) return [+match[1], +match[2]];
  match = description.match(/be (less|greater) than or equal to (-?\d+)F\?/);
  if (!match) return null;
  return match[1] === 'less' ? [-Infinity, +match[2]] : [+match[2], Infinity];
}

export async function weatherEvents() {
  return (await events('highest temperature')).filter(e => /^temp-[a-z]+high-\d{4}-\d{2}-\d{2}$/.test(e.slug)
    && e.markets?.some(m => m.status === 'MARKET_STATUS_OPEN')).map(e => ({ slug: e.slug, title: e.title }));
}

export async function weatherDesk(slug, { display = false, selected } = {}) {
  const date = slug?.match(/^temp-[a-z]+high-(\d{4}-\d{2}-\d{2})$/)?.[1];
  if (!date) throw fail('Select a documented US daily high event.');
  const raw = await event(slug);
  const station = Object.keys(stations).find(key => raw.markets.length && raw.markets.every(m =>
    m.description?.includes(`(${key})`) && m.description.includes(date) && m.description.includes('Climatological Report (Daily)')));
  if (!station) throw fail('Cannot verify the NWS settlement station.');
  const ranges = raw.markets.map(m => weatherRange(m.description));
  if (ranges.some(x => !x)) throw fail('Cannot verify all resolution buckets.');
  const ordered = [...ranges].sort((a, b) => a[0] - b[0]);
  if (ordered[0][0] !== -Infinity || ordered.at(-1)[1] !== Infinity || ordered.some((r, i) => i > 0 && ordered[i - 1][1] !== r[0] - 1)) {
    throw fail('Resolution buckets do not form a complete partition.');
  }
  const [lat, lon, zone] = stations[station];
  const forecast = await json(`https://ensemble-api.open-meteo.com/v1/ensemble?${new URLSearchParams({
    latitude: lat, longitude: lon, timezone: zone, hourly: 'temperature_2m', models: 'gfs_seamless',
    temperature_unit: 'fahrenheit', forecast_days: 3,
  })}`, 600000);
  const maxima = modelMaxima(forecast.hourly, date);
  if (maxima.length < 10) throw fail('Not enough complete GFS ensemble members.', 502);
  const buckets = raw.markets.map((item, i) => {
    const market = marketUS(item);
    const outcome = market.outcomes.find(o => o.id.endsWith(':yes'))?.id;
    const [lo, hi] = ranges[i];
    const label = lo === -Infinity ? `≤ ${hi}°F` : hi === Infinity ? `≥ ${lo}°F` : `${lo}–${hi}°F`;
    return { label, market, outcome, probability: maxima.filter(n => n >= lo && n <= hi).length / maxima.length };
  });
  const bucket = display && (buckets.find(b => b.outcome === selected) ?? buckets[0]);
  if (bucket?.outcome && bucket.market.accepting) {
    const { book, bookIssue } = await displayBook(bucket.outcome, bucket.market);
    Object.assign(bucket, { quote: book, bookIssue });
  }
  return { slug, title: raw.title, station, date, members: maxima.length, buckets };
}
