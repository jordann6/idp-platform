import { Entity } from '@backstage/catalog-model';
import { ScorecardItem, ServiceStatus } from './types';

/** Facts someone can check, each with where it comes from. There is no total score. */
export function scorecard(
  entity: Entity,
  status: ServiceStatus,
  ownerExists: boolean,
): ScorecardItem[] {
  const runbook = (entity.metadata.links ?? []).find(
    l =>
      l.title?.trim().toLowerCase() === 'runbook' && /^https:\/\//.test(l.url),
  );
  const health = status.signals.health;
  const healthResult = { ok: 'pass', failed: 'fail' } as const;
  // Health is about whatever serves. After a failed release that is the one
  // before it, so the detail says which revision passed.
  const earlier =
    health.state === 'ok' && health.reason === 'PreviousRevisionServing';
  let healthDetail = `The status API reports health as ${health.state}.`;
  if (earlier) {
    healthDetail = `The last revision confirmed ready was ready when last read. ${
      status.release.state === 'failed'
        ? 'The requested release failed, so this is not about it.'
        : 'The requested release is not confirmed, so this may not be about it.'
    }`;
  } else if (health.state === 'ok' && health.reason === 'RevisionReady') {
    healthDetail = 'The requested release is confirmed ready.';
  }
  return [
    {
      fact: 'Owner exists',
      result: ownerExists ? 'pass' : 'fail',
      detail: ownerExists
        ? 'The owning team is in the catalog.'
        : 'The owning team is not in the catalog.',
    },
    {
      fact: 'Runbook exists',
      result: runbook ? 'pass' : 'fail',
      detail: runbook
        ? 'The catalog entry links a runbook.'
        : 'The catalog entry has no link titled Runbook.',
    },
    {
      fact: 'Image pinned by digest',
      result: status.release.requestedDigest ? 'pass' : 'fail',
      detail: status.release.requestedDigest
        ? 'The claim names one exact image.'
        : 'The claim names no digest.',
    },
    {
      fact: 'Health checks pass',
      result:
        health.state === 'ok' || health.state === 'failed'
          ? healthResult[health.state]
          : 'unknown',
      detail: healthDetail,
    },
    {
      fact: 'Image signed, with an SBOM',
      result: 'enforced',
      detail:
        'Admission refuses a claim without them. This page does not check again.',
    },
    {
      fact: 'Required controls',
      result: 'enforced',
      detail:
        'Admission policies refuse a claim that breaks one. This page does not check again.',
    },
  ];
}
