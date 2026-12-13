/**
 * Sigenwatch phone-side companion.
 *
 *  1. Clay settings page (credentials, region, poll cadence, display options).
 *  2. Sigen Cloud login, cached token, energy flow fetch.
 *  3. Push the numbers to the watch, and answer the watch's refresh requests.
 *
 * ES5 and callbacks only: PebbleKit JS is not a browser on every platform.
 */

var Clay = require('pebble-clay');
var clayConfig = require('./config.json');
var sigen = require('./sigen.js');

var CFG_KEY = 'sigenwatch-cfg';
var TOKEN_KEY = 'sigenwatch-token';
var LAST_KEY = 'sigenwatch-last';
var HOME_KEY = 'sigenwatch-home';

var HOME_MAX_AGE_MS = 6 * 60 * 60 * 1000; // station facts change on the order of days

var DEFAULTS = {
  email: '',
  password: '',
  region: 'eu',
  stationId: '',
  pollSecs: 60,
  showClock: 1,
  showStatus: 1,
  acRow: 0,
  showSocBar: 1,
  showLines: 1,
  staleMin: 15,
  buzzOk: 0,
  buzzErr: 0,
  debug: 0
};

// --- storage ----------------------------------------------------------------

function readJson(key, fallback) {
  try {
    var raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return fallback;
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {}
}

function settings() {
  var stored = readJson(CFG_KEY, {});
  var out = {};
  for (var k in DEFAULTS) {
    if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) {
      out[k] = stored[k] === undefined || stored[k] === null || stored[k] === '' ? DEFAULTS[k] : stored[k];
    }
  }
  return out;
}

function saveSettings(patch) {
  var merged = settings();
  for (var k in patch) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) merged[k] = patch[k];
  }
  writeJson(CFG_KEY, merged);
  return merged;
}

function debug() {
  return !!settings().debug;
}

function log(msg) {
  if (debug()) console.log('sigenwatch: ' + msg);
}

// --- transport: XMLHttpRequest ---------------------------------------------

function request(opts, cb) {
  var xhr = new XMLHttpRequest();
  try {
    xhr.open(opts.method, opts.url, true);
    xhr.timeout = 20000;
    if (opts.headers) {
      for (var k in opts.headers) {
        if (Object.prototype.hasOwnProperty.call(opts.headers, k)) {
          xhr.setRequestHeader(k, opts.headers[k]);
        }
      }
    }
  } catch (e) {
    return cb(e);
  }

  xhr.onload = function () {
    cb(null, { status: xhr.status, text: xhr.responseText });
  };
  xhr.onerror = xhr.ontimeout = function () {
    cb(new Error('network request failed'));
  };

  try {
    xhr.send(opts.body || null);
  } catch (e) {
    cb(e);
  }
}

// --- auth -------------------------------------------------------------------

function tokenValid(token) {
  return token && token.accessToken && token.expiresAt > Math.floor(Date.now() / 1000) + 120;
}

function storeToken(token) {
  token.expiresAt = Math.floor(Date.now() / 1000) + (token.expiresIn || 0);
  writeJson(TOKEN_KEY, token);
  return token;
}

/** cb(err, token) — reuse the cached token or log in again. */
function withToken(cb) {
  var cached = readJson(TOKEN_KEY, null);
  if (tokenValid(cached)) return cb(null, cached);
  loginFresh(cb);
}

function loginFresh(cb) {
  var cfg = settings();
  if (!cfg.email || !cfg.password) {
    var e = new Error('no credentials');
    e.kind = 'config'; // distinct from a rejected login, so the watch can say so
    return cb(e);
  }
  sigen.login(request, { email: cfg.email, password: cfg.password, region: cfg.region }, function (err, token) {
    if (err) return cb(err);
    cb(null, storeToken(token));
  });
}

// --- messaging --------------------------------------------------------------

