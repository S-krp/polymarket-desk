const colors = {
  mint: '94;242;188', cyan: '101;216;255', ink: '227;242;248', soft: '142;173;191',
  line: '58;102;128', amber: '255;190;102', rose: '255;113;143', violet: '189;152;255',
};
const backgrounds = { panel: '12;25;40', active: '23;61;76', up: '23;79;65', down: '92;35;55' };
export const paint = (text, tone = 'ink', background = '') => `\x1b[38;2;${colors[tone]}m${background ? `\x1b[48;2;${backgrounds[background]}m` : ''}${text}\x1b[0m`;
export const clean = text => String(text ?? '—').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
const ansi = /\x1b\[[0-9;]+m/g;
const span = ch => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60]|\p{Extended_Pictographic}/u.test(ch) ? 2 : /\p{Mark}/u.test(ch) ? 0 : 1;
export const columns = text => Array.from(text.replace(ansi, '')).reduce((n, ch) => n + span(ch), 0);

export function clip(text, width) {
  if (width < 1) return '';
  if (columns(text) <= width) return text;
  const tokens = text.match(/\x1b\[[0-9;]+m|./gu) ?? [];
  let line = '', used = 0;
  for (const token of tokens) {
    const size = token.startsWith('\x1b') ? 0 : span(token);
    if (used + size >= width) break;
    line += token;
    used += size;
  }
  return line + '…\x1b[0m';
}

export function wrap(text, width) {
  const lines = [];
  let line = '', used = 0;
  for (const ch of text) {
    const size = span(ch);
    if (line && used + size > width) {
      lines.push(line);
      line = '';
      used = 0;
    }
    line += ch;
    used += size;
  }
  lines.push(line);
  return lines;
}

export const pad = (text, width) => {
  const clipped = clip(text, width);
  return clipped + ' '.repeat(Math.max(0, width - columns(clipped)));
};
export const metric = (label, value, tone = 'mint') => paint(label, 'soft') + ' ' + paint(value, tone);

export function panel(title, lines, width) {
  const name = ' ' + clip(clean(title).toUpperCase(), width - 6) + ' ';
  return [paint('╭─', 'line') + paint(name, 'cyan', 'panel') + paint('─'.repeat(width - 3 - columns(name)) + '╮', 'line'),
    ...lines.map(line => paint('│ ', 'line') + pad(line, width - 4) + paint(' │', 'line')),
    paint('╰' + '─'.repeat(width - 2) + '╯', 'line')];
}

export const meter = (fraction, width, tone) => {
  const blocks = Math.round(Math.max(0, Math.min(1, fraction || 0)) * width);
  return paint('━'.repeat(blocks), tone) + paint('┄'.repeat(width - blocks), 'line');
};

export function trace(values, width, height = 3, tone = 'cyan') {
  const points = values.filter(Number.isFinite).slice(-width);
  if (points.length < 2) return [paint('Not enough observations', 'soft')];
  const lo = Math.min(...points), hi = Math.max(...points);
  const bars = ' ▁▂▃▄▅▆▇█';
  const levels = points.map(v => hi === lo ? Math.ceil(height * 4) : 1 + Math.round((v - lo) / (hi - lo) * (height * 8 - 1)));
  return Array.from({ length: height }, (_, row) => paint(levels.map(n =>
    bars[Math.min(8, Math.max(0, n - (height - 1 - row) * 8))]).join(''), tone));
}

export function priceTick(previous, price, key, now) {
  if (previous?.key !== key || !Number.isFinite(price)) return { key, price };
  if (price === previous.price) return previous;
  return { key, price, change: Number.isFinite(previous.price) ? Math.sign(price - previous.price) : 0, until: now + 1400 };
}

export function fitTerminalFrame(header, rows, footer, height, ticket) {
  const room = Math.max(0, height - header.length - footer.length);
  return {
    lines: [...header, ...rows.slice(0, room), ...footer].slice(0, height),
    ticketVisible: !!ticket && ticket.end <= room && ticket.required.every(line => columns(line) <= ticket.width),
  };
}

export function orderReviewFrame(title, review, prompt, width, height) {
  if (width < 6 || columns(prompt) > width) return null;
  const body = review.flatMap(line => wrap(line, width - 4));
  if (body.length + 3 > height) return null;
  return [...panel(title, body, width), paint(prompt, 'mint')];
}
