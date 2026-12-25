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

/** What the service runs on. other is something that cannot be named or priced. */
export type Priced =
  | {
      kind: 'webservice' | 'database';
      name: string;
      size: string | undefined;
    }
  | { kind: 'other' };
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
  /** Parts whose price is not known, which is why there is no total. */
  unknown: string[];
  /** Costs that depend on use, or that the platform pays for. */
  unpriced: string[];
  /** What makes the total less sure. The page shows these next to it. */
  warnings: string[];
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
  const unknown: string[] = [];
  const unpriced: string[] = [];
  for (const part of parts) {
    if (part.kind === 'other') {
      unknown.push(
        'Something this service depends on that the catalog does not describe',
      );
      continue;
    }
    const what =
      part.kind === 'database'
        ? `Database ${part.name}`
        : `Service ${part.name}`;
    const knownCloud = CLOUDS.find(c => c === cloud);
    const size = SIZES.find(s => s === part.size);
    if (!knownCloud || !size) {
      unknown.push(`${what}, whose size or cloud is not known`);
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

  // Named once, however many there are.
  const unknownParts = [...new Set(unknown)];

  const sum = (some: CostLine[]) =>
    parts.length && !unknown.length
      ? round(some.reduce((total, l) => total + l.usd, 0))
      : null;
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
  const warnings: string[] = [];
  if (lines.some(l => !l.confirmed)) {
    warnings.push('Some prices are not confirmed for the region in use.');
  }
  if (
    pricesRead &&
    now.getTime() - Date.parse(pricesRead) > OLD_AFTER_DAYS * 86_400_000
  ) {
    warnings.push(
      `Some prices are more than ${OLD_AFTER_DAYS} days old and need to be read again.`,
    );
  }
  return {
    idle: sum(lines.filter(l => !l.onlyWhenBusy)),
    busy: sum(lines),
    lines: lines.map(l => ({ ...l, usd: round(l.usd) })),
    unknown: unknownParts,
    unpriced,
    warnings,
    notes,
    pricesRead,
    calculatedAt: now.toISOString(),
  };
}
