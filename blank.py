"""Немая карта в той же проекции, что и скан: рельеф и вода maps-for-free, перепроецированные в коническую."""
import json
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "tile_cache"
SOURCES = {
    "relief": "https://maps-for-free.com/layer/relief/z{z}/row{y}/{z}_{x}-{y}.jpg",
    "water": "https://maps-for-free.com/layer/water/z{z}/row{y}/{z}_{x}-{y}.gif",
}
ZOOM = 6


def tile(job):
    """Байты плитки из кэша или из сети."""
    name, x, y = job
    file = CACHE / name / str(ZOOM) / f"{x}_{y}"
    if not file.exists():
        request = urllib.request.Request(SOURCES[name].format(z=ZOOM, x=x, y=y),
                                         headers={"User-Agent": "nomenklatura-trainer/1.0"})
        with urllib.request.urlopen(request, timeout=30) as response:
            data = response.read()
        file.parent.mkdir(parents=True, exist_ok=True)
        temp = file.with_suffix(f".{threading.get_ident()}.tmp")
        temp.write_bytes(data)
        temp.replace(file)
    return job, file.read_bytes()


def render(projection, crop, size):
    """Картинка в половинном масштабе скана; crop — рамка карты в пикселях скана."""
    import numpy as np
    from PIL import Image

    n, lon0, r0, k, cx, cy = (projection[key] for key in ("n", "lon0", "r0", "k", "cx", "cy"))
    x0, y0, x1, y1 = (v // 2 for v in crop)
    xs, ys = np.meshgrid(np.arange(x0, x1 + 1) * 2 + 1.0, np.arange(y0, y1 + 1) * 2 + 1.0)
    lat = np.clip((r0 - np.hypot(xs - cx, ys - cy)) / k, -84, 85)
    lon = lon0 + np.degrees(np.arctan2(xs - cx, ys - cy)) / n
    world = 256 * 2 ** ZOOM
    mx = ((lon + 180) / 360 * world - .5).astype(np.float32)     # долгота может уходить за 180
    my = ((1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) / 2 * world - .5).astype(np.float32)
    my = np.clip(my, 0, world - 2)
    del xs, ys, lat, lon

    tx0, tx1 = int(mx.min()) // 256, (int(mx.max()) + 1) // 256
    ty0, ty1 = int(my.min()) // 256, (int(my.max()) + 1) // 256
    mosaic = Image.new("RGB", ((tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256))
    wrap = 2 ** ZOOM
    places = [(x, y) for x in range(tx0, tx1 + 1) for y in range(ty0, ty1 + 1)]
    jobs = {(name, x % wrap, y) for x, y in places for name in SOURCES}
    print(f"Рисую немую карту: {len(jobs)} плиток рельефа...")
    with ThreadPoolExecutor(8) as pool:
        data = dict(pool.map(tile, jobs))
    for x, y in places:
        at = ((x - tx0) * 256, (y - ty0) * 256)
        mosaic.paste(Image.open(BytesIO(data["relief", x % wrap, y])).convert("RGB"), at)
        water = Image.open(BytesIO(data["water", x % wrap, y])).convert("RGBA")
        mosaic.paste(water, at, water)

    source = np.asarray(mosaic)
    mx -= tx0 * 256
    my -= ty0 * 256
    result = np.full((size[1] // 2, size[0] // 2, 3), 255, np.uint8)
    for top in range(0, mx.shape[0], 400):                        # полосами, чтобы не съесть память
        u, v = mx[top:top + 400], my[top:top + 400]
        i, j = u.astype(np.int32), v.astype(np.int32)
        fx, fy = (u - i)[..., None], (v - j)[..., None]
        upper = source[j, i] * (1 - fx) + source[j, i + 1] * fx
        lower = source[j + 1, i] * (1 - fx) + source[j + 1, i + 1] * fx
        result[y0 + top:y0 + top + u.shape[0], x0:x1 + 1] = upper * (1 - fy) + lower * fy
    return Image.fromarray(result)

