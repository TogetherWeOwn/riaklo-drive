export const shareExpiry = [
  { hours: 1, label: '1 hour' },
  { hours: 24, label: '24 hours' },
  { hours: 168, label: '7 days' },
  { hours: 720, label: '30 days' }
] as const;

export const defaultShareHours = 24;

export const reportReasons = {
  copyright: 'Copyright infringement',
  'child-safety': 'Child safety',
  other: 'Other concern'
} as const;

export type ReportReason = keyof typeof reportReasons;
