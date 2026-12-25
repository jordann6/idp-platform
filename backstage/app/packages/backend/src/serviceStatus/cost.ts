import prices from './prices.json';

const OLD_AFTER_DAYS = 90;
const CLOUDS = ['aws', 'azure', 'gcp'] as const;
const SIZES = ['small', 'medium', 'large'] as const;

type Price = {
  usd: number;
  unit: string;
  confidence: string;
  source: string;
  read: string;
};
type Item = {
  label: string;
  price: string;
  quantity: number[];
  only_when_busy?: boolean;
};
type Workload = Record<'common' | (typeof SIZES)[number], Item[]> & {
  unpriced: string[];
};

/** Something the claims in git ask for. A size that is not known stays unpriced. */
export type Priced = {
  kind: 'webservice' | 'database';
  name: string;
  size: string | undefined;
};
export type CostLine = {
  part: string;
  label: string;
  usd: number;
  onlyWhenBusy: boolean;
  confirmed: boolean;
  source: string;
  read: string;
};
export type CostEstimate = {
  /** US dollars a month. Null when a part has no price, so a sum never looks complete. */
  idle: number | null;
  busy: number | null;
  lines: CostLine[];
  unpriced: string[];
  notes: string[];
  /** The day the oldest price used here was read. */
  pricesRead: string | null;
  calculatedAt: string;
};

const round = (n: number) => Math.round(n * 100) / 100;

/** List prices times the sizes the Compositions create. Never a bill and never a cap. */
export function estimate(
  cloud: string,
  parts: Priced[],
  now: Date = new Date(),
): CostEstimate {
  const lines: CostLine[] = [];
  const unpriced: string[] = [];
  let complete = parts.length > 0;
  for (const part of parts) {
    const what =
      part.kind === 'database'
        ? `Database ${part.name}`
        : `Service ${part.name}`;
    const knownCloud = CLOUDS.find(c => c === cloud);
    const size = SIZES.find(s => s === part.size);
    if (!knownCloud || !size) {
      complete = false;
      unpriced.push(
        `${what}, because its ${
          knownCloud ? 'size' : 'cloud'
        } is not in the catalog`,
      );
      continue;
    }
    const workload = prices.workloads[knownCloud][
      part.kind
    ] as unknown as Workload;
    for (const item of [...workload.common, ...workload[size]]) {
      const price = (prices.prices as Record<string, Price>)[item.price];
      lines.push({
        part: what,
        label: item.label,
        usd: item.quantity.reduce((a, b) => a * b, price.usd),
        onlyWhenBusy: item.only_when_busy === true,
        confirmed: price.confidence === 'confirmed',
        source: price.source,
        read: price.read,
      });
    }
    unpriced.push(...workload.unpriced.map(text => `${what}: ${text}`));
  }

  const sum = (some: CostLine[]) =>
    complete ? round(some.reduce((total, l) => total + l.usd, 0)) : null;
  const pricesRead = lines.map(l => l.read).sort()[0] ?? null;
  const notes = [
    'List prices without free allowances, discounts or tax. This is not a bill or a cap.',
  ];
  if (lines.some(l => l.onlyWhenBusy)) {
    notes.push(
      'Busy means one instance that never idles. More instances cost more.',
    );
  }
  if (parts.some(p => p.kind === 'database')) {
    notes.push('A database that other services share is counted in full here.');
  }
  if (lines.some(l => !l.confirmed)) {
    notes.push('Some prices are not confirmed for the region in use.');
  }
  if (
    pricesRead &&
    now.getTime() - Date.parse(pricesRead) > OLD_AFTER_DAYS * 86_400_000
  ) {
    notes.push(
      `Some prices are more than ${OLD_AFTER_DAYS} days old and need to be read again.`,
    );
  }
  return {
    idle: sum(lines.filter(l => !l.onlyWhenBusy)),
    busy: sum(lines),
    lines: lines.map(l => ({ ...l, usd: round(l.usd) })),
    unpriced,
    notes,
    pricesRead,
    calculatedAt: now.toISOString(),
  };
}
