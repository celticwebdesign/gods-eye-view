import test from 'node:test';
import assert from 'node:assert/strict';
import {
  floodAreaPolygons,
  floodWarningSeverityLabel,
  normalizeFloodWarnings,
  validFloodWarningRow,
} from './records.js';

const warning = (id, level, extra = {}) => ({
  floodAreaID: id,
  severityLevel: level,
  description: `Area ${id}`,
  eaAreaName: 'Devon, Cornwall and the Isles of Scilly',
  isTidal: false,
  message: 'Line one.\n\nLine   two.',
  timeRaised: '2026-12-09T15:45:08',
  timeSeverityChanged: '2026-12-09T15:45:00',
  timeMessageChanged: '2026-12-09T15:45:00',
  floodArea: { county: 'Cornwall', riverOrSea: 'River Cober' },
  ...extra,
});

const square = [
  [-5.3, 50.1],
  [-5.2, 50.1],
  [-5.2, 50.2],
  [-5.3, 50.1],
];

test('severity levels 1–3 are in force; 4 and unknown levels are not', () => {
  assert.equal(floodWarningSeverityLabel(1), 'Severe flood warning');
  assert.equal(floodWarningSeverityLabel(2), 'Flood warning');
  assert.equal(floodWarningSeverityLabel(3), 'Flood alert');
  assert.equal(floodWarningSeverityLabel(4), null);
  assert.equal(floodWarningSeverityLabel(0), null);
});

test('normalizes warnings, drops lifted ones and sorts most severe first', () => {
  const rows = normalizeFloodWarnings({
    items: [
      warning('114WACT1T1AA00', 3),
      warning('114FWF1D1BA00', 4),
      warning('114FWT1T1DA00', 1),
      warning('114FWF1D2AA00', 2),
    ],
  });
  assert.deepEqual(
    rows.map((row) => [row.stableId, row.severityLevel]),
    [
      ['114FWT1T1DA00', 1],
      ['114FWF1D2AA00', 2],
      ['114WACT1T1AA00', 3],
    ],
  );
  const [first] = rows;
  assert.equal(first.severity, 'Severe flood warning');
  assert.equal(first.county, 'Cornwall');
  assert.equal(first.riverOrSea, 'River Cober');
  assert.equal(first.message, 'Line one.\nLine two.');
  assert.equal(first.timeSeverityChanged, '2026-12-09 15:45');
});

test('an empty list is a valid snapshot; a payload without items is not', () => {
  assert.deepEqual(normalizeFloodWarnings({ items: [] }), []);
  assert.equal(normalizeFloodWarnings({}), null);
  assert.equal(normalizeFloodWarnings(null), null);
});

test('skips invalid or duplicate area codes and caps untrusted text', () => {
  const rows = normalizeFloodWarnings({
    items: [
      warning('../../etc', 2),
      warning('ok_ID-1', 2, { message: 'x'.repeat(5000) }),
      warning('ok_ID-1', 1),
      null,
      'nonsense',
    ],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stableId, 'ok_ID-1');
  assert.ok(rows[0].message.length <= 1200);
  assert.ok(rows[0].message.endsWith('…'));
});

test('reads Polygon, MultiPolygon and FeatureCollection outlines, dropping bad rings', () => {
  assert.deepEqual(
    floodAreaPolygons({ type: 'Polygon', coordinates: [square] }),
    [[square]],
  );
  const polygons = floodAreaPolygons({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: {
          type: 'MultiPolygon',
          coordinates: [
            [square],
            [[[0, 0]]],
            [[square[0], [200, 0], square[2], square[0]]],
          ],
        },
      },
    ],
  });
  assert.deepEqual(polygons, [[square]]);
  assert.deepEqual(
    floodAreaPolygons({ type: 'Point', coordinates: [0, 0] }),
    [],
  );
  assert.deepEqual(floodAreaPolygons(null), []);
});

test('browser-side row validation accepts outline-less rows and rejects bad ones', () => {
  const [row] = normalizeFloodWarnings({ items: [warning('A1B2C3', 2)] });
  assert.equal(validFloodWarningRow({ ...row, polygons: [[square]] }), true);
  assert.equal(validFloodWarningRow({ ...row, polygons: [] }), true);
  assert.equal(validFloodWarningRow({ ...row, polygons: [[[[0, 0]]]] }), false);
  assert.equal(
    validFloodWarningRow({ ...row, severityLevel: 4, polygons: [] }),
    false,
  );
  assert.equal(
    validFloodWarningRow({ ...row, stableId: 'a b', polygons: [] }),
    false,
  );
});
