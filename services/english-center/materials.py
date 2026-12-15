#!/usr/bin/env python3
"""课程资料（课件）读取：按时间绑定，课本常驻。

数据来源是 GBrain 的 `Class Summary` 目录（挂载为只读）。规则：
  * 文件名/标题里带日期（2026-10-15、20261015、10-15）→ 按日期排序；
  * 带「课本 / textbook / 教材 / Unit N」且没有日期 → 当常驻资料，不参与时间绑定；
  * 没有日期的普通课件按文件修改时间兜底。
AI 只拿标题 + 前几百字，避免把整份课件塞进上下文。
"""

from __future__ import annotations

import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

CLASS_DIR = Path(os.environ.get("EC_CLASS_DIR", str(Path.home() / "brain" / "Class Summary")))
TEXT_EXT = {".md", ".txt", ".markdown"}
PDF_EXT = {".pdf"}
EVERGREEN = re.compile(r"课本|教材|textbook|workbook|unit\s*\d+", re.I)
DATE_PATTERNS = [
    re.compile(r"(20\d{2})[-_.年](\d{1,2})[-_.月](\d{1,2})"),
    re.compile(r"(20\d{2})(\d{2})(\d{2})"),
]


def _date_of(name: str, path: Path) -> datetime | None:
    for pat in DATE_PATTERNS:
        m = pat.search(name)
        if m:
            try:
                return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)),
                                tzinfo=timezone.utc)
            except ValueError:
                continue
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
    except Exception:  # noqa: BLE001
        return None


def _read(path: Path, limit: int = 900) -> str:
    try:
        if path.suffix.lower() in TEXT_EXT:
            return path.read_text(encoding="utf-8", errors="ignore")[:limit]
        if path.suffix.lower() in PDF_EXT:
            import fitz  # 本地已有 pymupdf
            with fitz.open(path) as doc:
                text = "\n".join((page.get_text() or "") for page in doc[:2]).strip()
            if text:
                return text[:limit]
            # 扫描版 PDF 没有文字层：交给 OCR 服务读前两页（成功结果会缓存）
            try:
                import ocr_service
                if ocr_service.enabled():
                    return ocr_service.ocr_file(path, max_pages=2)[:limit]
            except Exception:  # noqa: BLE001
                pass
            return ""
    except Exception:  # noqa: BLE001
        return ""
    return ""


def scan() -> list[dict]:
    if not CLASS_DIR.exists():
        return []
    out = []
    for p in sorted(CLASS_DIR.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in (TEXT_EXT | PDF_EXT):
            continue
        name = p.name
        out.append({
            "title": p.stem,
            "path": str(p),
            "date": _date_of(name, p),
            "evergreen": bool(EVERGREEN.search(name)) and not any(
                pat.search(name) for pat in DATE_PATTERNS),
        })
    return out


def context_block(days: int = 14, recent_limit: int = 3, evergreen_limit: int = 2) -> str:
    """给大纲/总结用的课件摘要：最近 N 天的 + 常驻课本各取少量。"""
    docs = scan()
    now = datetime.now(timezone.utc)
    recent = [d for d in docs if not d["evergreen"] and d["date"] and
              (now - d["date"]).days <= days]
    recent.sort(key=lambda d: d["date"], reverse=True)
    evergreen = [d for d in docs if d["evergreen"]][:evergreen_limit]
    blocks = []
    for d in recent[:recent_limit]:
        text = _read(Path(d["path"]))
        blocks.append(f"[课件 {d['date']:%Y-%m-%d} · {d['title']}]\n{text}".strip())
    for d in evergreen:
        blocks.append(f"[课本（常驻）· {d['title']}]\n{_read(Path(d['path']), 600)}".strip())
    return "\n\n".join(blocks)[:2600]


def sources_for_extraction(days: int = 45, limit: int = 6, chars: int = 3500,
                           english_only: bool = True) -> list[dict]:
    """给「从资料提炼学习项」用：最近课件 + 常驻课本，正文多取一些。

    只读文本层（md/txt 或 PDF 的文字层）；扫描图片型 PDF 没有文字层时
    交给 OCR 服务读前两页（有缓存），不在这里烧视觉模型。
    """
    docs = scan()
    now = datetime.now(timezone.utc)
    recent = [d for d in docs if not d["evergreen"] and d["date"] and
              (now - d["date"]).days <= days]
    recent.sort(key=lambda d: d["date"], reverse=True)
    evergreen = [d for d in docs if d["evergreen"]]
    picked: list[dict] = []
    seen: set[str] = set()
    for d in recent + evergreen:
        if len(picked) >= limit:
            break
        if d["path"] in seen:
            continue
        if english_only and not _is_english_doc(d):
            continue
        text = _read(Path(d["path"]), limit=chars)
        if not text.strip():
            continue
        seen.add(d["path"])
        picked.append({"title": d["title"], "path": d["path"],
                       "date": d["date"], "text": text})
    return picked


ENGLISH_HINT = re.compile(r"english|英语|S-Academic-English", re.I)


def _is_english_doc(doc: dict) -> bool:
    """Class Summary 里混着数学/语文；只取英语资料。"""
    if ENGLISH_HINT.search(doc.get("path") or "") or ENGLISH_HINT.search(doc.get("title") or ""):
        return True
    head = _read(Path(doc["path"]), limit=1200)
    return bool(re.search(r"^Subject:\s*S-Academic-English", head, re.I | re.M)
                or "英语" in head[:400])


def for_homework(date_str: str, days: int = 2, limit: int = 4,
                 chars: int = 3500) -> list[dict]:
    """作业当天（前后 days 天）的英语课程纪要 + 常驻课本。

    课程纪要常常在课后一天才生成，所以默认允许 ±2 天。
    没找到当天资料时返回 []，不拿无关日期的资料凑数。
    """
    try:
        target = datetime.strptime(str(date_str)[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except Exception:  # noqa: BLE001
        return []
    docs = [d for d in scan() if _is_english_doc(d)]
    near: list[tuple[int, dict]] = []
    evergreen: list[dict] = []
    for d in docs:
        if d["evergreen"]:
            evergreen.append(d)
            continue
        if not d["date"]:
            continue
        delta = abs((d["date"].replace(tzinfo=timezone.utc) - target).days)
        if delta <= days:
            near.append((delta, d))
    near.sort(key=lambda x: (x[0], -x[1]["date"].timestamp()))
    picked: list[dict] = []
    seen: set[str] = set()
    for _delta, d in near + [(0, e) for e in evergreen]:
        if len(picked) >= limit:
            break
        if d["path"] in seen:
            continue
        text = _read(Path(d["path"]), limit=chars)
        if not text.strip():
            continue
        seen.add(d["path"])
        picked.append({"title": d["title"], "path": d["path"],
                       "date": d["date"], "evergreen": d["evergreen"], "text": text})
    return picked

