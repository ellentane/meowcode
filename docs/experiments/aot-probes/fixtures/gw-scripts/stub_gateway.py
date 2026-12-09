# Loopback-only stub of an Anthropic-Messages gateway: logs request shape (no secret values), streams SSE slowly.
import http.server, json, sys, time, gzip, zlib
LOG = open(sys.argv[1], "a")
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0); raw = self.rfile.read(n) or b"{}"; enc = (self.headers.get("content-encoding") or "").lower()
        if enc == "gzip": raw = gzip.decompress(raw)
        elif enc == "deflate": raw = zlib.decompress(raw)
        elif enc == "zstd":
            from compression import zstd; raw = zstd.decompress(raw)
        body = json.loads(raw)
        LOG.write(json.dumps({"path": self.path, "content_encoding": enc, "model": body.get("model"), "stream": body.get("stream"),
            "n_tools": len(body.get("tools") or []), "tool0_has_schema": bool((body.get("tools") or [{}])[0].get("input_schema")),
            "system_chars": len(json.dumps(body.get("system"))), "n_messages": len(body.get("messages") or []),
            "has_x_api_key": "x-api-key" in {k.lower() for k in self.headers.keys()},
            "has_authorization": "authorization" in {k.lower() for k in self.headers.keys()},
            "effort": (body.get("output_config") or {}).get("effort"), "thinking": body.get("thinking")}) + "\n"); LOG.flush()
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        def ev(name, d): self.wfile.write(f"event: {name}\ndata: {json.dumps(d)}\n\n".encode()); self.wfile.flush(); time.sleep(0.3)
        ev("message_start", {"type": "message_start", "message": {"id": "msg_gw", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 21, "output_tokens": 1}}})
        ev("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
        for piece in ["GATEWAY-", "STREAMED-", "ANSWER"]:
            ev("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": piece}})
        ev("content_block_stop", {"type": "content_block_stop", "index": 0})
        ev("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 9}})
        ev("message_stop", {"type": "message_stop"})
http.server.HTTPServer(("127.0.0.1", 8765), H).serve_forever()
