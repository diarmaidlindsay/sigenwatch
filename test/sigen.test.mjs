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
