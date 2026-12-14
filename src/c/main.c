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
  int ac_row;
  time_t updated_at;
  bool have_data;
} SigenData;

static SigenData s_data;
static Window *s_window;
static Layer *s_layer;
static GBitmap *s_house;

// --- layout -----------------------------------------------------------------

#define COL_L_X 8
#define COL_R_X 104
#define COL_W 88

#define HEADER_H 18
#define GRID_COL_X 100

// The right column is divided by what each cell holds. GRID and HOME are two-line
// cells of equal height (56 px each, like SOLAR); the battery takes the remaining 98 px,
// which is what lets it carry four lines on even padding. The left column has no rules,
// so its cells do not have to agree with these heights.
#define ROW_DIV_1_Y 74
#define ROW_DIV_2_Y 130

#define ROW1_LABEL_Y 22
#define ROW1_VALUE_Y 38

// Right column, top cell: GRID. Two lines in 56 px; direction is the sign on the
// number, which is the only way it fits without a third line.
#define GRID_LABEL_Y 22
#define GRID_VALUE_Y 38

// Right column, middle cell: HOME. Two lines in 56 px.
#define HOME_LABEL_Y 78
#define HOME_VALUE_Y 94

// Right column, bottom cell: BATTERY. Four lines in 98 px, 8 px apart.
#define BATT_LABEL_Y 133
#define BATT_VALUE_Y 145
#define BATT_SOC_Y 173
#define BATT_STATE_Y 206

// Left column, bottom cell: the charger. Three lines in the 76 px under the house.
#define EV_LABEL_Y 156
#define EV_VALUE_Y 170
#define EV_STATE_Y 205
#define HOUSE_X 14
#define HOUSE_Y 76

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
    graphics_context_set_text_color(ctx, GColorLightGray);
    graphics_draw_text(ctx, unit, small, GRect(x + vw + gap, box.origin.y + 12, uw + 16, 22),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  }
}

static void draw_label(GContext *ctx, GRect box, GTextAlignment align, const char *text, GColor color) {
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, font_label(), GRect(box.origin.x, box.origin.y, box.size.w, 18),
                     GTextOverflowModeTrailingEllipsis, align, NULL);
}

static void draw_state(GContext *ctx, GRect box, GTextAlignment align, const char *text, GColor color) {
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, font_label_bold(), GRect(box.origin.x, box.origin.y, box.size.w, 18),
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
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, "MY HOME", font_label_bold(), GRect(COL_L_X, 1, 90, HEADER_H),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

  // Before any data has arrived the grid state is unknown, not "off grid" — the
  // centred message is doing the talking, so leave the pill empty.
  if (!s_data.have_data) return;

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
  graphics_context_set_stroke_color(ctx, GColorDarkGray);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_line(ctx, GPoint(0, HEADER_H), GPoint(b.size.w, HEADER_H));
  graphics_draw_line(ctx, GPoint(GRID_COL_X, HEADER_H), GPoint(GRID_COL_X, b.size.h));
  graphics_draw_line(ctx, GPoint(GRID_COL_X, ROW_DIV_1_Y), GPoint(b.size.w, ROW_DIV_1_Y));
  graphics_draw_line(ctx, GPoint(GRID_COL_X, ROW_DIV_2_Y), GPoint(b.size.w, ROW_DIV_2_Y));
}

static void draw_charger(GContext *ctx, GRect b);

