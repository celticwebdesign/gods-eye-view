import { msg } from '../../i18n/marker.js';
import { gridCell, interpolateCell, sampleWind } from './model.js';

// Imported by src/tools: the catalog-free marker, not src/i18n/index.js. The
// texts stay English data and the wind layer and layer panel show them
// translated.

/** Status of a scalar overlay the provider could not supply, by overlay. */
export const SCALAR_UNAVAILABLE = Object.freeze({
  temperature: msg('Temperature field unavailable'),
  pressure: msg('Mean sea level pressure field unavailable'),
  cloud: msg('Cloud cover field unavailable'),
  precipitation: msg('Precipitation field unavailable'),
});

/** The forecast fields drawn from a companion message, in chip order. */
export const SCALAR_FIELD_KINDS = Object.freeze(
  Object.keys(SCALAR_UNAVAILABLE),
);

/** Every field choice: none, wind speed, then the companion fields. */
export const WIND_OVERLAYS = Object.freeze([
  'none',
  'speed',
  ...SCALAR_FIELD_KINDS,
]);

/** Fixed physical scales shared by imagery and the field legend. */
export const WIND_FIELDS = Object.freeze({
  speed: Object.freeze({
    label: 'Wind speed', // i18n-ignore: internal field name; the shown label comes from index.js
    units: 'm/s',
    min: 0,
    max: 30,
    stops: ['#133a67', '#2876a3', '#66c9d1', '#c8dfac', '#f1cf79', '#ee9761'],
  }),
  temperature: Object.freeze({
    label: '2 m air temperature', // i18n-ignore: internal field name; the shown label comes from index.js
    units: '°C',
    level: '2 m above ground',
    min: -40,
    max: 50,
    // Fixed 10°C anchors keep model comparisons honest while making everyday
    // temperature gradients distinguishable from the underlying basemap.
    stops: [
      '#31235b',
      '#403b92',
      '#315fc1',
      '#268fce',
      '#31bdd0',
      '#8ad4aa',
      '#f0d255',
      '#ee8a34',
      '#d74638',
      '#9f274d',
    ],
  }),
  pressure: Object.freeze({
    label: 'Mean sea-level pressure', // i18n-ignore: internal field name; the shown label comes from index.js
    units: 'hPa',
    level: 'mean sea level',
    min: 960,
    max: 1050,
    stops: ['#705ca0', '#6985b4', '#a5c3cd', '#d8c99a', '#dbad61'],
  }),
  cloud: Object.freeze({
    label: 'Total cloud cover', // i18n-ignore: internal field name; the shown label comes from index.js
    units: '%',
    level: 'entire atmosphere',
    min: 0,
    max: 100,
    // 100% is the top of the scale, not an open-ended band.
    openEnded: false,
    // Grey-white over a transparent clear sky (alpha rises with cover).
    stops: ['#7d8a99', '#a9b4c0', '#d0d7de', '#eef1f4', '#ffffff'],
  }),
  precipitation: Object.freeze({
    label: 'Precipitation rate', // i18n-ignore: internal field name; the shown label comes from index.js
    units: 'mm/h',
    level: 'surface',
    min: 0,
    max: 16,
    // Square-root scale: drizzle (0.1–0.5 mm/h) must show against a range
    // that still separates heavy showers (4–16 mm/h).
    curve: 'sqrt',
    // Below this rate a cell is dry and stays transparent.
    threshold: 0.05,
    stops: [
      '#9fd8f5',
      '#3f9fe0',
      '#2c62c8',
      '#2fa84f',
      '#f2d43a',
      '#f08a24',
      '#d7263d',
      '#a52a9b',
    ],
  }),
});

/** Position 0..1 of `value` on a field's colour scale. */
export function fieldScalePosition(spec, value) {
  const linear = clamp((value - spec.min) / (spec.max - spec.min), 0, 1);
  return spec.curve === 'sqrt' ? Math.sqrt(linear) : linear;
}

/** The value at position 0..1 on a field's colour scale (legend labels). */
export function fieldScaleValue(spec, position) {
  const linear = spec.curve === 'sqrt' ? position * position : position;
  return spec.min + (spec.max - spec.min) * linear;
}

