"""Rebuild the layered MoMo character from the owner's original artwork.

Run: python3 dev/momo-cat.py (requires Pillow and NumPy).
No model service, network request or user profile is involved.
"""
import base64
import io
import json
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'dev/assets/momo-cat-model-sheet.png'
FRONT_VIEW = (35, 125, 350, 379)
OUTPUT = ROOT / 'src/client/momo-cat-art.js'
SIZE = 384


def flood(mask, start):
    height, width = mask.shape
    reached = np.zeros_like(mask)
    queue = deque([start])
    reached[start] = True
    while queue:
        y, x = queue.popleft()
        for yy, xx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
            if 0 <= yy < height and 0 <= xx < width and mask[yy, xx] and not reached[yy, xx]:
                reached[yy, xx] = True
                queue.append((yy, xx))
    return reached


def simplify(points, tolerance):
    if len(points) < 3:
        return points
    a, b = np.array(points[0]), np.array(points[-1])
    direction = b - a
    length = max(float(np.linalg.norm(direction)), 1e-6)
    distances = [abs(float(direction[0] * (p[1] - a[1]) - direction[1] * (p[0] - a[0]))) / length for p in points]
    far = int(np.argmax(distances))
    if distances[far] <= tolerance:
        return [points[0], points[-1]]
    return simplify(points[:far + 1], tolerance)[:-1] + simplify(points[far:], tolerance)


def silhouette(alpha):
    mask = np.array(alpha.resize((128, 128), Image.Resampling.BOX)) > 127
    edges = {}
    for y, x in zip(*np.where(mask)):
        for a, b, exposed in [
            ((x, y), (x + 1, y), y == 0 or not mask[y - 1, x]),
            ((x + 1, y), (x + 1, y + 1), x == 127 or not mask[y, x + 1]),
            ((x + 1, y + 1), (x, y + 1), y == 127 or not mask[y + 1, x]),
            ((x, y + 1), (x, y), x == 0 or not mask[y, x - 1]),
        ]:
            if exposed:
                edges[a] = b
    loops = []
    while edges:
        start = next(iter(edges))
        points = [start]
        while points[-1] in edges:
            points.append(edges.pop(points[-1]))
        loops.append(points)
    points = max(loops, key=len)
    far = len(points) // 2
    points = simplify(points[:far + 1], .45)[:-1] + simplify(points[far:], .45)
    return 'M' + 'L'.join(f'{x / 1.28:.2f} {y / 1.28:.2f}' for x, y in points) + 'Z'


def data_url(image):
    output = io.BytesIO()
    image.save(output, 'WEBP', quality=94, method=6, exact=True)
    return 'data:image/webp;base64,' + base64.b64encode(output.getvalue()).decode('ascii')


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


def layer(image):
    tile = normalize(image)
    box = tile.getbbox()
    return {'image': data_url(tile.crop(box)), 'x': round(box[0] / SIZE * 100, 3),
            'y': round(box[1] / SIZE * 100, 3), 'width': round((box[2] - box[0]) / SIZE * 100, 3),
            'height': round((box[3] - box[1]) / SIZE * 100, 3)}


tail_layer = layer(tail)
tail_layer['pivotX'] = round((offset[0] + (245 - bounds[0]) * scale) / SIZE * 100, 3)
tail_layer['pivotY'] = round((offset[1] + (220 - bounds[1]) * scale) / SIZE * 100, 3)
art = {'body': data_url(normalize(body)), 'tail': tail_layer,
       'eyes': [layer(eye) for eye in eye_layers], 'silhouette': silhouette(normalize(combined).getchannel('A'))}
OUTPUT.write_text('// Generated from the owner-supplied artwork by `python3 dev/momo-cat.py`.\n'
                  '// Keep the transparent body, tail and eye textures together; see NOTICE.\n'
                  'export const MOMO_CAT_ART = ' + json.dumps(art, separators=(',', ':')) + '\n')
print(f'Wrote {OUTPUT.relative_to(ROOT)} ({OUTPUT.stat().st_size:,} bytes)')
