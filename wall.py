"""Карта с подписями, как на уроке: один раз скачать скан и нарезать на плитки."""
import urllib.request
from pathlib import Path

DIR = Path(__file__).with_name("maps") / "wall"
SOURCE = "https://www.vladmuz.ru/travel_photos/map-of-Russia/map-of-Russia-big.jpg"
PYRAMID = DIR / "pyramid"
DONE = PYRAMID / ".done"
TILE = 256


def prepare():
    """Ничего не делает, если плитки уже нарезаны."""
    if DONE.exists():
        return
    from PIL import Image  # нужен только для первой нарезки

    image = DIR / "russia.jpg"
    if not image.exists():
        print("Скачиваю карту с подписями (11 МБ)...")
        DIR.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(SOURCE, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=300) as response:
            data = response.read()
        image.with_suffix(".part").write_bytes(data)
        image.with_suffix(".part").replace(image)

    print("Нарезаю карту на плитки...")
    Image.MAX_IMAGE_PIXELS = None
    level = Image.open(image).convert("RGB")
    for zoom in range(0, -6, -1):
        folder = PYRAMID / str(zoom)
        folder.mkdir(parents=True, exist_ok=True)
        for x in range(0, level.width, TILE):
            for y in range(0, level.height, TILE):
                tile = Image.new("RGB", (TILE, TILE), "white")
                tile.paste(level.crop((x, y, min(x + TILE, level.width), min(y + TILE, level.height))))
                tile.save(folder / f"{x // TILE}_{y // TILE}.jpg", quality=88)
        level = level.resize(((level.width + 1) // 2, (level.height + 1) // 2), Image.LANCZOS)
    DONE.touch()


if __name__ == "__main__":
    prepare()
