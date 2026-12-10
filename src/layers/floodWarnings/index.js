import {
  CONTEXT_AREA,
  CONTEXT_LINES,
  contextLine,
} from '../../data/contextGeometry.js';
import { fromDegrees } from '../../geo/ellipsoid.js';
import { drawOf } from '../../render/rendererOf.js';
import { cssColor, withAlpha } from '../../render/color.js';
import { inputFor as defaultInputFor } from '../../input/dispatcher.js';
import { SELECTED_CARD_SOURCE_OPTIONS } from '../../overlays/worldOverlayTokens.js';
import { msg, t } from '../../i18n/index.js';
import { isTrackingSelectionGesture } from '../../data/trackingClickGesture.js';
import {
  FLOOD_WARNINGS_OVERLAY_SOURCE_ID,
  floodWarningAnchorDegrees,
  buildFloodWarningCard,
  floodWarningAccent,
} from './cards.js';
import { analystRecordLimit } from '../../data/analystRecordLimit.js';
import { fnv1a } from '../../data/fnv1a.js';
export {
  normalizeFloodWarnings,
  floodAreaPolygons,
  floodWarningSeverityLabel,
} from './records.js';
export { createFloodWarningsSource } from './source.js';
export * from './cards.js';

const SEVERITY_BANDS = Object.freeze([
  { level: 1, label: msg('Severe flood warning') },
  { level: 2, label: msg('Flood warning') },
  { level: 3, label: msg('Flood alert') },
]);

const ringDegrees = (ring) => ring.map(([lon, lat]) => ({ lon, lat }));

/**
 * The draw sets the warnings are drawn in start with this; each layer has
 * its own (`flood-warnings:1:fills`, …), so several can share a renderer.
 * Picks name them as `Hit.set`.
 */
const FLOOD_WARNINGS_SET_PREFIX = 'flood-warnings';
let instances = 0;

/** FNV-1a over an outline: a boundary change alters the refresh signature. */
function geometryHash(polygons) {
  return fnv1a(JSON.stringify(polygons)).toString(36);
}

const PICK_PREFIX = 'flood-warnings:';

/**
 * Own one flood warning display (Environment Agency, England), its refresh
 * lifecycle, and click selection.
 *
 * Each warning's flood area is a ground-clamped fill in one renderer draw
 * set and its boundary a draped line in another (`drawOf(viewer)`), coloured
 * by severity. A warning whose outline could not be read is still counted
 * and listed, and its outline is asked for again on the next poll.
 */
