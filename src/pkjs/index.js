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
var cal = require('./stats.js');

var CFG_KEY = 'sigenwatch-cfg';
var TOKEN_KEY = 'sigenwatch-token';
var LAST_KEY = 'sigenwatch-last';
var HOME_KEY = 'sigenwatch-home';
var STATS_RANGE_KEY = 'sigenwatch-stats-range';

var HOME_MAX_AGE_MS = 6 * 60 * 60 * 1000; // station facts change on the order of days
var STATS_CACHE_PREFIX = 'sigenwatch-stats:';
var STATS_CURRENT_TTL_MS = 60 * 1000; // today/this week/this month still move
var STATS_FETCH_DELAY_MS = 80; // coalesce a quick burst of Up/Down presses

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
  layout: 0,
  showHouse: 1,
  showSolar: 1,
  showGrid: 1,
  showHome: 1,
  showBattery: 1,
  theme: 0,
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
    LAYOUT: Number(cfg.layout) || 0,
    SHOW_HOUSE: Number(cfg.showHouse) ? 1 : 0,
    SHOW_SOLAR: Number(cfg.showSolar) ? 1 : 0,
    SHOW_GRID: Number(cfg.showGrid) ? 1 : 0,
    SHOW_HOME: Number(cfg.showHome) ? 1 : 0,
    SHOW_BATTERY: Number(cfg.showBattery) ? 1 : 0,
    THEME: Number(cfg.theme) || 0,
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
        send(dict, function () {
          finish();
          refreshVisibleStats();
        });
        if (debug()) console.log('sigenwatch: ' + JSON.stringify(sigen.extras(flow, home)));
        if (debug()) console.log('sigenwatch: ' + JSON.stringify(dict));
      });
    });
  }

  step();
}

// --- energy statistics ------------------------------------------------------

// The watch only says "back a page", "forward a page" or "use this range". The phone
// owns the calendar, the cache and the current page, so midnight and month lengths
// never have to be handled in C.
var statsVisible = false;
var statsRange = 1;
var statsAnchor = null;
var statsCurrent = null; // page being shown, used to drop late responses
var statsTimer = null;
var statsFetchingKey = null;

function storedStatsRange() {
  var n = parseInt(localStorage.getItem(STATS_RANGE_KEY) || '1', 10);
  return n >= 1 && n <= 5 ? n : cal.RANGE_DAY;
}

function statsContext() {
  var cfg = settings();
  var cached = readJson(HOME_KEY, null);
  var home = cached && cached.data ? cached.data : null;
  return {
    stationId: stationIdOf(home, cfg),
    today: cal.todayParts(new Date(), cal.stationZone(home)),
    openDate: cal.parseOpenDate(home),
    hasEv: !!(home && (home.hasAcCharger || home.hasEv))
  };
}

function makeStatsPage(ctx) {
  var range = statsRange;
  var period = cal.periodOf(statsAnchor, range);
  var apiStart;
  var apiEnd;
  var todayFlag = false;
  if (range === cal.RANGE_LIFETIME) {
    // Lifetime predates nothing: start at station opening when known, else the epoch.
    apiStart = ctx.openDate ? cal.fmtApi(ctx.openDate) : '19700101';
    apiEnd = cal.fmtApi(ctx.today);
  } else {
    apiStart = cal.fmtApi(period.start);
    apiEnd = cal.fmtApi(period.end);
    todayFlag = range === cal.RANGE_DAY && cal.same(period.start, ctx.today);
  }
  return {
    range: range,
    period: period,
    today: ctx.today,
    apiStart: apiStart,
    apiEnd: apiEnd,
    todayFlag: todayFlag,
    title: cal.labelFor(statsAnchor, range, ctx.today),
    key: cal.cacheKey(ctx.stationId, range, period),
    hadCache: false
  };
}

function statsIsCurrentPeriod(page) {
  if (page.range === cal.RANGE_LIFETIME) return true;
  return cal.same(page.period.start, cal.periodOf(page.today, page.range).start);
}

function statsBaseDict(page, state, err) {
  return {
    STATS_PAGE: 1,
    STATS_RANGE: page.range,
    STATS_STATE: state, // 0 loading, 1 data, 2 no data, 3 error
    STATS_ERR: err || 0,
    STATS_TITLE: page.title
  };
}

function sendStatsLoading(page, ctx) {
  var dict = statsBaseDict(page, 0, 0);
  dict.STATS_HAS_EV = ctx.hasEv ? 1 : 0;
  send(dict);
}

