import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import {
  renderInTestApp,
  TestApiProvider,
} from '@backstage/frontend-test-utils';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { fireEvent, screen } from '@testing-library/react';
import { Answer, StatusPage } from './StatusPage';

const signal = (state: string, message: string) => ({
  state,
  reason: 'R',
  message,
  source: 'argocd',
  observedAt: null,
});
const answer: Answer = {
  status: {
    cloud: 'gcp',
    environment: 'dev',
    generatedAt: '2026-12-25T00:00:00Z',
    url: null,
    release: {
      requestedDigest: 'sha256:aa',
      runningDigest: null,
      runningRevision: null,
      state: 'failed',
      reason: 'RolloutFailed',
      message: 'The new revision never became ready.',
    },
    signals: {
      gitops: signal('ok', 'In sync.'),
      infrastructure: signal('progressing', 'Not all ready.'),
      health: signal('brand-new', 'Something new.'),
    },
  },
  scorecard: [
    { fact: 'Runbook exists', result: 'fail', detail: 'No link.' },
    { fact: 'Required controls', result: 'enforced', detail: 'Admission.' },
  ],
};
const entity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Component',
  metadata: { name: 'team-data-orders' },
};

function show(fetch: jest.Mock) {
  renderInTestApp(
    <TestApiProvider
      apis={[
        [
          discoveryApiRef,
          { getBaseUrl: async (id: string) => `http://b/api/${id}` },
        ],
        [fetchApiRef, { fetch }],
      ]}
    >
      <EntityProvider entity={entity}>
        <StatusPage />
      </EntityProvider>
    </TestApiProvider>,
  );
}
const reply = (ok: boolean, body: unknown) => ({ ok, json: async () => body });

describe('StatusPage', () => {
  it('shows the failure, each signal and the scorecard', async () => {
    const fetch = jest.fn(async () => reply(true, answer));
    show(fetch);
    expect(
      await screen.findByText('The new revision never became ready.'),
    ).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      'http://b/api/service-status/services/team-data-orders',
    );
    for (const words of [
      'GitOps',
      'Infrastructure',
      'App health',
      'Enforced at admission',
      'No link.',
    ]) {
      expect(screen.getByText(words)).toBeInTheDocument();
    }
    expect(screen.queryByText('Database')).not.toBeInTheDocument();
    expect(screen.getAllByText('not confirmed')).toHaveLength(2);
    // A state the page does not know is not shown as fine.
    expect(
      screen
        .getByText('brand-new')
        .closest('[aria-label="Status aborted"], span')?.className,
    ).not.toMatch(/ok/i);
  });

  it('drops the old answer when a refresh fails', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(reply(true, answer))
      .mockResolvedValueOnce(
        reply(false, { error: { message: 'Not available right now.' } }),
      );
    show(fetch);
    fireEvent.click(await screen.findByText('Refresh'));
    expect(await screen.findByText(/Status unknown/)).toBeInTheDocument();
    expect(
      screen.queryByText('The new revision never became ready.'),
    ).not.toBeInTheDocument();
  });
});
