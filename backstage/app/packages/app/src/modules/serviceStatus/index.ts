import { createFrontendModule } from '@backstage/frontend-plugin-api';
import { EntityContentBlueprint } from '@backstage/plugin-catalog-react/alpha';
import { createElement } from 'react';

/** The Status tab of a web service the platform runs (ADR-0031). */
const statusTab = EntityContentBlueprint.make({
  name: 'service-status',
  params: {
    path: '/status',
    title: 'Status',
    filter: entity =>
      entity.kind.toLowerCase() === 'component' &&
      // The backend looks in this namespace only.
      (entity.metadata.namespace ?? 'default') === 'default' &&
      /\.webservice\.yaml$/.test(
        entity.metadata.annotations?.['platform.jordandesigns.io/claim'] ?? '',
      ),
    loader: () => import('./StatusPage').then(m => createElement(m.StatusPage)),
  },
});

export const serviceStatusModule = createFrontendModule({
  pluginId: 'catalog',
  extensions: [statusTab],
});
