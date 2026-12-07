import { importTypes } from '@rancher/auto-import';
import { IPlugin } from '@shell/core/types';
import { ProductChildCustomPage, StandardProductNames } from '@shell/core/plugin-products-external';
import { NETWORK_POLICY } from '@shell/config/types';

// Init the package
export default function(plugin: IPlugin): void {
  // Auto-import model, detail, edit from the folders
  importTypes(plugin);

  // Provide plugin metadata from package.json
  plugin.metadata = require('./package.json');

  const reachability: ProductChildCustomPage = {
    name:      'network-reachability',
    labelKey:  'hackweek2026.nav.graph',
    component: () => import('./pages/index.vue'),
    sideMenu:  { weight: 50 },
    resource:  { namespaced: false },
    enable:    { ifHaveType: NETWORK_POLICY },
  };

  // Lives inside Cluster Explorer: it is a cluster-scoped tool, and the explorer
  // route already carries the cluster ID and populates the `cluster` store.
  plugin.extendProduct(StandardProductNames.EXPLORER, [reachability]);
}
