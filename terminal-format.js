export function cash(n, digits = 2) {
  if (n == null) return '—';
  const value = Number(n);
  const precision = digits === 0 && value !== 0 && Math.abs(value) < .5 ? 2 : digits;
  return '$' + value.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision });
}
