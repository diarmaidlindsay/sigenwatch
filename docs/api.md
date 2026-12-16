# Sigen Cloud API, as used by Sigenwatch

Everything here was verified against a live account on 2026-12-12. It is the mobile
app's API, not a published one: Sigenergy can change any of it without notice.

## Base URLs

| Region | Host |
|---|---|
| Europe | `https://api-eu.sigencloud.com/` |
| Australia / NZ | `https://api-aus.sigencloud.com/` |
| Asia Pacific | `https://api-apac.sigencloud.com/` |
| United States | `https://api-us.sigencloud.com/` |
| China | `https://api-cn.sigencloud.com/` |

## Authentication

```
POST {base}auth/oauth/token
Authorization: Basic c2lnZW46c2lnZW4=      (base64 "sigen:sigen")
Content-Type: application/x-www-form-urlencoded

scope=server
&grant_type=password
&userDeviceId=<epoch milliseconds>
&username=<email>
&password=<AES blob>
```

The password is **AES-128-CBC** with key = IV = `sigensigensigenp` (those 16 ASCII
bytes), PKCS#7 padded, then base64. It is deterministic, so it can be precomputed;
`src/pkjs/aes.js` does it on the phone.

Response: `{data: {access_token, refresh_token, expires_in, token_type}}`.
`expires_in` is 43199 (12 hours).

### Every request carries

```
Authorization: bearer <token>
Auth-Client-Id: sigen     Client-Server: <region>    Lang: en_US
Sg-Pkg: sigen_app         Sg-Platform: web           Sg-BuI: 1   Sg-Env: 1
Sg-V: 4.4.0               Sg-App-Version: 4.4.0
Sg-Session: <uuid, stable per session>
Sg-Log-Id: <uuid>         Sg-Ts: <epoch µs>
Sg-Source: flutterweb     Version: RELEASE
```

## Endpoints

| Purpose | Call |
|---|---|
| Station identity, status, capacities, charger serials | `GET /device/owner/station/home` |
| Live energy flow | `GET /device/sigen/station/energyflow?id=<stationId>` |

The energy flow answers in 36–80 ms. Its `data` looks like this (real sample, night,
battery covering the house):

```json
{
  "pvPower": 0,              // kW, solar
  "loadPower": 6.4,          // kW, house
  "buySellPower": 0,         // kW, grid (sign unconfirmed, see below)
  "batteryPower": -6.4,      // kW, NEGATIVE = discharging
  "batterySoc": 9.9,         // percent, one decimal
  "acPower": 0,              // kW, AC wallbox
  "acRunStatus": 5,          // enum, meaning unknown
  "pvDayNrg": 2.78,          // kWh generated today
  "evPower": 0, "heatPumpPower": null, "thirdPvPower": 0,
  "generatorPower": 0, "pcsPower": null,
  "onGrid": true,
  "onOffGridStatus": 0,
  "stationStatus": 1,
  "greenSourceInfos": [{"sourceId": "FROM_SOLAR", "currentPower": 0, "soc": 0}]
}
```

Everything is a JSON number, not a string. The balance closes as
`pvPower + buySellPower + discharge = loadPower`, which is how the battery sign was
confirmed.

`station/home` also carries `stationShowName`, `statusDesc`, `pvCapacity`,
`batteryCapacity`, `sigenNum`, `hasAcCharger`, `timeZoneName`, `latitude`/`longitude`.

## Energy Statistics

The web app's Energy Statistics page (Day / Week / Month / Year / Lifetime) is driven
by one endpoint. Its paths, parameters and `dateFlag` values were read from the live
web bundle on 2026-12-16; the response fields below are the ones that bundle parses.
The live account response had not been re-captured for this note.

```
GET /data-process/sigen/station/statistics/v1/energy
    ?dateFlag=<1..5>&startDate=YYYYMMDD&endDate=YYYYMMDD&stationId=<stationId>

GET /data-process/sigen/station/statistics/v1/energy/today
    ?stationId=<stationId>&dateFlag=1
```

| `dateFlag` | Range |
|---:|---|
| 1 | Day |
| 2 | Week |
| 3 | Month |
| 4 | Year |
| 5 | Lifetime |

`/today` is only used for a Day period that contains today. The cloud aggregates the
whole period, so Month, Year and Lifetime are still one request. The response `data`
carries `sankeyData`, `chartData`, `stationCards` and `nbiDurations`. Sigenwatch uses
`sankeyData`:

- `nodes: [{id, value}]` — energy in kWh for each source and destination. Node ids in
  the current app include `FROM_SOLAR`, `FROM_THIRD_PARTY_INV`, `FROM_BATTERY`,
  `FROM_GRID`, `TO_LOAD`, `TO_BATTERY`, `TO_EVAC`, `TO_EVDC` and `TO_GRID`.
- `links: [{sourceId, targetId, value}]` — how much moved from each source to each
  destination. `sourceId` and `targetId` use the same ids as the nodes.

The watch shows Solar as `FROM_SOLAR + FROM_THIRD_PARTY_INV`, battery discharge as
`FROM_BATTERY`, grid import as `FROM_GRID`; uses are Home (`TO_LOAD`), battery charge
(`TO_BATTERY`), EV (`TO_EVAC + TO_EVDC`) and grid export (`TO_GRID`). Percentages are
computed from those totals. Other nodes (generator, heat pump) are currently ignored
by the watch layout.

`station/home` carries `stationOpenTime` and `timeZoneName`. Sigenwatch uses the
opening date as the oldest paging bound and the timezone to decide what "today" is.

## Things that do not work

- `GET /device/sigen/station/energyflow/async` answers `code: 1000 "param illegal"`
  with or without `stationId` and `refreshFlag`. sigenergy2mqtt calls it and silently
  falls through to the sync endpoint; we just use the sync one.
- `GET /device/sigen/device/{dynamic,static}/info` with `deviceType=6` (AC charger)
  answers HTTP 500. The `acevse` and `ac` guesses 404. There is no way to get a labelled
  charger state, which is why `acRunStatus` is carried but unused.

## Tokens, and why not to refresh

- The password grant returns a `refresh_token`, but `grant_type=refresh_token` is
  refused with `code: 11004 "Invalid grant"`, with or without `scope` and
  `userDeviceId`.
- Attempting it appears to invalidate the access token you were holding: afterwards
  every call returns `HTTP 424 / code 2090 "token invalid or expired"`.
- **So: never refresh. Log in again when the 12 hours are up.**
- `424` / `2090` also happens whenever you sign in to the mySigen app or website, which
  invalidates the phone's token. Treat it as "log in again", not as an error.

## Rate limiting

Softer than the official OpenAPI (documented at one request per endpoint per five
minutes). Six reads at 2-second intervals all returned 200 with no throttling. Polling
every 30–60 seconds is comfortable; back off on 429 anyway.

## Sign conventions

- `batteryPower`: positive charging, negative discharging.
- `buySellPower`: believed positive-when-buying, but every sample captured had zero grid
  flow, so it is unverified. `GRID_IMPORT_POSITIVE` in `src/pkjs/sigen.js` flips it.
