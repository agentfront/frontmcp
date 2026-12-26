/**
 * Dependency injection tokens for dashboard plugin.
 */

/** Token for dashboard configuration */
export const DashboardConfigToken = Symbol('DashboardConfig');

/** Token for graph data provider */
export const GraphDataProviderToken = Symbol('GraphDataProvider');

/** Token for the scope `dashboard.list-tools` and `dashboard.list-resources` start from to find the server's scopes */
export const ParentScopeToken = Symbol('ParentScope');
