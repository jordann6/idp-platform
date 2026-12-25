import { readFileSync } from 'fs';
import { join } from 'path';
import { teamToken } from './clients';
import { Deps, lookup } from './lookup';

const ORIGIN = 'url:https://example.com/all.yaml';
const example = () =>
  JSON.parse(
    readFileSync(
      join(
        __dirname,
        '../../../../../../contracts/examples/status-service.failed-release.json',
      ),
      'utf8',
    ),
  );
const { team, name } = example();
const COMPONENT = `${team}-${name}`;

const entity = (
  kind: string,
  entityName: string,
  rest: any = {},
  origin = ORIGIN,
): any => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind,
  metadata: {
    name: entityName,
    annotations: {
      'backstage.io/managed-by-origin-location': origin,
      ...rest.annotations,
    },
    links: rest.links,
  },
  spec: rest.spec,
});

function setup(
  change: {
    catalog?: Record<string, any>;
    code?: number;
    body?: string;
    token?: Error;
  } = {},
) {
  const catalog: Record<string, any> = {
    'user:default/ana': entity('User', 'ana', {
      spec: { memberOf: ['platform', team] },
    }),
    'user:default/bo': entity('User', 'bo', {
      spec: { memberOf: ['platform', 'team-other'] },
    }),
    'user:default/none': entity('User', 'none', { spec: { memberOf: [] } }),
    'user:default/many': entity('User', 'many', {
      spec: { memberOf: ['team-other', `group:default/${team}`] },
    }),
    [`group:default/${team}`]: entity('Group', team),
    [`component:default/${COMPONENT}`]: entity('Component', COMPONENT, {
      annotations: {
        'platform.jordandesigns.io/claim': `claims/${team}/${name}.webservice.yaml`,
      },
      spec: { owner: `group:default/${team}` },
    }),
    ...change.catalog,
  };
  const tokens: string[] = [];
  const asked: string[][] = [];
  const logs: string[] = [];
  const deps: Deps = {
    origin: ORIGIN,
    entity: async ref => catalog[ref],
    token: async t => {
      tokens.push(t);
      if (change.token) throw change.token;
      return `token-of-${t}`;
    },
    status: async (...args) => {
      asked.push(args);
      return {
        code: change.code ?? 200,
        body: change.body ?? JSON.stringify(example()),
      };
    },
    log: m => logs.push(m),
  };
  return { deps, tokens, asked, logs };
}