static void draw_figures(GContext *ctx, GRect b) {
  char value[16];

  // --- row 1: solar and home ----------------------------------------------
  draw_label(ctx, GRect(COL_L_X, ROW1_LABEL_Y, COL_W, 18), GTextAlignmentLeft, "SOLAR",
             GColorLightGray);
  fmt_kw(value, sizeof(value), s_data.solar_w);
  draw_value(ctx, GRect(COL_L_X - 2, ROW1_VALUE_Y, COL_W, 34), GTextAlignmentLeft, value, "kW",
             GColorWhite);

  // GRID is a two-line cell, so the direction cannot be a word: it is the sign on the
  // number, "+" importing and "-" exporting. At zero there is nothing to say.
  draw_label(ctx, GRect(COL_R_X, GRID_LABEL_Y, COL_W, 18), GTextAlignmentRight, "GRID",
             GColorLightGray);
  if (s_data.grid_w > 0) {
    char mag[8];
    fmt_kw(mag, sizeof(mag), s_data.grid_w);
    snprintf(value, sizeof(value), "+%s", mag);
  } else {
    fmt_kw(value, sizeof(value), s_data.grid_w);
  }
  draw_value(ctx, GRect(COL_R_X, GRID_VALUE_Y, COL_W, 30), GTextAlignmentRight, value, "kW",
             GColorWhite);

  // --- middle row: the house, and the home load ----------------------------
  if (s_house) {
    graphics_draw_bitmap_in_rect(ctx, s_house, GRect(HOUSE_X, HOUSE_Y, 72, 72));
  }

  draw_label(ctx, GRect(COL_R_X, HOME_LABEL_Y, COL_W, 18), GTextAlignmentRight, "HOME",
             GColorLightGray);
  fmt_kw(value, sizeof(value), s_data.home_w);
  draw_value(ctx, GRect(COL_R_X, HOME_VALUE_Y, COL_W, 30), GTextAlignmentRight, value, "kW",
             GColorWhite);

  // --- bottom row: the charger, and the battery ----------------------------
  draw_charger(ctx, b);

  // The battery owns the tall cell, so it carries four lines: power, state of charge,
  // and the direction as a word again. Unsigned, because the word says it in English.
  draw_label(ctx, GRect(COL_R_X, BATT_LABEL_Y, COL_W, 18), GTextAlignmentRight, "BATTERY",
             GColorLightGray);

  fmt_kw(value, sizeof(value), s_data.batt_w < 0 ? -s_data.batt_w : s_data.batt_w);
  draw_value(ctx, GRect(COL_R_X, BATT_VALUE_Y, COL_W, 30), GTextAlignmentRight, value, "kW",
             GColorWhite);

  // The state of charge, at the same weight as the power figure: it is the number
  // people actually look at, and 28 pt leaves no room for a separate label beside it.
  // The "%" is set as a unit at the same 18 pt grey as "kW", so the two figures in the
  // cell are typeset identically: big white number, small grey unit.
  snprintf(value, sizeof(value), "%d.%d", s_data.soc_tenths / 10, s_data.soc_tenths % 10);
  draw_value(ctx, GRect(COL_R_X, BATT_SOC_Y, COL_W, 30), GTextAlignmentRight, value, "%",
             GColorWhite);

  if (s_data.batt_w < 0) {
    draw_state(ctx, GRect(COL_R_X, BATT_STATE_Y, COL_W, 18), GTextAlignmentRight, "DISCHARGING",
               GColorMintGreen);
  } else if (s_data.batt_w > 0) {
    draw_state(ctx, GRect(COL_R_X, BATT_STATE_Y, COL_W, 18), GTextAlignmentRight, "CHARGING",
               GColorPictonBlue);
  }
}

static void draw_charger(GContext *ctx, GRect b) {
  // AC_ROW: 0 = auto (show when the station has one), 1 = always, 2 = never.
  bool present = s_data.ac_state != 0;
  if (s_data.ac_row == 2) return;
  if (!present && s_data.ac_row != 1) return;

  char value[16];

  draw_label(ctx, GRect(COL_L_X, EV_LABEL_Y, COL_W, 18), GTextAlignmentLeft, "EV CHARGER",
             GColorLightGray);

  if (s_data.ac_state == 2) {
    fmt_kw(value, sizeof(value), s_data.ac_w);
    draw_value(ctx, GRect(COL_L_X - 2, EV_VALUE_Y, COL_W, 30), GTextAlignmentLeft, value, "kW",
               GColorWhite);
    draw_state(ctx, GRect(COL_L_X, EV_STATE_Y, COL_W, 18), GTextAlignmentLeft, "CHARGING",
               GColorGreen);
  } else {
    draw_value(ctx, GRect(COL_L_X - 2, EV_VALUE_Y, COL_W, 30), GTextAlignmentLeft, "0.00", "kW",
               GColorWhite);
    draw_state(ctx, GRect(COL_L_X, EV_STATE_Y, COL_W, 18), GTextAlignmentLeft, "IDLE",
               GColorDarkGray);
  }
}

static void layer_update_proc(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);

  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  draw_header(ctx, b);

  if (!s_data.have_data) {
    draw_setup_screen(ctx, b);
    return;
  }

  draw_section_lines(ctx, b);
  draw_figures(ctx, b);
}

// --- messaging --------------------------------------------------------------

static void request_refresh(void) {
  DictionaryIterator *iter;
  if (app_message_outbox_begin(&iter) != APP_MSG_OK) return;
  dict_write_int32(iter, MESSAGE_KEY_REQ_REFRESH, 1);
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
  request_refresh();
}

static void click_config_provider(void *context) {
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click_handler);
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
  // Nineteen int tuples plus the dictionary header is ~230 bytes, so give the inbox
  // real headroom rather than landing one field away from a truncated message.
  app_message_open(512, 256);
  app_message_register_inbox_received(inbox_received);

  s_data.stale_min = 15;
  s_data.show_status = 1;
  s_data.show_lines = 1;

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
