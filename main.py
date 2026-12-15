"""Тренажёр географической номенклатуры. Запуск: python main.py"""
import argparse
import functools
import sys
import threading
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import wall

ROOT = Path(__file__).resolve().parent
PORT = 8790  # 8765, 8766 и 8917 занимает Кеша


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def end_headers(self):
        # плитки карт не меняются (в адресе есть версия), остальное всегда свежее
        heavy = self.path.startswith("/maps/") and ".webp" in self.path
        self.send_header("Cache-Control", "public, max-age=31536000, immutable" if heavy else "no-cache")
        super().end_headers()


class Server(ThreadingHTTPServer):
    # на Windows иначе можно «занять» чужой порт без ошибки
    allow_reuse_address = False

    def handle_error(self, request, client_address):
        # браузер обрывает ненужные плитки при перелёте по карте: это не ошибка
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)


def is_ours(url):
    try:
        with urllib.request.urlopen(url, timeout=2) as page:
            return "<title>Номенклатура</title>" in page.read().decode("utf-8", "ignore")
    except OSError:
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-open", action="store_true", help="не открывать браузер")
    parser.add_argument("--port", type=int, default=PORT)
    args = parser.parse_args()

    url = f"http://127.0.0.1:{args.port}/"
    handler = functools.partial(Handler, directory=str(ROOT))
    try:
        server = Server(("127.0.0.1", args.port), handler)
    except OSError:
        if not is_ours(url):
            print(f"Порт {args.port} занят другой программой. Запусти так: python main.py --port {args.port + 1}")
            return
        print(f"Тренажёр уже запущен, открываю: {url}")
        if not args.no_open:
            webbrowser.open(url)
        return
    try:
        wall.prepare()
    except (ImportError, OSError) as error:
        print(f"Карту с подписями подготовить не удалось: {error}")
    if not args.no_open:
        threading.Timer(0.5, webbrowser.open, (url,)).start()
    print(f"Тренажёр: {url}  (остановить: Ctrl+C)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
