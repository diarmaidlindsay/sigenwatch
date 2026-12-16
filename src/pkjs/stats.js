/**
 * Energy Statistics calendar helpers.
 *
 * Pure ES5 and no transport: the phone uses these to decide which period a press of
 * Up or Down lands on, and the unit tests exercise them under Node. Dates are plain
 * {y, m, d} objects so nothing here depends on the phone's timezone offset once the
 * current day has been found.
 */

var RANGE_DAY = 1;
var RANGE_WEEK = 2;
var RANGE_MONTH = 3;
var RANGE_YEAR = 4;
var RANGE_LIFETIME = 5;

var MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
var MONTHS_LONG = [
  'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
  'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'
];
var WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
var RANGE_LABELS = ['', 'DAY', 'WEEK', 'MONTH', 'YEAR', 'LIFETIME'];

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function copy(p) {
  return { y: p.y, m: p.m, d: p.d };
}

function valid(p) {
  if (!p || !p.y || !p.m || !p.d) return false;
  var dt = new Date(Date.UTC(p.y, p.m - 1, p.d, 12));
  return dt.getUTCFullYear() === p.y && dt.getUTCMonth() === p.m - 1 && dt.getUTCDate() === p.d;
}

function utc(p) {
  // Noon UTC keeps the calendar date stable for every timezone offset.
  return new Date(Date.UTC(p.y, p.m - 1, p.d, 12));
}

function fromUtc(dt) {
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0, 12)).getUTCDate();
}

function cmp(a, b) {
  if (a.y !== b.y) return a.y < b.y ? -1 : 1;
  if (a.m !== b.m) return a.m < b.m ? -1 : 1;
  if (a.d !== b.d) return a.d < b.d ? -1 : 1;
  return 0;
}

function same(a, b) {
  return !!a && !!b && cmp(a, b) === 0;
}

function parseDate(value) {
  if (value === null || value === undefined) return null;
  var m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(value).replace(/^\s+|\s+$/g, ''));
  if (!m) return null;
  var p = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  return valid(p) ? p : null;
}

function fmtApi(p) {
  return String(p.y) + pad2(p.m) + pad2(p.d);
}

function fmtIso(p) {
  return String(p.y) + '-' + pad2(p.m) + '-' + pad2(p.d);
}

function addDays(p, n) {
  var dt = utc(p);
  dt.setUTCDate(dt.getUTCDate() + n);
  return fromUtc(dt);
}

function addMonths(p, n) {
  // Move by calendar month first, then clamp 31 Jan -> 28/29 Feb.
  var total = p.y * 12 + (p.m - 1) + n;
  var y = Math.floor(total / 12);
  var m = total - y * 12 + 1;
  var d = Math.min(p.d, daysInMonth(y, m));
  return { y: y, m: m, d: d };
}

function addYears(p, n) {
  var y = p.y + n;
  return { y: y, m: p.m, d: Math.min(p.d, daysInMonth(y, p.m)) };
}

function dayOfWeek(p) {
  return utc(p).getUTCDay(); // 0 = Sunday
}

/**
 * The current calendar day. Uses the station's timezone when the phone's JS engine
 * has Intl timezone data; otherwise the phone's own timezone is the best we have.
 */
function todayParts(now, tz) {
  now = now || new Date();
  if (tz && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
    try {
      var fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      });
      if (fmt.formatToParts) {
        var parts = fmt.formatToParts(now);
        var out = {};
        for (var i = 0; i < parts.length; i++) {
          if (parts[i].type === 'year') out.y = Number(parts[i].value);
          if (parts[i].type === 'month') out.m = Number(parts[i].value);
          if (parts[i].type === 'day') out.d = Number(parts[i].value);
        }
        if (valid(out)) return out;
      }
    } catch (e) {}
  }
  return { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
}

/** Calendar period containing `anchor`, Monday-start weeks. */
function periodOf(anchor, range) {
  if (range === RANGE_LIFETIME) return { range: range, start: null, end: null };
  if (range === RANGE_DAY) return { range: range, start: copy(anchor), end: copy(anchor) };
  if (range === RANGE_WEEK) {
    // getUTCDay: Sunday = 0. Shift to Monday = 0, then back to the Monday.
    var back = (dayOfWeek(anchor) + 6) % 7;
    var start = addDays(anchor, -back);
    return { range: range, start: start, end: addDays(start, 6) };
  }
  if (range === RANGE_MONTH) {
    return {
      range: range,
      start: { y: anchor.y, m: anchor.m, d: 1 },
      end: { y: anchor.y, m: anchor.m, d: daysInMonth(anchor.y, anchor.m) }
    };
  }
  return {
    range: RANGE_YEAR,
    start: { y: anchor.y, m: 1, d: 1 },
    end: { y: anchor.y, m: 12, d: 31 }
  };
}

