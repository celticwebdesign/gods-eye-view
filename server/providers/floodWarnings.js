import {
  FLOOD_AREA_ID_PATTERN,
  floodAreaPolygons,
  normalizeFloodWarnings,
} from '../../src/layers/floodWarnings/records.js';
import { simplifyRing } from '../../src/sources/featureGeometry.js';
import { readResponseJsonCapped, coalesceProxyRequest } from './common/http.js';
import { makeRateLimiter, clientKey } from './common/rate-limit.js';
import { admitSameSiteKeyless } from './common/same-site.js';

// Environment Agency real-time flood-monitoring API (England; keyless, Open
// Government Licence). `/id/floods` lists the warnings and alerts in force;
// each names a flood area whose outline is a separate GeoJSON document.
const API_BASE = 'https://environment.data.gov.uk/flood-monitoring';
const WARNINGS_URL = `${API_BASE}/id/floods`;
/** Built from a validated area code, never from the payload's own `polygon`
 * link (which is http:// and would be refused as a redirect). */
const outlineUrl = (areaId) =>
  `${API_BASE}/id/floodAreas/${encodeURIComponent(areaId)}/polygon`;

const MIB = 1024 * 1024;
/** The Agency updates warnings every 15 minutes. */
const SNAPSHOT_TTL_MS = 5 * 60_000;
/** Longest a failed refresh keeps serving the last snapshot, marked stale:
 * short, so a lifted warning is not shown as current for long. */
const STALE_MAX_MS = 2 * 60 * 60_000;
/** Flood area outlines change rarely; failures are never cached. */
const OUTLINE_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_OUTLINES_CACHED = 2000;
const MAX_WARNINGS = 800;
const OUTLINE_CONCURRENCY = 6;
/** Per area, after simplification: enough for a river corridor. */
const MAX_OUTLINE_VERTICES = 1500;
const SIMPLIFY_START_M = 15;
/** A refresh stops asking for new outlines after this long: during a large
 * event a slow outline service must not hold every waiting request. Outlines
 * not fetched in time are listed without one and asked for next poll. */
const OUTLINE_PHASE_BUDGET_MS = 45_000;

/** Round to 5 decimals (~1 m): smaller payload, no visible change. */
const round = (value) => Math.round(value * 1e5) / 1e5;

/**
 * Simplify an outline until it fits the vertex budget. Rings that collapse
 * are dropped; the largest exterior always survives.
 */
export function simplifyFloodOutline(
  polygons,
  maxVertices = MAX_OUTLINE_VERTICES,
) {
  let tolerance = SIMPLIFY_START_M;
  let result = polygons;
  for (let attempt = 0; attempt < 10; attempt++) {
    result = polygons
      .map((rings) =>
        rings
          .map((ring) => simplifyRing(ring, tolerance))
          .filter((ring) => ring.length >= 4)
          .map((ring) => ring.map(([lon, lat]) => [round(lon), round(lat)])),
      )
      .filter((rings) => rings.length);
    const total = result.reduce(
      (sum, rings) => sum + rings.reduce((s, ring) => s + ring.length, 0),
      0,
    );
    if (total <= maxVertices) break;
    tolerance *= 2;
  }
  return result;
}

/** Fixed-origin, bounded Environment Agency flood warning route. */
export function floodWarningsProxy({
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
} = {}) {
  let snapshot = null;
  const inFlight = new Map();
  /** @type {Map<string, {polygons: Array, savedAt: number}>} */
  const outlines = new Map();
  const allow = makeRateLimiter({ windowMs: 60_000, max: 60, globalMax: 1200 });

  async function upstream(url, cap, timeout) {
    const signal = AbortSignal.timeout(timeout);
    const response = await fetchImpl(url, { signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('upstream_unavailable');
    }
    return readResponseJsonCapped(response, cap, signal);
  }

  /** An area's simplified outline, cached; null when it cannot be read or
   * the refresh's outline budget has run out (`deadline`). */
  async function outlineFor(areaId, deadline = Infinity) {
    const cached = outlines.get(areaId);
    if (cached && now() - cached.savedAt < OUTLINE_TTL_MS) {
      outlines.delete(areaId);
      outlines.set(areaId, cached);
      return cached.polygons;
    }
    if (now() >= deadline) return null;
    try {
      const geojson = await upstream(outlineUrl(areaId), 16 * MIB, 20_000);
      const polygons = simplifyFloodOutline(floodAreaPolygons(geojson));
      if (!polygons.length) return null;
      outlines.delete(areaId);
      outlines.set(areaId, { polygons, savedAt: now() });
      while (outlines.size > MAX_OUTLINES_CACHED)
        outlines.delete(outlines.keys().next().value);
      return polygons;
    } catch {
      return null;
    }
  }

  async function fetchSnapshot() {
    const payload = await upstream(WARNINGS_URL, 8 * MIB, 30_000);
    const warnings = normalizeFloodWarnings(payload);
    if (!warnings) throw new Error('invalid_snapshot');
    const kept = warnings.slice(0, MAX_WARNINGS);
    const rows = new Array(kept.length);
    const deadline = now() + OUTLINE_PHASE_BUDGET_MS;
    let next = 0;
    async function worker() {
      while (next < kept.length) {
        const index = next++;
        const warning = kept[index];
        if (!FLOOD_AREA_ID_PATTERN.test(warning.stableId)) continue;
        const polygons = await outlineFor(warning.stableId, deadline);
        // A warning whose outline failed stays listed; it is retried next poll.
        rows[index] = polygons
          ? { ...warning, polygons }
          : { ...warning, polygons: [], outlineUnavailable: true };
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(OUTLINE_CONCURRENCY, kept.length) },
        worker,
      ),
    );
    return {
      fetchedAt: now(),
      rows: rows.filter(Boolean),
      truncated: warnings.length > kept.length,
    };
  }

  async function acquire() {
    const previous = snapshot;
    if (previous && now() - previous.savedAt < SNAPSHOT_TTL_MS)
      return { value: previous.value, stale: false };
    try {
      const { promise } = coalesceProxyRequest(
        inFlight,
        'warnings',
        async () => {
          const value = await fetchSnapshot();
          snapshot = { value, savedAt: now() };
          return value;
        },
      );
      return { value: await promise, stale: false };
    } catch (error) {
      if (previous && now() - previous.savedAt <= STALE_MAX_MS)
        return { value: previous.value, stale: true };
      throw error;
    }
  }

  async function handler(req, res) {
    const json = (status, value, stale = false) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(status === 405 ? { Allow: 'GET' } : {}),
        ...(status === 429 ? { 'Retry-After': '60' } : {}),
        ...(stale ? { 'X-Data-Stale': 'true' } : {}),
      });
      res.end(JSON.stringify(value));
    };
    if (admitSameSiteKeyless(req, res)) return;
    if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' });
    const path = (req.url || '/').split('?')[0];
    if (path !== '/' && path !== '')
      return json(404, { error: 'unknown_route' });
    if (!allow(clientKey(req))) return json(429, { error: 'rate_limited' });
    try {
      const { value, stale } = await acquire();
      json(200, stale ? { ...value, stale: true } : value, stale);
    } catch {
      json(502, { error: 'flood_warnings_unavailable' });
    }
  }

  return {
    name: 'flood-warnings',
    configureServer({ middlewares }) {
      middlewares.use('/api/flood-warnings', handler);
    },
    configurePreviewServer({ middlewares }) {
      middlewares.use('/api/flood-warnings', handler);
    },
  };
}
