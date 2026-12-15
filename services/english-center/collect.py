#!/usr/bin/env python3
"""邮箱英语作业采集器。

只做一件很窄的事：把邮箱里最近 N 天的 PDF 附件拉下来，判断「是不是英语作业」，
是就按时间命名存进 GBrain 的 English Learning Center/Homework。

判定不用模型：抽出 PDF 文本后，字母数占「字母 + 汉字」的比例 >= 0.6 且字母 >= 200。
同时写一份同名 .md（标题/发件人/日期/前 800 字），这样 GBrain 能索引到。
"""

from __future__ import annotations

import email
import imaplib
import io
import json
import os
import re
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from email.header import decode_header
from pathlib import Path

HOST = os.environ.get("EC_IMAP_HOST", "imap.qiye.aliyun.com")
PORT = int(os.environ.get("EC_IMAP_PORT", "993"))
USER = os.environ.get("EC_IMAP_USER", "you@example.com")
PASS_FILE = os.environ.get("EC_IMAP_PASS_FILE", "/mail-secrets/yungu.password")
OUT_DIR = Path(os.environ.get("EC_HOMEWORK_DIR", "/brain-english/Homework"))
DB_PATH = Path(os.environ.get("EC_DB", "/data/english-center/data/english.db"))
PAGES_DIR = Path(os.environ.get("EC_PAGES", "/data/english-center/data/pages"))
MAX_PER_RUN = int(os.environ.get("EC_COLLECT_MAX", "60"))
CJK = re.compile(r"[\u4e00-\u9fff]")


def _read_pass() -> str:
    try:
        return Path(PASS_FILE).read_text(encoding="utf-8").strip()
    except Exception:  # noqa: BLE001
        return ""


def _decode(value) -> str:
    if not value:
        return ""
    parts = []
    for chunk, enc in decode_header(str(value)):
        if isinstance(chunk, bytes):
            try:
                parts.append(chunk.decode(enc or "utf-8", "ignore"))
            except Exception:  # noqa: BLE001
                parts.append(chunk.decode("utf-8", "ignore"))
        else:
            parts.append(chunk)
    return "".join(parts).strip()


def english_ratio(text: str) -> float:
    letters = sum(1 for ch in text if ch.isascii() and ch.isalpha())
    cjk = len(CJK.findall(text))
    total = letters + cjk
    if total == 0:
        return 0.0
    return letters / total


def _db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def _state_get(key: str, default: str = "") -> str:
    with _db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS collect_state (k TEXT PRIMARY KEY, v TEXT)")
        row = c.execute("SELECT v FROM collect_state WHERE k=?", (key,)).fetchone()
    return row["v"] if row else default


def _state_set(key: str, value: str) -> None:
    with _db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS collect_state (k TEXT PRIMARY KEY, v TEXT)")
        c.execute("INSERT INTO collect_state(k,v) VALUES(?,?)"
                  " ON CONFLICT(k) DO UPDATE SET v=excluded.v", (key, value))


CLASSIFY_PROMPT = """这是学生的一份作业扫描件。只看这一页，输出 JSON：
{"english": true, "homework": true, "handwriting": true}
english：页面上大部分印刷文字是英文。
homework：看起来是作业 / 练习 / 试卷，不是通知、表格或课本目录。
handwriting：页面上有手写笔迹（答案、批注）。
只输出这个 JSON，不要别的内容。"""


def _vlm_classify(pdf_bytes: bytes) -> dict:
    """扫描件没有文字层时，用作业识别那套视觉模型判断是不是英语作业。"""
    import base64
    import fitz
    import server  # 运行期导入：server.py 已经加载完，CFG / 模型配置都在

    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        pix = doc[0].get_pixmap(dpi=110)
        png = pix.tobytes("png")
    msgs = [{"role": "user", "content": [
        {"type": "text", "text": CLASSIFY_PROMPT},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,"
                                            + base64.b64encode(png).decode()}},
    ]}]
    raw, _m = server.chat_with_fallback("vlm", msgs, max_tokens=200)
    return server.parse_json(raw) or {}


