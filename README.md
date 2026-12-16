# Sigenwatch

**Unofficial. Not affiliated with, endorsed by, or supported by Sigenergy.**

Live figures and Energy Statistics from a Sigenergy system on a Pebble Time 2 (emery),
fetched from Sigen Cloud when you open the app. Watch app, not a watch face.

Solar, home load, grid, battery power and charge, and the EV charger — around a pixel
house, in the spirit of the Sigen dashboard. Press **Down** for day, week, month, year
and lifetime statistics, with source-to-destination breakdowns and a range picker.

## Screenshots

<table>
  <tr>
    <td align="center"><img src="store/screenshots/01-daytime.png" width="180" alt="Live dashboard"><br>Live dashboard</td>
    <td align="center"><img src="store/screenshots/02-evening.png" width="180" alt="Evening live dashboard"><br>Evening</td>
    <td align="center"><img src="store/screenshots/03-coloured-mirrored.png" width="180" alt="Coloured, mirrored layout"><br>Colour theme, mirrored</td>
    <td align="center"><img src="store/screenshots/04-energy-today.png" width="180" alt="Energy Statistics totals for today"><br>Energy totals</td>
  </tr>
  <tr>
    <td align="center"><img src="store/screenshots/05-energy-breakdown.png" width="180" alt="Solar breakdown"><br>Solar breakdown</td>
    <td align="center"><img src="store/screenshots/06-energy-month.png" width="180" alt="Monthly energy totals"><br>Monthly totals</td>
    <td align="center"><img src="store/screenshots/07-time-period.png" width="180" alt="Day, Week, Month, Year, Lifetime picker"><br>Time period picker</td>
    <td></td>
  </tr>
</table>

```
pebble package install        # restores pebble-clay into node_modules
pebble build
pebble install --emulator emery --logs
pebble screenshot --no-open --emulator emery shot.png

python3 tools/gen_icons.py    # launcher icon, in-app house, and store icons
```

The in-app illustration is `assets/house-source.png` fitted at its native 72×72 into a
75 px row, flattened onto black and quantised to the watch's own 64 colours.
`tools/gen_house.py` only draws the fallback house used when that source is absent.

Settings live behind the gear in the Pebble app (or `pebble emu-app-config --emulator
emery` on the emulator): email, password, region, poll cadence, display options.

## Energy Statistics

Press **Down** on My Home to open the newest statistics page. **Up / Down** walk
through periods, and **Up** from the newest page returns to My Home. **Select** opens
the Day / Week / Month / Year / Lifetime picker; the chosen range is remembered.

Hold **Select** to cycle the view for the same period: totals, then where Solar went,
where battery discharge went, and where grid import went. Short **Select** still opens
the range picker in every view. Past periods are cached on the phone; the current one
is refreshed with the normal poll while it is on screen.

## Tests

```
node --test test/
```

Covers AES password encoding against `node:crypto`, the cloud-payload → AppMessage
mapping against the payload captured from the real account, and the Energy Statistics
calendar and Sankey parsing. The live test uses the
token cached by `tools/capture.mjs` and skips itself when that token is
missing or has been invalidated by logging in elsewhere.

## Layout

```
src/c/main.c        drawing only; no allocation or I/O in the draw path
src/pkjs/index.js   Clay wiring, token cache, polling, AppMessage
src/pkjs/sigen.js   transport-agnostic cloud client (login, fetch, normalise)
src/pkjs/stats.js   calendar and range helpers for Energy Statistics
src/pkjs/aes.js     AES-128-CBC + PKCS#7 + base64 for the password grant
src/pkjs/config.json  Clay settings page
tools/gen_house.py  regenerates resources/images/house.png (Pillow)
tools/gen_icons.py  regenerates the launcher icon and store/ icons
store/              listing assets for `pebble publish`
```

`src/pkjs/sigen.js` takes a `request(opts, cb)` function, so it runs unchanged under
Node in the tests and on the phone over XMLHttpRequest.

## Notes for the next person

- Re-login on expiry; the `refresh_token` grant is refused (`code 11004`).
- `HTTP 424` / `code 2090` means "your token was invalidated elsewhere" — log in again.
- Sign conventions are normalised in the data contract here: `GRID_W` is
  +import/−export, `BATT_W` is +charge/−discharge. The watch displays Grid with the
  opposite sign (+export/−import), matching the usual meter convention. `GRID_IMPORT_POSITIVE` in `sigen.js` flips the cloud's
  `buySellPower` if it turns out to be export-positive.
- Full API notes: `docs/api.md`.

## Not affiliated

See `NOTICE`. Sigenergy, SigenStor and Sigen Cloud are trademarks of Sigenergy
Technology Co., Ltd. This project ships none of their artwork and is not an official
client. It uses an undocumented API and may break at any time; use it with your own
account, at your own risk.
