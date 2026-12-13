#!/usr/bin/env python3
"""
Icon generator for Sigenwatch.

Deliberately NOT Sigenergy's app icon: that mark is their trademark, this is an
unaffiliated client, and the whole point of this exercise is to make that obvious.

Two sources of artwork:
  assets/icon-source.png   the painted isometric scene, used for the store icons when
                           present (auto-cropped to the art, centred on its own
                           background, downscaled smoothly)
  the drawn house          fallback for the store icons, and always the launcher glyph:
                           at 25x25 in 1-bit a painted scene becomes a blob, so the
                           launcher keeps the simple silhouette

Produces:
  resources/images/menu_icon.png   25x25, 1-bit, white on transparent (launcher)
  store/icon_small.png             80x80, colour (app store listing)
  store/icon_large.png             144x144, colour (app store listing)

The launcher glyph is never generated from the painted source: at 25x25 in one bit the
scene becomes an unreadable blob (it was tried, and it was).

Run:  python3 tools/gen_icons.py
"""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

from gen_house import BLACK, render_house

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "icon-source.png"

CARD = (26, 30, 36)
CARD_EDGE = (52, 58, 68)


# --- source art -------------------------------------------------------------


def art_from_source():
    """Crop the painted scene to its artwork and centre it on a square of its own
    background colour, with an 8% margin."""
    img = Image.open(SOURCE).convert("RGB")
    bg = img.getpixel((0, 0))

    diff = ImageChops.difference(img, Image.new("RGB", img.size, bg)).convert("L")
    box = diff.point(lambda v: 255 if v > 12 else 0).getbbox()
    if box is None:
        return img

    art = img.crop(box)
    side = max(art.size)
    pad = int(side * 0.08)
    canvas = Image.new("RGB", (side + 2 * pad, side + 2 * pad), bg)
    canvas.paste(art, ((canvas.width - art.width) // 2, (canvas.height - art.height) // 2))
    return canvas


# --- launcher icon ----------------------------------------------------------


def menu_icon():
    """A filled house with a door and a chimney, 25x25, 1-bit.

    No bolt: at this size the bolt and the door merge into one blob.
    """
    size = 25
    img = Image.new("L", (size, size), 0)  # 0 = transparent, 255 = white
    d = ImageDraw.Draw(img)

    d.polygon([(1, 11), (12, 1), (23, 11)], fill=255)
    d.rectangle([4, 11, 20, 23], fill=255)

    # chimney, with a notch so it reads as a chimney rather than a peak
    d.rectangle([16, 3, 18, 7], fill=255)
    d.rectangle([17, 4, 17, 6], fill=0)

    # door, punched through to the background
    d.rectangle([10, 16, 14, 23], fill=0)

    # 1-bit palette: index 0 transparent, index 1 white
    out = Image.new("P", (size, size), 0)
    out.putpalette([0, 0, 0, 255, 255, 255] + [0] * 762)
    px = img.load()
    op = out.load()
    for y in range(size):
        for x in range(size):
            if px[x, y] > 127:
                op[x, y] = 1
    return out


# --- store icons ------------------------------------------------------------


def store_icon(size):
    if SOURCE.exists():
        # Smooth downscale: the source is painted at pixel-art scale, and a nearest
        # resize to 80/144 leaves uneven pixel widths.
        return art_from_source().resize((size, size), Image.LANCZOS)

    img = Image.new("RGB", (size, size), CARD)
    d = ImageDraw.Draw(img)
    radius = max(4, size // 6)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=CARD,
                        outline=CARD_EDGE, width=max(1, size // 48))

    scale = max(1, round(size / 30))
    house = render_house(scale)
    px = house.load()
    for y in range(house.height):
        for x in range(house.width):
            if px[x, y] == BLACK:
                px[x, y] = CARD
    img.paste(house, ((size - house.width) // 2, (size - house.height) // 2))
    return img


def main():
    menu_out = ROOT / "resources" / "images" / "menu_icon.png"
    menu_out.parent.mkdir(parents=True, exist_ok=True)
    icon = menu_icon()
    icon.save(menu_out)
    print("wrote {} ({}x{}, 1-bit)".format(menu_out, icon.width, icon.height))

    store = ROOT / "store"
    store.mkdir(exist_ok=True)
    for name, size in (("icon_small.png", 80), ("icon_large.png", 144)):
        path = store / name
        store_icon(size).save(path)
        print("wrote {} ({}x{})".format(path, size, size))

    if not SOURCE.exists():
        print("no {} — store icons fell back to the drawn house".format(SOURCE.relative_to(ROOT)))


if __name__ == "__main__":
    main()
