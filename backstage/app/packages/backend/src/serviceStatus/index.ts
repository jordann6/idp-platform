import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { send } from './clients';
import { statusRouter } from './router';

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
        httpRouter.use(
          statusRouter({
            auth,
            httpAuth,
            catalog,
            logger,
            url: config.getOptionalString('serviceStatus.url'),
            origin: config.getOptionalString('serviceStatus.catalogOrigin'),
            send,
          }),
        );
      },
    });
  },
});
