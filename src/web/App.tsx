/**
 * Routes. Pages are code-split; once the first page has rendered, the other
 * page chunks are fetched in idle time so later navigation is instant.
 */
import { lazy, Suspense, useEffect } from 'react';
import { Link, Route, Switch } from 'wouter';
import { IconSearch } from './components/icons';
import { Layout } from './components/Layout';
import { EmptyState, Kbd, Loading, PageHeader } from './components/ui';
import { MOD_LABEL, useDocumentTitle } from './lib/hooks';
import { routes } from './lib/links';

const pageLoaders = {
  dashboard: () => import('./pages/DashboardPage'),
  watchlist: () => import('./pages/WatchlistPage'),
  explorer: () => import('./pages/ExplorerPage'),
  subnet: () => import('./pages/SubnetPage'),
  validators: () => import('./pages/ValidatorsPage'),
  feed: () => import('./pages/FeedPage'),
  wallets: () => import('./pages/WalletsPage'),
  wallet: () => import('./pages/WalletPage'),
  alerts: () => import('./pages/AlertsPage'),
  settings: () => import('./pages/SettingsPage'),
  auth: () => import('./pages/AuthPage'),
};

const DashboardPage = lazy(pageLoaders.dashboard);
const WatchlistPage = lazy(pageLoaders.watchlist);
const ExplorerPage = lazy(pageLoaders.explorer);
const SubnetPage = lazy(pageLoaders.subnet);
const ValidatorsPage = lazy(pageLoaders.validators);
const FeedPage = lazy(pageLoaders.feed);
const WalletsPage = lazy(pageLoaders.wallets);
const WalletPage = lazy(pageLoaders.wallet);
const AlertsPage = lazy(pageLoaders.alerts);
const SettingsPage = lazy(pageLoaders.settings);
const AuthPage = lazy(pageLoaders.auth);

function preloadPages(): () => void {
  const load = (): void => {
    for (const loader of Object.values(pageLoaders)) {
      // A failed prefetch is harmless: the route retries when it is opened.
      loader().catch(() => undefined);
    }
  };
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(load, { timeout: 5000 });
    return () => cancelIdleCallback(id);
  }
  const t = setTimeout(load, 2000);
  return () => clearTimeout(t);
}

export function App() {
  useEffect(preloadPages, []);
  return (
    <Layout>
      <Suspense fallback={<Loading label="Loading page…" className="page-loading" />}>
        <Switch>
          <Route path="/">
            <DashboardPage />
          </Route>
          <Route path="/watchlist">
            <WatchlistPage />
          </Route>
          <Route path="/subnets">
            <ExplorerPage />
          </Route>
          <Route path="/subnet/:netuid">
            <SubnetPage />
          </Route>
          <Route path="/validators">
            <ValidatorsPage />
          </Route>
          <Route path="/feed">
            <FeedPage />
          </Route>
          <Route path="/wallets">
            <WalletsPage />
          </Route>
          <Route path="/wallet/:address">
            <WalletPage />
          </Route>
          <Route path="/alerts">
            <AlertsPage />
          </Route>
          <Route path="/settings">
            <SettingsPage />
          </Route>
          <Route path={routes.signIn}>
            <AuthPage mode="signin" />
          </Route>
          <Route path={routes.signUp}>
            <AuthPage mode="signup" />
          </Route>
          <Route>
            <NotFound />
          </Route>
        </Switch>
      </Suspense>
    </Layout>
  );
}

function NotFound() {
  useDocumentTitle('Page not found');
  return (
    <div className="page">
      <PageHeader title="Page not found" />
      <EmptyState
        icon={<IconSearch size={24} />}
        title="There is nothing at this address."
        action={
          <Link href={routes.dashboard} className="btn btn-primary">
            Go to the dashboard
          </Link>
        }
      >
        Press <Kbd>{MOD_LABEL}</Kbd> <Kbd>K</Kbd> to jump to a subnet or wallet.
      </EmptyState>
    </div>
  );
}