describe('lookup', () => {
  it.each(['ana', 'many'])(
    'answers %s, a member, with the token of the owning team',
    async who => {
      const { deps, tokens, asked } = setup();
      const answer = await lookup(deps, `user:default/${who}`, COMPONENT);
      expect(answer.status.release.state).toBe('failed');
      expect(tokens).toEqual([team]);
      expect(asked).toEqual([[team, name, `token-of-${team}`]]);
      expect(JSON.stringify(answer)).not.toContain('token-of');
    },
  );

  it.each(['bo', 'none'])(
    'tells %s, no member, that nothing is there, and asks for no token',
    async who => {
      const { deps, tokens } = setup();
      const refused = await lookup(
        deps,
        `user:default/${who}`,
        COMPONENT,
      ).catch(e => e);
      const absent = await lookup(
        deps,
        `user:default/${who}`,
        'team-x-nothing',
      ).catch(e => e);
      expect(refused.name).toBe('NotFoundError');
      expect(refused.message).toBe(absent.message);
      expect(tokens).toEqual([]);
    },
  );

  it('refuses a person who is not in the catalog', async () => {
    const { deps, tokens } = setup();
    await expect(lookup(deps, 'user:default/ghost', COMPONENT)).rejects.toThrow(
      'not in the platform catalog',
    );
    expect(tokens).toEqual([]);
  });

  const component = (
    claim: string,
    owner: string,
    entityName = COMPONENT,
    origin = ORIGIN,
  ) =>
    entity(
      'Component',
      entityName,
      {
        annotations: { 'platform.jordandesigns.io/claim': claim },
        spec: { owner },
      },
      origin,
    );
  const path = `claims/${team}/${name}.webservice.yaml`;
  it.each([
    [
      'a person from a registered file',
      {
        'user:default/ana': entity(
          'User',
          'ana',
          { spec: { memberOf: [team] } },
          'url:https://evil',
        ),
      },
    ],
    [
      'a service from a registered file',
      {
        [`component:default/${COMPONENT}`]: component(
          path,
          `group:default/${team}`,
          COMPONENT,
          'url:https://evil',
        ),
      },
    ],
    [
      'a claim of another team',
      {
        [`component:default/${COMPONENT}`]: component(
          `claims/team-other/${name}.webservice.yaml`,
          `group:default/${team}`,
        ),
      },
    ],
    [
      'another owner',
      {
        [`component:default/${COMPONENT}`]: component(
          path,
          'group:default/team-other',
        ),
      },
    ],
    [
      'a path that climbs',
      {
        [`component:default/${COMPONENT}`]: component(
          `claims/${team}/../x.webservice.yaml`,
          `group:default/${team}`,
        ),
      },
    ],
    [
      'a database',
      {
        [`component:default/${COMPONENT}`]: component(
          `claims/${team}/${name}.yaml`,
          `group:default/${team}`,
        ),
      },
    ],
    [
      'another name than its claim',
      {
        [`component:default/${COMPONENT}`]: component(
          path,
          `group:default/${team}`,
          `${team}-another`,
        ),
      },
    ],
    [
      'a Group in the place of the person',
      {
        'user:default/ana': entity('Group', 'ana', {
          spec: { memberOf: [team] },
        }),
      },
    ],
  ])('believes no entity with %s', async (_, catalog) => {
    const { deps, tokens } = setup({ catalog });
    await expect(lookup(deps, 'user:default/ana', COMPONENT)).rejects.toThrow();
    expect(tokens).toEqual([]);
  });

  it.each(['../secrets', 'a/b', 'A', '', 'a?x=1'])(
    'refuses the name %p before reading anything',
    async odd => {
      const { deps } = setup();
      deps.entity = jest.fn();
      await expect(lookup(deps, 'user:default/ana', odd)).rejects.toThrow(
        'no such service',
      );
      expect(deps.entity).not.toHaveBeenCalled();
    },
  );

  const changed = (edit: (doc: any) => void) => {
    const doc = example();
    edit(doc);
    return JSON.stringify(doc);
  };
  it.each([
    ['a refusal', { code: 403 }],
    ['too many requests', { code: 429 }],
    ['a redirect', { code: 302 }],
    ['no JSON', { body: '<html>' }],
    [
      'another team',
      {
        body: changed(d => {
          d.team = 'team-other';
        }),
      },
    ],
    [
      'another service',
      {
        body: changed(d => {
          d.name = 'other';
        }),
      },
    ],
    [
      'released without confirmation',
      {
        body: changed(d => {
          d.release.state = 'released';
          d.release.confirmation = 'accepted';
        }),
      },
    ],
    [
      'an unknown state',
      {
        body: changed(d => {
          d.signals.health.state = 'great';
        }),
      },
    ],
    [
      'an address without https',
      {
        body: changed(d => {
          d.url = 'http://plain.example';
        }),
      },
    ],
    ['no token', { token: new Error('Kubernetes gave no token, code 403') }],
  ])('calls the state unknown on %s', async (_, change) => {
    const { deps, logs } = setup(change);
    await expect(lookup(deps, 'user:default/ana', COMPONENT)).rejects.toThrow(
      'state is unknown',
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain('token-of');
  });

  it('drops fields the contract does not have', async () => {
    const { deps } = setup({
      body: changed(d => {
        d.secret = 'canary';
        d.release.secret = 'canary';
        d.signals.health.secret = 'canary';
      }),
    });
    expect(
      JSON.stringify(await lookup(deps, 'user:default/ana', COMPONENT)),
    ).not.toContain('canary');
  });

  it('scores facts and never calls an unseen one a pass', async () => {
    const results = async (edit: (doc: any) => void, catalog = {}) => {
      const { deps } = setup({ body: changed(edit), catalog });
      const { scorecard } = await lookup(deps, 'user:default/ana', COMPONENT);
      return Object.fromEntries(scorecard.map(i => [i.fact, i.result]));
    };
    expect(
      await results(d => {
        d.signals.health.state = 'ok';
      }),
    ).toEqual({
      'Owner exists': 'pass',
      'Runbook exists': 'fail',
      'Image pinned by digest': 'pass',
      'Health checks pass': 'pass',
      'Image signed, with an SBOM': 'enforced',
      'Required controls': 'enforced',
    });
    const other = await results(
      d => {
        d.signals.health.state = 'stale';
        d.release.requestedDigest = null;
      },
      { [`group:default/${team}`]: undefined },
    );
    expect(other).toMatchObject({
      'Owner exists': 'fail',
      'Image pinned by digest': 'fail',
      'Health checks pass': 'unknown',
    });
  });
});

describe('scorecard', () => {
  const score = async (health: string, change: any = {}, group?: any) => {
    const doc = example();
    doc.signals.health.state = health;
    const base = setup().deps;
    const service = await base.entity(`component:default/${COMPONENT}`);
    const { deps } = setup({
      body: JSON.stringify(doc),
      catalog: {
        [`component:default/${COMPONENT}`]: {
          ...service,
          metadata: { ...service!.metadata, ...change },
        },
        ...(group ? { [`group:default/${team}`]: group } : {}),
      },
    });
    const answer = await lookup(deps, 'user:default/ana', COMPONENT);
    return Object.fromEntries(answer.scorecard.map(i => [i.fact, i.result]));
  };

  it.each([
    ['ok', 'pass'],
    ['failed', 'fail'],
    ['progressing', 'unknown'],
    ['stale', 'unknown'],
    ['unknown', 'unknown'],
  ])('scores health %s as %s', async (state, result) => {
    expect((await score(state))['Health checks pass']).toBe(result);
  });

  it.each([
    ['Runbook', 'https://example.com/r', 'pass'],
    ['Repository', 'https://example.com/r', 'fail'],
    ['Runbook', 'http://example.com/r', 'fail'],
  ])('scores a link %s to %s as %s', async (title, url, result) => {
    const card = await score('ok', { links: [{ title, url }] });
    expect(card['Runbook exists']).toBe(result);
  });

  it('believes no owner from a registered file', async () => {
    const group = entity('Group', team, {}, 'url:https://evil');
    expect((await score('ok', {}, group))['Owner exists']).toBe('fail');
  });
});

describe('cost', () => {
  const SIZE = 'platform.jordandesigns.io/size';
  const store = (change: any = {}) =>
    entity(
      'Resource',
      `${team}-store`,
      {
        annotations: {
          [SIZE]: 'small',
          'platform.jordandesigns.io/claim': `claims/${team}/store.yaml`,
          'platform.jordandesigns.io/cloud': example().cloud,
          ...change.annotations,
        },
        spec: { owner: change.owner ?? `group:default/${team}` },
      },
      change.origin,
    );
  const own = `resource:default/${team}-store`;
  const cost = async (dependsOn: any, database: any, bound = true) => {
    const doc = example();
    doc.signals.database = bound ? doc.signals.health : undefined;
    const base = await setup().deps.entity(`component:default/${COMPONENT}`);
    const { deps } = setup({
      body: JSON.stringify(doc),
      catalog: {
        [`component:default/${COMPONENT}`]: {
          ...base,
          metadata: {
            ...base!.metadata,
            annotations: { ...base!.metadata.annotations, [SIZE]: 'small' },
          },
          spec: { ...base!.spec, dependsOn },
        },
        [own]: database,
        'resource:default/team-other-secret-name': store(),
      },
    });
    return (await lookup(deps, 'user:default/ana', COMPONENT)).cost;
  };

  it.each([
    ['written in full', [own]],
    ['written short', [`resource:${team}-store`]],
    ['written with a capital', [`Resource:default/${team}-store`]],
    ['written twice', [own, `resource:${team}-store`]],
  ])('counts its own database once, %s', async (_, dependsOn) => {
    const answer = await cost(dependsOn, store());
    const alone = await cost([], undefined, false);
    expect(new Set(answer.lines.map(l => l.part))).toEqual(
      new Set([`Service ${name}`, 'Database store']),
    );
    expect(answer.lines.filter(l => /in one zone/.test(l.label))).toHaveLength(
      1,
    );
    expect(answer.busy).toBeGreaterThan(alone.busy!);
  });

  it.each([
    ['is missing', undefined],
    ['comes from a registered file', store({ origin: 'url:https://evil' })],
    ['belongs to another team', store({ owner: 'group:default/team-other' })],
    [
      'names another claim',
      store({
        annotations: {
          'platform.jordandesigns.io/claim': 'claims/team-other/store.yaml',
        },
      }),
    ],
    [
      'is on another cloud',
      store({ annotations: { 'platform.jordandesigns.io/cloud': 'other' } }),
    ],
  ])('gives no total when the database %s', async (_, database) => {
    const answer = await cost([own], database);
    expect(answer.busy).toBeNull();
    expect(answer.unknown.join()).toContain('Database store, whose');
  });

  it.each([
    ['nothing', undefined],
    ['only a component', ['component:default/x']],
    ['a resource of another team', ['resource:default/team-other-secret-name']],
    ['no reference at all', [{ a: 1 }]],
  ])('gives no total when a bound service names %s', async (_, dependsOn) => {
    const answer = await cost(dependsOn, undefined);
    expect([answer.idle, answer.busy]).toEqual([null, null]);
    expect(answer.unknown).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toContain('secret-name');
  });

  it.each([
    ['another team', 'resource:default/team-other-secret-name'],
    ['nobody can read', { a: 1 }],
  ])(
    'gives no total next to a good database when one is of %s',
    async (_, extra) => {
      const answer = await cost([own, extra], store());
      expect(answer.busy).toBeNull();
      expect(answer.unknown).toHaveLength(1);
    },
  );
});

describe('teamToken', () => {
  const read = async (path: string) =>
    path.endsWith('token') ? 'own-token\n' : 'CA';

  it('asks for a short token of status-caller for this audience only', async () => {
    const request = jest.fn(async () => ({
      code: 201,
      body: JSON.stringify({ status: { token: 't' } }),
    }));
    expect(await teamToken('team-demo', request, read)).toBe('t');
    const [url, options] = request.mock.calls[0] as any;
    expect(url.href).toBe(
      'https://kubernetes.default.svc/api/v1/namespaces/team-demo/serviceaccounts/status-caller/token',
    );
    expect(options).toMatchObject({
      method: 'POST',
      token: 'own-token',
      ca: 'CA',
    });
    expect(JSON.parse(options.body).spec).toEqual({
      audiences: ['status.platform.jordandesigns.io'],
      expirationSeconds: 600,
    });
  });

  it('fails without repeating the answer', async () => {
    const request = async () => ({ code: 403, body: 'canary' });
    await expect(teamToken('team-demo', request, read)).rejects.toThrow(
      /^Kubernetes gave no token, code 403$/,
    );
  });

  it('does not repeat an answer that is no JSON', async () => {
    const request = async () => ({ code: 201, body: 'canary' });
    await expect(teamToken('team-demo', request, read)).rejects.toThrow(
      /^Kubernetes gave no token, code 201$/,
    );
  });
});