def _wait_and_grade(hw_id: int, timeout: int = 420) -> str:
    """等解析完成；有手写答案就自动批改。"""
    import server
    t0 = time.time()
    status = ""
    while time.time() - t0 < timeout:
        with _db() as c:
            row = c.execute("SELECT status, error FROM homework WHERE id=?", (hw_id,)).fetchone()
        status = row["status"] if row else ""
        if status == "extracted":
            break
        if status == "skipped":
            return "skipped"
        if status == "failed":
            return "failed:" + (row["error"] or "")[:80]
        time.sleep(2)
    with _db() as c:
        n = c.execute(
            "SELECT COUNT(*) FROM questions WHERE homework_id=?"
            " AND student_answer IS NOT NULL AND TRIM(student_answer) != ''", (hw_id,)).fetchone()[0]
    if not n:
        return "no_handwriting"
    try:
        server.grade(hw_id)
        return "grading"
    except Exception as e:  # noqa: BLE001
        return "grade_error:" + str(e)[:80]


def _wait_status(hw_id: int, want: tuple[str, ...], timeout: int) -> str:
    t0 = time.time()
    last = ""
    while time.time() - t0 < timeout:
        with _db() as c:
            row = c.execute("SELECT status FROM homework WHERE id=?", (hw_id,)).fetchone()
        last = row["status"] if row else ""
        if last in want:
            return last
        time.sleep(3)
    return last


def process_pending(limit: int = 60) -> dict:
    """每天 19 点解析队列：逐份解析 → 有手写就批改 → 提炼学习项。

    采集器只负责把邮件附件登记成 status='new'，解析/批改都放到这里，
    这样课程纪要可以在这之前上传好。
    """
    import server
    with _db() as c:
        rows = [dict(r) for r in c.execute(
            "SELECT * FROM homework WHERE status='new'"
            " OR (status='failed' AND error LIKE '服务重启%') ORDER BY id LIMIT ?", (limit,))]
    stats = {"ok": True, "total": len(rows), "parsed": 0, "skipped": 0,
             "graded": 0, "no_handwriting": 0, "failed": 0, "details": []}
    for hw in rows:
        hid = hw["id"]
        try:
            server.parse_homework(hid, pre_checked=(hw.get("source_kind") == "email"))
        except Exception as e:  # noqa: BLE001
            stats["failed"] += 1
            stats["details"].append({"id": hid, "state": "parse_error:" + str(e)[:100]})
            continue
        state = _wait_and_grade(hid)
        if state == "skipped":
            # 不是英语作业：删掉文件，但保留数据库记录，避免下次重复采集
            with _db() as c:
                row = c.execute("SELECT file_path FROM homework WHERE id=?", (hid,)).fetchone()
            if row and row["file_path"]:
                p = Path(row["file_path"])
                for f in (p, p.with_suffix(".md")):
                    try:
                        f.unlink()
                    except Exception:  # noqa: BLE001
                        pass
                with _db() as c:
                    c.execute("UPDATE homework SET file_path='' WHERE id=?", (hid,))
            stats["skipped"] += 1
        elif state.startswith("failed") or state.startswith("grade_error"):
            stats["failed"] += 1
        else:
            stats["parsed"] += 1
            if state == "grading":
                final = _wait_status(hid, ("graded", "failed"), 900)
                if final == "graded":
                    stats["graded"] += 1
                else:
                    stats["failed"] += 1
            elif state == "no_handwriting":
                stats["no_handwriting"] += 1
        stats["details"].append({"id": hid, "state": state})
    stats["at"] = datetime.now(timezone.utc).isoformat()
    _state_set("last_parse", json.dumps(stats, ensure_ascii=False))
    _state_set("last_parse_at", stats["at"])
    return stats