function displaySettings() {
  var cfg = settings();
  return {
    SHOW_CLOCK: Number(cfg.showClock) ? 1 : 0,
    SHOW_STATUS: Number(cfg.showStatus) ? 1 : 0,
    AC_ROW: Number(cfg.acRow) || 0,
    SHOW_SOC_BAR: Number(cfg.showSocBar) ? 1 : 0,
    SHOW_LINES: Number(cfg.showLines) ? 1 : 0,
    STALE_MIN: Number(cfg.staleMin) || 15,
    BUZZ_OK: Number(cfg.buzzOk) ? 1 : 0,
    BUZZ_ERR: Number(cfg.buzzErr) ? 1 : 0
  };
}

function send(dict, done) {
  Pebble.sendAppMessage(dict, done || function () {}, function (err) {
    log('send failed: ' + JSON.stringify(err));
    if (done) done(err);
  });
}

function sendDisplaySettings() {
  send(displaySettings());
}

function sendError(kind) {
  var code =
    kind === 'auth' ? 1 :
    kind === 'network' ? 2 :
    kind === 'rate' ? 3 :
    kind === 'config' ? 5 : 4;
  var dict = displaySettings();
  dict.ERR = code;

  var last = readJson(LAST_KEY, null);
  if (last) {
    for (var k in last) {
      if (Object.prototype.hasOwnProperty.call(last, k) && dict[k] === undefined) dict[k] = last[k];
    }
    dict.CACHED = 1;
  }
  send(dict);
}

// --- fetch loop -------------------------------------------------------------

var timer = null;
var inFlight = false;

function schedule(secs) {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!secs || secs <= 0) return; // manual: only open + SELECT
  timer = setTimeout(fetchFlow, secs * 1000);
}

function stationIdOf(home, cfg) {
  if (cfg.stationId) return cfg.stationId;
  return home && home.stationId ? String(home.stationId) : null;
}

function fetchFlow() {
  if (inFlight) return;
  inFlight = true;

  var cfg = settings();
  var attempts = 0;

  function finish() {
    inFlight = false;
    schedule(Number(cfg.pollSecs));
  }

  function fail(err) {
    log('giving up: ' + (err && err.message));
    sendError((err && err.kind) || 'network');
    finish();
  }

  // Home is cached for six hours; the flow is fetched every time.
  function load(token, cb) {
    var cachedHome = readJson(HOME_KEY, null);
    var fresh = cachedHome && Date.now() - cachedHome.fetchedAt < HOME_MAX_AGE_MS;

    function withFlow(home, homeErr) {
      var stationId = stationIdOf(home, cfg);
      if (!stationId) return cb(homeErr || { kind: 'payload', message: 'no station id' });
      sigen.fetchEnergyFlow(request, token, stationId, function (flowErr, flow) {
        if (flowErr) return cb(flowErr);
        cb(null, flow, home);
      });
    }

    if (fresh || cfg.stationId) {
      // With a pinned station ID we can skip the home call entirely; the cached
      // record (if any) only supplies cosmetic extras.
      if (fresh) return withFlow(cachedHome.data);
      return withFlow(null);
    }

    sigen.fetchStationHome(request, token, function (homeErr, home) {
      if (homeErr) {
        if (homeErr.kind === 'auth') return cb(homeErr);
        // A stale-but-real home record still beats no data at all.
        if (cachedHome) return withFlow(cachedHome.data);
        return cb(homeErr);
      }
      writeJson(HOME_KEY, { fetchedAt: Date.now(), data: home });
      withFlow(home);
    });
  }

  function step() {
    attempts += 1;
    withToken(function (err, token) {
      if (err) return fail(err);
      load(token, function (err2, flow, home) {
        if (err2) {
          // One silent recovery: drop the dead token and log in again. Logging in on
          // the web app invalidates ours, so this is a normal Tuesday, not an error.
          if (err2.kind === 'auth' && attempts < 2) {
            log('token rejected, logging in again');
            writeJson(TOKEN_KEY, null);
            return step();
          }
          return fail(err2);
        }

        var dict = sigen.normalise(flow, home);
        dict.ERR = 0;
        dict.CACHED = 0;
        var shown = displaySettings();
        for (var k in shown) {
          if (Object.prototype.hasOwnProperty.call(shown, k)) dict[k] = shown[k];
        }
        writeJson(LAST_KEY, dict);
        send(dict, finish);
        if (debug()) console.log('sigenwatch: ' + JSON.stringify(sigen.extras(flow, home)));
        if (debug()) console.log('sigenwatch: ' + JSON.stringify(dict));
      });
    });
  }

  step();
}

