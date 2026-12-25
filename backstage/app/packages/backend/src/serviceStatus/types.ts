/** The part of the status API's answer the page shows (contracts/status-service.schema.json). */
export type Signal = {
  state: 'ok' | 'progressing' | 'failed' | 'unknown' | 'stale';
  reason: string;
  message: string;
  source: string;
  observedAt: string | null;
};

export type ServiceStatus = {
  team: string;
  name: string;
  cloud: string;
  environment: string;
  generatedAt: string;
  url: string | null;
  release: {
    requestedDigest: string | null;
    runningDigest: string | null;
    runningRevision: string | null;
    state: 'released' | 'rolling-out' | 'failed' | 'unknown';
    confirmation: 'ready' | 'accepted' | 'none';
    reason: string;
    message: string;
  };
  signals: {
    gitops: Signal;
    infrastructure: Signal;
    health: Signal;
    database?: Signal;
  };
};

/** enforced means that admission refuses anything else, and that nobody looked again here. */
export type ScorecardResult = 'pass' | 'fail' | 'unknown' | 'enforced';
export type ScorecardItem = {
  fact: string;
  result: ScorecardResult;
  detail: string;
};