def _save_pdf(name: str, data: bytes, meta: dict) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stem = f"{meta['ts']}_{meta['slug']}"
    pdf_path = OUT_DIR / f"{stem}.pdf"
    pdf_path.write_bytes(data)
    # 扫描件（没有文字层）不写 .md 占位页：那种页只有附件名和「英语占比 0%」，
    # 对检索毫无价值，而且所有邮件主题都是「云谷文件扫描」，八页一个标题。
    # 解析成功后 brain.write_homework_results 会写出真正的「批改结果」页。
    md_path = None
    if str(meta.get("text") or "").strip():
        md_path = OUT_DIR / f"{stem}.md"
        md_path.write_text(
            f"# {meta['title']}｜{meta['slug']}\n\n"
            f"- 来源: {meta['from']}\n- 邮件日期: {meta['date']}\n- 附件: {name}\n"
            f"- 采集时间: {meta['collected']}\n- 判定: 英语占比 {meta['ratio']:.0%}\n\n"
            f"## 开头\n\n{meta['text'][:800]}\n",
            encoding="utf-8")
    return {"pdf": str(pdf_path), "md": str(md_path or pdf_path)}


def _register(meta: dict, files: dict) -> None:
    with _db() as c:
        c.execute(
            "INSERT INTO homework(title,subject,source_kind,source_ref,file_path,file_type,"
            "pages,status,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (meta["title"], "english", "email", meta["uid"], files["pdf"], "pdf", meta.get("pages") or 1,
             "new", "", meta["collected"], meta["collected"]))


def _mark_skipped(uid: str, reason: str) -> None:
    with _db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS collect_skipped (uid TEXT PRIMARY KEY, reason TEXT, at TEXT)")
        c.execute("INSERT INTO collect_skipped(uid,reason,at) VALUES(?,?,?)"
                  " ON CONFLICT(uid) DO UPDATE SET reason=excluded.reason, at=excluded.at",
                  (uid, reason[:200], datetime.now(timezone.utc).isoformat()))


def _skip_marked(uid: str, fname: str) -> bool:
    with _db() as c:
        try:
            row = c.execute("SELECT 1 FROM collect_skipped WHERE uid=?",
                            (uid + "|" + fname,)).fetchone()
        except sqlite3.OperationalError:
            row = None
    return bool(row)


def _already(uid: str) -> bool:
    with _db() as c:
        row = c.execute("SELECT 1 FROM homework WHERE source_kind='email' AND source_ref=?",
                        (uid,)).fetchone()
        if row:
            return True
        try:
            row = c.execute("SELECT 1 FROM collect_skipped WHERE uid=?", (uid,)).fetchone()
        except sqlite3.OperationalError:
            row = None
    return bool(row)


_LOCK = threading.Lock()


def collect(days: int = 90, max_messages: int | None = None) -> dict:
    if not _LOCK.acquire(blocking=False):
        return {"ok": False, "error": "already running", "busy": True}
    try:
        return _collect(days, max_messages)
    finally:
        _LOCK.release()


