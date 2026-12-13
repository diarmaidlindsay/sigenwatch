#!/usr/bin/env python3
"""
Generates resources/images/house.png — the pixel-art house for Sigenwatch.

Drawn on a 24x16 grid and scaled up with nearest-neighbour, so every cell is a solid
square and nothing is smoothed. Chunky on purpose: at this size the alternative is a
grey smudge.

`render_house(scale)` is reused by tools/gen_icons.py for the launcher and store icons.

Run from anywhere:  python3 tools/gen_house.py
"""

from pathlib import Path

from PIL import Image, ImageDraw

SCALE = 3
GRID = (24, 16)

BLACK = (0, 0, 0)
# These are exact entries from the watch's fixed 64-colour palette. Anything else gets
# snapped to the nearest entry on the way to the framebuffer, which is how a terracotta
# roof turned into dark maroon. The outline has to be visible against black, so it is
# the darkest warm entry rather than black itself.
OUTLINE = (85, 0, 0)
ROOF = (255, 85, 0)
ROOF_SHADE = (170, 85, 0)
WALL = (255, 255, 170)
WINDOW = (85, 170, 255)
WINDOW_FRAME = (0, 85, 170)
DOOR = (170, 85, 0)
DOOR_SHADE = (85, 0, 0)
BASE = (85, 85, 0)

PALETTE = [BLACK, OUTLINE, ROOF, ROOF_SHADE, WALL, WINDOW, WINDOW_FRAME, DOOR, DOOR_SHADE, BASE]

W, H = GRID


def draw_house(d):
    """Roof, chimney, walls, windows, door — all on the 24x16 grid."""
    # Each roof row is the top edge of that step, then the face inset by one, so the
    # outline shows as a continuous band down both slopes.
    roof_rows = [(0, 10, 13), (1, 8, 15), (2, 6, 17), (3, 4, 19), (4, 2, 21)]
    for y, x0, x1 in roof_rows:
        d.line([(x0, y), (x1, y)], fill=OUTLINE)
        d.line([(x0 + 1, y), (x1 - 1, y)], fill=ROOF)
        mid = (x0 + x1) // 2
        # shaded right cheek, so the roof reads as two planes rather than a flat wedge
        d.line([(mid + 1, y), (x1 - 1, y)], fill=ROOF_SHADE)

    # eave, closing the roof off and doubling as the wall's top edge
    d.line([(1, 5), (22, 5)], fill=OUTLINE)

    # chimney
    d.rectangle([15, 0, 17, 2], fill=OUTLINE)
    d.rectangle([16, 0, 16, 1], fill=ROOF_SHADE)

    # walls
    d.rectangle([1, 6, 22, 15], fill=OUTLINE)
    d.rectangle([2, 7, 21, 15], fill=WALL)

    # windows
    for wx in (3, 17):
        d.rectangle([wx, 8, wx + 2, 10], fill=WINDOW_FRAME)
        d.rectangle([wx, 8, wx + 2, 9], fill=WINDOW)

    # door
    d.rectangle([10, 9, 13, 15], fill=OUTLINE)
    d.rectangle([11, 10, 12, 15], fill=DOOR)
    d.point((12, 11), fill=DOOR_SHADE)


def render_house(scale=SCALE):
    img = Image.new("RGB", GRID, BLACK)
    draw_house(ImageDraw.Draw(img))
    return img.resize((W * scale, H * scale), Image.NEAREST)


def palette_image():
    pal = Image.new("P", (1, 1))
    flat = []
    for c in PALETTE:
        flat.extend(c)
    pal.putpalette(flat + [0] * (768 - len(flat)))
    return pal


def main():
    # The illustration now comes from assets/house-source.png via tools/gen_icons.py.
    # This script is the fallback art (and the source of the drawn house used for the
    # store icons when no source image is present), so don't overwrite the resource.
    if (Path(__file__).resolve().parent.parent / "assets" / "house-source.png").exists():
        print("assets/house-source.png is in use; run tools/gen_icons.py instead")
        return

    img = render_house()
    out = Path(__file__).resolve().parent.parent / "resources" / "images" / "house.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    img.quantize(palette=palette_image(), dither=Image.NONE).save(out)
    print("wrote {} ({}x{}, {} colours)".format(out, img.width, img.height, len(PALETTE)))


if __name__ == "__main__":
    main()
