# Run:  python serve.py   then open http://localhost:8000
# Same as "python -m http.server" but adds headers that let ONNX Runtime use several CPU threads.
import http.server, socketserver
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("", 8000), H) as httpd:
    print("Serving on http://localhost:8000"); httpd.serve_forever()
