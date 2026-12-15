"""Подготовка карт (один раз): скачать школьный скан, нарисовать немую карту, нарезать всё на плитки."""
import json
import shutil
import urllib.request
from pathlib import Path

DIR = Path(__file__).resolve().parent / "maps" / "wall"
SOURCE = "https://www.vladmuz.ru/travel_photos/map-of-Russia/map-of-Russia-big.jpg"
PYRAMID = DIR / "pyramid"
DONE = PYRAMID / ".v2"
CROP = (82, 59, 10276, 5797)  # внутренняя рамка скана: всё снаружи — белые поля
TILE = 256
LAST_ZOOM = -5


def prepare():
    """Ничего не делает, если плитки уже нарезаны."""
    if DONE.exists():
        return
    from PIL import Image  # нужен только для первой подготовки

    import blank

    image = DIR / "russia.jpg"
    if not image.exists():
        print("Скачиваю карту с подписями (11 МБ)...")
        DIR.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(SOURCE, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=300) as response:
            data = response.read()
        image.with_suffix(".part").write_bytes(data)
        image.with_suffix(".part").replace(image)

    Image.MAX_IMAGE_PIXELS = None
    data = json.loads((DIR / "points.json").read_text(encoding="utf-8"))
    shutil.rmtree(PYRAMID, ignore_errors=True)
    mute = blank.render(data["projection"], CROP, data["size"])
    print("Нарезаю карты на плитки...")
    cut(Image.open(image).convert("RGB"), PYRAMID / "map", 0)
    cut(mute, PYRAMID / "blank", -1)
    DONE.touch()


def cut(level, folder, zoom):
    """Пирамида плиток WebP; за рамкой карты плитки прозрачные."""
    from PIL import Image, ImageFilter

    while zoom >= LAST_ZOOM:
        x0, y0, x1, y1 = (round(v * 2 ** zoom) for v in CROP)
        (folder / str(zoom)).mkdir(parents=True, exist_ok=True)
        for tx in range(x0 // TILE, (x1 - 1) // TILE + 1):
            for ty in range(y0 // TILE, (y1 - 1) // TILE + 1):
                left, top = tx * TILE, ty * TILE
                box = (max(left, x0), max(top, y0), min(left + TILE, x1), min(top + TILE, y1))
                part = level.crop(box)
                if part.size != (TILE, TILE):
                    whole = Image.new("RGBA", (TILE, TILE))
                    whole.paste(part, (box[0] - left, box[1] - top))
                    part = whole
                part.save(folder / str(zoom) / f"{tx}_{ty}.webp", quality=88, method=4)
        if zoom == -2:  # лёгкая подложка: видна сразу, пока грузятся чёткие плитки
            level.crop((x0, y0, x1, y1)).save(folder / "preview.webp", quality=84)
        level = level.resize(((level.width + 1) // 2, (level.height + 1) // 2), Image.LANCZOS)
        level = level.filter(ImageFilter.UnsharpMask(radius=.6, percent=50, threshold=2))
        zoom -= 1


if __name__ == "__main__":
    prepare()
