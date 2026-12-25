import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import http from 'http';
import https from 'https';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { send } from './clients';

const servers: http.Server[] = [];
async function serve(server: http.Server, scheme = 'http') {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  const { port } = server.address() as AddressInfo;
  return new URL(`${scheme}://localhost:${port}/`);
}
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
const get = { method: 'GET', token: 't', timeoutMs: 5_000 };

describe('send', () => {
  it('sends the token and does not follow a redirect', async () => {
    const seen: (string | undefined)[] = [];
    const url = await serve(
      http.createServer((req, res) => {
        seen.push(req.headers.authorization);
        res.writeHead(302, { Location: '/elsewhere' }).end();
      }),
    );
    expect((await send(url, get)).code).toBe(302);
    expect(seen).toEqual(['Bearer t']);
  });

  it('refuses a reply that is too large', async () => {
    const url = await serve(
      http.createServer((_, res) => res.end('x'.repeat(300 * 1024))),
    );
    await expect(send(url, get)).rejects.toThrow('too large');
  });

  it('stops waiting at the time limit, in the middle of a reply too', async () => {
    const silent = await serve(http.createServer(() => {}));
    const slow = await serve(
      http.createServer((_, res) => {
        res.write('{');
      }),
    );
    const short = { ...get, timeoutMs: 200 };
    await expect(send(silent, short)).rejects.toThrow();
    await expect(send(slow, short)).rejects.toThrow();
  }, 3_000);

  it('talks only to a server its own CA signed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'status-tls-'));
    try {
      execFileSync(
        'openssl',
        // prettier-ignore
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
          '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
          '-keyout', join(dir, 'key'), '-out', join(dir, 'cert')],
        { stdio: 'ignore' },
      );
      const cert = readFileSync(join(dir, 'cert'), 'utf8');
      const answered = jest.fn((_, res) => res.end('ok'));
      const url = await serve(
        https.createServer(
          { key: readFileSync(join(dir, 'key')), cert },
          answered,
        ),
        'https',
      );
      await expect(send(url, get)).rejects.toThrow(/self.signed/);
      expect(answered).not.toHaveBeenCalled();
      expect((await send(url, { ...get, ca: cert })).body).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