// --- Clay -------------------------------------------------------------------

var clay = new Clay(clayConfig, null, { autoHandleEvents: false });

function clayValue(response, key) {
  var entry = response && response[key];
  if (!entry) return undefined;
  return entry.value === undefined ? entry : entry.value;
}

Pebble.addEventListener('showConfiguration', function () {
  Pebble.openURL(clay.generateUrl());
});

Pebble.addEventListener('webviewclosed', function (e) {
  if (!e || !e.response) return;

  // getSettings(..., false) also stores the answers in clay-settings, which is what
  // makes the page reopen with the current values instead of blanks.
  var response;
  try {
    response = clay.getSettings(e.response, false);
  } catch (err) {
    log('could not parse settings: ' + err);
    return;
  }

  function num(key, fallback) {
    var v = clayValue(response, key);
    var n = parseInt(v, 10);
    return isNaN(n) ? fallback : n;
  }
  function text(key, fallback) {
    var v = clayValue(response, key);
    return v === undefined || v === null ? fallback : String(v);
  }

  var patch = {
    email: text('CFG_EMAIL', settings().email),
    password: text('CFG_PASSWORD', settings().password),
    region: text('CFG_REGION', DEFAULTS.region),
    stationId: text('CFG_STATION', ''),
    pollSecs: num('CFG_POLL', DEFAULTS.pollSecs),
    showClock: num('SHOW_CLOCK', DEFAULTS.showClock),
    showStatus: num('SHOW_STATUS', DEFAULTS.showStatus),
    acRow: num('AC_ROW', DEFAULTS.acRow),
    showSocBar: num('SHOW_SOC_BAR', DEFAULTS.showSocBar),
    showLines: num('SHOW_LINES', DEFAULTS.showLines),
    staleMin: num('STALE_MIN', DEFAULTS.staleMin),
    buzzOk: num('BUZZ_OK', DEFAULTS.buzzOk),
    buzzErr: num('BUZZ_ERR', DEFAULTS.buzzErr),
    debug: num('CFG_DEBUG', DEFAULTS.debug)
  };

  // Anything that changes how we authenticate invalidates the cached token.
  var before = settings();
  if (before.email !== patch.email || before.password !== patch.password || before.region !== patch.region) {
    writeJson(TOKEN_KEY, null);
  }

  saveSettings(patch);
  sendDisplaySettings();
  schedule(0);
  fetchFlow();
});

// --- lifecycle --------------------------------------------------------------

Pebble.addEventListener('ready', function () {
  log('ready, region ' + settings().region + ', poll ' + settings().pollSecs + 's');

  sendDisplaySettings();

  // Paint immediately with whatever we last saw, then go and get the truth.
  var last = readJson(LAST_KEY, null);
  if (last) {
    var replay = {};
    for (var k in last) {
      if (Object.prototype.hasOwnProperty.call(last, k)) replay[k] = last[k];
    }
    replay.CACHED = 1;
    send(replay);
  }

  fetchFlow();
});

Pebble.addEventListener('appmessage', function (e) {
  if (e && e.payload && e.payload.REQ_REFRESH) {
    log('refresh requested by the watch');
    fetchFlow();
  }
});