def _collect(days: int = 90, max_messages: int | None = None) -> dict:
    password = _read_pass()
    if not password:
        return {"ok": False, "error": f"读不到邮箱密码：{PASS_FILE}"}
    limit = max_messages or MAX_PER_RUN
    since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%d-%b-%Y")
    started = time.time()
    stats = {"ok": True, "scanned": 0, "pdf": 0, "saved": 0, "skipped_zh": 0,
             "skipped_dup": 0, "errors": 0, "files": []}
    try:
        imap = imaplib.IMAP4_SSL(HOST, PORT)
        imap.login(USER, password)
        imap.select("INBOX")
        typ, data = imap.search(None, f"(SINCE {since})")
        uids = (data[0] or b"").split()
        stats["total_in_window"] = len(uids)
        targets = list(reversed(uids))[:limit]
        for uid in targets:
            uid_s = uid.decode()
            stats["scanned"] += 1
            if _already(uid_s):
                stats["skipped_dup"] += 1
                continue
            try:
                typ, msg_data = imap.fetch(uid, "(RFC822)")
                if typ != "OK" or not msg_data or not msg_data[0]:
                    continue
                msg = email.message_from_bytes(msg_data[0][1])
                subject = _decode(msg.get("Subject")) or "(无主题)"
                sender = _decode(msg.get("From"))
                try:
                    dt = email.utils.parsedate_to_datetime(msg.get("Date"))
                    dt = dt.astimezone(timezone.utc)
                except Exception:  # noqa: BLE001
                    dt = datetime.now(timezone.utc)
                collected = datetime.now(timezone.utc)
                for part in msg.walk():
                    fname = _decode(part.get_filename())
                    if not fname or not fname.lower().endswith(".pdf"):
                        continue
                    payload = part.get_payload(decode=True)
                    if not payload or len(payload) < 20_000:
                        continue
                    if _skip_marked(uid_s, fname):
                        stats["skipped_zh"] += 1
                        continue
                    stats["pdf"] += 1
                    pre_checked = False
                    try:
                        import fitz
                        with fitz.open(stream=payload, filetype="pdf") as doc:
                            pages = doc.page_count
                            text = "\n".join((p.get_text() or "") for p in doc)
                    except Exception:  # noqa: BLE001
                        text, pages = "", 1
                    ratio = english_ratio(text)
                    letters = sum(1 for ch in text if ch.isascii() and ch.isalpha())
                    if len(text.strip()) >= 80:
                        # 有文字层：仍然用便宜的比例规则
                        if ratio < 0.6 or letters < 200:
                            _mark_skipped(uid_s + "|" + fname, "文字层英文占比不足")
                            stats["skipped_zh"] += 1
                            continue
                        meta_extra = {"english": True}
                    else:
                        # 扫描件：落盘前先用便宜的科目探针看一眼，不是英语就直接跳过
                        try:
                            import server
                            info = server.probe_pdf_bytes(payload)
                        except Exception as e:  # noqa: BLE001
                            info = {}
                            stats["last_error"] = "probe: " + str(e)[:120]
                        lang = str(info.get("language") or "").lower()
                        subj = str(info.get("subject") or "").lower()
                        if (lang and lang != "en") or (subj and subj not in ("english", "")):
                            _mark_skipped(uid_s + "|" + fname, f"{subj or '?'}/{lang or '?'}")
                            stats["skipped_zh"] += 1
                            continue
                        pre_checked = True
                        meta_extra = {"scan": True, "english": True}
                    slug = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff]+", "-", Path(fname).stem)[:36].strip("-")
                    meta = {
                        "uid": uid_s, "title": subject or Path(fname).stem,
                        "from": sender, "date": dt.strftime("%Y-%m-%d %H:%M"),
                        "ts": dt.strftime("%Y-%m-%d_%H%M"), "slug": slug or "homework",
                        "collected": collected.strftime("%Y-%m-%d %H:%M:%S"),
                        "ratio": ratio, "text": text, "pages": pages,
                    }
                    files = _save_pdf(fname, payload, meta)
                    try:
                        import server
                        # 标题带上附件名：所有扫描件的主题都是「云谷文件扫描」，
                        # 不带的话每份作业在 GBrain 里都是同一个标题。
                        hw_title = f"{meta['title']}｜{meta['slug']}"
                        hw_id = server.enqueue(files["pdf"], title=hw_title, subject="english",
                                               source_kind="email", source_ref=uid_s)
                    except Exception as e:  # noqa: BLE001
                        # 不登记，下次还能重试
                        stats["errors"] += 1
                        stats["last_error"] = "enqueue: " + str(e)[:150]
                        continue
                    meta["hw_id"] = hw_id
                    stats["saved"] += 1
                    stats["pending"] = stats.get("pending", 0) + 1
                    stats["files"].append(Path(files["pdf"]).name)
            except Exception as e:  # noqa: BLE001
                stats["errors"] += 1
                stats["last_error"] = str(e)[:200]
        imap.logout()
    except Exception as e:  # noqa: BLE001
        stats["ok"] = False
        stats["error"] = str(e)[:300]
    stats["seconds"] = round(time.time() - started, 1)
    _state_set("last_run", json.dumps(stats, ensure_ascii=False))
    _state_set("last_run_at", datetime.now(timezone.utc).isoformat())
    return stats


def status() -> dict:
    raw = _state_get("last_run", "{}")
    try:
        return json.loads(raw)
    except Exception:  # noqa: BLE001
        return {}
