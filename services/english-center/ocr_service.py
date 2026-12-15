#!/usr/bin/env python3
"""OCR 服务客户端：图片 / 扫描件 → markdown 文字。

服务：https://ocr.example.com（Agent API，Bearer token）
  POST /api/jobs                     multipart 上传 file
  GET  /api/jobs/{id}                轮询状态
  GET  /api/jobs/{id}/result         结果清单（每页 offset/length）
  GET  /api/jobs/{id}/result/pages/{n}  单页 markdown

配置（环境变量）：
  EC_OCR_URL / OCR_API_URL        服务地址，默认 https://ocr.example.com
  EC_OCR_TOKEN / OCR_API_TOKEN    Agent API token；为空则禁用 OCR
  EC_OCR_PROXY / OCR_API_PROXY    HTTP 代理（例如 http://host.docker.internal:3128）
  EC_OCR_TIMEOUT                  单次 HTTP 超时秒数，默认 20
  EC_OCR_JOB_TIMEOUT              整份任务超时秒数，默认 120
  EC_OCR_CACHE                    缓存目录，默认 $EC_HOME/cache/ocr 或 ~/.cache/workdash-ocr

设计约束：
  * 只用标准库（urllib），不引入 requests，边车镜像不用改依赖。
  * 任何失败都抛 OcrError；调用方自行降级（英语中心回退 VLM）。
  * 成功结果按内容 sha256 缓存 7 天，同一张图重复解析不再上传。
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

DEFAULT_URL = "https://ocr.example.com"
# Cloudflare 会拦 Python-urllib 的默认 UA（Error 1010），必须带一个正常 UA。
USER_AGENT = "WorkDash-OCR/1.0"
DEFAULT_HTTP_TIMEOUT = 20.0
# 上传走 SSH 隧道，2MB 的扫描件可能要几十秒；提交单独放宽。
DEFAULT_SUBMIT_TIMEOUT = 90.0
DEFAULT_JOB_TIMEOUT = 120.0
CACHE_TTL_SECONDS = 7 * 24 * 3600
MAX_CACHE_BYTES = 8 * 1024 * 1024

CONTENT_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".pdf": "application/pdf",
}


class OcrError(RuntimeError):
    """OCR 服务不可用、超时或返回异常。"""


def _env(*names: str, default: str = "") -> str:
    for name in names:
        value = str(os.environ.get(name, "") or "").strip()
        if value:
            return value
    return default


def _file_config() -> dict:
    """可选的本地配置：~/.config/workdash-ocr/config.json（环境变量优先）。"""
    raw = _env("YGS_OCR_CONFIG")
    path = Path(raw) if raw else Path.home() / ".config" / "workdash-ocr" / "config.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _config() -> tuple[str, str, str]:
    saved = _file_config()
    base = (_env("EC_OCR_URL", "OCR_API_URL")
            or str(saved.get("url") or "")
            or DEFAULT_URL).rstrip("/")
    token = _env("EC_OCR_TOKEN", "OCR_API_TOKEN") or str(saved.get("token") or "").strip()
    proxy = _env("EC_OCR_PROXY", "OCR_API_PROXY") or str(saved.get("proxy") or "").strip()
    if proxy.lower() in ("none", "direct", "off", "-"):
        proxy = ""
    return base, token, proxy


def enabled() -> bool:
    """配置了 token 才算启用；否则调用方走原来的链路。"""
    return bool(_config()[1])


def _log(msg: str) -> None:
    print(f"[ocr] {msg}", file=sys.stderr, flush=True)


def _cache_dir() -> Path:
    raw = _env("EC_OCR_CACHE", "OCR_CACHE_DIR")
    if raw:
        return Path(raw)
    home = _env("EC_HOME")
    if home:
        return Path(home) / "cache" / "ocr"
    return Path.home() / ".cache" / "workdash-ocr"


def _cache_get(key: str) -> str | None:
    path = _cache_dir() / f"{key}.md"
    try:
        if not path.exists():
            return None
        if time.time() - path.stat().st_mtime > CACHE_TTL_SECONDS:
            return None
        if path.stat().st_size > MAX_CACHE_BYTES:
            return None
        return path.read_text(encoding="utf-8")
    except Exception:  # noqa: BLE001
        return None


def _cache_put(key: str, text: str) -> None:
    if not text or len(text.encode("utf-8")) > MAX_CACHE_BYTES:
        return
    try:
        directory = _cache_dir()
        directory.mkdir(parents=True, exist_ok=True)
        tmp = directory / f".{key}.{os.getpid()}.tmp"
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(directory / f"{key}.md")
    except Exception as e:  # noqa: BLE001
        _log(f"缓存写入失败（忽略）: {e}")


def _opener(proxy: str):
    # 显式传空 dict 关掉 urllib 对 HTTPS_PROXY 等环境变量的隐式读取，
    # 否则容器里一个全局代理变量就会把请求带偏。
    handler = urllib.request.ProxyHandler(
        {"http": proxy, "https": proxy} if proxy else {}
    )
    return urllib.request.build_opener(handler)


def _request(opener, method: str, url: str, data: bytes | None = None,
             headers: dict | None = None, timeout: float = DEFAULT_HTTP_TIMEOUT):
    merged = {"User-Agent": USER_AGENT}
    merged.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method,
                                 headers=merged)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:300]
        except Exception:  # noqa: BLE001
            pass
        raise OcrError(f"HTTP {e.code}: {detail or e.reason}") from e
    except Exception as e:  # noqa: BLE001
        raise OcrError(f"{type(e).__name__}: {e}") from e
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except Exception as e:  # noqa: BLE001
        raise OcrError("响应不是 JSON") from e


def _multipart(filename: str, data: bytes) -> tuple[bytes, str]:
    boundary = "----ecocr" + uuid.uuid4().hex
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: {_content_type(filename)}\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
    return head + data + tail, f"multipart/form-data; boundary={boundary}"


def _content_type(filename: str) -> str:
    return CONTENT_TYPES.get(Path(filename).suffix.lower(), "application/octet-stream")


def _auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}", "Accept": "application/json"}


def _submit(opener, base: str, token: str, filename: str, data: bytes,
            timeout: float) -> str:
    body, content_type = _multipart(filename, data)
    payload = _request(
        opener, "POST", f"{base}/api/jobs", body,
        {**_auth(token), "Content-Type": content_type}, timeout,
    )
    job_id = str((payload.get("job") or {}).get("id") or "")
    if not job_id:
        raise OcrError("上传成功但没有返回 job id")
    return job_id


def _wait(opener, base: str, token: str, job_id: str, timeout: float) -> dict:
    deadline = time.time() + timeout
    delay = 0.5
    while True:
        job = _request(opener, "GET", f"{base}/api/jobs/{job_id}", None,
                       _auth(token), DEFAULT_HTTP_TIMEOUT)
        status = str(job.get("status") or "")
        if status == "succeeded":
            return job
        if status in ("failed", "canceled"):
            raise OcrError(
                f"OCR 任务 {status}（{job.get('error_code') or 'no error_code'}）"
            )
        if time.time() >= deadline:
            raise OcrError(f"OCR 超时（{timeout:.0f}s，最后状态 {status or '?'}）")
        time.sleep(delay)
        delay = min(delay * 1.6, 3.0)


def _collect(opener, base: str, token: str, job_id: str, max_pages: int) -> str:
    manifest = _request(opener, "GET", f"{base}/api/jobs/{job_id}/result", None,
                        _auth(token), DEFAULT_HTTP_TIMEOUT)
    pages = sorted(
        manifest.get("pages") or [],
        key=lambda page: int(page.get("page_number") or 0),
    )
    parts: list[str] = []
    for page in pages[:max_pages]:
        if page.get("succeeded") is False:
            continue
        number = int(page.get("page_number") or 0)
        if number <= 0:
            continue
        detail = _request(
            opener, "GET",
            f"{base}/api/jobs/{job_id}/result/pages/{number}", None,
            _auth(token), DEFAULT_HTTP_TIMEOUT,
        )
        text = str(detail.get("content") or "").strip()
        if text:
            parts.append(text)
    return "\n\n".join(parts).strip()


def _slice_pdf(data: bytes, max_pages: int) -> bytes:
    """只把前 max_pages 页交给服务，避免整本教材被完整 OCR。"""
    if max_pages <= 0:
        return data
    try:
        import fitz  # PyMuPDF，边车本来就依赖

        doc = fitz.open(stream=data, filetype="pdf")
        try:
            if len(doc) <= max_pages:
                return data
            out = fitz.open()
            try:
                out.insert_pdf(doc, from_page=0, to_page=max_pages - 1)
                return out.tobytes()
            finally:
                out.close()
        finally:
            doc.close()
    except Exception as e:  # noqa: BLE001
        _log(f"PDF 截页失败（改交整份）: {e}")
        return data


def ocr_bytes(data: bytes, filename: str = "page.png", *,
              max_pages: int = 8, timeout: float | None = None,
              use_cache: bool = True) -> str:
    """把图片/PDF 字节交给 OCR 服务，返回 markdown 文字（可能为空）。"""
    if not data:
        return ""
    base, token, proxy = _config()
    if not token:
        raise OcrError("未配置 EC_OCR_TOKEN / OCR_API_TOKEN")
    job_timeout = float(timeout if timeout is not None else
                        _env("EC_OCR_JOB_TIMEOUT", "OCR_API_JOB_TIMEOUT",
                             default=str(DEFAULT_JOB_TIMEOUT)))
    key = hashlib.sha256(data).hexdigest()[:32] + f"-p{max(1, max_pages)}"
    if use_cache:
        cached = _cache_get(key)
        if cached is not None:
            return cached
    opener = _opener(proxy)
    job_id = _submit(opener, base, token, filename, data,
                     float(_env("EC_OCR_SUBMIT_TIMEOUT",
                                default=str(DEFAULT_SUBMIT_TIMEOUT))))
    _wait(opener, base, token, job_id, job_timeout)
    text = _collect(opener, base, token, job_id, max_pages)
    if text:
        _cache_put(key, text)
    return text


def ocr_file(path, *, max_pages: int = 8, timeout: float | None = None,
             use_cache: bool = True) -> str:
    """图片/PDF 文件 → markdown。PDF 默认只取前 8 页。"""
    file_path = Path(path)
    data = file_path.read_bytes()
    if file_path.suffix.lower() == ".pdf" and max_pages > 0:
        data = _slice_pdf(data, max_pages)
    return ocr_bytes(data, file_path.name, max_pages=max_pages,
                     timeout=timeout, use_cache=use_cache)


def ocr_pdf_pages(path, *, max_pages: int = 8) -> list[str]:
    """按页返回 PDF 的 OCR 文字（前 max_pages 页），便于调用方按页处理。"""
    text = ocr_file(path, max_pages=max_pages)
    return [text] if text else []


def _main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        description="图片/扫描件转文字（YGS OCR 服务）",
    )
    parser.add_argument("paths", nargs="+", help="图片或 PDF 路径")
    parser.add_argument("--pages", type=int, default=8,
                        help="PDF 最多识别前几页（默认 8）")
    parser.add_argument("--timeout", type=float, default=0,
                        help="整份任务超时秒数（默认取 EC_OCR_JOB_TIMEOUT）")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--no-cache", action="store_true", help="禁用本地缓存")
    args = parser.parse_args(argv)

    base, token, proxy = _config()
    if not token:
        print("缺少 OCR_API_TOKEN（或 EC_OCR_TOKEN）", file=sys.stderr)
        return 2

    results = []
    for raw in args.paths:
        started = time.time()
        try:
            text = ocr_file(raw, max_pages=args.pages,
                            timeout=(args.timeout or None),
                            use_cache=not args.no_cache)
            results.append({"path": raw, "ok": True, "text": text,
                            "ms": int((time.time() - started) * 1000)})
        except Exception as e:  # noqa: BLE001
            results.append({"path": raw, "ok": False, "error": str(e),
                            "ms": int((time.time() - started) * 1000)})

    if args.json:
        print(json.dumps({"base_url": base, "results": results},
                         ensure_ascii=False, indent=2))
    else:
        for item in results:
            if len(results) > 1:
                print(f"===== {item['path']} =====")
            if item["ok"]:
                print(item["text"])
            else:
                print(f"[失败] {item['error']}", file=sys.stderr)
    return 0 if all(item["ok"] for item in results) else 1


if __name__ == "__main__":
    raise SystemExit(_main())
