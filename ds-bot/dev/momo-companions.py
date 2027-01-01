"""Rebuild the layered MoMo companions (bunny, bear, star) from the owner's artwork.

Run: python3 dev/momo-companions.py (requires Pillow and NumPy).
No model service, network request or user profile is involved.
"""
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from plush_art import data_url, flood, layer, silhouette

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'src/shared/momo-companions-art.js'
SIZE = 384
# The middle of each feature in the source picture: left eye, right eye, mouth.
COMPANIONS = {
    'bunny': [(165, 333), (312, 323), (240, 364)],
    'bear': [(165, 248), (325, 245), (246, 281)],
    'star': [(179, 252), (323, 245), (253, 282)],
}
# How far a feature's soft rim reaches past its dark embroidery.
RIM = 9
# Plain fur this far below a feature covers the place it is lifted from.
FUR_BELOW = 106
LUMINANCE = np.array([.299, .587, .114])


def grown(mask, pixels):
    return np.array(Image.fromarray(mask.astype('uint8') * 255).filter(ImageFilter.MaxFilter(2 * pixels + 1))) > 0


def blurred(values, radius):
    return np.array(Image.fromarray(np.clip(values * 255, 0, 255).astype('uint8')).filter(ImageFilter.GaussianBlur(radius))) / 255


def cover(rgb, hole):
    """Lay fur from below over the hole, shaded so that its edge meets the fur around it."""
    fur = np.roll(rgb, -FUR_BELOW, axis=0)
    ys, xs = np.where(grown(hole, 1))
    box = np.s_[ys.min() - 1:ys.max() + 2, xs.min() - 1:xs.max() + 2]
    inside = hole[box][:, :, None]
    # The harmonic fill of the difference along the edge: no seam, and the fur keeps its strands.
    difference = np.where(inside, 0, (rgb - fur)[box])
    shade = np.where(inside, difference[~inside[:, :, 0]].mean(axis=0), difference)
    for _ in range(3000):
        around = (np.roll(shade, 1, 0) + np.roll(shade, -1, 0) + np.roll(shade, 1, 1) + np.roll(shade, -1, 1)) / 4
        shade = np.where(inside, around, shade)
    covered = rgb.copy()
    covered[box] = np.where(inside, fur[box] + shade, rgb[box])
    return np.clip(covered, 0, 255)


def lift(rgb, covered, dark, hole):
    """The feature with a soft edge: laid back over the covered body it repaints the original."""
    light, paint = covered @ LUMINANCE, rgb @ LUMINANCE
    ink = np.median(rgb[dark], axis=0)
    matte = np.clip((light - paint) / np.maximum(light - ink @ LUMINANCE, 1), 0, 1)
    core = blurred(grown(dark, 1), .8)
    reach = blurred(grown(dark, RIM // 2), 2) * hole
    matte = np.maximum(matte * reach, core * dark)
    solid = matte[:, :, None] > .6
    color = np.where(solid, covered + (rgb - covered) / np.maximum(matte, .01)[:, :, None], ink)
    return Image.fromarray(np.dstack([np.clip(color, 0, 255), matte * 255]).round().astype('uint8'))


def companion(name, seeds):
    source = Image.open(ROOT / f'dev/assets/momo-{name}.webp').convert('RGBA')
    pixels = np.array(source).astype(float)
    rgb = pixels[:, :, :3]
    # The export leaves its opaque fur a touch translucent; make it solid again.
    alpha = np.clip((pixels[:, :, 3] - 3) * 255 / 246, 0, 255)
    ink = (rgb @ LUMINANCE < 100) & (alpha > 200)
    features = [flood(ink, (y, x)) for x, y in seeds]
    holes = [grown(feature, RIM) for feature in features]
    body = rgb
    for hole in holes:
        body = cover(body, hole)
    lifted = [lift(rgb, body, feature, hole) for feature, hole in zip(features, holes)]
    body = Image.fromarray(np.dstack([body, alpha]).round().astype('uint8'))

    bounds = body.getbbox()
    scale = (SIZE - 40) / max(bounds[2] - bounds[0], bounds[3] - bounds[1])
    dimensions = (round((bounds[2] - bounds[0]) * scale), round((bounds[3] - bounds[1]) * scale))
    offset = ((SIZE - dimensions[0]) // 2, (SIZE - dimensions[1]) // 2)

    def normalize(image):
        tile = Image.new('RGBA', (SIZE, SIZE))
        tile.alpha_composite(image.crop(bounds).resize(dimensions, Image.Resampling.LANCZOS), offset)
        return tile

    tile = normalize(body)
    left, right, mouth = (layer(normalize(feature)) for feature in lifted)
    return {'body': data_url(tile), 'eyes': [left, right], 'mouth': mouth, 'silhouette': silhouette(tile.getchannel('A'))}


if __name__ == '__main__':
    art = {name: companion(name, seeds) for name, seeds in COMPANIONS.items()}
    OUTPUT.write_text('// Generated from the owner-supplied artwork by `python3 dev/momo-companions.py`.\n'
                      '// Keep the transparent body, eye and mouth textures together; see NOTICE.\n'
                      'export const MOMO_COMPANIONS_ART = ' + json.dumps(art, separators=(',', ':')) + '\n')
    print(f'Wrote {OUTPUT.relative_to(ROOT)} ({OUTPUT.stat().st_size:,} bytes)')
