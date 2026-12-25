import { readFile } from 'fs/promises';
import http from 'http';
import https from 'https';

export const AUDIENCE = 'status.platform.jordandesigns.io';
const ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount';
const MAX_BYTES = 256 * 1024;

export type Reply = { code: number; body: string };
export type Send = (
  url: URL,
  options: {
    method: string;
    token: string;
    ca?: string;
    body?: string;
    timeoutMs: number;
  },
) => Promise<Reply>;

/** One request, no redirects and no proxy, because both could carry the token elsewhere. */
export const send: Send = (url, { method, token, ca, body, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method,
        ca,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(body
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
              }
            : {}),
        },
      },
      response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES)
            response.destroy(new Error('the reply is too large'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            code: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(body);
  });

/**
 * Asks Kubernetes for a ten minute token of the team's status-caller. The token
 * is good for the status API only and is not kept.
 */
export async function teamToken(
  team: string,
  request: Send = send,
  read: (path: string) => Promise<string> = path => readFile(path, 'utf8'),
): Promise<string> {
  const reply = await request(
    new URL(
      `https://kubernetes.default.svc/api/v1/namespaces/${encodeURIComponent(
        team,
      )}/serviceaccounts/status-caller/token`,
    ),
    {
      method: 'POST',
      token: (await read(`${ACCOUNT}/token`)).trim(),
      ca: await read(`${ACCOUNT}/ca.crt`),
      timeoutMs: 10_000,
      body: JSON.stringify({
        apiVersion: 'authentication.k8s.io/v1',
        kind: 'TokenRequest',
        spec: { audiences: [AUDIENCE], expirationSeconds: 600 },
      }),
    },
  );
  let token: unknown;
  try {
    token = reply.code === 201 && JSON.parse(reply.body)?.status?.token;
  } catch {
    // The parser's own message would repeat part of the body.
  }
  if (typeof token !== 'string' || !token) {
    throw new Error(`Kubernetes gave no token, code ${reply.code}`);
  }
  return token;
}
