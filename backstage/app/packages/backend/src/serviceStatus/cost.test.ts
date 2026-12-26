import { readFileSync } from 'fs';
import { join } from 'path';
import { estimate, Priced } from './cost';
import prices from './prices.json';

const CLOUDS = ['aws', 'azure', 'gcp'] as const;
const KINDS = ['webservice', 'database'] as const;
const SIZES = ['small', 'medium', 'large'] as const;
const day = new Date('2026-12-25T00:00:00Z');
const web = (size?: string): Priced => ({
  kind: 'webservice',
  name: 'web',
  size,
});
const db = (size?: string): Priced => ({
  kind: 'database',
  name: 'orders',
  size,
});

describe('estimate', () => {
  it('adds the service and its database', () => {
    // 730 x (0.25 x 0.03238 + 0.5 x 0.00356), and 730 x 0.016 + 20 x 0.115 + 0.40
    expect(estimate('aws', [web('small')], day)).toMatchObject({
      idle: 7.21,
      busy: 7.21,
    });
    expect(estimate('aws', [web('small'), db('small')], day)).toMatchObject({
      idle: 21.59,
      busy: 21.59,
      pricesRead: '2026-12-24',
      calculatedAt: '2026-12-25T00:00:00.000Z',
    });
  });

  it('tells idle from busy where the runtime scales to zero', () => {
    const cost = estimate('azure', [web('small')], day);
    expect(cost).toMatchObject({ idle: 0, busy: 19.71 });
    expect(cost.notes.join()).toMatch(/one instance that never idles/);
  });

  it.each([
    ['aws', [web('small'), db()], /Database orders, whose size/],
    ['aws', [web('huge')], /Service web, whose size/],
    ['unknown', [web('small')], /Service web, whose size or cloud/],
  ])('gives no total when a part has no price (%s)', (cloud, parts, why) => {
    const cost = estimate(cloud, parts as Priced[], day);
    expect([cost.idle, cost.busy]).toEqual([null, null]);
    expect(cost.unknown.join()).toMatch(why as RegExp);
  });

  it('says when prices are old or not confirmed', () => {
    // Every price in the table is confirmed, so one is marked otherwise here.
    const price = prices.prices['gcp-db-f1-micro'];
    const { confidence } = price;
    price.confidence = 'estimate';
    const now = estimate('gcp', [db('small')], day).warnings.join();
    price.confidence = confidence;
    expect(now).toMatch(/not confirmed/);
    expect(now).not.toMatch(/read again/);
    const later = new Date('2027-06-01');
    expect(estimate('aws', [db('small')], later).warnings.join()).toMatch(
      /read again/,
    );
  });
});

describe('the price table', () => {
  // Worked out apart from the table, so a wrong price or quantity shows here.
  it.each([
    ['aws', 'webservice', [7.21, 14.42, 28.84]],
    ['aws', 'database', [14.38, 29.51, 59.35]],
    ['azure', 'webservice', [19.71, 39.42, 78.84]],
    ['azure', 'database', [16.09, 57, 144.66]],
    ['gcp', 'webservice', [66.36, 69.64, 139.28]],
    ['gcp', 'database', [11.13, 34.11, 115.68]],
  ] as const)(
    'gives the known totals on %s for a %s',
    (cloud, kind, totals) => {
      expect(
        SIZES.map(
          size => estimate(cloud, [{ kind, name: 'x', size }], day).busy,
        ),
      ).toEqual(totals);
    },
  );

  it('prices every size on every cloud, each with a source and a day', () => {
    for (const cloud of CLOUDS) {
      for (const kind of KINDS) {
        for (const size of SIZES) {
          const cost = estimate(cloud, [{ kind, name: 'x', size }], day);
          expect(cost.busy).toBeGreaterThan(0);
          expect(cost.unpriced.length).toBeGreaterThan(0);
        }
      }
    }
    for (const price of Object.values(prices.prices)) {
      expect(price.usd).toBeGreaterThan(0);
      expect(price.source).toMatch(/^https:/);
      expect(price.read).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect(['confirmed', 'estimate']).toContain(price.confidence);
    }
  });

  // Read for us-east1 from the public price page's own regional tables.
  it.each(SIZES)('confirms the Cloud SQL prices of a %s database', size => {
    const cost = estimate('gcp', [db(size)], day);
    expect(cost.lines.filter(l => !l.confirmed)).toEqual([]);
    expect(cost.warnings).toEqual([]);
    expect(
      cost.lines.filter(
        l => l.source === 'https://cloud.google.com/sql/pricing',
      ),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ read: '2026-12-26' })]),
    );
  });

  // What each Composition creates for a size, as written there. A change there
  // fails here, and the totals above then have to change with the table.
  const composition = (file: string) =>
    readFileSync(
      join(
        __dirname,
        '../../../../../../crossplane/compositions',
        `${file}.yaml`,
      ),
      'utf8',
    );
  it.each([
    [
      'xwebservice-aws',
      [
        '$cpu := dict "small" "256" "medium" "512" "large" "1024"',
        '$mem := dict "small" "512" "medium" "1024" "large" "2048"',
        'cpuArchitecture: ARM64',
        'desiredCount: 1',
      ],
    ],
    [
      'xwebservice-azure',
      [
        '$cpu := dict "small" 0.25 "medium" 0.5 "large" 1 ',
        '$mem := dict "small" "0.5Gi" "medium" "1Gi" "large" "2Gi"',
        'minReplicas: 0',
      ],
    ],
    [
      'xwebservice-gcp',
      [
        '$cpu := dict "small" "1" "medium" "1" "large" "2"',
        '$mem := dict "small" "512Mi" "medium" "1Gi" "large" "2Gi"',
        'cpuIdle: true',
      ],
    ],
    [
      'xdatabase-aws',
      [
        'small: db.t4g.micro',
        'medium: db.t4g.small',
        'large: db.t4g.medium',
        'small: 20\n',
        'medium: 50\n',
        'large: 100\n',
        'storageType: gp3',
        'multiAz: false',
      ],
    ],
    [
      'xdatabase-azure',
      [
        '"small" "B_Standard_B1ms" "medium" "B_Standard_B2s" "large" "GP_Standard_D2ds_v5"',
        '"small" 32768 "medium" 65536 "large" 131072',
      ],
    ],
    [
      'xdatabase-gcp',
      [
        'small: db-f1-micro',
        'medium: db-g1-small',
        'large: db-custom-2-7680',
        'small: 20\n',
        'medium: 50\n',
        'large: 100\n',
        'availabilityType: ZONAL',
      ],
    ],
  ])('matches the sizes in %s', (file, facts) => {
    const text = composition(file);
    for (const fact of facts) expect(text).toContain(fact);
  });
});
