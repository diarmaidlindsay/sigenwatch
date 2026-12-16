/**
 * Tests for the phone-side Sigen client.
 *
 *   node --test sigenwatch/test/sigen.test.mjs
 *
 * The cloud test needs a cached token from tools/capture.mjs and skips
 * itself when there isn't one, so the suite stays green offline.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const aes = require('../src/pkjs/aes.js');
const sigen = require('../src/pkjs/sigen.js');
const stats = require('../src/pkjs/stats.js');

// A fetch-based transport, the Node twin of index.js's XMLHttpRequest one.
// Callback-shaped on purpose: if fetch rejects, the callback must still fire, or a test
// promising on it would hang forever.
function request({ method, url, headers, body }, cb) {
  fetch(url, { method, headers, body, signal: AbortSignal.timeout(20000) })
    .then(async (res) => {
      cb(null, { status: res.status, text: await res.text() });
    })
    .catch((err) => cb(err));
}

function promisify(fn, ...args) {
  return new Promise((resolve, reject) => fn(...args, (err, value) => (err ? reject(err) : resolve(value))));
}

// --- fixtures ---------------------------------------------------------------

const ENERGY_FLOW = {
  pvPower: 0,
  loadPower: 6.4,
  buySellPower: 0,
  batteryPower: -6.4,
  batterySoc: 8.2,
  acPower: 0,
  acRunStatus: 5,
  pvDayNrg: 2.78,
  evPower: 0,
  onGrid: true,
  onOffGridStatus: 0,
  stationStatus: 1
};

const HOME = {
  stationId: 2026061900268,
  stationShowName: 'My Home',
  status: 1,
  statusDesc: 'Normal',
  onGrid: true,
  hasAcCharger: true,
  pvCapacity: 23.04,
  batteryCapacity: 18.08,
  sigenNum: 2
};

// --- tests ------------------------------------------------------------------

test('password encryption matches the reference AES-128-CBC implementation', () => {
  // Reference values produced by node:crypto with key = iv = "sigensigensigenp".
  assert.equal(aes.encryptPassword('hunter2'), 'XMyyQmcAaoySfwGOwwCWIg==');
  assert.equal(aes.encryptPassword('a'), 'oxdDLYV1rm7McCL8hv1cYA==');
  assert.equal(aes.encryptPassword(''), 'JjDTYVWIc/9ig0AL9GprTQ==');
  // Multi-block and non-ASCII.
  assert.equal(aes.encryptPassword('0123456789abcdef'), 'paQt1PwhakURXgKUcqkosG0swN6DK3H6WwocCV0XhYs=');
  assert.equal(aes.encryptPassword('pässwörd'), '5NzOvkai5JOQ3fhiyzE4Hw==');
});

test('normalise maps the captured payload onto the message contract', () => {
  const msg = sigen.normalise(ENERGY_FLOW, HOME);

  assert.equal(msg.SOLAR_W, 0);
  assert.equal(msg.HOME_W, 6400);
  assert.equal(msg.GRID_W, 0);
  assert.equal(msg.BATT_W, -6400, 'negative battery power means discharging');
  assert.equal(msg.BATT_SOC, 82);
  assert.equal(msg.AC_W, 0);
  assert.equal(msg.AC_STATE, 1, 'charger present but not drawing');
  assert.equal(msg.STATION_STATUS, 0);
  assert.equal(msg.ON_GRID, 1);
  assert.ok(Math.abs(msg.UPDATED_AT - Math.floor(Date.now() / 1000)) < 5);
});

test('normalise hides the AC row when the station has no charger', () => {
  const msg = sigen.normalise(ENERGY_FLOW, { ...HOME, hasAcCharger: false });
  assert.equal(msg.AC_STATE, 0);
});

test('normalise flags a charger that is drawing', () => {
  const msg = sigen.normalise({ ...ENERGY_FLOW, acPower: 7.2 }, HOME);
  assert.equal(msg.AC_STATE, 2);
  assert.equal(msg.AC_W, 7200);
});

test('normalise survives nulls and strings', () => {
  const msg = sigen.normalise({ pvPower: null, loadPower: '1.5', heatPumpPower: null }, null);
  assert.equal(msg.SOLAR_W, 0);
  assert.equal(msg.HOME_W, 1500);
  assert.equal(msg.BATT_SOC, 0);
  assert.equal(msg.AC_STATE, 0);
});

test('buySellPower is export-positive: a negative value is an import', () => {
  // Overnight, battery charging from the grid: 0.6 kW of house load plus 3.2 kW into
  // the battery is bought from the grid, and the cloud reports it as -3.8.
  const flow = { ...ENERGY_FLOW, pvPower: 0, loadPower: 0.6, batteryPower: 3.2, buySellPower: -3.8 };
  const msg = sigen.normalise(flow, HOME);

  assert.equal(msg.BATT_W, 3200, 'positive battery power is charging');
  assert.equal(msg.GRID_W, 3800, 'importing is positive in our contract, so it reads IMPORTING');
});

test('energy flow balances as pv + grid + discharge = load', () => {
  const msg = sigen.normalise(ENERGY_FLOW, HOME);
  const discharge = msg.BATT_W < 0 ? -msg.BATT_W : 0;
  const charge = msg.BATT_W > 0 ? msg.BATT_W : 0;
  assert.equal(msg.SOLAR_W + msg.GRID_W + discharge - charge, msg.HOME_W);
});


// --- energy statistics ------------------------------------------------------

const SANKEY = {
  sankeyData: {
    nodes: [
      { id: 'FROM_SOLAR', value: 3.01 },
      { id: 'FROM_BATTERY', value: 11.39 },
      { id: 'FROM_GRID', value: 31.67 },
      { id: 'TO_LOAD', value: 19.2 },
      { id: 'TO_BATTERY', value: 16.15 },
      { id: 'TO_EVAC', value: 10.62 },
      { id: 'TO_EVDC', value: 0.02 },
      { id: 'TO_GRID', value: 0.08 },
      { id: 'FROM_GENERATOR', value: 9.9 },
      { id: 'TO_HPCS', value: 9.9 }
    ],
    links: [
      { sourceId: 'FROM_SOLAR', targetId: 'TO_LOAD', value: 0.2 },
      { sourceId: 'FROM_SOLAR', targetId: 'TO_BATTERY', value: 2.7 },
      { sourceId: 'FROM_SOLAR', targetId: 'TO_EVAC', value: 0.06 },
      { sourceId: 'FROM_SOLAR', targetId: 'TO_GRID', value: 0.05 },
      { sourceId: 'FROM_BATTERY', targetId: 'TO_LOAD', value: 10.9 },
      { sourceId: 'FROM_BATTERY', targetId: 'TO_EVAC', value: 0.44 },
      { sourceId: 'FROM_BATTERY', targetId: 'TO_EVDC', value: 0.02 },
      { sourceId: 'FROM_BATTERY', targetId: 'TO_GRID', value: 0.03 },
      { sourceId: 'FROM_GRID', targetId: 'TO_LOAD', value: 8.1 },
      { sourceId: 'FROM_GRID', targetId: 'TO_BATTERY', value: 13.45 },
      { sourceId: 'FROM_GRID', targetId: 'TO_EVAC', value: 10.12 }
    ]
  }
};

test('normaliseStats reads Sankey nodes and links into hundredths of a kWh', () => {
  const s = sigen.normaliseStats(SANKEY);
  assert.equal(s.hasData, true);
  assert.equal(s.SOLAR, 301);
  assert.equal(s.BATT_OUT, 1139);
  assert.equal(s.GRID_IN, 3167);
  assert.equal(s.HOME, 1920);
  assert.equal(s.BATT_IN, 1615);
  assert.equal(s.EV, 1064, 'AC and DC charger are one EV figure');
  assert.equal(s.GRID_OUT, 8);

  assert.equal(s.SOLAR_HOME, 20);
  assert.equal(s.SOLAR_BATT, 270);
  assert.equal(s.SOLAR_EV, 6);
  assert.equal(s.SOLAR_GRID, 5);
  assert.equal(s.BATT_HOME, 1090);
  assert.equal(s.BATT_EV, 46);
  assert.equal(s.BATT_GRID, 3);
  assert.equal(s.GRID_HOME, 810);
  assert.equal(s.GRID_BATT, 1345);
  assert.equal(s.GRID_EV, 1012);

  // Every displayed source and destination balances against its links.
  assert.equal(s.SOLAR_HOME + s.SOLAR_BATT + s.SOLAR_EV + s.SOLAR_GRID, s.SOLAR);
  assert.equal(s.BATT_HOME + s.BATT_EV + s.BATT_GRID, s.BATT_OUT);
  assert.equal(s.GRID_HOME + s.GRID_BATT + s.GRID_EV, s.GRID_IN);
  assert.equal(s.SOLAR_HOME + s.BATT_HOME + s.GRID_HOME, s.HOME);
  assert.equal(s.SOLAR_BATT + s.GRID_BATT, s.BATT_IN);
  assert.equal(s.SOLAR_EV + s.BATT_EV + s.GRID_EV, s.EV);
  assert.equal(s.SOLAR_GRID + s.BATT_GRID, s.GRID_OUT);
});

test('normaliseStats includes third-party PV in solar and its flows', () => {
  const s = sigen.normaliseStats({
    sankeyData: {
      nodes: [
        { id: 'FROM_SOLAR', value: 1 },
        { id: 'FROM_THIRD_PARTY_INV', value: 2 },
        { id: 'TO_LOAD', value: 3 }
      ],
      links: [
        { sourceId: 'FROM_SOLAR', targetId: 'TO_LOAD', value: 1 },
        { sourceId: 'FROM_THIRD_PARTY_INV', targetId: 'TO_LOAD', value: 2 }
      ]
    }
  });
  assert.equal(s.SOLAR, 300);
  assert.equal(s.HOME, 300);
  assert.equal(s.SOLAR_HOME, 300);
});

test('normaliseStats treats a missing or empty graph as no data', () => {
  assert.equal(sigen.normaliseStats(null).hasData, false);
  assert.equal(sigen.normaliseStats({ sankeyData: { nodes: [], links: [] } }).hasData, false);
  assert.equal(sigen.normaliseStats({ sankeyData: { nodes: [{ id: 'TO_LOAD', value: 0 }] } }).hasData, false);
});

test('fetchEnergyStats asks for the right range and uses /today only for today', async () => {
  const seen = [];
  const stub = (opts, cb) => {
    seen.push(opts.url);
    cb(null, { status: 200, text: JSON.stringify({ code: 0, data: { sankeyData: { nodes: [], links: [] } } }) });
  };
  const token = { accessToken: 't', region: 'eu' };

  await promisify(sigen.fetchEnergyStats, stub, token, 42, {
    dateFlag: 3, startDate: '20261201', endDate: '20261231', today: false
  });
  assert.match(seen[0], /\/data-process\/sigen\/station\/statistics\/v1\/energy\?/);
  assert.match(seen[0], /dateFlag=3/);
  assert.match(seen[0], /startDate=20261201/);
  assert.match(seen[0], /endDate=20261231/);
  assert.match(seen[0], /stationId=42/);

  await promisify(sigen.fetchEnergyStats, stub, token, 42, {
    dateFlag: 1, startDate: '20261216', endDate: '20261216', today: true
  });
  assert.match(seen[1], /\/statistics\/v1\/energy\/today\?stationId=42&dateFlag=1$/);
  assert.doesNotMatch(seen[1], /startDate=/);
});

// --- statistics calendar ----------------------------------------------------

const D = (y, m, d) => ({ y, m, d: d || 1 });
const iso = stats.fmtIso;

test('periodOf builds Monday-start weeks and calendar months/years', () => {
  assert.equal(iso(stats.periodOf(D(2026, 12, 15), stats.RANGE_WEEK).start), '2026-12-14');
  assert.equal(iso(stats.periodOf(D(2026, 12, 15), stats.RANGE_WEEK).end), '2026-12-20');
  // Sunday belongs to the week that started the previous Monday.
  assert.equal(iso(stats.periodOf(D(2026, 12, 20), stats.RANGE_WEEK).start), '2026-12-14');

  const feb = stats.periodOf(D(2028, 2, 10), stats.RANGE_MONTH);
  assert.equal(iso(feb.start), '2028-02-01');
  assert.equal(iso(feb.end), '2028-02-29');

  const year = stats.periodOf(D(2026, 6, 1), stats.RANGE_YEAR);
  assert.equal(iso(year.start), '2026-01-01');
  assert.equal(iso(year.end), '2026-12-31');

  const life = stats.periodOf(D(2026, 6, 1), stats.RANGE_LIFETIME);
  assert.equal(life.start, null);
});

test('shifting periods clamps month and leap-day anchors without skipping a period', () => {
  assert.equal(iso(stats.shiftAnchor(D(2026, 1, 31), stats.RANGE_MONTH, 1)), '2026-02-28');
  assert.equal(iso(stats.shiftAnchor(D(2026, 2, 28), stats.RANGE_MONTH, 1)), '2026-03-28');
  assert.equal(iso(stats.shiftAnchor(D(2028, 2, 29), stats.RANGE_YEAR, 1)), '2029-02-28');
  assert.equal(stats.shiftAnchor(D(2026, 12, 15), stats.RANGE_LIFETIME, 1), null);
});

test('navigation knows the newest page and the station opening boundary', () => {
  const today = D(2026, 12, 15);
  assert.equal(stats.isNewest(D(2026, 12, 15), stats.RANGE_DAY, today), true);
  assert.equal(stats.isNewest(D(2026, 12, 14), stats.RANGE_DAY, today), false);
  // Any day in the current week/month/year is still the newest page.
  assert.equal(stats.isNewest(D(2026, 12, 14), stats.RANGE_WEEK, today), true);
  assert.equal(stats.isNewest(D(2026, 12, 1), stats.RANGE_MONTH, today), true);
  assert.equal(stats.isNewest(D(2026, 11, 30), stats.RANGE_MONTH, today), false);
  assert.equal(stats.isNewest(D(2026, 11, 30), stats.RANGE_DAY, today), false);
  assert.equal(stats.isNewest(D(2025, 12, 15), stats.RANGE_YEAR, today), false);

  const open = D(2026, 11, 20);
  // The week containing the opening date is partial and still reachable.
  const prevWeek = stats.olderAnchor(D(2026, 11, 25), stats.RANGE_WEEK, open);
  assert.equal(iso(stats.periodOf(prevWeek, stats.RANGE_WEEK).start), '2026-11-16');
  assert.equal(stats.olderAnchor(D(2026, 11, 18), stats.RANGE_WEEK, open), null);
  assert.equal(iso(stats.olderAnchor(D(2026, 11, 21), stats.RANGE_DAY, open)), '2026-11-20');
  assert.equal(stats.olderAnchor(D(2026, 11, 20), stats.RANGE_DAY, open), null);
  assert.equal(iso(stats.periodOf(stats.olderAnchor(D(2026, 12, 1), stats.RANGE_MONTH, open), stats.RANGE_MONTH).start), '2026-11-01');
  assert.equal(stats.olderAnchor(D(2026, 11, 15), stats.RANGE_MONTH, open), null, 'November is the partial opening month');
});

test('labels are compact ASCII for the date line', () => {
  const today = D(2026, 12, 15);
  assert.equal(stats.labelFor(D(2026, 12, 15), stats.RANGE_DAY, today), 'TODAY 15 DEC');
  assert.equal(stats.labelFor(D(2026, 12, 14), stats.RANGE_DAY, today), 'YESTERDAY 14 DEC');
  assert.equal(stats.labelFor(D(2026, 12, 13), stats.RANGE_DAY, today), 'SUN 13 DEC');
  assert.equal(stats.labelFor(D(2025, 12, 13), stats.RANGE_DAY, today), 'SAT 13 DEC 2025');
  assert.equal(stats.labelFor(D(2026, 12, 15), stats.RANGE_WEEK, today), '14-20 DEC');
  assert.equal(stats.labelFor(D(2026, 12, 31), stats.RANGE_WEEK, today), '28 DEC-3 JAN 2027');
  assert.equal(stats.labelFor(D(2026, 12, 15), stats.RANGE_MONTH, today), 'DECEMBER 2026');
  assert.equal(stats.labelFor(D(2026, 12, 15), stats.RANGE_LIFETIME, today), 'LIFETIME');
});

test('station opening time and cache keys parse from the home payload', () => {
  assert.equal(stats.parseOpenDate({ stationOpenTime: '2026-11-20 09:30:00' }).m, 11);
  assert.equal(stats.parseOpenDate(null), null);
  const p = stats.periodOf(D(2026, 12, 15), stats.RANGE_DAY);
  assert.equal(stats.cacheKey(42, 1, p), '42:1:20261215-20261215');
  assert.equal(stats.cacheKey(42, 5, stats.periodOf(D(2026, 12, 15), 5)), '42:5:all');
});

test('today can be resolved in the station timezone', () => {
  const now = new Date('2026-12-15T23:30:00Z');
  assert.equal(stats.fmtIso(stats.todayParts(now, 'Europe/Dublin')), '2026-12-15');
  assert.equal(stats.fmtIso(stats.todayParts(now, 'Pacific/Auckland')), '2026-12-16');
});

// --- live cloud, only when a cached token exists ----------------------------

async function cachedToken() {
  try {
    // Resolved from this file so the suite runs from any working directory.
    const tokenPath = new URL('../../docs/.sigen-token.json', import.meta.url);
    const raw = JSON.parse(await readFile(tokenPath, 'utf8'));
    if (!raw.accessToken) return null;
    return {
      accessToken: raw.accessToken,
      refreshToken: raw.refreshToken,
      expiresAt: raw.expiresAt,
      region: process.env.SIGEN_REGION || 'eu'
    };
  } catch {
    return null;
  }
}

test('live: station home and energy flow using the cached token', async (t) => {
  const cached = await cachedToken();
  if (!cached || !tokenValid(cached)) {
    t.skip('no valid cached token (run tools/capture.mjs first)');
    return;
  }

  const token = cached;

  // Logging in on the web app invalidates our token, so a 424 here is normal.
  let home;
  try {
    home = await promisify(sigen.fetchStationHome, request, token);
  } catch (err) {
    if (err.kind === 'auth') {
      t.skip('cached token was invalidated; re-run tools/capture.mjs');
      return;
    }
    throw err;
  }
  assert.equal(home.statusDesc, 'Normal');
  assert.equal(home.hasAcCharger, true);

  const flow = await promisify(sigen.fetchEnergyFlow, request, token, home.stationId);
  assert.equal(typeof flow.loadPower, 'number');

  const msg = sigen.normalise(flow, home);
  const extra = sigen.extras(flow, home);
  console.log('live message:', JSON.stringify(msg));
  console.log('live extras :', JSON.stringify(extra));

  assert.ok(msg.HOME_W >= 0);
  assert.ok(msg.BATT_SOC >= 0 && msg.BATT_SOC <= 1000);
});

function tokenValid(token) {
  return token && token.accessToken && token.expiresAt > Math.floor(Date.now() / 1000) + 60;
}
