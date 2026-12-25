import {
  AuthService,
  HttpAuthService,
  LoggerService,
} from '@backstage/backend-plugin-api';
import { ServiceUnavailableError } from '@backstage/errors';
import { CatalogService } from '@backstage/plugin-catalog-node';
import Router from 'express-promise-router';
import { Send, teamToken } from './clients';
import { lookup } from './lookup';

export type RouterOptions = {
  auth: Pick<AuthService, 'getOwnServiceCredentials'>;
  httpAuth: Pick<HttpAuthService, 'credentials'>;
  catalog: Pick<CatalogService, 'getEntityByRef'>;
  logger: Pick<LoggerService, 'warn'>;
  url?: string;
  origin?: string;
  send: Send;
  token?: (team: string) => Promise<string>;
};

/** The one route. Who asks comes from the sign-in and from nowhere else. */
export function statusRouter(options: RouterOptions) {
  const { auth, httpAuth, catalog, logger, url, origin, send } = options;
  const router = Router();
  router.get('/services/:component', async (req, res) => {
    const credentials = await httpAuth.credentials(req, { allow: ['user'] });
    if (!url || !origin) {
      throw new ServiceUnavailableError('The status API is not set up here.');
    }
    const own = { credentials: await auth.getOwnServiceCredentials() };
    const answer = await lookup(
      {
        origin,
        entity: ref => catalog.getEntityByRef(ref, own),
        token: options.token ?? (team => teamToken(team, send)),
        status: (team, name, token) =>
          send(new URL(`/v1/teams/${team}/services/${name}`, url), {
            method: 'GET',
            token,
            timeoutMs: 20_000,
          }),
        log: message => logger.warn(message),
      },
      credentials.principal.userEntityRef,
      req.params.component,
    );
    res.set('Cache-Control', 'no-store').json(answer);
  });
  return router;
}
