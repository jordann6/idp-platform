import express from 'express';
import { AddressInfo } from 'net';
import { statusRouter } from './router';

const ORIGIN = 'url:https://example.com/all.yaml';
const entity = (kind: string, name: string, rest: any): any => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind,
  metadata: {
    name,
    annotations: {
      'backstage.io/managed-by-origin-location': ORIGIN,
      ...rest.annotations,
    },
  },
  spec: rest.spec,
});
const catalog: Record<string, any> = {
  'user:default/ana': entity('User', 'ana', {
    spec: { memberOf: ['team-demo'] },
  }),
  'user:default/bo': entity('User', 'bo', { spec: { memberOf: [] } }),
  'component:default/team-demo-web': entity('Component', 'team-demo-web', {
    annotations: {
      'platform.jordandesigns.io/claim': 'claims/team-demo/web.webservice.yaml',
    },
    spec: { owner: 'group:default/team-demo' },
  }),
};

async function ask(path: string, signedIn: string) {
  const token = jest.fn(async () => 'a-token');
  const send = jest.fn(async () => ({ code: 404, body: '' }));
  const credentials = jest.fn(async () => ({
    principal: { type: 'user', userEntityRef: signedIn },
  }));
  const app = express();
  app.use(
    statusRouter({
      auth: { getOwnServiceCredentials: async () => ({} as any) },
      httpAuth: { credentials } as any,
      catalog: { getEntityByRef: async (ref: any) => catalog[ref] },
      logger: { warn: () => {} },
      url: 'http://status',
      origin: ORIGIN,
      send,
      token,
    }),
  );
  app.use((e: any, _q: any, res: any, _n: any) =>
    res.status(400).json({ message: e.message }),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  try {
    const { port } = server.address() as AddressInfo;
    const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { 'x-user': 'user:default/ana' },
    });
    return { message: (await reply.json()).message, token, send, credentials };
  } finally {
    server.close();
  }
}

describe('the route', () => {
  it('takes signed-in people only, and asks for their team', async () => {
    const r = await ask('/services/team-demo-web', 'user:default/ana');
    expect(r.credentials).toHaveBeenCalledWith(expect.anything(), {
      allow: ['user'],
    });
    expect(r.token.mock.calls).toEqual([['team-demo']]);
    const [url, options] = r.send.mock.calls[0] as any;
    expect(url.href).toBe('http://status/v1/teams/team-demo/services/web');
    expect(options.token).toBe('a-token');
  });

  it('takes the person from the sign-in and not from the request', async () => {
    const query = 'user=user:default/ana&userEntityRef=user:default/ana';
    const r = await ask(`/services/team-demo-web?${query}`, 'user:default/bo');
    expect(r.message).toMatch(/no such service in your teams/);
    expect(r.token).not.toHaveBeenCalled();
  });
});
