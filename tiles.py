"""Дисковый кэш плиток карты: каждая плитка качается из интернета только один раз."""
import math
import os
import re
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

CACHE = Path(__file__).resolve().parent / "tile_cache"
ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/{}/MapServer/tile/{{z}}/{{y}}/{{x}}"
SOURCES = {
    "relief": "https://maps-for-free.com/layer/relief/z{z}/row{y}/{z}_{x}-{y}.jpg",
    "water": "https://maps-for-free.com/layer/water/z{z}/row{y}/{z}_{x}-{y}.gif",
    "physical": ESRI.format("World_Physical_Map"),
    "satellite": ESRI.format("World_Imagery"),
    "topo": "https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
}
PATH = re.compile(r"^/tiles/([a-z]+)/(\d{1,2})/(\d{1,7})/(\d{1,7})$")


def get(name, z, x, y):
    """Байты плитки из кэша или из сети."""
    file = CACHE / name / str(z) / f"{x}_{y}"
    if file.exists():
        return file.read_bytes()
    url = SOURCES[name].format(z=z, x=x, y=y)
    request = urllib.request.Request(url, headers={"User-Agent": "nomenklatura-trainer/1.0"})
    with urllib.request.urlopen(request, timeout=20) as response:
        data = response.read()
    file.parent.mkdir(parents=True, exist_ok=True)
    temp = file.with_suffix(f".{threading.get_ident()}.tmp")
    temp.write_bytes(data)
    os.replace(temp, file)
    return data


def russia(max_zoom):
    """Номера плиток, покрывающих Россию (долгота 15..195, широта 38..83)."""
    for z in range(2, max_zoom + 1):
        n = 2 ** z
        row = lambda lat: int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
        for x in range(int((15 + 180) / 360 * n), int((195 + 180) / 360 * n) + 1):
            for y in range(row(83), row(38) + 1):
                yield z, x % n, y


def prewarm(max_zoom=6):
    """Заранее скачивает основную карту, чтобы она не догружалась на ходу."""
    def one(job):
        try:
            get(*job)
        except OSError:
            pass  # нет сети: плитка скачается позже, когда понадобится

    jobs = [(name, *tile) for tile in russia(max_zoom) for name in ("relief", "water")]
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(one, jobs))
