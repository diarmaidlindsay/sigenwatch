/**
 * Sigenwatch — the dashboard screen.
 *
 * Six figures around a house, in the spirit of the Sigen web app: values large and
 * white, labels quiet, state words carrying the colour. Nothing animates and nothing
 * in here allocates on the draw path.
 */

#include <pebble.h>

// --- data -------------------------------------------------------------------

typedef struct {
  int solar_w;
  int home_w;
  int grid_w;   // + importing, - exporting
  int batt_w;   // + charging, - discharging
  int soc_tenths;
  int ac_w;
  int ac_state;  // 0 absent, 1 idle, 2 charging
  int station_status;
  int on_grid;
  int err;  // 0 ok, 1 auth, 2 network, 3 rate, 4 payload, 5 not configured
  int cached;
  int stale_min;
  int show_status;
  int show_lines;
  int show_soc;
  int ac_row;
  int layout;      // 0 default (house left), 1 mirrored (house right)
  int show_house;
  int show_solar;
  int show_grid;
  int show_home;
  int show_battery;
  int theme;       // 0 classic, 1 colour-coded, 2 high contrast, 3 amber
  time_t updated_at;
  bool have_data;
} SigenData;

static SigenData s_data;

// Energy Statistics: figures are hundredths of a kWh, straight from the phone.
typedef struct {
  bool active;     // statistics screen instead of My Home
  bool menu_open;  // range picker overlay
  int menu_sel;    // 0..4 while the picker is open
  int range;       // 1 Day, 2 Week, 3 Month, 4 Year, 5 Lifetime (API dateFlag)
  int view;        // 0 totals, 1 solar out, 2 battery out, 3 grid in
  int state;       // 0 loading, 1 data, 2 empty, 3 error
  int err;         // same codes as SigenData.err
  int has_ev;
  int solar, batt_out, grid_in;
  int home, batt_in, ev, grid_out;
  int solar_home, solar_batt, solar_ev, solar_grid;
  int batt_home, batt_ev, batt_grid;
  int grid_home, grid_batt, grid_ev;
  char title[40];
} StatsData;

enum {
  STATS_LOADING = 0,
  STATS_DATA = 1,
  STATS_EMPTY = 2,
  STATS_ERROR = 3,
};

enum {
  VIEW_TOTALS = 0,
  VIEW_SOLAR = 1,
  VIEW_BATTERY = 2,
  VIEW_GRID = 3,
};

static StatsData s_stats;
static Window *s_window;
static Layer *s_layer;
static GBitmap *s_house;

// --- layout -----------------------------------------------------------------

#define COL_L_X 8
#define COL_R_X 104
#define COL_W 88

#define HEADER_H 18
#define GRID_COL_X 100

// Every cell carries a label and a figure, the battery one extra figure (its state of
// charge). One rule sets all of it: 9 px above the first line, 12 px between lines,
// 9 px below the last. That gives the two-line cells 59 px and the battery 92, so the
// rules land at y=77 and y=136.
#define ROW_DIV_1_Y 77
#define ROW_DIV_2_Y 136

#define ROW1_LABEL_Y 22
#define ROW1_VALUE_Y 38

// Right column, top cell: GRID. Two lines in 56 px; direction is the sign on the
// number, which is the only way it fits without a third line.
#define GRID_LABEL_Y 22
#define GRID_VALUE_Y 38

// Right column, middle cell: HOME. Two lines in 59 px.
#define HOME_LABEL_Y 81
#define HOME_VALUE_Y 97

// Right column, bottom cell: BATTERY. Three lines in 92 px.
#define BATT_LABEL_Y 140
#define BATT_VALUE_Y 156
#define BATT_SOC_Y 188

// Left column, bottom cell: the charger. Two lines, sitting on the same baseline as the
// battery's percentage so the two columns finish together.
#define EV_LABEL_Y 172
#define EV_VALUE_Y 188
#define HOUSE_X 14
#define HOUSE_Y 76

// --- statistics layout ------------------------------------------------------

#define ST_DATE_Y 19
#define ST_RULE2_Y 42
#define ST_COLHDR_Y 43
#define ST_ROWS_Y 59
#define ST_ROW_H 41
#define ST_LEFT_X 8
#define ST_RIGHT_X 104
#define ST_COL_W 88
#define ST_FULL_W 184

// --- text helpers -----------------------------------------------------------

static GFont font_big(void) {
  return fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD);
}
static GFont font_label(void) {
  return fonts_get_system_font(FONT_KEY_GOTHIC_14);
}
static GFont font_label_bold(void) {
  return fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
}

// --- theme ------------------------------------------------------------------

typedef enum {
  THEME_CLASSIC = 0,
  THEME_COLOUR = 1,
  THEME_HIGH_CONTRAST = 2,
  THEME_AMBER = 3,
} Theme;

enum {
  FIG_SOLAR = 0,
  FIG_HOME,
  FIG_GRID,
  FIG_BATT,
  FIG_EV,
};

static GColor label_colour(void) {
  switch (s_data.theme) {
    case THEME_HIGH_CONTRAST: return GColorWhite;
    case THEME_AMBER: return GColorOrange;
    default: return GColorLightGray;
  }
}

