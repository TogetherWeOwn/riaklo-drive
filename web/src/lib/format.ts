const sizeFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

export function bytes(size: number, base = 1024) {
  if (size < base) return `${size} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / base;
  let unit = 0;
  while (value >= base && unit < units.length - 1) {
    value /= base;
    unit++;
  }
  return `${sizeFormat.format(value)} ${units[unit]}`;
}
