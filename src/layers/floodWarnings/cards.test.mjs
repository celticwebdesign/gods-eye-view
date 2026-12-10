import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFloodWarningCard,
  floodWarningAccent,
  floodWarningAnchorDegrees,
} from './cards.js';

const row = {
  stableId: '114FWF1D2AA00',
  severityLevel: 2,
  severity: 'Flood warning',
  description: 'River Cober at Trenear',
  riverOrSea: 'River Cober',
  county: 'Cornwall',
  timeRaised: '2026-12-09T15:40',
  timeSeverityChanged: '2026-12-09T15:45',
};

test('colours by severity: red, orange, yellow', () => {
  assert.equal(floodWarningAccent(1), '#d4351c');
  assert.equal(floodWarningAccent(2), '#f47738');
  assert.equal(floodWarningAccent(3), '#ffdd00');
});

test('the card names the severity, place, change time and official advice', () => {
  const card = buildFloodWarningCard(row);
  assert.equal(card.id, 'flood-warnings-card:114FWF1D2AA00');
  assert.equal(card.title, 'FLOOD WARNING · River Cober at Trenear');
  assert.deepEqual(card.details, [
    'River Cober · Cornwall',
    'Raised 2026-12-09 15:45',
    'Official advice: check-for-flooding.service.gov.uk',
  ]);
  assert.equal(card.accent, '#f47738');
});

test('a warning without an outline says so; without a description it uses its code', () => {
  const card = buildFloodWarningCard({
    ...row,
    description: null,
    riverOrSea: null,
    county: null,
    outlineUnavailable: true,
  });
  assert.equal(card.title, 'FLOOD WARNING · 114FWF1D2AA00');
  assert.ok(card.details.includes('Outline unavailable'));
});

test('anchors on the largest part and is null without an outline', () => {
  const small = [
    [0, 0],
    [0.1, 0],
    [0.1, 0.1],
    [0, 0],
  ];
  const large = [
    [-5, 50],
    [-4, 50],
    [-4, 51],
    [-5, 50],
  ];
  const anchor = floodWarningAnchorDegrees([[small], [large]]);
  assert.ok(Math.abs(anchor.lon - -13 / 3) < 1e-9);
  assert.ok(Math.abs(anchor.lat - 151 / 3) < 1e-9);
  assert.equal(floodWarningAnchorDegrees([]), null);
  assert.equal(floodWarningAnchorDegrees(undefined), null);
});
