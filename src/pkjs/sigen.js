/**
 * Sigen Cloud client, transport-agnostic.
 *
 * Everything here takes a `request` function so the same code runs on the phone (via
 * XMLHttpRequest in index.js) and under Node (via fetch in the unit test). Callbacks
 * rather than promises, and ES5 only: PebbleKit JS is not a browser on every platform.
 *
 * Endpoints and payload shapes were captured live; see docs/sigenergy-app-plan.md.
 */

var aes = require('./aes.js');

var APP_VERSION = '4.4.0';

var REGIONS = {
  eu: 'https://api-eu.sigencloud.com/',
  aus: 'https://api-aus.sigencloud.com/',
  apac: 'https://api-apac.sigencloud.com/',
  us: 'https://api-us.sigencloud.com/',
  cn: 'https://api-cn.sigencloud.com/'
};

// Our message contract is "+ importing, - exporting". The cloud's `buySellPower` is
// export-positive: a negative value means power is flowing into the house. Confirmed
// overnight on 2026-12-13, with the battery charging from the grid and the app showing
// "importing" while `buySellPower` was negative.
var GRID_IMPORT_POSITIVE = false;

function baseUrl(region) {
  return REGIONS[region] || REGIONS.eu;
}

function uuid() {
  // Good enough for the sg-log-id / sg-session headers; the cloud does not validate it.
  var out = '';
  for (var i = 0; i < 32; i++) {
    out += '0123456789abcdef'.charAt(Math.floor(Math.random() * 16));
  }
  return (
    out.substr(0, 8) + '-' + out.substr(8, 4) + '-' + out.substr(12, 4) + '-' + out.substr(16, 4) + '-' + out.substr(20)
  );
}

function headers(region, token, contentType) {
  var h = {
    accept: '*/*',
    'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
    'auth-client-id': 'sigen',
    'client-server': region,
    'content-type': contentType || 'application/json; charset=utf-8',
    lang: 'en_US',
    origin: 'https://app-' + region + '.sigencloud.com',
    referer: 'https://app-' + region + '.sigencloud.com/',
    'sg-bui': '1',
    'sg-env': '1',
    'sg-log-id': uuid(),
    'sg-pkg': 'sigen_app',
    'sg-platform': 'web',
    'sg-session': uuid(),
    'sg-source': 'flutterweb',
    'sg-ts': String(new Date().getTime() * 1000),
    'sg-v': APP_VERSION,
    'sg-app-version': APP_VERSION,
    version: 'RELEASE',
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
  };
  if (token) h.authorization = 'bearer ' + token;
  return h;
}

function formEncode(obj) {
  var parts = [];
  for (var k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]));
    }
  }
  return parts.join('&');
}

function parseBody(res) {
  if (!res) return null;
  if (res.body && typeof res.body === 'object') return res.body;
  if (typeof res.text !== 'string') return null;
  try {
    return JSON.parse(res.text);
  } catch (e) {
    return null;
  }
}

function errorOf(kind, message, status) {
  var err = new Error(message);
  err.kind = kind; // 'auth' | 'network' | 'rate' | 'payload'
  err.status = status || 0;
  return err;
}

/** Pull `data` out of the {code, msg, data} envelope, or report why not. */
function unwrap(json, status) {
  if (!json) return { err: errorOf('payload', 'unreadable response', status) };
  if (status === 429 || json.code === 429 || json.code === '429') {
    return { err: errorOf('rate', 'rate limited', status) };
  }
  if (status === 401 || status === 403 || json.code === 401 || json.code === 403) {
    return { err: errorOf('auth', 'not authorised', status) };
  }
  // 424 / 2090 is what the cloud says when the token was invalidated elsewhere —
  // logging in on the web app or phone does it. Treat it as "log in again".
  if (status === 424 || json.code === 2090 || json.code === '2090') {
    return { err: errorOf('auth', 'session expired', status) };
  }
  if (json.code !== 0 && json.code !== '0') {
    return { err: errorOf('payload', json.msg || 'cloud error ' + json.code, status) };
  }
  return { data: json.data };
}

// --- auth -------------------------------------------------------------------

