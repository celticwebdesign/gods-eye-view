import { createFloodWarningsLayer } from '../../layers/floodWarnings/index.js';
import * as picking from '../../data/pickRegistry.js';
import { openContextCard } from '../../ui/contextCard.js';
import { overlayHost } from './overlayHost.js';

/** Wire Environment Agency flood warnings into the application catalog. */
export function createApplicationFloodWarnings(options) {
  return createFloodWarningsLayer({
    overlayHost,
    openContextCard,
    picking,
    ...options,
  });
}