static GColor value_colour(int figure) {
  if (s_data.theme == THEME_COLOUR) {
    switch (figure) {
      case FIG_SOLAR: return GColorYellow;
      case FIG_GRID: return GColorGreen;
      case FIG_BATT: return GColorCyan;
      case FIG_EV: return GColorOrange;
      default: return GColorWhite;
    }
  }
  if (s_data.theme == THEME_AMBER) return GColorChromeYellow;
  return GColorWhite;
}

static GColor line_colour(void) {
  return s_data.theme == THEME_HIGH_CONTRAST ? GColorLightGray : GColorDarkGray;
}

static GColor header_colour(void) {
  return s_data.theme == THEME_AMBER ? GColorChromeYellow : GColorWhite;
}

/** Real rendered width. WordWrap with an oversized box, per the SDK's quirks. */
static int text_width(const char *text, GFont font) {
  GSize size = graphics_text_layout_get_content_size(text, font, GRect(0, 0, 1000, 60),
                                                     GTextOverflowModeWordWrap, GTextAlignmentLeft);
  return size.w;
}

/** 190 -> "0.19", 18080 -> "18.1". No %f on this libc. */
static void fmt_kw(char *buf, size_t len, int watts) {
  int a = watts < 0 ? -watts : watts;
  if (a >= 10000) {
    // Two decimals past 10 kW just steals width from the number.
    snprintf(buf, len, "%s%d.%d", watts < 0 ? "-" : "", a / 1000, (a % 1000) / 100);
  } else {
    snprintf(buf, len, "%s%d.%02d", watts < 0 ? "-" : "", a / 1000, (a % 1000) / 10);
  }
}

static int age_minutes(void) {
  if (s_data.updated_at == 0) return 0;
  int age = (int)(time(NULL) - s_data.updated_at);
  return age < 0 ? 0 : age / 60;
}

static const char *err_short(int err) {
  switch (err) {
    case 1: return "SIGN IN";
    case 2: return "OFFLINE";
    case 3: return "LIMITED";
    case 4: return "BAD DATA";
    default: return NULL;
  }
}

// --- drawing primitives -----------------------------------------------------

