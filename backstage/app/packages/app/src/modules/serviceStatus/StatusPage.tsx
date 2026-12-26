import {
  InfoCard,
  Link,
  Progress,
  StatusAborted,
  StatusError,
  StatusOK,
  StatusPending,
  StatusWarning,
  WarningPanel,
} from '@backstage/core-components';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import { useEntity } from '@backstage/plugin-catalog-react';
import Button from '@material-ui/core/Button';
import Grid from '@material-ui/core/Grid';
import Table from '@material-ui/core/Table';
import TableBody from '@material-ui/core/TableBody';
import TableCell from '@material-ui/core/TableCell';
import TableRow from '@material-ui/core/TableRow';
import Typography from '@material-ui/core/Typography';
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';

type Signal = {
  state: string;
  reason: string;
  message: string;
  source: string;
  observedAt: string | null;
};
export type Answer = {
  status: {
    cloud: string;
    environment: string;
    generatedAt: string;
    url: string | null;
    release: {
      requestedDigest: string | null;
      runningDigest: string | null;
      runningRevision: string | null;
      state: string;
      reason: string;
      message: string;
    };
    signals: Record<string, Signal | undefined>;
  };
  scorecard: { fact: string; result: string; detail: string }[];
  cost: {
    idle: number | null;
    busy: number | null;
    lines: {
      part: string;
      label: string;
      usd: number;
      onlyWhenBusy: boolean;
      confirmed: boolean;
      source: string;
      read: string;
    }[];
    unknown: string[];
    unpriced: string[];
    warnings: string[];
    notes: string[];
    pricesRead: string | null;
    calculatedAt: string;
  };
};

// A state this page does not know gets the grey mark and never the green one.
const MARKS: Record<string, typeof StatusOK> = {
  ok: StatusOK,
  released: StatusOK,
  pass: StatusOK,
  progressing: StatusPending,
  'rolling-out': StatusPending,
  stale: StatusWarning,
  failed: StatusError,
  fail: StatusError,
};
const WORDS: Record<string, string> = {
  pass: 'Pass',
  fail: 'Fail',
  unknown: 'Unknown',
  enforced: 'Enforced at admission',
};

function Mark({ state }: { state: string }) {
  const Icon = MARKS[state] ?? StatusAborted;
  return <Icon>{WORDS[state] ?? state}</Icon>;
}

const SIGNALS: [string, string][] = [
  ['gitops', 'GitOps'],
  ['infrastructure', 'Infrastructure'],
  ['health', 'App health'],
  ['database', 'Database'],
];
const time = (value: string) => new Date(value).toLocaleString();

// Backstage lets table cells break inside words. Next to a long text Safari
// then shrinks this column to one letter.
const LABEL = { width: '25%', minWidth: 130, wordBreak: 'normal' } as const;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <TableRow>
      <TableCell component="th" scope="row" style={LABEL}>
        {label}
      </TableCell>
      <TableCell>{children}</TableCell>
    </TableRow>
  );
}

const usd = (value: number) => `$${value.toFixed(2)}`;

function total({ idle, busy }: Answer['cost']) {
  if (idle === null || busy === null) return 'Unknown, a part has no price';
  return idle === busy
    ? `About ${usd(busy)} a month`
    : `About ${usd(idle)} idle to ${usd(busy)} busy a month`;
}

function CostCard({ cost }: { cost: Answer['cost'] }) {
  return (
    <InfoCard
      title="Estimated cost"
      subheader={`Prices read ${cost.pricesRead ?? 'never'}, calculated ${time(
        cost.calculatedAt,
      )}`}
    >
      <Typography variant="h6">{total(cost)}</Typography>
      {cost.warnings.map(warning => (
        <Typography key={warning} variant="body2">
          <StatusWarning>{warning}</StatusWarning>
        </Typography>
      ))}
      <Table size="small">
        <TableBody>
          {cost.lines.map(line => (
            <Row key={`${line.part} ${line.label}`} label={line.part}>
              {`${line.label}, ${usd(line.usd)}${
                line.onlyWhenBusy ? ' when busy' : ''
              }${line.confirmed ? '' : ', not confirmed'}, `}
              <Link to={line.source}>{`price read ${line.read}`}</Link>
            </Row>
          ))}
          {cost.unknown.map(text => (
            <Row key={text} label="Price not known">
              {text}
            </Row>
          ))}
          {cost.unpriced.map(text => (
            <Row key={text} label="Not included">
              {text}
            </Row>
          ))}
        </TableBody>
      </Table>
      {cost.notes.map(note => (
        <Typography key={note} variant="body2">
          {note}
        </Typography>
      ))}
    </InfoCard>
  );
}

