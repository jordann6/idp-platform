import { Entity } from '@backstage/catalog-model';
import { scorecard } from './scorecard';
import { ServiceStatus, Signal } from './types';

const entity: Entity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Component',
  metadata: { name: 'team-data-orders' },
};
const signal = (state: Signal['state'], reason: string): Signal => ({
  state,
  reason,
  message: '',
  source: 'runtime',
  observedAt: null,
});

const health = (
  release: ServiceStatus['release']['state'],
  state: Signal['state'] = 'ok',
  reason = 'PreviousRevisionServing',
) =>
  scorecard(
    entity,
    {
      release: { state: release, requestedDigest: 'sha256:aa' },
      signals: { health: signal(state, reason) },
    } as ServiceStatus,
    true,
  ).find(i => i.fact === 'Health checks pass');

describe('the health fact', () => {
  it('is about the requested release once that is released', () => {
    expect(health('released', 'ok', 'RevisionReady')).toEqual({
      fact: 'Health checks pass',
      result: 'pass',
      detail: 'The requested release is confirmed ready.',
    });
  });

  it('says that a failed release is not the one that passes', () => {
    expect(health('failed')).toEqual({
      fact: 'Health checks pass',
      result: 'pass',
      detail:
        'The last revision confirmed ready was ready when last read. The requested release failed, so this is not about it.',
    });
  });

  it.each(['rolling-out', 'unknown'] as const)(
    'does not speak for a release that is %s',
    release => {
      expect(health(release)).toMatchObject({
        fact: 'Health checks pass',
        result: 'pass',
        detail:
          'The last revision confirmed ready was ready when last read. The requested release is not confirmed, so this may not be about it.',
      });
    },
  );

  it('does not call a revision ready when health is not ok', () => {
    expect(health('failed', 'stale', 'PreviousRevisionServing')).toMatchObject({
      result: 'unknown',
      detail: 'The status API reports health as stale.',
    });
  });

  it.each([
    ['failed', 'fail'],
    ['progressing', 'unknown'],
    ['stale', 'unknown'],
  ] as const)('gives health that is %s as %s', (state, result) => {
    expect(health('failed', state, 'NoReadyRevision')).toMatchObject({
      fact: 'Health checks pass',
      result,
      detail: `The status API reports health as ${state}.`,
    });
  });
});
