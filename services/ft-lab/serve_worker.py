#!/usr/bin/env python3
"""
services/ft-lab/serve_worker.py — 微调模型 OpenAI 兼容推理端（stdlib，无重依赖）。

轮询 Postgres ft_models.serving=true：换模型即热重载。
  GET  /health /v1/models          POST /v1/chat/completions (非流式)
CPU 推理吞吐小（135M≈30tok/s，0.5B≈8-15tok/s），够 A/B 评测与轻量日常。
"""
import json
import os
import threading
import time
import uuid

import psycopg2
import psycopg2.extras

FT_ROOT = os.environ.get("FT_ROOT", "/ft")
DB_DSN = os.environ.get("DATABASE_URL", "")
PORT = int(os.environ.get("FT_SERVE_PORT", "3010"))
POLL_S = int(os.environ.get("FT_SERVE_POLL_S", "10"))
MAX_NEW = int(os.environ.get("FT_SERVE_MAX_NEW", "512"))

STATE = {"model": None, "tok": None, "model_id": None, "name": None, "lock": threading.Lock()}


def db():
    c = psycopg2.connect(DB_DSN, connect_timeout=8)
    c.autocommit = True
    return c


def q(conn, sql, args=None):
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql, args or ())
        try:
            return cur.fetchall()
        except Exception:
            return []


def load_model(target):
    import torch
    torch.set_num_threads(4)
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel

    base_dir = os.path.join(FT_ROOT, "models", target["base_model"])
    print(f"[serve] loading {target['name']} (base={target['base_model']})", flush=True)
    tok = AutoTokenizer.from_pretrained(base_dir, local_files_only=True)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    model = AutoModelForCausalLM.from_pretrained(
        base_dir, dtype=torch.bfloat16, local_files_only=True, low_cpu_mem_usage=True)
    model = PeftModel.from_pretrained(model, os.path.join(FT_ROOT, target["adapter_path"].removeprefix("/ft/")))
    model.eval()
    with STATE["lock"]:
        STATE.update(model=model, tok=tok, model_id=target["id"], name=target["name"])
    print(f"[serve] ready: {target['name']}", flush=True)


def poller():
    conn = db()
    while True:
        try:
            rows = q(conn, "SELECT id, name, base_model, adapter_path FROM ft_models WHERE serving ORDER BY id DESC LIMIT 1")
            want = rows[0] if rows else None
            if want and want["id"] != STATE["model_id"]:
                try:
                    load_model(want)
                except Exception as e:
                    print(f"[serve] load failed: {e}", flush=True)
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = db()
                    time.sleep(30)
            elif not want and STATE["model_id"] is None:
                pass  # 等上线
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
            try:
                conn = db()
            except Exception:
                time.sleep(10)
        time.sleep(POLL_S)


from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path in ("/health", "/v1/models"):
            self._send(200, {"object": "list", "data": [{
                "id": STATE["name"] or "none", "object": "model",
                "ready": STATE["model"] is not None, "model_id": STATE["model_id"],
            }]} if self.path == "/v1/models" else {"ok": STATE["model"] is not None, "model": STATE["name"]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self._send(404, {"error": "not found"})
        try:
            n = int(self.headers.get("content-length") or 0)
            req = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return self._send(400, {"error": "bad json"})
        if STATE["model"] is None:
            return self._send(503, {"error": {"message": "no serving model (模型仓里点上线)"}})
        with STATE["lock"]:
            model, tok = STATE["model"], STATE["tok"]
        msgs = req.get("messages") or []
        try:
            prompt = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
            import torch
            inp = tok(prompt, return_tensors="pt", truncation=True, max_length=1800)
            out = model.generate(
                **inp, max_new_tokens=min(MAX_NEW, int(req.get("max_tokens") or 300)),
                do_sample=True, temperature=float(req.get("temperature") or 0.7),
                top_p=0.9, repetition_penalty=1.15, no_repeat_ngram_size=6,
                eos_token_id=[tok.eos_token_id], pad_token_id=tok.pad_token_id,
            )
            text = tok.decode(out[0][inp["input_ids"].shape[1]:], skip_special_tokens=True)
        except Exception as e:
            return self._send(500, {"error": {"message": str(e)[:300]}})
        self._send(200, {
            "id": f"cmpl-{uuid.uuid4().hex[:12]}", "object": "chat.completion",
            "created": int(time.time()), "model": STATE["name"],
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": len(inp["input_ids"][0]), "completion_tokens": len(out[0]) - len(inp["input_ids"][0]), "total_tokens": len(out[0])},
        })


def main():
    if not DB_DSN:
        raise SystemExit("DATABASE_URL missing")
    threading.Thread(target=poller, daemon=True).start()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[serve] listening :{PORT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