function shiftAnchor(anchor, range, dir) {
  if (range === RANGE_DAY) return addDays(anchor, dir);
  if (range === RANGE_WEEK) return addDays(anchor, dir * 7);
  if (range === RANGE_MONTH) return addMonths(anchor, dir);
  if (range === RANGE_YEAR) return addYears(anchor, dir);
  return null; // Lifetime does not move
}

function isNewest(anchor, range, today) {
  if (range === RANGE_LIFETIME) return true;
  return cmp(periodOf(anchor, range).start, periodOf(today, range).start) >= 0;
}

/**
 * One period older, or null when that would fall entirely before the station opened.
 * The period containing the opening date is still reachable (it is a partial period).
 */
function olderAnchor(anchor, range, openDate) {
  var older = shiftAnchor(anchor, range, -1);
  if (!older) return null;
  if (openDate && cmp(periodOf(older, range).end, openDate) < 0) return null;
  return older;
}

function isCurrent(anchor, range, today) {
  if (range === RANGE_LIFETIME) return true;
  return cmp(periodOf(anchor, range).start, periodOf(today, range).start) === 0;
}

function rangeLabel(range) {
  return RANGE_LABELS[range] || RANGE_LABELS[RANGE_DAY];
}

function yearSuffix(y, today) {
  return y === today.y ? '' : ' ' + y;
}

/** Short label for the date line. ASCII only: the built-in watch fonts lack fancy dashes. */
function labelFor(anchor, range, today) {
  if (range === RANGE_LIFETIME) return 'LIFETIME';
  var p = periodOf(anchor, range);
  if (range === RANGE_DAY) {
    if (same(p.start, today)) return 'TODAY ' + p.start.d + ' ' + MONTHS[p.start.m - 1];
    var y = addDays(today, -1);
    if (same(p.start, y)) return 'YESTERDAY ' + p.start.d + ' ' + MONTHS[p.start.m - 1];
    return WEEKDAYS[dayOfWeek(p.start)] + ' ' + p.start.d + ' ' + MONTHS[p.start.m - 1] + yearSuffix(p.start.y, today);
  }
  if (range === RANGE_WEEK) {
    var a = p.start;
    var b = p.end;
    if (a.y !== b.y) {
      return a.d + ' ' + MONTHS[a.m - 1] + '-' + b.d + ' ' + MONTHS[b.m - 1] + ' ' + b.y;
    }
    if (a.m !== b.m) {
      return a.d + ' ' + MONTHS[a.m - 1] + '-' + b.d + ' ' + MONTHS[b.m - 1] + yearSuffix(a.y, today);
    }
    return a.d + '-' + b.d + ' ' + MONTHS[a.m - 1] + yearSuffix(a.y, today);
  }
  if (range === RANGE_MONTH) {
    return MONTHS_LONG[p.start.m - 1] + ' ' + p.start.y;
  }
  return String(p.start.y);
}

function cacheKey(stationId, range, period) {
  var span = period.start ? fmtApi(period.start) + '-' + fmtApi(period.end) : 'all';
  return String(stationId) + ':' + range + ':' + span;
}

function parseOpenDate(home) {
  if (!home) return null;
  return parseDate(home.stationOpenTime) || parseDate(home.createTime) || null;
}

function stationZone(home) {
  if (!home) return null;
  return home.timeZoneName || home.timeZone || null;
}

module.exports = {
  RANGE_DAY: RANGE_DAY,
  RANGE_WEEK: RANGE_WEEK,
  RANGE_MONTH: RANGE_MONTH,
  RANGE_YEAR: RANGE_YEAR,
  RANGE_LIFETIME: RANGE_LIFETIME,
  MONTHS: MONTHS,
  MONTHS_LONG: MONTHS_LONG,
  parseDate: parseDate,
  fmtApi: fmtApi,
  fmtIso: fmtIso,
  cmp: cmp,
  same: same,
  addDays: addDays,
  addMonths: addMonths,
  addYears: addYears,
  dayOfWeek: dayOfWeek,
  todayParts: todayParts,
  periodOf: periodOf,
  shiftAnchor: shiftAnchor,
  isNewest: isNewest,
  olderAnchor: olderAnchor,
  isCurrent: isCurrent,
  rangeLabel: rangeLabel,
  labelFor: labelFor,
  cacheKey: cacheKey,
  parseOpenDate: parseOpenDate,
  stationZone: stationZone
};