export function StatusView({ answer }: { answer: Answer }) {
  const { status, scorecard, cost } = answer;
  const { release } = status;
  return (
    <Grid container spacing={3}>
      <Grid item xs={12} md={6}>
        <InfoCard
          title="Release"
          subheader={`Read ${time(status.generatedAt)}`}
        >
          <Table size="small">
            <TableBody>
              <Row label="State">
                <Mark state={release.state} />
                <Typography variant="body2">
                  {release.message || release.reason}
                </Typography>
              </Row>
              <Row label="Requested image">
                {release.requestedDigest ?? 'none'}
              </Row>
              <Row label="Running image">
                {release.runningDigest ?? 'not confirmed'}
              </Row>
              <Row label="Running revision">
                {release.runningRevision ?? 'not confirmed'}
              </Row>
              <Row label="Runs on">{`${status.cloud}, ${status.environment}`}</Row>
              <Row label="Address">
                {status.url ? (
                  <Link to={status.url}>{status.url}</Link>
                ) : (
                  'none reported'
                )}
              </Row>
            </TableBody>
          </Table>
        </InfoCard>
      </Grid>
      <Grid item xs={12} md={6}>
        <InfoCard
          title="Signals"
          subheader="Each source on its own, never merged into one state"
        >
          <Table size="small">
            <TableBody>
              {SIGNALS.map(([key, label]) => {
                const signal = status.signals[key];
                if (!signal) return null;
                return (
                  <Row key={key} label={label}>
                    <Mark state={signal.state} />
                    <Typography variant="body2">
                      {signal.message || signal.reason}
                    </Typography>
                    <Typography variant="caption">
                      {`From ${signal.source}, ${
                        signal.observedAt
                          ? `seen ${time(signal.observedAt)}`
                          : 'no time given'
                      }`}
                    </Typography>
                  </Row>
                );
              })}
            </TableBody>
          </Table>
        </InfoCard>
      </Grid>
      <Grid item xs={12}>
        <InfoCard title="Scorecard" subheader="Facts, with no total score">
          <Table size="small">
            <TableBody>
              {scorecard.map(item => (
                <Row key={item.fact} label={item.fact}>
                  <Mark state={item.result} />
                  <Typography variant="body2">{item.detail}</Typography>
                </Row>
              ))}
            </TableBody>
          </Table>
        </InfoCard>
      </Grid>
      <Grid item xs={12}>
        <CostCard cost={cost} />
      </Grid>
    </Grid>
  );
}

export function StatusPage() {
  const { entity } = useEntity();
  const discovery = useApi(discoveryApiRef);
  const { fetch } = useApi(fetchApiRef);
  const [result, setResult] = useState<{ answer?: Answer; error?: string }>({});
  const latest = useRef(0);
  const name = entity.metadata.name;

  const load = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    // Clears the old answer first, so a failed refresh never leaves it looking current.
    setResult({});
    let next: { answer?: Answer; error?: string };
    try {
      const base = await discovery.getBaseUrl('service-status');
      const reply = await fetch(`${base}/services/${encodeURIComponent(name)}`);
      const body = await reply.json();
      next = reply.ok ? { answer: body } : { error: body?.error?.message };
      if (!reply.ok && !next.error)
        next = { error: 'The status could not be read.' };
    } catch {
      next = { error: 'The status could not be read.' };
    }
    if (mine === latest.current) setResult(next);
  }, [discovery, fetch, name]);

  useEffect(() => {
    load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  if (!result.answer && !result.error) return <Progress />;
  return (
    <>
      <Button
        onClick={load}
        variant="outlined"
        size="small"
        style={{ marginBottom: 16 }}
      >
        Refresh
      </Button>
      {result.answer ? (
        <StatusView answer={result.answer} />
      ) : (
        <WarningPanel title="Status unknown" message={result.error} />
      )}
    </>
  );
}