/** A big value with a small unit trailing it, aligned inside `box`. */
static void draw_value(GContext *ctx, GRect box, GTextAlignment align, const char *value,
                       const char *unit, GColor color) {
  GFont big = font_big();
  // 18 pt rather than 14: at 14 the two letters of "kW" smear into one grey blob.
  GFont small = fonts_get_system_font(FONT_KEY_GOTHIC_18);
  int vw = text_width(value, big);
  int uw = unit ? text_width(unit, small) : 0;
  int gap = unit ? 4 : 0;
  int total = vw + gap + uw;
  int x = box.origin.x;
  if (align == GTextAlignmentRight) {
    x = box.origin.x + box.size.w - total;
  } else if (align == GTextAlignmentCenter) {
    x = box.origin.x + (box.size.w - total) / 2;
  }

  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, value, big, GRect(x, box.origin.y, vw + 24, box.size.h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

  if (unit) {
    graphics_context_set_text_color(ctx, label_colour());
    graphics_draw_text(ctx, unit, small, GRect(x + vw + gap, box.origin.y + 12, uw + 16, 22),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  }
}

static void draw_label(GContext *ctx, GRect box, GTextAlignment align, const char *text, GColor color) {
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, font_label(), GRect(box.origin.x, box.origin.y, box.size.w, 18),
                     GTextOverflowModeTrailingEllipsis, align, NULL);
}

static void draw_status(GContext *ctx, GRect b, const char *text, GColor colour) {
  GFont f = font_label_bold();
  int w = text_width(text, f);
  int dot = 6;
  int x = b.size.w - COL_L_X - (dot + 6 + w);

  // A filled pill here read as a grey blob and fought the text for contrast; a dot
  // carries the same signal with none of the mass.
  graphics_context_set_fill_color(ctx, colour);
  graphics_fill_rect(ctx, GRect(x, 8, dot, dot), dot / 2, GCornersAll);

  graphics_context_set_text_color(ctx, colour);
  graphics_draw_text(ctx, text, f, GRect(x + dot + 6, 1, w + 10, HEADER_H),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

// --- screens ----------------------------------------------------------------

static void draw_header(GContext *ctx, GRect b) {
  graphics_context_set_text_color(ctx, header_colour());
  graphics_draw_text(ctx, "MY HOME", font_label_bold(), GRect(COL_L_X, 1, 90, HEADER_H),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

  // Before any data has arrived the grid state is unknown, not "off grid" — the
  // centred message is doing the talking, so leave the pill empty.
  if (!s_data.have_data || !s_data.show_status) return;

  // The pill carries whichever fact matters most: an error, stale data, or the grid.
  const char *text = NULL;
  GColor fg = GColorGreen;

  char stale[16];
  const char *short_err = err_short(s_data.err);
  int age = age_minutes();

  if (short_err) {
    text = short_err;
    fg = GColorRed;
  } else if (age >= s_data.stale_min) {
    snprintf(stale, sizeof(stale), "%dm OLD", age);
    text = stale;
    fg = GColorChromeYellow;
  } else if (!s_data.on_grid) {
    text = "OFF GRID";
    fg = GColorRed;
  } else {
    text = "ON GRID";
  }

  draw_status(ctx, b, text, fg);
}

static void draw_setup_screen(GContext *ctx, GRect b) {
  const char *title;
  const char *line1;
  const char *line2;
  const char *line3;

  switch (s_data.err) {
    case 0:
      title = "UPDATING";
      line1 = "Fetching from Sigen Cloud";
      line2 = "";
      line3 = "";
      break;
    case 5:
      title = "NOT SET UP";
      line1 = "Add your Sigen Cloud";
      line2 = "login in the app settings";
      line3 = "(gear icon, in the Pebble app)";
      break;
    case 1:
      title = "SIGN IN FAILED";
      line1 = "Check the email and";
      line2 = "password in the app";
      line3 = "settings";
      break;
    case 3:
      title = "RATE LIMITED";
      line1 = "Sigen Cloud asked us to";
      line2 = "slow down. Try again in";
      line3 = "a few minutes";
      break;
    case 4:
      title = "BAD DATA";
      line1 = "Sigen Cloud returned";
      line2 = "something unexpected";
      line3 = "";
      break;
    case 2:
    default:
      title = "OFFLINE";
      line1 = "Can't reach Sigen Cloud";
      line2 = "from the phone right now";
      line3 = "";
      break;
  }

  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, title, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(0, 74, b.size.w, 24), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

  graphics_context_set_text_color(ctx, GColorLightGray);
  const char *lines[] = {line1, line2, line3};
  for (int i = 0; i < 3; i++) {
    if (!lines[i][0]) continue;
    graphics_draw_text(ctx, lines[i], font_label(), GRect(12, 104 + i * 18, b.size.w - 24, 18),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  }
}

static void draw_section_lines(GContext *ctx, GRect b) {
  if (!s_data.show_lines) return;

  // Full-width rule under the header, a vertical rule between the columns, and the two
  // horizontals only across the right column: the house keeps an open row on the left,
  // while HOME / BATTERY / EV CHARGER stay boxed into readable cells.
  graphics_context_set_stroke_color(ctx, line_colour());
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_line(ctx, GPoint(0, HEADER_H), GPoint(b.size.w, HEADER_H));
  graphics_draw_line(ctx, GPoint(GRID_COL_X, HEADER_H), GPoint(GRID_COL_X, b.size.h));

  // The horizontals only cross the values column: the house keeps an open row on
  // whichever side it sits.
  bool mirrored = s_data.layout == 1;
  int hx0 = mirrored ? 0 : GRID_COL_X;
  int hx1 = mirrored ? GRID_COL_X : b.size.w;
  graphics_draw_line(ctx, GPoint(hx0, ROW_DIV_1_Y), GPoint(hx1, ROW_DIV_1_Y));
  graphics_draw_line(ctx, GPoint(hx0, ROW_DIV_2_Y), GPoint(hx1, ROW_DIV_2_Y));
}

static void draw_charger(GContext *ctx, int x, GTextAlignment align) {
  // AC_ROW: 0 = auto (show when the station has one), 1 = always, 2 = never.
  bool present = s_data.ac_state != 0;
  if (s_data.ac_row == 2) return;
  if (!present && s_data.ac_row != 1) return;

  char value[16];

  draw_label(ctx, GRect(x, EV_LABEL_Y, COL_W, 18), align, "EV CHARGER", label_colour());

  // No state word: a charger only ever draws, so the figure says it. 0.00 kW is idle.
  fmt_kw(value, sizeof(value), s_data.ac_state == 2 ? s_data.ac_w : 0);
  draw_value(ctx, GRect(x, EV_VALUE_Y, COL_W, 30), align, value, "kW",
             value_colour(FIG_EV));
}

static void draw_figures(GContext *ctx, GRect b) {
  char value[16];
  bool mirrored = s_data.layout == 1;

  // The values column is on the right by default and swaps to the left when mirrored.
  // SOLAR and EV sit beside the house; GRID, HOME and BATTERY are boxed into the
  // other column's cells.
  int side_x = mirrored ? COL_R_X : COL_L_X;
  GTextAlignment side_align = mirrored ? GTextAlignmentRight : GTextAlignmentLeft;
  int main_x = mirrored ? COL_L_X : COL_R_X;
  GTextAlignment main_align = mirrored ? GTextAlignmentLeft : GTextAlignmentRight;
  int side_value_x = mirrored ? side_x + 2 : side_x - 2;
  int main_value_x = main_x;

  // --- row 1: solar and grid ------------------------------------------------
  if (s_data.show_solar) {
    draw_label(ctx, GRect(side_x, ROW1_LABEL_Y, COL_W, 18), side_align, "SOLAR", label_colour());
    fmt_kw(value, sizeof(value), s_data.solar_w);
    draw_value(ctx, GRect(side_value_x, ROW1_VALUE_Y, COL_W, 34), side_align, value, "kW",
               value_colour(FIG_SOLAR));
  }

  // GRID is a two-line cell, so the direction cannot be a word: it is the sign on the
  // number, "+" exporting and "-" importing. At zero there is nothing to say.
  if (s_data.show_grid) {
    draw_label(ctx, GRect(main_x, GRID_LABEL_Y, COL_W, 18), main_align, "GRID", label_colour());
    // Display sign is opposite the data contract: on the watch + means exporting to
    // the grid and - means importing from it. GRID_W stays +import / -export.
    int grid_shown = -s_data.grid_w;
    if (grid_shown > 0) {
      char mag[8];
      fmt_kw(mag, sizeof(mag), grid_shown);
      snprintf(value, sizeof(value), "+%s", mag);
    } else {
      fmt_kw(value, sizeof(value), grid_shown);
    }
    draw_value(ctx, GRect(main_value_x, GRID_VALUE_Y, COL_W, 30), main_align, value, "kW",
               value_colour(FIG_GRID));
  }

  // --- middle row: the house, and the home load ----------------------------
  if (s_data.show_house && s_house) {
    int hx = mirrored ? b.size.w - HOUSE_X - 72 : HOUSE_X;
    graphics_draw_bitmap_in_rect(ctx, s_house, GRect(hx, HOUSE_Y, 72, 72));
  }

  if (s_data.show_home) {
    draw_label(ctx, GRect(main_x, HOME_LABEL_Y, COL_W, 18), main_align, "HOME", label_colour());
    fmt_kw(value, sizeof(value), s_data.home_w);
    draw_value(ctx, GRect(main_value_x, HOME_VALUE_Y, COL_W, 30), main_align, value, "kW",
               value_colour(FIG_HOME));
  }

  // --- bottom row: the charger, and the battery ----------------------------
  draw_charger(ctx, side_value_x, side_align);

  // The battery owns the tall cell, but the extra height is padding, not a fourth line:
  // direction is the sign, the same notation GRID uses.
  if (s_data.show_battery) {
    draw_label(ctx, GRect(main_x, BATT_LABEL_Y, COL_W, 18), main_align, "BATTERY", label_colour());

    if (s_data.batt_w > 0) {
      char mag[8];
      fmt_kw(mag, sizeof(mag), s_data.batt_w);
      snprintf(value, sizeof(value), "+%s", mag);
    } else {
      fmt_kw(value, sizeof(value), s_data.batt_w);
    }
    draw_value(ctx, GRect(main_value_x, BATT_VALUE_Y, COL_W, 30), main_align, value, "kW",
               value_colour(FIG_BATT));

    // The state of charge, at the same weight as the power figure: it is the number
    // people actually look at, and 28 pt leaves no room for a separate label beside it.
    // The "%" is set as a unit at the same 18 pt grey as "kW", so the two figures in the
    // cell are typeset identically: big white number, small grey unit.
    if (s_data.show_soc) {
      snprintf(value, sizeof(value), "%d.%d", s_data.soc_tenths / 10, s_data.soc_tenths % 10);
      draw_value(ctx, GRect(main_value_x, BATT_SOC_Y, COL_W, 30), main_align, value, "%",
                 value_colour(FIG_BATT));
    }
  }
}

// --- energy statistics drawing ----------------------------------------------

static const char *stats_range_name(int range) {
  switch (range) {
    case 2: return "WEEK";
    case 3: return "MONTH";
    case 4: return "YEAR";
    case 5: return "LIFETIME";
    default: return "DAY";
  }
}

static const char *stats_view_name(int view) {
  switch (view) {
    case VIEW_SOLAR: return "SOLAR OUT";
    case VIEW_BATTERY: return "BATTERY OUT";
    case VIEW_GRID: return "GRID IN";
    default: return "ENERGY";
  }
}

static void draw_chevron_down(GContext *ctx, int cx, int cy, int half_w, int half_h, int stroke, GColor color) {
  graphics_context_set_stroke_color(ctx, color);
  graphics_context_set_stroke_width(ctx, stroke);
  graphics_draw_line(ctx, GPoint(cx - half_w, cy - half_h), GPoint(cx, cy + half_h));
  graphics_draw_line(ctx, GPoint(cx, cy + half_h), GPoint(cx + half_w, cy - half_h));
}

static int stats_view_max(void) {
  int m = 0;
  if (s_stats.view == VIEW_TOTALS) {
    int v[] = {s_stats.solar, s_stats.batt_out, s_stats.grid_in, s_stats.home,
               s_stats.batt_in, s_stats.has_ev ? s_stats.ev : 0, s_stats.grid_out};
    for (unsigned i = 0; i < sizeof(v) / sizeof(v[0]); i++)
      if (v[i] > m) m = v[i];
  } else if (s_stats.view == VIEW_SOLAR) {
    int v[] = {s_stats.solar, s_stats.solar_home, s_stats.solar_batt, s_stats.has_ev ? s_stats.solar_ev : 0,
               s_stats.solar_grid};
    for (unsigned i = 0; i < sizeof(v) / sizeof(v[0]); i++)
      if (v[i] > m) m = v[i];
  } else if (s_stats.view == VIEW_BATTERY) {
    int v[] = {s_stats.batt_out, s_stats.batt_home, s_stats.has_ev ? s_stats.batt_ev : 0, s_stats.batt_grid};
    for (unsigned i = 0; i < sizeof(v) / sizeof(v[0]); i++)
      if (v[i] > m) m = v[i];
  } else {
    int v[] = {s_stats.grid_in, s_stats.grid_home, s_stats.grid_batt, s_stats.has_ev ? s_stats.grid_ev : 0};
    for (unsigned i = 0; i < sizeof(v) / sizeof(v[0]); i++)
      if (v[i] > m) m = v[i];
  }
  return m;
}

/** Always kWh; the cloud's unit is kWh. Long Year/Lifetime figures just use the 18 pt face. */
static void fmt_energy(char *buf, size_t len, int hkwh) {
  if (hkwh < 0) hkwh = 0;
  snprintf(buf, len, "%d.%02d", hkwh / 100, hkwh % 100);
}

/** One font for every value on the page, chosen so the widest kWh figure fits its column. */
static bool stats_small_values(void) {
  char v[24];
  fmt_energy(v, sizeof(v), stats_view_max());
  int w = s_stats.view == VIEW_TOTALS ? ST_COL_W : ST_FULL_W;
  return text_width(v, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD)) > w;
}

static void fmt_pct(char *buf, size_t len, int value, int total) {
  if (total <= 0) {
    snprintf(buf, len, "0.0%%");
    return;
  }
  long long t = ((long long)value * 1000 + total / 2) / total;
  if (t < 0) t = 0;
  if (t > 1000) t = 1000;
  snprintf(buf, len, "%d.%d%%", (int)(t / 10), (int)(t % 10));
}

static void draw_energy_value(GContext *ctx, int x, int y, int w, const char *text, GColor color, bool small) {
  GFont f = fonts_get_system_font(small ? FONT_KEY_GOTHIC_18_BOLD : FONT_KEY_GOTHIC_24_BOLD);
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, f, GRect(x, y, w + 2, 30), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentLeft, NULL);
}

/** Label + share on one line, value beneath. The column header carries kWh. */
static void draw_stat_cell(GContext *ctx, int x, int y, int w, const char *label, int value, int total,
                           GColor color, bool small) {
  GFont lf = font_label();
  char pct[12];
  fmt_pct(pct, sizeof(pct), value, total);
  int pw = text_width(pct, lf);
  int lw = text_width(label, lf);

  draw_label(ctx, GRect(x, y, w, 18), GTextAlignmentLeft, label, label_colour());
  if (lw + pw + 4 <= w) {
    graphics_context_set_text_color(ctx, label_colour());
    graphics_draw_text(ctx, pct, lf, GRect(x, y, w, 18), GTextOverflowModeTrailingEllipsis,
                       GTextAlignmentRight, NULL);
  }

  char v[16];
  fmt_energy(v, sizeof(v), value);
  draw_energy_value(ctx, x, y + 15, w, v, color, small);
}

static void draw_stats_header(GContext *ctx, GRect b) {
  graphics_context_set_text_color(ctx, header_colour());
  graphics_draw_text(ctx, stats_view_name(s_stats.view), font_label_bold(),
                     GRect(COL_L_X, 1, 112, HEADER_H), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentLeft, NULL);

  const char *range = stats_range_name(s_stats.range);
  GFont f = font_label_bold();
  int rw = text_width(range, f);
  int x = b.size.w - COL_L_X - rw - 10;
  graphics_draw_text(ctx, range, f, GRect(x, 1, rw + 2, HEADER_H), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentLeft, NULL);
  draw_chevron_down(ctx, b.size.w - COL_L_X - 3, 7, 3, 2, 1, header_colour());
}

static void draw_stats_date(GContext *ctx, GRect b) {
  if (!s_stats.title[0]) return;
  GFont f = font_label_bold();
  GFont big = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  if (text_width(s_stats.title, big) <= b.size.w - 16) f = big;
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, s_stats.title, f, GRect(8, ST_DATE_Y, b.size.w - 16, 24),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void draw_stats_message(GContext *ctx, const char *title, const char *line1, const char *line2) {
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, title, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(0, 86, 200, 24), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  graphics_context_set_text_color(ctx, GColorLightGray);
  if (line1) {
    graphics_draw_text(ctx, line1, font_label(), GRect(12, 114, 176, 18),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  }
  if (line2) {
    graphics_draw_text(ctx, line2, font_label(), GRect(12, 132, 176, 18),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  }
}

static void draw_stats_error(GContext *ctx) {
  const char *title;
  const char *line1;
  const char *line2;
  switch (s_stats.err) {
    case 1:
      title = "SIGN IN FAILED";
      line1 = "Check the email and password";
      line2 = "in the app settings";
      break;
    case 3:
      title = "RATE LIMITED";
      line1 = "Sigen Cloud asked us to slow down";
      line2 = "Try again in a few minutes";
      break;
    case 4:
      title = "BAD DATA";
      line1 = "Couldn't read statistics";
      line2 = "for this period";
      break;
    case 5:
      title = "NOT SET UP";
      line1 = "Add your Sigen Cloud login";
      line2 = "in the app settings";
      break;
    case 2:
    default:
      title = "OFFLINE";
      line1 = "Can't reach Sigen Cloud";
      line2 = "from the phone right now";
      break;
  }
  draw_stats_message(ctx, title, line1, line2);
}

static void draw_stats_totals(GContext *ctx, bool small) {
  int left_total = s_stats.solar + s_stats.batt_out + s_stats.grid_in;
  int right_total = s_stats.home + s_stats.batt_in + (s_stats.has_ev ? s_stats.ev : 0) + s_stats.grid_out;

  draw_stat_cell(ctx, ST_LEFT_X, ST_ROWS_Y, ST_COL_W, "SOLAR", s_stats.solar, left_total,
                 value_colour(FIG_SOLAR), small);
  draw_stat_cell(ctx, ST_LEFT_X, ST_ROWS_Y + ST_ROW_H, ST_COL_W, "BATTERY", s_stats.batt_out, left_total,
                 value_colour(FIG_BATT), small);
  draw_stat_cell(ctx, ST_LEFT_X, ST_ROWS_Y + 2 * ST_ROW_H, ST_COL_W, "GRID", s_stats.grid_in, left_total,
                 value_colour(FIG_GRID), small);

  int row = 0;
  draw_stat_cell(ctx, ST_RIGHT_X, ST_ROWS_Y + row * ST_ROW_H, ST_COL_W, "HOME", s_stats.home, right_total,
                 value_colour(FIG_HOME), small);
  row++;
  draw_stat_cell(ctx, ST_RIGHT_X, ST_ROWS_Y + row * ST_ROW_H, ST_COL_W, "BATTERY", s_stats.batt_in, right_total,
                 value_colour(FIG_BATT), small);
  row++;
  if (s_stats.has_ev) {
    draw_stat_cell(ctx, ST_RIGHT_X, ST_ROWS_Y + row * ST_ROW_H, ST_COL_W, "EV", s_stats.ev, right_total,
                   value_colour(FIG_EV), small);
    row++;
  }
  draw_stat_cell(ctx, ST_RIGHT_X, ST_ROWS_Y + row * ST_ROW_H, ST_COL_W, "GRID", s_stats.grid_out, right_total,
                 value_colour(FIG_GRID), small);
}

static void draw_stats_breakdown(GContext *ctx, bool small) {
  const char *labels[4];
  int values[4];
  int figures[4];
  int n = 0;
  int total = 0;

  if (s_stats.view == VIEW_SOLAR) {
    total = s_stats.solar;
    labels[n] = "HOME"; values[n] = s_stats.solar_home; figures[n++] = FIG_HOME;
    labels[n] = "BATTERY"; values[n] = s_stats.solar_batt; figures[n++] = FIG_BATT;
    if (s_stats.has_ev) { labels[n] = "EV CHARGER"; values[n] = s_stats.solar_ev; figures[n++] = FIG_EV; }
    labels[n] = "GRID"; values[n] = s_stats.solar_grid; figures[n++] = FIG_GRID;
  } else if (s_stats.view == VIEW_BATTERY) {
    total = s_stats.batt_out;
    labels[n] = "HOME"; values[n] = s_stats.batt_home; figures[n++] = FIG_HOME;
    if (s_stats.has_ev) { labels[n] = "EV CHARGER"; values[n] = s_stats.batt_ev; figures[n++] = FIG_EV; }
    labels[n] = "GRID"; values[n] = s_stats.batt_grid; figures[n++] = FIG_GRID;
  } else {
    total = s_stats.grid_in;
    labels[n] = "HOME"; values[n] = s_stats.grid_home; figures[n++] = FIG_HOME;
    labels[n] = "BATTERY"; values[n] = s_stats.grid_batt; figures[n++] = FIG_BATT;
    if (s_stats.has_ev) { labels[n] = "EV CHARGER"; values[n] = s_stats.grid_ev; figures[n++] = FIG_EV; }
  }

  for (int i = 0; i < n; i++) {
    draw_stat_cell(ctx, ST_LEFT_X, ST_ROWS_Y + i * ST_ROW_H, ST_FULL_W, labels[i], values[i], total,
                   value_colour(figures[i]), small);
  }
}

static void draw_stats_body(GContext *ctx, GRect b) {
  if (s_stats.state == STATS_LOADING) {
    draw_stats_message(ctx, "LOADING", "Fetching energy statistics", NULL);
    return;
  }
  if (s_stats.state == STATS_EMPTY) {
    draw_stats_message(ctx, "NO DATA", "Nothing recorded for this period", NULL);
    return;
  }
  if (s_stats.state == STATS_ERROR) {
    draw_stats_error(ctx);
    return;
  }
  if (s_stats.state != STATS_DATA) return;

  bool small = stats_small_values();

  if (s_stats.view == VIEW_TOTALS) {
    draw_label(ctx, GRect(ST_LEFT_X, ST_COLHDR_Y, ST_COL_W, 18), GTextAlignmentLeft, "FROM  kWh",
               label_colour());
    draw_label(ctx, GRect(ST_RIGHT_X, ST_COLHDR_Y, ST_COL_W, 18), GTextAlignmentLeft, "TO  kWh",
               label_colour());
    draw_stats_totals(ctx, small);
  } else {
    draw_label(ctx, GRect(ST_LEFT_X, ST_COLHDR_Y, ST_FULL_W, 18), GTextAlignmentLeft, "DESTINATION",
               label_colour());
    draw_label(ctx, GRect(ST_LEFT_X, ST_COLHDR_Y, ST_FULL_W, 18), GTextAlignmentRight, "kWh", label_colour());
    draw_stats_breakdown(ctx, small);
  }
}

static void draw_stats_menu(GContext *ctx, GRect b) {
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  graphics_context_set_text_color(ctx, header_colour());
  graphics_draw_text(ctx, "TIME PERIOD", font_label_bold(), GRect(COL_L_X, 8, 150, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

  static const char *names[] = {"Day", "Week", "Month", "Year", "Lifetime"};
  for (int i = 0; i < 5; i++) {
    GRect row = GRect(8, 36 + i * 30, b.size.w - 16, 28);
    bool selected = i == s_stats.menu_sel;
    if (selected) {
      graphics_context_set_fill_color(ctx, GColorDarkGray);
      graphics_fill_rect(ctx, row, 4, GCornersAll);
    }
    graphics_context_set_text_color(ctx, selected ? GColorWhite : label_colour());
    graphics_draw_text(ctx, names[i], fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                       GRect(row.origin.x + 10, row.origin.y + 3, row.size.w - 20, 24),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  }

  graphics_context_set_text_color(ctx, label_colour());
  graphics_draw_text(ctx, "SELECT: CHOOSE   BACK: CANCEL", font_label(), GRect(0, 199, b.size.w, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void draw_stats(GContext *ctx, GRect b) {
  draw_stats_header(ctx, b);
  if (s_data.show_lines) {
    graphics_context_set_stroke_color(ctx, line_colour());
    graphics_context_set_stroke_width(ctx, 1);
    graphics_draw_line(ctx, GPoint(0, HEADER_H), GPoint(b.size.w, HEADER_H));
    graphics_draw_line(ctx, GPoint(0, ST_RULE2_Y), GPoint(b.size.w, ST_RULE2_Y));
  }
  draw_stats_date(ctx, b);
  draw_stats_body(ctx, b);

  if (s_stats.menu_open) draw_stats_menu(ctx, b);
}

/** Bottom-centre chevron on My Home: a quiet hint that there are pages below. */
static void draw_more_hint(GContext *ctx, GRect b) {
  int cx = b.size.w / 2;
  // Break the centre column rule around the chevron rather than drawing on top of it.
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, GRect(cx - 6, 217, 12, 11), 0, GCornerNone);
  draw_chevron_down(ctx, cx, 221, 4, 2, 2, line_colour());
}

static void layer_update_proc(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);

  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  if (s_stats.active) {
    draw_stats(ctx, b);
    return;
  }

  draw_header(ctx, b);

  if (!s_data.have_data) {
    draw_setup_screen(ctx, b);
    return;
  }

  draw_section_lines(ctx, b);
  draw_figures(ctx, b);
  draw_more_hint(ctx, b);
}

// --- messaging --------------------------------------------------------------

static void request_refresh(void) {
  DictionaryIterator *iter;
  if (app_message_outbox_begin(&iter) != APP_MSG_OK) return;
  dict_write_int32(iter, MESSAGE_KEY_REQ_REFRESH, 1);
  app_message_outbox_send();
}

static void request_stats(int req, int range) {
  DictionaryIterator *iter;
  if (app_message_outbox_begin(&iter) != APP_MSG_OK) return;
  dict_write_int32(iter, MESSAGE_KEY_STATS_REQ, req);
  if (range > 0) dict_write_int32(iter, MESSAGE_KEY_STATS_RANGE, range);
  app_message_outbox_send();
}

static int tuple_int(Tuple *t) {
  if (!t) return 0;
  switch (t->type) {
    case TUPLE_INT:
    case TUPLE_UINT:
      return t->value->int32 ? t->value->int32 : (int)t->value->uint32;
    case TUPLE_CSTRING:
      return atoi(t->value->cstring);
    default:
      return t->value->int32;
  }
}

static void inbox_received(DictionaryIterator *iter, void *context) {
  Tuple *t;

  // The phone says "you are back on My Home" when Up is pressed on the newest page.
  if ((t = dict_find(iter, MESSAGE_KEY_STATS_LEAVE))) {
    s_stats.active = false;
    s_stats.menu_open = false;
    layer_mark_dirty(s_layer);
    return;
  }

  // Statistics payloads live beside the home payload instead of clearing it, so leaving
  // the statistics screen instantly reveals the last My Home figures.
  if (dict_find(iter, MESSAGE_KEY_STATS_PAGE)) {
    s_stats.active = true;
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_RANGE))) {
      int r = tuple_int(t);
      if (r >= 1 && r <= 5) s_stats.range = r;
    }
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_STATE))) s_stats.state = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_ERR))) s_stats.err = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_HAS_EV))) s_stats.has_ev = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_TITLE)) && t->type == TUPLE_CSTRING) {
      snprintf(s_stats.title, sizeof(s_stats.title), "%s", t->value->cstring);
    } else {
      s_stats.title[0] = '\0';
    }
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_SOLAR))) s_stats.solar = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_BATT_OUT))) s_stats.batt_out = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_GRID_IN))) s_stats.grid_in = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_HOME))) s_stats.home = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_BATT_IN))) s_stats.batt_in = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_EV))) s_stats.ev = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_GRID_OUT))) s_stats.grid_out = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_SOLAR_HOME))) s_stats.solar_home = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_SOLAR_BATT))) s_stats.solar_batt = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_SOLAR_EV))) s_stats.solar_ev = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_SOLAR_GRID))) s_stats.solar_grid = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_BATT_HOME))) s_stats.batt_home = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_BATT_EV))) s_stats.batt_ev = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_BATT_GRID))) s_stats.batt_grid = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_GRID_HOME))) s_stats.grid_home = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_GRID_BATT))) s_stats.grid_batt = tuple_int(t);
    if ((t = dict_find(iter, MESSAGE_KEY_STATS_GRID_EV))) s_stats.grid_ev = tuple_int(t);
    layer_mark_dirty(s_layer);
    return;
  }

  if ((t = dict_find(iter, MESSAGE_KEY_SOLAR_W))) s_data.solar_w = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_HOME_W))) s_data.home_w = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_GRID_W))) s_data.grid_w = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_BATT_W))) s_data.batt_w = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_BATT_SOC))) s_data.soc_tenths = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_AC_W))) s_data.ac_w = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_AC_STATE))) s_data.ac_state = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_STATION_STATUS))) s_data.station_status = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_ON_GRID))) s_data.on_grid = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_ERR))) s_data.err = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_CACHED))) s_data.cached = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_STALE_MIN))) s_data.stale_min = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_STATUS))) s_data.show_status = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_LINES))) s_data.show_lines = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_AC_ROW))) s_data.ac_row = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_SOC_BAR))) s_data.show_soc = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_LAYOUT))) s_data.layout = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_HOUSE))) s_data.show_house = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_SOLAR))) s_data.show_solar = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_GRID))) s_data.show_grid = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_HOME))) s_data.show_home = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_SHOW_BATTERY))) s_data.show_battery = tuple_int(t);
  if ((t = dict_find(iter, MESSAGE_KEY_THEME))) s_data.theme = tuple_int(t);

  // Only a payload with a timestamp counts as data; an error reply carries an error
  // code and settings, and must not be drawn as a row of zeroes.
  if ((t = dict_find(iter, MESSAGE_KEY_UPDATED_AT))) {
    s_data.updated_at = (time_t)tuple_int(t);
    s_data.have_data = true;
  }

  layer_mark_dirty(s_layer);
}

