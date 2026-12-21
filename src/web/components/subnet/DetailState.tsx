/** Loading or error state for tabs that need the subnet detail (GET /api/subnets/:netuid). */
import { errorMessage } from '../../lib/api';
import { IconAlertTriangle } from '../icons';
import { Button, EmptyState, Loading } from '../ui';
import css from './Panels.module.css';

export function DetailState({ error, retry, what }: { error: Error | null; retry: () => void; what: string }) {
  if (error === null) {
    return (
      <div className={css.panelLoading}>
        <Loading label={`Loading ${what}…`} />
      </div>
    );
  }
  return (
    <EmptyState
      icon={<IconAlertTriangle size={24} />}
      title={`Could not load ${what}`}
      action={
        <Button size="sm" onClick={retry}>
          Retry
        </Button>
      }
    >
      {errorMessage(error)}
    </EmptyState>
  );
}
