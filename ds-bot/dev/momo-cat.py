"""Rebuild the layered MoMo character from the owner's original artwork.

Run: python3 dev/momo-cat.py (requires Pillow and NumPy).
No model service, network request or user profile is involved.
"""
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from plush_art import data_url, flood, layer, silhouette

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'dev/assets/momo-cat-model-sheet.png'
FRONT_VIEW = (35, 125, 350, 379)
OUTPUT = ROOT / 'src/shared/momo-cat-art.js'
SIZE = 384


# This complete front view supplies the actual rounded cheeks and lower body.
# Keep the uncropped reference sheet alongside the original app-tile artwork.
original = Image.open(SOURCE).convert('RGBA').crop(FRONT_VIEW)
pixels = np.array(original)
r, g, b = (pixels[:, :, k].astype(float) for k in range(3))
cream = (r > 125) & (g > 105) & (r > b * .90) & (g > b * .78)
filled = ~flood(~cream, (0, 0))
body_mask = flood(filled, (175, 130))
alpha = Image.fromarray(body_mask.astype('uint8') * 255).filter(ImageFilter.GaussianBlur(.35))


def clean_edge(image, matte, center):
    # Extend nearby fur into the purple-contaminated outer pixels. The matte
    # still follows the supplied fur, including its small perimeter strands.
    rgba = np.array(image).astype(float)
    yy, xx = np.indices(matte.size[::-1], dtype=float)
    dx, dy = xx - center[0], yy - center[1]
    distance = np.maximum(np.hypot(dx, dy), 1)
    ix = np.clip(np.rint(xx - dx / distance * 3).astype(int), 0, image.width - 1)
    iy = np.clip(np.rint(yy - dy / distance * 3).astype(int), 0, image.height - 1)
    fringe = 1 - np.array(matte.filter(ImageFilter.MinFilter(7)))[:, :, None] / 255
    rgba[:, :, :3] = rgba[:, :, :3] * (1 - fringe) + rgba[iy, ix, :3] * fringe
    rgba[:, :, 3] = np.array(matte)
    return Image.fromarray(np.clip(rgba, 0, 255).astype('uint8'))


body = original.copy()
eye_layers = []
dark = (r < 150) & (g < 120) & (b < 190)
for seed, texture_offset in [((113, 106), (35, -35)), ((121, 188), (25, -40))]:
    eye = flood(dark, seed)
    eye_mask = Image.fromarray(eye.astype('uint8') * 255)
    # Blinking reveals nearby fur rather than the original eye underneath it.
    region = eye_mask.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(1.6))
    patch = original.transform(original.size, Image.Transform.AFFINE, (1, 0, texture_offset[0], 0, 1, texture_offset[1]), Image.Resampling.BICUBIC)
    body.paste(patch, (0, 0), region)
    cutout = original.copy()
    cutout.putalpha(eye_mask.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.GaussianBlur(.35)))
    eye_layers.append(cutout)

# Cut on the visible body/tail crease. The hidden root overlaps the body so a
# moving tail never exposes its inner cut, including at the maximum 11° sway.
yy, xx = np.indices(body_mask.shape)
body_edge = np.interp(yy[:, 0], [0, 130, 141, 165, 193, 214, 225, 235, 254],
                      [315, 315, 261, 269, 264, 252, 251, 240, 215])
body_alpha = np.array(alpha).copy()
body_alpha[xx > body_edge[:, None]] = 0
body_alpha = Image.fromarray(body_alpha).filter(ImageFilter.GaussianBlur(.35))
tail_alpha = np.array(alpha).copy()
tail_left = np.interp(yy[:, 0], [0, 200, 220, 240, 254], [205, 205, 220, 238, 250])
tail_top = np.interp(xx[0], [0, 205, 225, 245, 260, 280, 315], [160, 160, 150, 140, 132, 130, 130])
tail_alpha[(xx < tail_left[:, None]) | (yy < tail_top[None, :])] = 0
tail_alpha = Image.fromarray(tail_alpha).filter(ImageFilter.GaussianBlur(.35))
body = clean_edge(body, body_alpha, (139, 157))
tail = clean_edge(original, tail_alpha, (267, 192))
combined = Image.alpha_composite(tail, body)
bounds = combined.getbbox()
scale = (SIZE - 40) / max(bounds[2] - bounds[0], bounds[3] - bounds[1])
dimensions = (round((bounds[2] - bounds[0]) * scale), round((bounds[3] - bounds[1]) * scale))
offset = ((SIZE - dimensions[0]) // 2, (SIZE - dimensions[1]) // 2)


def normalize(image):
    tile = Image.new('RGBA', (SIZE, SIZE))
    tile.alpha_composite(image.crop(bounds).resize(dimensions, Image.Resampling.LANCZOS), offset)
    return tile


tail_layer = layer(normalize(tail))
tail_layer['pivotX'] = round((offset[0] + (245 - bounds[0]) * scale) / SIZE * 100, 3)
tail_layer['pivotY'] = round((offset[1] + (220 - bounds[1]) * scale) / SIZE * 100, 3)
art = {'body': data_url(normalize(body)), 'tail': tail_layer,
       'eyes': [layer(normalize(eye)) for eye in eye_layers], 'silhouette': silhouette(normalize(combined).getchannel('A'))}
OUTPUT.write_text('// Generated from the owner-supplied artwork by `python3 dev/momo-cat.py`.\n'
                  '// Keep the transparent body, tail and eye textures together; see NOTICE.\n'
                  'export const MOMO_CAT_ART = ' + json.dumps(art, separators=(',', ':')) + '\n')
print(f'Wrote {OUTPUT.relative_to(ROOT)} ({OUTPUT.stat().st_size:,} bytes)')