/**
 * Password login.
 * @param request transport: request(opts, cb(err, {status, text}))
 * @param cfg {email, password, region, userDeviceId}
 * @param cb cb(err, {accessToken, expiresIn, region})
 *
 * The cloud issues a refresh_token but rejects the refresh_token grant (code 11004
 * "Invalid grant", tried with and without scope/userDeviceId), so the token simply has
 * to be re-earned with a password login when the 12 hours are up.
 */
function login(request, cfg, cb) {
  var region = cfg.region || 'eu';
  var body = formEncode({
    scope: 'server',
    grant_type: 'password',
    userDeviceId: cfg.userDeviceId || String(new Date().getTime()),
    username: cfg.email,
    password: aes.encryptPassword(cfg.password)
  });

  var h = headers(region, null, 'application/x-www-form-urlencoded');
  h.authorization = 'Basic c2lnZW46c2lnZW4=';

  request({ method: 'POST', url: baseUrl(region) + 'auth/oauth/token', headers: h, body: body }, function (err, res) {
    if (err) return cb(errorOf('network', err.message || 'login request failed'));
    var json = parseBody(res);
    var out = unwrap(json, res.status);
    if (out.err) return cb(out.err);
    var data = out.data || {};
    var accessToken = data.access_token || data.accessToken;
    if (!accessToken) return cb(errorOf('payload', 'no access token in response', res.status));
    cb(null, {
      accessToken: accessToken,
      expiresIn: Number(data.expires_in || data.expiresIn || 0),
      region: region
    });
  });
}

// --- data -------------------------------------------------------------------

function get(request, token, path, cb) {
  request(
    { method: 'GET', url: baseUrl(token.region) + path, headers: headers(token.region, token.accessToken) },
    function (err, res) {
      if (err) return cb(errorOf('network', err.message || 'request failed'));
      var out = unwrap(parseBody(res), res.status);
      if (out.err) return cb(out.err);
      cb(null, out.data);
    }
  );
}

function fetchStationHome(request, token, cb) {
  get(request, token, 'device/owner/station/home', cb);
}

function fetchEnergyFlow(request, token, stationId, cb) {
  // The async variant needs a stationId we could never get accepted; the sync one
  // returns in ~40-80 ms and carries everything we draw.
  get(request, token, 'device/sigen/station/energyflow?id=' + encodeURIComponent(stationId), cb);
}

// --- shaping ----------------------------------------------------------------

function kw(wattsFraction) {
  return Math.round((Number(wattsFraction) || 0) * 1000);
}

/**
 * Turn the two cloud payloads into our AppMessage contract.
 * Signs: GRID_W is +import/-export, BATT_W is +charge/-discharge.
 */
function normalise(flow, home) {
  if (!flow) return null;
  var acW = kw(flow.acPower);
  var hasAc = !!(home && home.hasAcCharger);
  var status = 0;
  if (home && typeof home.status === 'number' && home.status !== 1) status = 1;

  var gridW = kw(flow.buySellPower);
  if (!GRID_IMPORT_POSITIVE) gridW = -gridW;
  if (gridW === 0) gridW = 0; // negative zero is still zero, and it trips equality checks

  return {
    SOLAR_W: kw(flow.pvPower),
    HOME_W: kw(flow.loadPower),
    GRID_W: gridW,
    BATT_W: kw(flow.batteryPower),
    BATT_SOC: Math.round((Number(flow.batterySoc) || 0) * 10),
    AC_W: acW,
    AC_STATE: !hasAc ? 0 : acW > 0 ? 2 : 1,
    STATION_STATUS: status,
    ON_GRID: flow.onGrid ? 1 : 0,
    UPDATED_AT: Math.floor(new Date().getTime() / 1000)
  };
}

/** Extra non-contract values, for page 2 and debug logs. */
function extras(flow, home) {
  return {
    pvDayKwh: Number(flow.pvDayNrg) || 0,
    pvCapacityKwp: home ? Number(home.pvCapacity) || 0 : 0,
    batteryCapacityKwh: home ? Number(home.batteryCapacity) || 0 : 0,
    acRunStatus: flow.acRunStatus,
    stationName: home ? home.stationShowName : '',
    statusDesc: home ? home.statusDesc : ''
  };
}

module.exports = {
  REGIONS: REGIONS,
  GRID_IMPORT_POSITIVE: GRID_IMPORT_POSITIVE,
  login: login,
  fetchStationHome: fetchStationHome,
  fetchEnergyFlow: fetchEnergyFlow,
  normalise: normalise,
  extras: extras
};
