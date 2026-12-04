export function validId(id: string): boolean {
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id);
}

export function nameOf(raw: string): string | undefined {
  const name = raw.trim().normalize('NFC');
  if (name.length === 0 || name.length > 120 || name === '.' || name === '..') return;
  if (/[\/\\\p{Cc}]/u.test(name) || !name.isWellFormed()) return;
  return name;
}