function palette(stops) {
  const rgb = stops.map((color) =>
    color.match(/\w\w/g).map((value) => parseInt(value, 16)),
  );
  return Array.from({ length: 128 }, (_, i) => {
    const p = (i / 127) * (rgb.length - 1);
    const a = Math.min(rgb.length - 2, Math.floor(p));
    return rgb[a].map((value, channel) =>
      Math.round(value + (rgb[a + 1][channel] - value) * (p - a)),
    );
  });
}
const PALETTES = Object.fromEntries(
  Object.entries(WIND_FIELDS).map(([kind, spec]) => [
    kind,
    palette(spec.stops),
  ]),
);
const WIND_COLORS = PALETTES.speed.map((rgb) => `rgb(${rgb.join(',')})`);
const clamp = (x, low, high) => Math.max(low, Math.min(high, x));

/** No parsing, arrays or CSS interpolation in the particle loop. */
export function windTrailColor(speed) {
  return WIND_COLORS[
    Math.round((clamp(Number.isFinite(speed) ? speed : 0, 0, 30) / 30) * 127)
  ];
}

/** Decay is a function of elapsed time, independent of refresh rate. */
export function trailEraseAlpha(seconds, halfLife = 0.65) {
  return 1 - Math.pow(0.5, Math.max(0, seconds) / halfLife);
}

/** Scalar units are already normalized by the source; do not convert twice. */
export function sampleScalar(
  snapshot,
  lon,
  lat,
  kind = snapshot?.scalar?.kind ?? 'speed',
) {
  const grid = snapshot?.grid ?? snapshot;
  if (!grid || !Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (kind === 'speed') {
    const wind = sampleWind(
      grid === snapshot ? grid : { ...grid, u: snapshot.u, v: snapshot.v },
      lon,
      lat,
    );
    const speed = Math.hypot(wind.u, wind.v);
    return Number.isFinite(speed) ? speed : null;
  }
  const scalar = snapshot.scalar;
  if (
    !WIND_FIELDS[kind] ||
    scalar?.kind !== kind ||
    scalar.units !== WIND_FIELDS[kind].units ||
    !scalar.values
  )
    return null;
  const value = interpolateCell(scalar.values, gridCell(grid, lon, lat));
  return Number.isFinite(value) ? value : null;
}

/** One bounded geographic texture per installed field, never per render frame. */
export function createFieldRaster(snapshot, kind, width = 360, height = 181) {
  const spec = WIND_FIELDS[kind];
  if (
    !spec ||
    !snapshot ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 2 ||
    height < 2 ||
    width > 720 ||
    height > 362
  )
    return null;
  if (
    kind !== 'speed' &&
    (snapshot.scalar?.kind !== kind || snapshot.scalar.units !== spec.units)
  )
    return null;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const flat = snapshot.grid
    ? {
        ...snapshot.grid,
        u: snapshot.u,
        v: snapshot.v,
        scalar: snapshot.scalar,
      }
    : snapshot;
  let finiteCount = 0;
  for (let y = 0; y < height; y++) {
    const lat = 90 - ((y + 0.5) / height) * 180;
    for (let x = 0; x < width; x++) {
      // Pixel centers cover -180..180; the source's 0-degree origin is not an image origin.
      const lon = -180 + ((x + 0.5) / width) * 360;
      const value = sampleScalar(flat, lon, lat, kind);
      if (value === null) continue;
      finiteCount++;
      if (spec.threshold !== undefined && value < spec.threshold) continue;
      const t = fieldScalePosition(spec, value);
      const rgb = PALETTES[kind][Math.round(t * 127)];
      const offset = (y * width + x) * 4;
      rgba[offset] = rgb[0];
      rgba[offset + 1] = rgb[1];
      rgba[offset + 2] = rgb[2];
      const alpha =
        kind === 'speed'
          ? 0.22 + 0.43 * Math.sqrt(t)
          : kind === 'pressure'
            ? 0.24 + 0.3 * Math.min(1, Math.abs(value - 1013) / 40)
            : kind === 'cloud'
              ? 0.85 * t
              : kind === 'precipitation'
                ? 0.5 + 0.45 * t
                : 0.95;
      rgba[offset + 3] = Math.round(255 * alpha);
    }
  }
  return finiteCount ? { width, height, rgba } : null;
}