function sendStatsData(page, data, ctx) {
  var hasEv = ctx.hasEv || data.EV > 0;
  var dict = statsBaseDict(page, data.hasData ? 1 : 2, 0);
  dict.STATS_HAS_EV = hasEv ? 1 : 0;
  dict.STATS_SOLAR = data.SOLAR;
  dict.STATS_BATT_OUT = data.BATT_OUT;
  dict.STATS_GRID_IN = data.GRID_IN;
  dict.STATS_HOME = data.HOME;
  dict.STATS_BATT_IN = data.BATT_IN;
  dict.STATS_EV = data.EV;
  dict.STATS_GRID_OUT = data.GRID_OUT;
  dict.STATS_SOLAR_HOME = data.SOLAR_HOME;
  dict.STATS_SOLAR_BATT = data.SOLAR_BATT;
  dict.STATS_SOLAR_EV = data.SOLAR_EV;
  dict.STATS_SOLAR_GRID = data.SOLAR_GRID;
  dict.STATS_BATT_HOME = data.BATT_HOME;
  dict.STATS_BATT_EV = data.BATT_EV;
  dict.STATS_BATT_GRID = data.BATT_GRID;
  dict.STATS_GRID_HOME = data.GRID_HOME;
  dict.STATS_GRID_BATT = data.GRID_BATT;
  dict.STATS_GRID_EV = data.GRID_EV;
  send(dict);
}

function sendStatsError(page, code) {
  send(statsBaseDict(page, 3, code));
}

function errCode(err) {
  var kind = err && err.kind;
  if (kind === 'auth') return 1;
  if (kind === 'network') return 2;
  if (kind === 'rate') return 3;
  if (kind === 'config') return 5;
  return 4;
}

function cancelStatsFetch() {
  if (statsTimer) {
    clearTimeout(statsTimer);
    statsTimer = null;
  }
}

function statsStillCurrent(page) {
  return statsVisible && statsCurrent && statsCurrent.key === page.key;
}

function requestStatsPage(page, ctx, attempt, cb) {
  // A page that is no longer current still calls back, so fetchStatsPage can release
  // its in-flight marker; its callback sees the page is stale and sends nothing.
  if (!statsStillCurrent(page)) return cb(null);
  withToken(function (err, token) {
    if (err) return cb(err);
    if (!statsStillCurrent(page)) return cb(null);
    var opts = {
      dateFlag: page.range,
      startDate: page.apiStart,
      endDate: page.apiEnd,
      today: page.todayFlag
    };
    sigen.fetchEnergyStats(request, token, ctx.stationId, opts, function (err2, payload) {
      if (err2 && err2.kind === 'auth' && attempt < 1) {
        log('statistics token rejected, logging in again');
        writeJson(TOKEN_KEY, null);
        return requestStatsPage(page, ctx, attempt + 1, cb);
      }
      if (err2) return cb(err2);
      cb(null, sigen.normaliseStats(payload));
    });
  });
}

function fetchStatsPage(page) {
  if (statsFetchingKey === page.key) return;
  statsFetchingKey = page.key;
  var ctx = statsContext();
  requestStatsPage(page, ctx, 0, function (err, data) {
    if (statsFetchingKey === page.key) statsFetchingKey = null;
    if (!statsStillCurrent(page)) return;
    if (err) {
      // A stale copy already on screen is better than replacing it with an error.
      if (page.hadCache) {
        log('statistics refresh failed, keeping cached page: ' + (err.message || err));
        return;
      }
      log('statistics failed: ' + (err.message || err));
      sendStatsError(page, errCode(err));
      return;
    }
    writeJson(STATS_CACHE_PREFIX + page.key, { fetchedAt: Date.now(), data: data });
    log('statistics ' + page.key + ' ' + (data.hasData ? 'ok' : 'empty'));
    sendStatsData(page, data, ctx);
  });
}

/** Keep the current day/week/month/year fresh on the existing home poll cadence. */
function refreshVisibleStats() {
  if (!statsVisible || !statsCurrent || statsTimer) return;
  if (!statsIsCurrentPeriod(statsCurrent)) return;
  if (statsFetchingKey === statsCurrent.key) return;
  var page = statsCurrent;
  statsTimer = setTimeout(function () {
    statsTimer = null;
    if (statsStillCurrent(page)) fetchStatsPage(page);
  }, STATS_FETCH_DELAY_MS);
}

