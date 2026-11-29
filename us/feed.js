export const bookPollMs = 5000;

export function feedMessage(issue, now = Date.now()) {
  if (!issue?.retryAt) return issue?.message;
  const seconds = Math.ceil((issue.retryAt - now) / 1000);
  return seconds > 0 ? `Rate limited by US gateway, retrying in ${seconds}s.` : 'US gateway rate limit: retrying…';
}
