"""Serves Passport Keeper to this Mac only and opens it in the browser.

Needs nothing beyond Python itself. The server only hands out the files in
app/. PDFs are opened, edited and saved inside the browser and never reach it.
"""
import argparse
import functools
import http.server
import pathlib
import webbrowser

APP = pathlib.Path(__file__).resolve().parent / "app"
FIRST_PORT = 8377

# The browser enforces this: the page may load its own files and nothing else,
# so neither it nor the bundled libraries can send a document anywhere.
POLICY = "; ".join([
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "connect-src 'self'",
    "style-src 'self'",
    "img-src 'self' blob: data:",
    "font-src 'self' blob: data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
])


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "text/javascript",
        ".js": "text/javascript",
        ".wasm": "application/wasm",
    }

    def end_headers(self):
        self.send_header("Content-Security-Policy", POLICY)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404)

    def log_message(self, *args):
        pass


class Server(http.server.ThreadingHTTPServer):
    allow_reuse_port = False
    daemon_threads = True


def start(port):
    handler = functools.partial(Handler, directory=str(APP))
    if port:
        return Server(("127.0.0.1", port), handler)
    for candidate in range(FIRST_PORT, FIRST_PORT + 20):
        try:
            return Server(("127.0.0.1", candidate), handler)
        except OSError:
            continue
    raise SystemExit("Could not find a free port to run on.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, help="use this port")
    parser.add_argument("--no-open", action="store_true", help="do not open the browser")
    args = parser.parse_args()

    server = start(args.port)
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"Passport Keeper is running at {url}")
    print("Leave this window open while you use it. Press Ctrl+C to stop.", flush=True)
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