function loadStatsStation(attempt, cb) {
  withToken(function (err, token) {
    if (err) return cb(err);
    sigen.fetchStationHome(request, token, function (homeErr, home) {
      if (homeErr && homeErr.kind === 'auth' && attempt < 1) {
        writeJson(TOKEN_KEY, null);
        return loadStatsStation(attempt + 1, cb);
      }
      if (homeErr) return cb(homeErr);
      writeJson(HOME_KEY, { fetchedAt: Date.now(), data: home });
      cb(null);
    });
  });
}

function showStatsPage(force) {
  if (!statsVisible) return;
  cancelStatsFetch();

  var ctx = statsContext();
  var page = makeStatsPage(ctx);
  statsCurrent = page;

  if (!ctx.stationId) {
    // Down can arrive before the first energy flow has brought station/home back.
    var cfg = settings();
    if (!cfg.email || !cfg.password) {
      sendStatsError(page, 5);
      return;
    }
    sendStatsLoading(page, ctx);
    loadStatsStation(0, function (err) {
      if (!statsStillCurrent(page)) return;
      if (err) {
        sendStatsError(page, errCode(err));
        return;
      }
      showStatsPage(force);
    });
    return;
  }

  var cached = readJson(STATS_CACHE_PREFIX + page.key, null);
  if (cached && cached.data && cached.fetchedAt) {
    page.hadCache = true;
    sendStatsData(page, cached.data, ctx);
    var age = Date.now() - cached.fetchedAt;
    if (!force && (!statsIsCurrentPeriod(page) || age < STATS_CURRENT_TTL_MS)) return;
  } else {
    sendStatsLoading(page, ctx);
  }

  // One request per page, delayed just enough to swallow a flurry of button presses.
  statsTimer = setTimeout(function () {
    statsTimer = null;
    fetchStatsPage(page);
  }, STATS_FETCH_DELAY_MS);
}

function enterStats() {
  statsRange = storedStatsRange();
  statsVisible = true;
  statsAnchor = statsContext().today;
  showStatsPage(false);
}

function leaveStats() {
  statsVisible = false;
  statsCurrent = null;
  cancelStatsFetch();
  send({ STATS_LEAVE: 1 });
}

function statsUp() {
  if (!statsVisible) return;
  var ctx = statsContext();
  if (cal.isNewest(statsAnchor, statsRange, ctx.today)) {
    leaveStats();
    return;
  }
  statsAnchor = cal.shiftAnchor(statsAnchor, statsRange, 1);
  showStatsPage(false);
}

function statsDown() {
  if (!statsVisible) return;
  var ctx = statsContext();
  var older = cal.olderAnchor(statsAnchor, statsRange, ctx.openDate);
  if (!older) {
    log('statistics: already at the station opening period');
    return;
  }
  statsAnchor = older;
  showStatsPage(false);
}

function statsSetRange(range) {
  if (!(range >= 1 && range <= 5)) return;
  statsRange = range;
  try {
    localStorage.setItem(STATS_RANGE_KEY, String(range));
  } catch (e) {}
  if (!statsAnchor) statsAnchor = statsContext().today;
  // Re-selecting the current range is also a manual refresh of the page.
  showStatsPage(true);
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
    layout: num('LAYOUT', DEFAULTS.layout),
    showHouse: num('SHOW_HOUSE', DEFAULTS.showHouse),
    showSolar: num('SHOW_SOLAR', DEFAULTS.showSolar),
    showGrid: num('SHOW_GRID', DEFAULTS.showGrid),
    showHome: num('SHOW_HOME', DEFAULTS.showHome),
    showBattery: num('SHOW_BATTERY', DEFAULTS.showBattery),
    theme: num('THEME', DEFAULTS.theme),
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

  statsVisible = false;
  statsCurrent = null;
  statsAnchor = null;
  statsRange = storedStatsRange();
  cancelStatsFetch();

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
  var payload = e && e.payload;
  if (!payload) return;

  // 0 = enter from Home, 1 = newer page, 2 = older page, 3 = choose range.
  if (payload.STATS_REQ !== undefined) {
    var req = Number(payload.STATS_REQ);
    if (req === 0) enterStats();
    else if (req === 1) statsUp();
    else if (req === 2) statsDown();
    else if (req === 3) statsSetRange(Number(payload.STATS_RANGE));
    return;
  }

  if (payload.REQ_REFRESH) {
    log('refresh requested by the watch');
    fetchFlow();
  }
});
