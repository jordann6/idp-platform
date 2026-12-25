import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { ServiceUnavailableError } from '@backstage/errors';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import Router from 'express-promise-router';
import { send, teamToken } from './clients';
import { lookup } from './lookup';

/**
 * The status and scorecard of one service, for a signed-in member of its team
 * (ADR-0031). The browser gets the answer and never a token.
 */
export const serviceStatusPlugin = createBackendPlugin({
  pluginId: 'service-status',
  register(env) {
    env.registerInit({
      deps: {
        auth: coreServices.auth,
        catalog: catalogServiceRef,
        config: coreServices.rootConfig,
        httpAuth: coreServices.httpAuth,
        httpRouter: coreServices.httpRouter,
        logger: coreServices.logger,
      },
      async init({ auth, catalog, config, httpAuth, httpRouter, logger }) {
        const url = config.getOptionalString('serviceStatus.url');
        const origin = config.getOptionalString('serviceStatus.catalogOrigin');
        const router = Router();
        router.get('/services/:component', async (req, res) => {
          const credentials = await httpAuth.credentials(req, {
            allow: ['user'],
          });
          if (!url || !origin) {
            throw new ServiceUnavailableError(
              'The status API is not set up here.',
            );
          }
          const own = { credentials: await auth.getOwnServiceCredentials() };
          const answer = await lookup(
            {
              origin,
              entity: ref => catalog.getEntityByRef(ref, own),
              token: team => teamToken(team),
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
        httpRouter.use(router);
      },
    });
  },
});
