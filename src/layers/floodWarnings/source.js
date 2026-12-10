import { fetchProxyRows } from '../../sources/proxyRows.js';
import { validFloodWarningRow } from './records.js';

/** Request current flood warnings through the bounded, same-origin proxy. */
export function createFloodWarningsSource({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  return {
    /** The warning rows with staleness (fetchProxyRows); invalid rows dropped. */
    async getSnapshot({ signal } = {}) {
      const snapshot = await fetchProxyRows(fetchImpl, '/api/flood-warnings', {
        upstream: 'Environment Agency',
        malformed: 'Malformed flood warnings snapshot',
        signal,
      });
      return { ...snapshot, rows: snapshot.rows.filter(validFloodWarningRow) };
    },
  };
}