static void tick_handler(struct tm *tick_time, TimeUnits units_changed) {
  // Keeps "12m OLD" honest without another round trip.
  layer_mark_dirty(s_layer);
}

static void select_click_handler(ClickRecognizerRef recognizer, void *context) {
  if (s_stats.menu_open) {
    int range = s_stats.menu_sel + 1;
    s_stats.menu_open = false;
    s_stats.range = range;
    s_stats.state = STATS_LOADING;
    s_stats.title[0] = '\0';
    layer_mark_dirty(s_layer);
    request_stats(3, range);
    return;
  }
  if (s_stats.active) {
    s_stats.menu_open = true;
    s_stats.menu_sel = s_stats.range - 1;
    if (s_stats.menu_sel < 0) s_stats.menu_sel = 0;
    if (s_stats.menu_sel > 4) s_stats.menu_sel = 4;
    layer_mark_dirty(s_layer);
    return;
  }
  request_refresh();
}

static void select_long_handler(ClickRecognizerRef recognizer, void *context) {
  // Hold Select to cycle Totals -> Solar out -> Battery out -> Grid in.
  if (!s_stats.active || s_stats.menu_open) return;
  s_stats.view = (s_stats.view + 1) % 4;
  layer_mark_dirty(s_layer);
}

static void down_click_handler(ClickRecognizerRef recognizer, void *context) {
  if (s_stats.menu_open) {
    s_stats.menu_sel = (s_stats.menu_sel + 1) % 5;
    layer_mark_dirty(s_layer);
    return;
  }
  if (s_stats.active) {
    request_stats(2, 0); // one period older
    return;
  }
  // Enter statistics at the newest page of the remembered range.
  s_stats.active = true;
  s_stats.menu_open = false;
  s_stats.state = STATS_LOADING;
  s_stats.title[0] = '\0';
  if (s_stats.range < 1 || s_stats.range > 5) s_stats.range = 1;
  layer_mark_dirty(s_layer);
  request_stats(0, 0);
}

