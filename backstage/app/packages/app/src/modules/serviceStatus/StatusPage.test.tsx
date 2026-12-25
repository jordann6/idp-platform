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
  cost: {
    idle: 14.38,
    busy: 34.09,
    lines: [
      {
        part: 'Database orders',
        label: '20 GB storage',
        usd: 2.3,
        onlyWhenBusy: false,
        confirmed: false,
        source: 'https://prices.example',
        read: '2026-12-24',
      },
    ],
    unknown: [],
    unpriced: ['Service web: logs'],
    warnings: ['Some prices are old.'],
    notes: ['This is not a bill.'],
    pricesRead: '2026-12-24',
    calculatedAt: '2026-12-25T00:00:00Z',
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
  });

  it.each([
    ['ok', 'ok'],
    ['progressing', 'pending'],
    ['stale', 'warning'],
    ['failed', 'error'],
    ['unknown', 'aborted'],
    ['a-new-state', 'aborted'],
  ])('marks a signal that is %s as %s', async (state, mark) => {
    const status = {
      ...answer.status,
      release: { ...answer.status.release, state },
      signals: { health: signal(state, 'About health.') },
    };
    show(
      jest.fn(async () =>
        reply(true, {
          ...answer,
          status,
          scorecard: [],
          cost: { ...answer.cost, warnings: [] },
        }),
      ),
    );
    await screen.findByText('About health.');
    const marks = screen.getAllByLabelText(/^Status /);
    expect(marks.map(m => m.getAttribute('aria-label'))).toEqual([
      `Status ${mark}`,
      `Status ${mark}`,
    ]);
  });

  it('shows the estimate with its source, its day and what it leaves out', async () => {
    show(jest.fn(async () => reply(true, answer)));
    expect(
      await screen.findByText('About $14.38 idle to $34.09 busy a month'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('price read 2026-12-24').closest('a'),
    ).toHaveAttribute('href', 'https://prices.example');
    expect(screen.getByText('Service web: logs')).toBeInTheDocument();
    expect(screen.getByText('This is not a bill.')).toBeInTheDocument();
    expect(screen.getByText('Some prices are old.')).toBeInTheDocument();
    expect(
      screen.getByText(/20 GB storage, \$2.30, not confirmed/),
    ).toBeInTheDocument();
  });

  it('shows no amount as the total when a part has no price', async () => {
    const unknown = ['Database orders'];
    const cost = { ...answer.cost, idle: null, busy: null, unknown };
    show(jest.fn(async () => reply(true, { ...answer, cost })));
    expect(await screen.findByText(/^Unknown, a part/)).toBeInTheDocument();
    expect(screen.getByText('Price not known')).toBeInTheDocument();
    expect(screen.queryByText(/^About/)).not.toBeInTheDocument();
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
