/** Card model for one selected flood warning. Pure — no Cesium types. */

import { t } from '../../i18n/index.js';

export const FLOOD_WARNINGS_OVERLAY_SOURCE_ID = 'flood-warnings';

/** The Environment Agency's public service for official flood advice. */
export const FLOOD_ADVICE_SITE = 'check-for-flooding.service.gov.uk';

/** Fill/line CSS colour by severity level (GOV.UK red, orange, yellow). */
export function floodWarningAccent(severityLevel) {
  if (severityLevel === 1) return '#d4351c';
  if (severityLevel === 2) return '#f47738';
  return '#ffdd00';
}

/** Shoelace area (degree², sign dropped) — relative sizes only. */
function ringArea(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum / 2);
}

/**
 * Anchor point for the card: the vertex centroid of the largest polygon's
 * outer ring, in degrees. Null when the warning has no outline.
 * @param {Array<Array<Array<[number, number]>>>} polygons
 * @returns {{lon: number, lat: number}|null}
 */
export function floodWarningAnchorDegrees(polygons) {
  let best = null;
  let bestArea = -1;
  for (const rings of polygons || []) {
    const outer = rings?.[0];
    if (!Array.isArray(outer) || outer.length < 4) continue;
    const area = ringArea(outer);
    if (area > bestArea) {
      bestArea = area;
      best = outer;
    }
  }
  if (!best) return null;
  let lon = 0;
  let lat = 0;
  const count = best.length - 1;
  for (let i = 0; i < count; i++) {
    lon += best[i][0];
    lat += best[i][1];
  }
  return { lon: lon / count, lat: lat / count };
}

/** `2026-12-09T15:45` as `2026-12-09 15:45`, the Agency's own clock. */
const shownTime = (time) => (time ? time.replace('T', ' ') : null);

/**
 * Build the overlay-host entry for one selected warning. The caller supplies
 * `position` (Cartesian) separately — this model stays JSON-safe for tests.
 * @param {Object} row - Normalized warning row (see records.js).
 * @returns {Object} World-overlay entry without `position`.
 */
export function buildFloodWarningCard(row) {
  const details = [];
  const place = [row.riverOrSea, row.county].filter(Boolean).join(' · ');
  if (place) details.push(place);
  const raised = shownTime(row.timeSeverityChanged || row.timeRaised);
  if (raised) details.push(t('Raised {time}', { time: raised }));
  if (row.outlineUnavailable) details.push(t('Outline unavailable'));
  details.push(t('Official advice: {site}', { site: FLOOD_ADVICE_SITE }));

  const severity = t(row.severity);
  return {
    id: `flood-warnings-card:${row.stableId}`,
    selected: true,
    interactive: false,
    title: `${severity.toUpperCase()} · ${row.description || row.stableId}`,
    details,
    accent: floodWarningAccent(row.severityLevel),
    priority: Number.MAX_SAFE_INTEGER,
    gapPx: 15,
    verticalOnly: true,
    placement: 'above',
  };
}