static void up_click_handler(ClickRecognizerRef recognizer, void *context) {
  if (s_stats.menu_open) {
    s_stats.menu_sel = (s_stats.menu_sel + 4) % 5;
    layer_mark_dirty(s_layer);
    return;
  }
  if (s_stats.active) request_stats(1, 0); // newer page, or back to My Home
}

static void back_click_handler(ClickRecognizerRef recognizer, void *context) {
  if (s_stats.menu_open) {
    s_stats.menu_open = false;
    layer_mark_dirty(s_layer);
    return;
  }
  window_stack_pop(true);
}

static void click_config_provider(void *context) {
  window_single_click_subscribe(BUTTON_ID_UP, up_click_handler);
  window_single_click_subscribe(BUTTON_ID_DOWN, down_click_handler);
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click_handler);
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, select_long_handler, NULL);
  window_single_click_subscribe(BUTTON_ID_BACK, back_click_handler);
}

// --- lifecycle --------------------------------------------------------------

static void window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_layer = layer_create(layer_get_bounds(root));
  layer_set_update_proc(s_layer, layer_update_proc);
  layer_add_child(root, s_layer);

  s_house = gbitmap_create_with_resource(RESOURCE_ID_IMG_HOUSE);
}

static void window_unload(Window *window) {
  gbitmap_destroy(s_house);
  layer_destroy(s_layer);
}

static void init(void) {
  // The statistics payload is the larger one: about 300 bytes with its title. Give
  // the inbox 512 bytes so the home payload and the stats payload both fit whole.
  app_message_register_inbox_received(inbox_received);
  app_message_open(512, 256);

  s_stats.range = 1;
  s_stats.view = VIEW_TOTALS;

  s_data.stale_min = 15;
  s_data.show_status = 1;
  s_data.show_lines = 1;
  s_data.show_soc = 1;
  s_data.layout = 0;
  s_data.show_house = 1;
  s_data.show_solar = 1;
  s_data.show_grid = 1;
  s_data.show_home = 1;
  s_data.show_battery = 1;
  s_data.theme = THEME_CLASSIC;

  s_window = window_create();
  window_set_background_color(s_window, GColorBlack);
  window_set_click_config_provider(s_window, click_config_provider);
  window_set_window_handlers(s_window, (WindowHandlers){
                                          .load = window_load,
                                          .unload = window_unload,
                                      });
  window_stack_push(s_window, true);

  tick_timer_service_subscribe(MINUTE_UNIT, tick_handler);
  request_refresh();
}

static void deinit(void) {
  tick_timer_service_unsubscribe();
  window_destroy(s_window);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
