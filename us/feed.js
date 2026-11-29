export const bookPollMs = 5000;
export const bookAgeLimit = (book, mode) => book?.source === 'WS' || mode === 'live' ? 15000 : 30000;
export const bookAge = (book, now = Date.now()) => Number.isFinite(book?.timestamp) ? now - book.timestamp : NaN;
export const freshBook = (book, now = Date.now(), mode) =>
  !!book?.tradable && Math.abs(bookAge(book, now)) <= bookAgeLimit(book, mode);

export function bookAgeLabel(book, now = Date.now()) {
  const age = bookAge(book, now);
  if (!Number.isFinite(age)) return 'age unknown';
  return age < -1000 ? 'timestamp ahead' : `${Math.max(0, Math.floor(age / 1000))}s old`;
}

export function feedMessage(issue, now = Date.now()) {
  if (!issue?.retryAt) return issue?.message;
  const seconds = Math.ceil((issue.retryAt - now) / 1000);
  return seconds > 0 ? `Rate limited by US gateway, retrying in ${seconds}s.` : 'US gateway rate limit: retrying…';
}
