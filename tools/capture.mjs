#!/usr/bin/env node
/**
 * M0: capture the mySigen cloud payload for the Sigenwatch Pebble app.
 *
 * What it does, in order:
 *   1. logs in (password grant, AES-encrypted password, same as the web app)
 *   2. reads the station home record
 *   3. reads the live energy flow  <- this is the payload we need
 *   4. hammers that endpoint a few times to find out where rate limiting starts
 *
 * Your password never leaves this machine: it is AES-encrypted locally, exactly as
 * the browser does it, and only the resulting blob is sent to Sigenergy.
 *
 * Usage (preferred — nothing lands in your shell history):
 *
 *   read -s SIGEN_PASSWORD && export SIGEN_PASSWORD
 *   SIGEN_EMAIL='you@example.com' node tools/capture.mjs
 *   unset SIGEN_PASSWORD
 *
 * Optional: SIGEN_REGION (default eu: eu | aus | apac | us | cn)
 *
 * Output:
 *   docs/m0-capture-raw.json   full, unredacted, local only — keep it out of git
 *   stdout                      redacted payload + field summary to paste back
 */

import { createCipheriv, randomUUID } from 'node:crypto';
import { writeFile, readFile, mkdir, chmod } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, exit } from 'node:process';

// --- config -----------------------------------------------------------------

const APP_VERSION = '4.4.0'; // Sg-V / Sg-App-Version the web app currently sends
const REGION = (process.env.SIGEN_REGION || 'eu').toLowerCase();
const BASE = `https://api-${REGION}.sigencloud.com/`;

const PASSWORD_AES_KEY = 'sigensigensigenp';
const PASSWORD_AES_IV = 'sigensigensigenp';

// Cached OAuth token, so re-runs skip the password prompt. Local only, mode 600.
const TOKEN_PATH = 'docs/.sigen-token.json';

const SESSION_ID = randomUUID();
const USER_DEVICE_ID = String(Date.now());

const TIMEOUT_MS = 20000;

// --- helpers ----------------------------------------------------------------

const redactedKeys = /^(email|userName|phone|access_token|refresh_token|token|password|stationId)$/i;

function looksLikeSerial(key) {
  return /(^sn$|snCode|SnList|serialNumber|SerialNumber)/.test(key);
}

function redact(value, key = '') {
  if (redactedKeys.test(key)) return `<${key}>`;
  if (looksLikeSerial(key)) return '<sn>';
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k);
    return out;
  }
  return value;
}

function encryptPassword(password) {
  // AES-128-CBC, PKCS#7 padding (Node's default), base64 — same as the web app.
  const cipher = createCipheriv(
    'aes-128-cbc',
    Buffer.from(PASSWORD_AES_KEY, 'utf8'),
    Buffer.from(PASSWORD_AES_IV, 'latin1')
  );
  return Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]).toString('base64');
}

function apiHeaders(token) {
  const headers = {
    accept: '*/*',
    'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
    'auth-client-id': 'sigen',
    'client-server': REGION,
    'content-type': 'application/json; charset=utf-8',
    lang: 'en_US',
    origin: `https://app-${REGION}.sigencloud.com`,
    referer: `https://app-${REGION}.sigencloud.com/`,
    'sec-ch-ua': '"Not:A-Brand";v="99", "Google Chrome";v="145", "Chromium";v="145"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"macOS"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
    'sg-bui': '1',
    'sg-env': '1',
    'sg-log-id': randomUUID(),
    'sg-pkg': 'sigen_app',
    'sg-platform': 'web',
    'sg-session': SESSION_ID,
    'sg-source': 'flutterweb',
    'sg-ts': String(Date.now() * 1000),
    'sg-v': APP_VERSION,
    'sg-app-version': APP_VERSION,
    version: 'RELEASE',
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
  };
  if (token) headers.authorization = `bearer ${token}`;
  return headers;
}

async function request(method, path, { token, body, form, basic } = {}) {
  const headers = apiHeaders(token);
  if (basic) headers.authorization = basic; // the token endpoint wants Basic, not bearer
  let payload;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
  }

  const started = Date.now();
  const res = await fetch(BASE + path.replace(/^\//, ''), {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const text = await res.text();
  const ms = Date.now() - started;

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { _unparsed: text.slice(0, 500) };
  }
  return { status: res.status, ms, json, text };
}

async function prompt(question, { secret = false } = {}) {
  const rl = createInterface({ input: stdin, output: stdout });
  if (secret) {
    // Suppress echo of the typed password.
    rl._writeToOutput = function (chunk) {
      if (chunk.includes(question)) stdout.write(chunk);
      else stdout.write('*');
    };
  }
  const answer = await rl.question(question);
  rl.close();
  if (secret) stdout.write('\n');
  return answer.trim();
}

