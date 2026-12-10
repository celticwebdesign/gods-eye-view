/**
 * Normalize the Environment Agency's current flood warnings (England) and the
 * outlines of their flood areas. Individually invalid warnings are skipped;
 * only a payload without an `items` list rejects the whole snapshot. An empty
 * list is a valid answer: no warning is in force.
 */

import { msg } from '../../i18n/marker.js';

/** Severity levels in force. Level 4 ("no longer in force") is dropped. */
const SEVERITY_LABELS = Object.freeze({
  1: msg('Severe flood warning'),
  2: msg('Flood warning'),
  3: msg('Flood alert'),
});

/** An Environment Agency flood area code, as used in its URLs. */
export const FLOOD_AREA_ID_PATTERN = /^[A-Za-z0-9_-]{3,40}$/;

const MAX_MESSAGE_CHARS = 1200;
const MAX_TEXT_CHARS = 240;

function textOrNull(value, max = MAX_TEXT_CHARS) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The warning's message keeps its paragraph breaks, collapsed to one. */
function messageOrNull(value) {
  if (typeof value !== 'string') return null;
  const text = value
    .split(/\n\s*\n|\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  if (!text) return null;
  return text.length > MAX_MESSAGE_CHARS
    ? `${text.slice(0, MAX_MESSAGE_CHARS - 1).trimEnd()}…`
    : text;
}

/** `2026-12-09T15:45:00` as `2026-12-09 15:45`, the Agency's own clock (it
 * publishes no zone suffix), or null. */
function timeOrNull(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?/.test(text)
    ? text.slice(0, 16).replace('T', ' ')
    : null;
}

/** Human label for a severity level, or null when it is not in force. */
export function floodWarningSeverityLabel(level) {
  return SEVERITY_LABELS[level] || null;
}

/**
 * Normalize the `/id/floods` payload into warning rows without outlines.
 * @returns {object[]|null} null when the payload has no `items` list.
 */
export function normalizeFloodWarnings(payload) {
  if (!Array.isArray(payload?.items)) return null;
  const rows = [];
  const ids = new Set();
  for (const item of payload.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const severityLevel = Number(item.severityLevel);
    const severity = floodWarningSeverityLabel(severityLevel);
    if (!severity) continue;
    const areaId =
      typeof item.floodAreaID === 'string' ? item.floodAreaID.trim() : '';
    if (!FLOOD_AREA_ID_PATTERN.test(areaId) || ids.has(areaId)) continue;
    ids.add(areaId);
    const area =
      item.floodArea && typeof item.floodArea === 'object'
        ? item.floodArea
        : {};
    rows.push({
      stableId: areaId,
      severityLevel,
      severity,
      description: textOrNull(item.description),
      riverOrSea: textOrNull(area.riverOrSea),
      county: textOrNull(area.county),
      eaAreaName: textOrNull(item.eaAreaName),
      isTidal: item.isTidal === true,
      message: messageOrNull(item.message),
      timeRaised: timeOrNull(item.timeRaised),
      timeSeverityChanged: timeOrNull(item.timeSeverityChanged),
      timeMessageChanged: timeOrNull(item.timeMessageChanged),
    });
  }
  // Most severe first, then the most recently changed.
  rows.sort(
    (a, b) =>
      a.severityLevel - b.severityLevel ||
      String(b.timeSeverityChanged ?? '').localeCompare(
        String(a.timeSeverityChanged ?? ''),
      ) ||
      a.stableId.localeCompare(b.stableId),
  );
  return rows;
}

function validRing(ring) {
  if (!Array.isArray(ring) || ring.length < 4) return false;
  for (const position of ring) {
    if (!Array.isArray(position) || position.length < 2) return false;
    const [lon, lat] = position;
    if (!Number.isFinite(lon) || Math.abs(lon) > 180) return false;
    if (!Number.isFinite(lat) || Math.abs(lat) > 90) return false;
  }
  return true;
}

/**
 * The polygons (each an array of rings) of a flood area outline: a GeoJSON
 * FeatureCollection, Feature, Polygon or MultiPolygon. Invalid rings and
 * parts are dropped; returns [] when nothing drawable is left.
 */
export function floodAreaPolygons(geojson) {
  const geometries = [];
  const collect = (value) => {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'FeatureCollection' && Array.isArray(value.features))
      value.features.forEach(collect);
    else if (value.type === 'Feature') collect(value.geometry);
    else if (value.type === 'GeometryCollection')
      (value.geometries || []).forEach(collect);
    else if (value.type === 'Polygon') geometries.push([value.coordinates]);
    else if (value.type === 'MultiPolygon') geometries.push(value.coordinates);
  };
  collect(geojson);
  const polygons = [];
  for (const parts of geometries) {
    if (!Array.isArray(parts)) continue;
    for (const rings of parts) {
      if (!Array.isArray(rings) || !validRing(rings[0])) continue;
      polygons.push([rings[0], ...rings.slice(1).filter(validRing)]);
    }
  }
  return polygons;
}

/** Validate snapshot rows as the browser receives them from the proxy. */
export function validFloodWarningRow(row) {
  return (
    !!row &&
    typeof row.stableId === 'string' &&
    FLOOD_AREA_ID_PATTERN.test(row.stableId) &&
    floodWarningSeverityLabel(row.severityLevel) !== null &&
    Array.isArray(row.polygons) &&
    row.polygons.every(
      (rings) => Array.isArray(rings) && rings.length && rings.every(validRing),
    )
  );
}
