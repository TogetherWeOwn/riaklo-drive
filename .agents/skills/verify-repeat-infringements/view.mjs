export const title = 'Repeat-infringer record lifecycle';

export const colors = {
  Open: 'blue',
  Closing: 'orange',
  Retained: 'teal',
  Expired: 'purple',
};

function recordState(v) {
  const values = Object.values(v.records);
  if (values.some((r) => r === -1)) return 'undated';
  if (values.some((r) => r > 0)) return 'dated';
  return 'none';
}

export const state = (v) => {
  const rec = recordState(v);
  if (v.corePhase === 'open') {
    return rec === 'undated' ? 'Account open, copyright record kept' : 'Account open, no copyright record';
  }
  if (v.corePhase === 'window_pending') {
    return rec === 'undated' ? 'Download window, copyright record undated' : 'Download window, no record';
  }
  if (v.corePhase === 'purge_pending') {
    if (rec === 'dated') return 'Purge retry pending, record dated';
    if (rec === 'undated') return 'Purge pending, record undated';
    return 'Purge pending, no record';
  }
  if (v.postExpirySwept) return 'Expired after three calendar years';
  if (rec === 'dated') return 'Purge acknowledged, record retained for three years';
  return 'Purge acknowledged, no record';
};

export const group = (v) => {
  if (v.corePhase === 'open') return 'Open';
  if (v.corePhase !== 'purge_acked') return 'Closing';
  if (v.postExpirySwept) return 'Expired';
  return 'Retained';
};

export const step = (action, from, to) => {
  if (action === 'ModerateFileCopyright' || action === 'ModerateShareCopyright' || action === 'CommitInflightShareCopyright') {
    return 'operator disables item for copyright';
  }
  if (action === 'CoreStartWindow') return 'account closes with download window';
  if (action === 'CoreStartImmediate') return 'account closes immediately';
  if (action === 'ReceiveWindow') return 'Drive acknowledges download window';
  if (action === 'ReceivePurgeWithDate') {
    return to.corePhase === 'purge_acked'
      ? 'Drive dates records and acknowledges purge'
      : 'Drive dates records, acknowledgment fails';
  }
  if (action === 'ReceivePurgeMissingDate') {
    return 'Drive acknowledges purge without date [when no undated records]';
  }
  if (action === 'PurgeRepeatInfringements') return 'retention deletes records at three calendar years';
  return null;
};
