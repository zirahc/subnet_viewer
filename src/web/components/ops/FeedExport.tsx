/**
 * CSV export of a feed: the server export (up to 10,000 rows) when one query
 * expresses the filters exactly, else the rows loaded in the page.
 */
import type { TxRecord } from '../../../shared/types';
import { api } from '../../lib/api';
import { IconDownload } from '../icons';
import { Button } from '../ui';
import { exportFileName, txCsv } from './csv';
import { downloadText } from './download';
import { csvQuery } from './feedFilter';
import type { FeedPlan } from './feedFilter';

export const SERVER_CSV_LIMIT = 10_000;

export function FeedExport({ plan, rows, name }: { plan: FeedPlan; rows: readonly TxRecord[]; name: string }) {
  const q = csvQuery(plan);
  if (q !== null) {
    return (
      <a
        className="btn btn-secondary btn-sm"
        href={api.txsCsvUrl({ ...q, limit: SERVER_CSV_LIMIT })}
        download={exportFileName(name, 'csv')}
        title={`Download up to ${SERVER_CSV_LIMIT.toLocaleString('en-US')} matching rows from the server as CSV`}
      >
        <IconDownload size={14} />
        <span className="btn-label">CSV</span>
      </a>
    );
  }
  const finalRows = rows.filter((r) => r.final);
  return (
    <Button
      size="sm"
      icon={<IconDownload size={14} />}
      disabled={finalRows.length === 0}
      title={`These filters span several server queries: download the ${finalRows.length.toLocaleString('en-US')} finalized rows loaded here`}
      onClick={() => downloadText(exportFileName(name, 'csv'), txCsv(finalRows), 'text/csv;charset=utf-8')}
    >
      CSV
    </Button>
  );
}