function isEnvelopeOk(json) {
  return json && (json.code === 0 || json.code === '0' || json.code === undefined);
}

function envelopeData(json) {
  if (!json || typeof json !== 'object') return undefined;
  return 'data' in json ? json.data : json;
}

// Find numeric-looking fields that could be the six figures we want.
const FIELD_HINT = /power|nrg|energy|soc|charge|discharg|import|export|grid|solar|pv|load|bat|consum/i;

function summarise(obj, path = '', out = []) {
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => summarise(v, `${path}[${i}]`, out));
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      const next = path ? `${path}.${k}` : k;
      if (v && typeof v === 'object') summarise(v, next, out);
      else if (FIELD_HINT.test(next) && v !== null && v !== '') {
        out.push({ field: next, value: v, type: typeof v });
      }
    }
  }
  return out;
}

// --- token cache ------------------------------------------------------------

async function loadToken() {
  try {
    const cached = JSON.parse(await readFile(TOKEN_PATH, 'utf8'));
    if (cached && cached.accessToken && cached.expiresAt > Date.now() / 1000 + 120) return cached;
  } catch {
    /* no cache, or unreadable: fall through to a fresh login */
  }
  return null;
}

async function saveToken(accessToken, refreshToken, expiresIn) {
  await mkdir('docs', { recursive: true });
  const payload = {
    accessToken,
    refreshToken,
    expiresAt: Math.floor(Date.now() / 1000) + Number(expiresIn || 0)
  };
  await writeFile(TOKEN_PATH, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  await chmod(TOKEN_PATH, 0o600).catch(() => {});
}

async function login(email, password) {
  const res = await request('POST', 'auth/oauth/token', {
    form: {
      scope: 'server',
      grant_type: 'password',
      userDeviceId: USER_DEVICE_ID,
      username: email,
      password: encryptPassword(password)
    },
    basic: 'Basic c2lnZW46c2lnZW4=' // base64 "sigen:sigen"
  });

  if (res.status !== 200) {
    console.error(`Login failed: HTTP ${res.status}`);
    console.error(res.text.slice(0, 600));
    exit(1);
  }

  const tokens = envelopeData(res.json) || {};
  const accessToken = tokens.access_token || tokens.accessToken;
  if (!accessToken) {
    console.error('Login succeeded but no access token was found. Response shape:');
    console.error(JSON.stringify(redact(res.json), null, 2).slice(0, 800));
    exit(1);
  }
  return {
    accessToken,
    refreshToken: tokens.refresh_token || tokens.refreshToken,
    expiresIn: tokens.expires_in ?? tokens.expiresIn
  };
}

// --- main -------------------------------------------------------------------

async function main() {
  console.log(`\nRegion: ${REGION}  ->  ${BASE}`);

  let accessToken;
  const cached = await loadToken();
  if (cached) {
    console.log(`Using cached token (valid for ${Math.round((cached.expiresAt - Date.now() / 1000) / 60)} more minutes)`);
    accessToken = cached.accessToken;
  } else {
    let email = process.env.SIGEN_EMAIL;
    let password = process.env.SIGEN_PASSWORD;
    if (!email) email = await prompt('Sigen Cloud email: ');
    if (!password) password = await prompt('Sigen Cloud password (hidden): ', { secret: true });
    if (!email || !password) {
      console.error('Need both an email and a password.');
      exit(1);
    }
    console.log('Logging in...');
    const t = await login(email, password);
    accessToken = t.accessToken;
    await saveToken(t.accessToken, t.refreshToken, t.expiresIn);
    console.log(`  ok: expires_in=${t.expiresIn}s, refresh_token=${t.refreshToken ? 'yes' : 'NO'} (cached to ${TOKEN_PATH})\n`);
  }

  // 1. station home
  console.log('GET device/owner/station/home');
  const home = await request('GET', 'device/owner/station/home', { token: accessToken });
  console.log(`  HTTP ${home.status} in ${home.ms} ms`);
  const homeData = envelopeData(home.json) || {};
  const stationId = homeData.stationId;

  // 2. live energy flow, three shapes. The async one needs stationId or the cloud
  //    answers code 1000 "param illegal" — which is also why sigenergy2mqtt's
  //    async call quietly falls through to the sync endpoint.
  console.log('\nGET device/sigen/station/energyflow (params matter):');
  const flowAsync = await request(
    'GET',
    `device/sigen/station/energyflow/async?stationId=${stationId}&refreshFlag=false`,
    { token: accessToken }
  );
  const flowAsyncNoid = await request('GET', 'device/sigen/station/energyflow/async?refreshFlag=false', {
    token: accessToken
  });
  const flow = await request('GET', `device/sigen/station/energyflow?id=${stationId}`, {
    token: accessToken
  });
  console.log(`  async + stationId : HTTP ${flowAsync.status} in ${flowAsync.ms} ms  code=${flowAsync.json?.code}`);
  console.log(`  async, no id      : HTTP ${flowAsyncNoid.status} code=${flowAsyncNoid.json?.code} "${flowAsyncNoid.json?.msg}"`);
  console.log(`  sync  ?id=<sid>   : HTTP ${flow.status} in ${flow.ms} ms  code=${flow.json?.code}`);

  const chosen = envelopeData(flowAsync.json) && Object.keys(envelopeData(flowAsync.json) || {}).length
    ? flowAsync
    : flow;
  console.log(`  -> using the ${chosen === flowAsync ? 'async' : 'sync'} payload`);

  // 3. AC charger detail: the energy flow only gives acPower + a numeric acRunStatus
  console.log('\nAC charger detail:');
  const acSn = Array.isArray(homeData.acSnList) ? homeData.acSnList[0] : homeData.acSnList;
  let acDynamic = { json: null };
  let acStatic = { json: null };
  if (acSn) {
    acDynamic = await request(
      'GET',
      `device/sigen/device/dynamic/info?stationId=${stationId}&deviceType=6&snCode=${acSn}&refreshFlag=`,
      { token: accessToken }
    );
    acStatic = await request(
      'GET',
      `device/sigen/device/static/info?stationId=${stationId}&deviceType=6&snCode=${acSn}`,
      { token: accessToken }
    );
    console.log(`  dynamic info: HTTP ${acDynamic.status}  code=${acDynamic.json?.code}`);
    console.log(`  static info : HTTP ${acStatic.status}  code=${acStatic.json?.code}`);
  } else {
    console.log('  no AC charger serial on this station');
  }

  // 4. rate-limit probe: six quick reads of whichever endpoint we settled on
  const probePath = chosen === flowAsync
    ? `device/sigen/station/energyflow/async?stationId=${stationId}&refreshFlag=false`
    : `device/sigen/station/energyflow?id=${stationId}`;
  console.log(`\nRate-limit probe (6 reads of ${probePath.includes('async') ? 'async' : 'sync'} at 2 s intervals):`);
  const probe = [];
  for (let i = 0; i < 6; i += 1) {
    const r = await request('GET', probePath, { token: accessToken });
    probe.push({ n: i + 1, status: r.status, ms: r.ms, code: r.json?.code });
    console.log(`  #${i + 1}  HTTP ${r.status}  ${r.ms} ms  code=${r.json?.code}`);
    if (i < 5) await new Promise((r2) => setTimeout(r2, 2000));
  }

  // --- output ---------------------------------------------------------------

  const raw = {
    capturedAt: new Date().toISOString(),
    region: REGION,
    stationId,
    home: home.json,
    energyFlowAsync: flowAsync.json,
    energyFlowAsyncNoStationId: flowAsyncNoid.json,
    energyFlowSync: flow.json,
    acDynamic: acDynamic.json,
    acStatic: acStatic.json,
    rateLimitProbe: probe
  };
  await mkdir('docs', { recursive: true });
  await writeFile('docs/m0-capture-raw.json', JSON.stringify(raw, null, 2), 'utf8');

  console.log('\n================ REDACTED PAYLOAD (paste this back) ================\n');
  console.log('--- station/home ---');
  console.log(JSON.stringify(redact(home.json), null, 2));
  console.log('\n--- energyflow ---');
  console.log(JSON.stringify(redact(chosen.json), null, 2));
  console.log('\n--- AC charger dynamic info ---');
  console.log(JSON.stringify(redact(acDynamic.json), null, 2));

  const fields = summarise(envelopeData(chosen.json) || {});
  console.log('\n--- candidate fields (name -> value) ---');
  for (const f of fields) console.log(`  ${f.field} = ${JSON.stringify(f.value)} (${f.type})`);

  console.log('\n--- rate limit ---');
  console.log(JSON.stringify(probe));
  console.log('\nFull unredacted capture saved to docs/m0-capture-raw.json');
  console.log('Paste everything above, or just the energyflow JSON + candidate fields.');
}

main().catch((err) => {
  console.error('\nFailed:', err && err.message ? err.message : err);
  exit(1);
});
