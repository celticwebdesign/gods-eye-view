import test from 'node:test';
import assert from 'node:assert/strict';
import { floodWarningsProxy, simplifyFloodOutline } from './floodWarnings.js';

const BASE = 'https://environment.data.gov.uk/flood-monitoring';

const warning = (id, level) => ({
  floodAreaID: id,
  severityLevel: level,
  description: `Area ${id}`,
  floodArea: {
    county: 'Cornwall',
    riverOrSea: 'River Fowey',
    // The payload's own link is http://: it must never be fetched.
    polygon: `http://environment.data.gov.uk/flood-monitoring/id/floodAreas/${id}/polygon`,
  },
  timeSeverityChanged: '2026-12-10T09:00:00',
});

const outline = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-4.7, 50.4],
            [-4.6, 50.4],
            [-4.6, 50.5],
            [-4.7, 50.4],
          ],
        ],
      },
    },
  ],
};

function install(options = {}, hook = 'configureServer') {
  let handler;
  const plugin = floodWarningsProxy(options);
  plugin[hook]({
    middlewares: {
      use(path, callback) {
        assert.equal(path, '/api/flood-warnings');
        handler = callback;
      },
    },
  });
  return async (url = '/', method = 'GET', headers = {}) => {
    const res = {
      headers: {},
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        this.status ??= this.statusCode;
        this.body = JSON.parse(body);
      },
    };
    await handler(
      { url, method, headers, socket: { remoteAddress: 'local' } },
      res,
    );
    return res;
  };
}

/** A fake upstream: `items` for the warning list, outlines by area id. */
function upstream({ items, outlines = {}, calls = [] }) {
  return async (url, options) => {
    calls.push(url);
    assert.ok(url.startsWith(`${BASE}/`), url);
    assert.equal(options.redirect, 'error');
    if (url === `${BASE}/id/floods`) {
      if (items instanceof Error) throw items;
      return Response.json({ items });
    }
    const match = /\/id\/floodAreas\/([^/]+)\/polygon$/.exec(url);
    const body = match && outlines[decodeURIComponent(match[1])];
    if (!body) return new Response('missing', { status: 404 });
    return Response.json(body);
  };
}

for (const hook of ['configureServer', 'configurePreviewServer']) {
  test(`${hook}: warnings in force are joined with their https outlines`, async () => {
    const calls = [];
    const request = install(
      {
        now: () => 1000,
        fetchImpl: upstream({
          items: [
            warning('AAA111', 3),
            warning('BBB222', 1),
            warning('CCC333', 4),
          ],
          outlines: { AAA111: outline, BBB222: outline, CCC333: outline },
          calls,
        }),
      },
      hook,
    );
    const res = await request();
    assert.equal(res.status, 200);
    assert.equal(res.body.fetchedAt, 1000);
    assert.deepEqual(
      res.body.rows.map((row) => [
        row.stableId,
        row.severityLevel,
        row.polygons.length,
      ]),
      [
        ['BBB222', 1, 1],
        ['AAA111', 3, 1],
      ],
    );
    // Level 4 is never fetched, and every fetch is https on the fixed host.
    assert.ok(!calls.some((url) => url.includes('CCC333')));
    assert.ok(calls.every((url) => url.startsWith('https://')));
  });
}

test('zero warnings in force is a fresh, empty snapshot, not a failure', async () => {
  const request = install({ fetchImpl: upstream({ items: [] }) });
  const res = await request();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.rows, []);
  assert.equal(res.body.stale, undefined);
});

test('a warning whose outline fails stays listed and its outline is retried', async () => {
  const outlines = {};
  const calls = [];
  let clock = 0;
  const request = install({
    now: () => clock,
    fetchImpl: upstream({ items: [warning('DDD444', 2)], outlines, calls }),
  });
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.body.rows.length, 1);
  assert.deepEqual(first.body.rows[0].polygons, []);
  assert.equal(first.body.rows[0].outlineUnavailable, true);

  outlines.DDD444 = outline;
  clock += 5 * 60_000;
  const second = await request();
  assert.equal(second.body.rows[0].polygons.length, 1);
  assert.equal(second.body.rows[0].outlineUnavailable, undefined);
  assert.equal(calls.filter((url) => url.includes('DDD444')).length, 2);
});

test('outlines not fetched within the refresh budget are listed without one', async () => {
  let clock = 0;
  const calls = [];
  // Eight warnings: six outlines are asked for at once, two wait for a turn.
  const ids = Array.from({ length: 8 }, (_, i) => `SLOW${i}AA`);
  const fetchImpl = upstream({
    items: ids.map((id) => warning(id, 2)),
    outlines: Object.fromEntries(ids.map((id) => [id, outline])),
    calls,
  });
  const request = install({
    now: () => clock,
    fetchImpl: async (url, options) => {
      // Every outline answer arrives after the whole 45 s budget.
      if (url.includes('/polygon')) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        clock += 45_000;
      }
      return fetchImpl(url, options);
    },
  });
  const res = await request();
  assert.equal(res.status, 200);
  assert.equal(res.body.rows.length, 8);
  const missing = res.body.rows.filter((row) => row.outlineUnavailable);
  assert.equal(missing.length, 2);
  assert.ok(missing.every((row) => row.polygons.length === 0));
  // The two late ones were never asked for.
  assert.equal(calls.filter((url) => url.includes('/polygon')).length, 6);
});

test('outlines are cached between refreshes', async () => {
  const calls = [];
  let clock = 0;
  const request = install({
    now: () => clock,
    fetchImpl: upstream({
      items: [warning('EEE555', 3)],
      outlines: { EEE555: outline },
      calls,
    }),
  });
  await request();
  clock += 5 * 60_000;
  await request();
  assert.equal(calls.filter((url) => url.includes('/floods')).length, 2);
  assert.equal(calls.filter((url) => url.includes('EEE555')).length, 1);
});

test('a failed refresh serves the last snapshot as stale for at most two hours', async () => {
  let clock = 0;
  let items = [warning('FFF666', 1)];
  const request = install({
    now: () => clock,
    fetchImpl: async (url, options) =>
      upstream({ items, outlines: { FFF666: outline } })(url, options),
  });
  assert.equal((await request()).status, 200);

  items = new Error('down');
  clock += 10 * 60_000;
  const stale = await request();
  assert.equal(stale.status, 200);
  assert.equal(stale.body.stale, true);
  assert.equal(stale.headers['X-Data-Stale'], 'true');
  assert.equal(stale.body.rows[0].stableId, 'FFF666');

  clock += 2 * 60 * 60_000;
  const gone = await request();
  assert.equal(gone.status, 502);
  assert.deepEqual(gone.body, { error: 'flood_warnings_unavailable' });
});

test('only GET on the root route is served', async () => {
  const request = install({ fetchImpl: upstream({ items: [] }) });
  assert.equal((await request('/', 'POST')).status, 405);
  assert.equal((await request('/other')).status, 404);
});

test('simplification keeps outlines within the vertex budget', () => {
  const ring = [];
  for (let i = 0; i < 5000; i++) {
    const angle = (i / 5000) * 2 * Math.PI;
    ring.push([-4.7 + 0.05 * Math.cos(angle), 50.4 + 0.05 * Math.sin(angle)]);
  }
  ring.push(ring[0]);
  const [rings] = simplifyFloodOutline([[ring]], 1500);
  assert.ok(rings[0].length <= 1500, `${rings[0].length} vertices`);
  assert.ok(rings[0].length >= 4);
  assert.deepEqual(rings[0][0], rings[0].at(-1));
});
