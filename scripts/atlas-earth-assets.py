#!/usr/bin/env python3
"""Build the My Atlas Earth imagery (one-time; outputs are committed in src/atlas/earth-assets/).

Sources (public domain imagery, redistributed in MIT packages / repos):
  - NASA Blue Marble (day), topography and water mask: node_modules/three-globe/example/img/
  - Clouds (NASA / Natural Earth III, shadedrelief.com), 4096x2048: pass its path as argv[1]
    e.g. https://raw.githubusercontent.com/turban/webgl-earth/master/images/fair_clouds_4k.png

Outputs:
  tiles/{z}/{x}/{y}.webp  Web-Mercator raster tiles (512 px, z0-3) for MapLibre's far view
  day-4k.webp, day-2k.webp, bump-2k.webp, water-2k.webp, clouds-2k.webp  textures for the 3D globe

Usage: python3 scripts/atlas-earth-assets.py /path/to/fair_clouds_4k.png
"""
import math, os, sys
import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'node_modules/three-globe/example/img')
OUT = os.path.join(ROOT, 'src/atlas/earth-assets')
TILE, MAXZ = 512, 3

def save(im, name, q=80):
    p = os.path.join(OUT, name); os.makedirs(os.path.dirname(p), exist_ok=True)
    im.save(p, 'WEBP', quality=q, method=6)
    return os.path.getsize(p)

def grade(im):
    """Gentle cinematic grade: deeper oceans, a touch more contrast, a little less saturation."""
    a = np.asarray(im.convert('RGB')).astype(np.float32) / 255
    lum = a @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    a = lum[..., None] + (a - lum[..., None]) * 0.92          # saturation -8%
    a = np.clip((a - 0.5) * 1.06 + 0.5, 0, 1)                  # contrast +6%
    blue = (a[..., 2] > a[..., 0] * 1.25) & (lum < 0.35)        # open ocean
    a[blue] *= np.array([0.86, 0.92, 1.0], np.float32)
    return Image.fromarray((a * 255 + 0.5).astype(np.uint8))

def mercator_tiles(day):
    src = np.asarray(day); H, W = src.shape[:2]; total = 0
    for z in range(MAXZ + 1):
        n = 2 ** z; size = n * TILE
        # one full-world mercator image per zoom, then cut it up
        ys = (np.arange(size) + 0.5) / size
        lat = np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * ys))))
        rows = np.clip(((90 - lat) / 180 * H).astype(int), 0, H - 1)
        world = Image.fromarray(src[rows]).resize((size, size), Image.LANCZOS)
        for x in range(n):
            for y in range(n):
                total += save(world.crop((x * TILE, y * TILE, (x + 1) * TILE, (y + 1) * TILE)), f'tiles/{z}/{x}/{y}.webp', 78)
    return total

def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    day = grade(Image.open(os.path.join(SRC, 'earth-blue-marble.jpg')))
    sizes = {
        'tiles': mercator_tiles(day),
        'day-4k': save(day, 'day-4k.webp', 82),
        'day-2k': save(day.resize((2048, 1024), Image.LANCZOS), 'day-2k.webp', 82),
        'bump-2k': save(Image.open(os.path.join(SRC, 'earth-topology.png')).convert('L').resize((2048, 1024), Image.LANCZOS), 'bump-2k.webp', 75),
        'water-2k': save(Image.open(os.path.join(SRC, 'earth-water.png')).convert('L').resize((2048, 1024), Image.LANCZOS), 'water-2k.webp', 70),
        'clouds-2k': save(Image.open(sys.argv[1]).convert('RGBA').getchannel('A').resize((2048, 1024), Image.LANCZOS), 'clouds-2k.webp', 72),
    }
    for k, v in sizes.items(): print(f'{k:10} {v / 1024:8.0f} KB')

if __name__ == '__main__':
    main()
