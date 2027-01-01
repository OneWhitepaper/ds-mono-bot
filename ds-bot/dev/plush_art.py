"""Helpers shared by the scripts that cut plush artwork into animated layers."""
import base64
import io
from collections import deque

import numpy as np
from PIL import Image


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


def data_url(image, quality=94):
    output = io.BytesIO()
    image.save(output, 'WEBP', quality=quality, method=6, exact=True)
    return 'data:image/webp;base64,' + base64.b64encode(output.getvalue()).decode('ascii')


def layer(tile):
    """A full-size tile cropped to its paint, placed in the 100-unit character box."""
    size = tile.width
    box = tile.getbbox()
    return {'image': data_url(tile.crop(box)), 'x': round(box[0] / size * 100, 3),
            'y': round(box[1] / size * 100, 3), 'width': round((box[2] - box[0]) / size * 100, 3),
            'height': round((box[3] - box[1]) / size * 100, 3)}