export function createFloodWarningsLayer({
  source,
  overlayHost = null,
  inputFor = defaultInputFor,
  picking = null,
  openContextCard = null,
} = {}) {
  if (typeof source?.getSnapshot !== 'function')
    throw new TypeError('Flood warnings requires a snapshot source');
  let _viewer = null;
  let _request = null;
  let _snapshotSignature = null;
  let _fills = null;
  let _lines = null;
  let _setIds = new Set();
  let _count = 0;
  let _lastUpdate = null;
  let _lastError = null;
  let _stale = false;
  let _enabled = false;
  let _clickSubscription = null;
  let _selectedId = null;
  /** @type {Map<string, object>} */
  const _rowById = new Map();

  const canSelect = () => overlayHost && inputFor && picking;

  function publishSelectedCard() {
    if (!canSelect()) return;
    const row = _selectedId ? _rowById.get(_selectedId) : null;
    if (!row || !row.anchor) {
      _selectedId = row ? _selectedId : null;
      overlayHost.setEntries(
        FLOOD_WARNINGS_OVERLAY_SOURCE_ID,
        [],
        SELECTED_CARD_SOURCE_OPTIONS,
      );
      return;
    }
    const card = {
      ...buildFloodWarningCard(row),
      position: fromDegrees(row.anchor.lon, row.anchor.lat),
    };
    overlayHost.setEntries(
      FLOOD_WARNINGS_OVERLAY_SOURCE_ID,
      [card],
      SELECTED_CARD_SOURCE_OPTIONS,
    );
  }

  /** The warning a click's draw hit belongs to, for one drawn now; else null. */
  function pickedWarningId(hit) {
    if (!hit || hit.surface || !_setIds.has(hit.set)) return null;
    if (typeof hit.id !== 'string' || !hit.id.startsWith(PICK_PREFIX))
      return null;
    const warningId = hit.id.slice(PICK_PREFIX.length).split(':')[0];
    return _rowById.has(warningId) ? warningId : null;
  }

  function installClickHandler() {
    if (!canSelect() || _clickSubscription || !_viewer) return;
    // Not registered in the pick-ownership registry, like fire perimeters
    // and restricted airspace: these large ground polygons must not make
    // other layers' cards inert anywhere over a flood area.
    _clickSubscription = inputFor(_viewer).onClick((event) => {
      if (picking.clickCard(event)) return;
      const picked = event.topHit;
      const warningId = picked ? pickedWarningId(event.drawHit) : null;
      if (warningId) {
        if (!isTrackingSelectionGesture(event.gesture)) return;
        _selectedId = warningId;
        publishSelectedCard();
        openContextCard?.({ layerId: layer.id, id: warningId });
        return;
      }
      if (picked) {
        const pickId = picking.resolvePickId(picked);
        if (pickId && picking.isOwnedByOtherLayer(layer.id, pickId)) return;
      }
      if (_selectedId) {
        _selectedId = null;
        publishSelectedCard();
      }
    });
  }

  function removeClickHandler() {
    _clickSubscription?.();
    _clickSubscription = null;
  }

  function clearSelection() {
    _selectedId = null;
    if (overlayHost) {
      overlayHost.clearSource(FLOOD_WARNINGS_OVERLAY_SOURCE_ID);
      overlayHost.setVisible(FLOOD_WARNINGS_OVERLAY_SOURCE_ID, false);
    }
  }

  const layer = {
    id: 'flood-warnings',
    name: 'Flood Warnings (England)',
    icon: '🌊',
    source: 'Environment Agency',
    updateInterval: 300000,

    init(viewer) {
      if (_viewer)
        throw new Error('Flood warnings layer is already initialized');
      const draw = drawOf(viewer);
      const prefix = `${FLOOD_WARNINGS_SET_PREFIX}:${++instances}`;
      _fills = draw.shapes({
        id: `${prefix}:fills`,
        clampTo: 'both',
        show: false,
      });
      _lines = draw.lines({
        id: `${prefix}:lines`,
        clampTo: 'both',
        show: false,
      });
      _setIds = new Set([_fills.id, _lines.id]);
      _viewer = viewer;
      console.log('[Data:FloodWarnings] Initialized');
    },

    enable() {
      _enabled = true;
      if (_fills) _fills.show = _lines.show = true;
      overlayHost?.setVisible(FLOOD_WARNINGS_OVERLAY_SOURCE_ID, true);
      installClickHandler();
    },

    disable() {
      _request?.abort();
      _request = null;
      _enabled = false;
      if (_fills) _fills.show = _lines.show = false;
      removeClickHandler();
      clearSelection();
    },

    async update() {
      if (!_enabled || !_fills) return false;
      _request?.abort();
      const request = new AbortController();
      _request = request;
      try {
        const snapshot = await source.getSnapshot({ signal: request.signal });
        if (request.signal.aborted || _request !== request || !_enabled)
          return false;
        const { rows } = snapshot;
        _stale = snapshot.stale === true;
        const updatedAt =
          _stale && Number.isFinite(snapshot.fetchedAt)
            ? snapshot.fetchedAt
            : Date.now();

        // Severity, message and the change times are part of the signature,
        // so an alert raised to a warning repaints; the outline too.
        const signature = JSON.stringify(
          rows
            .map(({ polygons, ...facts }) => ({
              ...facts,
              geometry: geometryHash(polygons),
            }))
            .sort((a, b) => a.stableId.localeCompare(b.stableId)),
        );
        if (signature === _snapshotSignature) {
          if (_selectedId) publishSelectedCard();
          _lastUpdate = updatedAt;
          _lastError = null;
          return true;
        }
        const nextFills = [];
        const nextLines = [];
        _rowById.clear();
        // Least severe first, so the most severe paint on top.
        const ordered = [...rows].sort(
          (a, b) => b.severityLevel - a.severityLevel,
        );
        for (const row of ordered) {
          const color = cssColor(floodWarningAccent(row.severityLevel));
          const contextPaths = [];
          for (const [index, rings] of row.polygons.entries()) {
            const id = `${PICK_PREFIX}${row.stableId}:${index}`;
            const degrees = rings.map(ringDegrees);
            contextPaths.push(contextLine(degrees[0]));
            nextFills.push({
              id,
              geometry: { kind: 'polygon', rings: degrees },
              fill: withAlpha(color, row.severityLevel === 3 ? 0.22 : 0.32),
              height: 'clampGround',
            });
            nextLines.push({
              id,
              positions: rings[0].map(([lon, lat]) => fromDegrees(lon, lat)),
              widthPx: row.severityLevel === 1 ? 3 : 2,
              mode: 'draped',
              style: { kind: 'solid', color: withAlpha(color, 0.95) },
            });
          }
          const { polygons, ...facts } = row;
          _rowById.set(row.stableId, {
            ...facts,
            anchor: floodWarningAnchorDegrees(polygons),
            contextPaths,
            contextArea: polygons,
          });
        }
        if (_selectedId && !_rowById.has(_selectedId)) _selectedId = null;

        _fills.set(nextFills);
        _lines.set(nextLines);
        _snapshotSignature = signature;
        publishSelectedCard();
        _count = rows.length;
        _lastUpdate = updatedAt;
        _lastError = null;
        console.log(
          `[Data:FloodWarnings] Updated: ${_count} warnings, ${nextFills.length} polygons`,
        );
        return true;
      } catch (e) {
        if (request.signal.aborted || _request !== request || !_enabled)
          return false;
        console.warn('[Data:FloodWarnings] Fetch error:', e);
        _lastError = e?.message || msg('Flood warning source unavailable');
        _stale = false;
        return false;
      } finally {
        if (_request === request) _request = null;
      }
    },

    destroy() {
      _request?.abort();
      _request = null;
      removeClickHandler();
      clearSelection();
      _rowById.clear();
      _snapshotSignature = null;
      _viewer = null;
      _enabled = false;
      _fills?.dispose();
      _lines?.dispose();
      _fills = _lines = null;
      _setIds = new Set();
      _count = 0;
      _lastUpdate = null;
      _lastError = null;
      _stale = false;
    },

    /** Select a warning picked elsewhere (a Context row), as a click does. */
    selectById(id) {
      const key = String(id ?? '');
      if (!_rowById.has(key)) return false;
      _selectedId = key;
      publishSelectedCard();
      return true;
    },
    isSelected(id) {
      return _selectedId !== null && _selectedId === String(id ?? '');
    },
    clearSelection() {
      if (!_selectedId) return;
      _selectedId = null;
      publishSelectedCard();
    },

    /** Its analyst records are every item it holds, for the nearest beyond the view. */
    listsSeen: true,

    getAnalystRecords(maxCount = 2000) {
      if (!_fills || !_fills.show) return [];
      const limit = analystRecordLimit(maxCount, { fallback: 2000, min: 1 });
      const result = [];
      for (const row of _rowById.values()) {
        if (result.length >= limit) break;
        // Without an outline there is no place to put it on the map.
        if (!row.anchor) continue;
        const { anchor, stableId, contextPaths, contextArea, ...facts } = row;
        const record = {
          id: stableId,
          // The Context card's title: the area's own description.
          name: facts.description || stableId,
          ...facts,
          lat: anchor.lat,
          lon: anchor.lon,
        };
        Object.defineProperty(record, CONTEXT_LINES, { value: contextPaths });
        Object.defineProperty(record, CONTEXT_AREA, { value: contextArea });
        result.push(record);
      }
      return result;
    },

    getRowControls() {
      const rows = [..._rowById.values()];
      return {
        chips: [],
        legend: SEVERITY_BANDS.map((band, index) => ({
          label: t(band.label),
          color: floodWarningAccent(band.level),
          count: rows.filter((row) => row.severityLevel === band.level).length,
          ...(index === 0
            ? {
                blurb: t(
                  'Environment Agency flood warnings and alerts in force in England, updated every 15 minutes. Not Wales, Scotland or Northern Ireland. For official advice, use the GOV.UK flood service.',
                ),
              }
            : {}),
        })),
      };
    },

    getStats() {
      return {
        count: _count,
        lastUpdate: _lastUpdate,
        error: _lastError,
        stale: _stale,
      };
    },
  };
  return layer;
}
