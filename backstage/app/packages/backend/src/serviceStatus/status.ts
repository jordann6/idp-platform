import { ServiceStatus, Signal } from './types';

const oneOf = (value: unknown, allowed: string[]) =>
  typeof value === 'string' && allowed.includes(value);
const text = (value: unknown) =>
  typeof value === 'string' && value.length <= 512;
const textOrNull = (value: unknown) => value === null || text(value);
const digest = (value: unknown) =>
  value === null ||
  (typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value));

function signal(raw: any): Signal {
  if (
    !oneOf(raw?.state, ['ok', 'progressing', 'failed', 'unknown', 'stale']) ||
    ![raw.reason, raw.message, raw.source].every(text) ||
    !textOrNull(raw.observedAt)
  ) {
    throw new Error('unusable signal');
  }
  const { state, reason, message, source, observedAt } = raw;
  return { state, reason, message, source, observedAt };
}

/**
 * Checks the answer and copies only known fields. An answer about another
 * service, or one that calls a release released without the cloud's
 * confirmation, is refused.
 */
export function readStatus(
  raw: any,
  team: string,
  name: string,
): ServiceStatus {
  const release = raw?.release;
  if (
    raw?.apiVersion !== 'status.platform.jordandesigns.io/v1' ||
    raw.kind !== 'ServiceStatus' ||
    raw.team !== team ||
    raw.name !== name ||
    ![raw.cloud, raw.environment, raw.generatedAt].every(text) ||
    Number.isNaN(Date.parse(raw.generatedAt)) ||
    !textOrNull(raw.url) ||
    (raw.url !== null && !/^https:\/\//.test(raw.url)) ||
    !digest(release?.requestedDigest) ||
    !digest(release.runningDigest) ||
    !textOrNull(release.runningRevision) ||
    !oneOf(release.state, ['released', 'rolling-out', 'failed', 'unknown']) ||
    !oneOf(release.confirmation, ['ready', 'accepted', 'none']) ||
    (release.state === 'released' && release.confirmation !== 'ready') ||
    ![release.reason, release.message].every(text)
  ) {
    throw new Error('unusable status');
  }
  return {
    team,
    name,
    cloud: raw.cloud,
    environment: raw.environment,
    generatedAt: raw.generatedAt,
    url: raw.url,
    release: {
      requestedDigest: release.requestedDigest,
      runningDigest: release.runningDigest,
      runningRevision: release.runningRevision,
      state: release.state,
      confirmation: release.confirmation,
      reason: release.reason,
      message: release.message,
    },
    signals: {
      gitops: signal(raw.signals?.gitops),
      infrastructure: signal(raw.signals.infrastructure),
      health: signal(raw.signals.health),
      ...(raw.signals.database === undefined
        ? {}
        : { database: signal(raw.signals.database) }),
    },
  };
}
