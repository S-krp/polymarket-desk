import { fail } from './desk.js';
import { book, gamma, json, market, validSlug } from './markets.js';

const stations = {
  nyc: ['KLGA', 40.7772, -73.8726, 'America/New_York', 'F'],
  chicago: ['KORD', 41.9742, -87.9073, 'America/Chicago', 'F'],
  miami: ['KMIA', 25.7959, -80.287, 'America/New_York', 'F'],
  seattle: ['KSEA', 47.45, -122.3093, 'America/Los_Angeles', 'F'],
  atlanta: ['KATL', 33.6407, -84.4277, 'America/New_York', 'F'],
  london: ['EGLC', 51.5053, 0.0553, 'Europe/London', 'C'],
  amsterdam: ['EHAM', 52.3081, 4.7642, 'Europe/Amsterdam', 'C'],
  paris: ['LFPB', 48.9694, 2.4414, 'Europe/Paris', 'C'],
  tokyo: ['RJTT', 35.5494, 139.7798, 'Asia/Tokyo', 'C'],
  seoul: ['RKSI', 37.4602, 126.4407, 'Asia/Seoul', 'C'],
};

const months = 'january february march april may june july august september october november december'.split(' ');
function eventSlug(city, date) {
  return `highest-temperature-in-${city}-on-${months[+date.slice(5, 7) - 1]}-${+date.slice(8)}-${date.slice(0, 4)}`;
}

export async function weatherEvents(now = Date.now()) {
  const entries = Object.entries(stations).flatMap(([city, [, , , zone]]) => [0, 1].map(offset => {
    const date = new Date(now + offset * 86400000).toLocaleDateString('sv-SE', { timeZone: zone });
    return eventSlug(city, date);
  }));
  return (await Promise.allSettled(entries.map(slug => json(`${gamma}/events/slug/${slug}`, 120000))))
    .flatMap(({ value: e }) => e?.closed === false ? [{ slug: e.slug, title: e.title }] : []);
}

export function bucket(label, unit) {
  const text = String(label).replaceAll('−', '-').replace(/[–—]/g, '-').trim();
  if (!text.includes(`°${unit}`)) return null;
  const match = text.replaceAll(`°${unit}`, '').match(/^(-?\d+)(?:\s*-\s*(-?\d+)|\s*(or below|or higher|or above))?$/i);
  if (!match) return null;
  const [, n, upper, tail] = match;
  return tail === 'or below' ? [-Infinity, +n] : tail ? [+n, Infinity] : [+n, upper == null ? +n : +upper];
}

export function modelMaxima(hourly, date) {
  const hours = (hourly?.time ?? []).map((t, i) => t.startsWith(date) ? i : -1).filter(i => i >= 0);
  if (hours.length < 23) return [];
  return Object.entries(hourly).filter(([k]) => /^temperature_2m(?:_member\d+)?$/.test(k)).flatMap(([, values]) => {
    const samples = hours.map(i => values[i]);
    return samples.every(Number.isFinite) ? [Math.floor(Math.max(...samples) + .5)] : [];
  });
}

export async function weatherDesk(slug) {
  if (!validSlug(slug)) throw fail('Choose a supported daily high temperature event.');
  const match = slug.match(/^highest-temperature-in-([a-z]+)-on-([a-z]+)-(\d{1,2})-(\d{4})$/);
  const station = match && Object.hasOwn(stations, match[1]) ? stations[match[1]] : null;
  if (!station || !months.includes(match[2])) throw fail('No verified station mapping for this event.');
  const [icao, lat, lon, zone, unit] = station;
  const date = `${match[4]}-${String(months.indexOf(match[2]) + 1).padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  const event = await json(`${gamma}/events/slug/${slug}`, 30000);
  if (!event.description?.includes(`(${icao})`)) throw fail('Market rules do not match the configured forecast station.');
  const forecast = await json(`https://ensemble-api.open-meteo.com/v1/ensemble?${new URLSearchParams({
    latitude: lat, longitude: lon, timezone: zone, hourly: 'temperature_2m', models: 'gfs_seamless',
    temperature_unit: unit === 'F' ? 'fahrenheit' : 'celsius', forecast_days: 3,
  })}`, 600000);
  const maxima = modelMaxima(forecast.hourly, date);
  if (maxima.length < 10) throw fail('Not enough complete ensemble members for this local date.', 502);
  const buckets = await Promise.all(event.markets.map(async raw => {
    const m = market(raw);
    const range = bucket(m.bucket, unit);
    const yes = m.outcomes.find(o => o.name === 'Yes');
    const probability = range ? maxima.filter(v => v >= range[0] && v <= range[1]).length / maxima.length : null;
    const quote = yes && m.accepting ? await book(yes.id, 5000).catch(() => null) : null;
    return { market: m, outcome: yes?.id, probability, bid: quote?.bids[0]?.price ?? null, ask: quote?.asks[0]?.price ?? null };
  }));
  if (buckets.some(b => b.probability == null) || Math.abs(buckets.reduce((sum, b) => sum + b.probability, 0) - 1) > 1e-9) {
    throw fail('Temperature buckets do not cover the ensemble with the verified units.');
  }
  return { slug, title: event.title, station: icao, date, zone, unit, members: maxima.length,
    description: event.description, resolutionSource: event.resolutionSource, buckets };
}
