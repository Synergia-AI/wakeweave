// SPDX-License-Identifier: AGPL-3.0-only
export function beginVerification() {
  return { phase: 'verifying' };
}

export function verificationResult({ station, verification } = {}, error) {
  const kind = verification?.error?.kind;
  if (error?.details?.needsProbeModel === true || verification?.needsProbeModel === true || kind === 'needs_probe_model') {
    return { phase: 'needs_probe_model', station, ...(kind && { kind }) };
  }
  if (verification?.ok) return { phase: 'success', station };
  return { phase: 'failed', station, error, kind };
}

export function findAddedStation(before, after, label) {
  const previousIds = new Set(before.map(station => station.id));
  const matches = after.filter(station =>
    station.source === 'library' && !previousIds.has(station.id) && station.label === label.trim());
  return matches.length === 1 ? matches[0] : undefined;
}

export function keyHint(value) {
  return typeof value === 'string' && /^….{1,4}$/u.test(value) ? value : '';
}
