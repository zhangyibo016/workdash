#!/usr/bin/env python3
"""English Learning Center — 作业解析 / 确认页 / 批改（第 1 步）。

设计原则：
  * 所有归纳与判断由本服务自己的 agent 完成，不依赖 GBrain 的摘要/抽取。
  * 模型全部走配置（config.json，由控制台「模型」页写入），换服务器/换模型只改配置。
  * 只读外部资料（vault 原始文件、云谷页面），不写 GBrain。
  * 手写识别置信度低 / 字迹不清 → 进确认页，不猜。
"""

import asyncio
import base64
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import unicodedata
import urllib.request
import wave
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import fitz  # PyMuPDF
from fastapi import Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse

import items as items_mod
import dictation as dict_mod
import brain
import collect
import mastery
import materials
import ocr_service
import srs

# --------------------------------------------------------------------------- #
# 配置
# --------------------------------------------------------------------------- #
BASE = Path(os.environ.get("EC_HOME", str(Path.home() / "workdash" / "english-center")))
LOCAL_TZ = ZoneInfo(os.environ.get("EC_TZ", "Asia/Shanghai"))
CONFIG_PATH = BASE / "config.json"
CFG = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
_CFG_MTIME = 0.0


def reload_cfg() -> None:
    """控制台改完配置不用重启：每次请求 stat 一下，变了就重新读。"""
    global CFG, _CFG_MTIME
    try:
        mt = CONFIG_PATH.stat().st_mtime
    except OSError:
        return
    if mt == _CFG_MTIME:
        return
    try:
        CFG = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        _CFG_MTIME = mt
    except Exception:  # noqa: BLE001
        pass
DB_PATH = Path(str(CFG["paths"]["db"]).replace("${EC_HOME}", str(BASE)).replace("$EC_HOME", str(BASE)))
OUT = Path(str(CFG["paths"]["out"]).replace("${EC_HOME}", str(BASE)).replace("$EC_HOME", str(BASE)))
INBOX = Path(str(CFG["paths"]["inbox"]).replace("${EC_HOME}", str(BASE)).replace("$EC_HOME", str(BASE)))

# 挂在 WorkDash 的 /english 下时用（Next rewrite 或 Caddy handle_path 都会剥掉前缀）。
# 空字符串 = 直接跑在根路径（本地 127.0.0.1:3030）。页面统一用相对链接 + <base>，
# 所以只有服务端重定向需要显式拼前缀。
BASE_PATH = (os.environ.get("EC_BASE_PATH") or str(CFG.get("paths", {}).get("base_path") or "")).rstrip("/")

_CFG_MTIME = CONFIG_PATH.stat().st_mtime if CONFIG_PATH.exists() else 0.0


def reload_config() -> None:
    """控制台改完 config.json 立即可用：mtime 变了就整份换掉（不重启进程）。"""
    global _CFG_MTIME
    try:
        m = CONFIG_PATH.stat().st_mtime
    except OSError:
        return
    if m == _CFG_MTIME:
        return
    try:
        new = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001  半写入的文件忽略，下次请求再试
        return
    CFG.clear()
    CFG.update(new)
    _CFG_MTIME = m


def u(path: str) -> str:
    """服务端重定向用的绝对路径（带挂载前缀）。"""
    return BASE_PATH + path


app = FastAPI(title="English Learning Center")


@app.middleware("http")
async def _hot_reload_cfg(request, call_next):
    reload_cfg()
    return await call_next(request)
_lock = threading.Lock()


@app.middleware("http")
async def _config_hot_reload(request, call_next):
    reload_config()
    return await call_next(request)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS homework (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  subject TEXT DEFAULT '',
  source_kind TEXT DEFAULT 'inbox',
  source_ref TEXT DEFAULT '',
  file_path TEXT NOT NULL,
  file_type TEXT DEFAULT '',
  pages INTEGER DEFAULT 0,
  status TEXT DEFAULT 'new',
  error TEXT DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  homework_id INTEGER NOT NULL,
  page INTEGER DEFAULT 1,
  zone TEXT DEFAULT '',
  item_no TEXT DEFAULT '',
  item_type TEXT DEFAULT 'fill_blank',
  printed_text TEXT DEFAULT '',
  blanks TEXT DEFAULT '',
  student_answer TEXT,
  answer_source TEXT DEFAULT 'none',
  legibility TEXT DEFAULT 'clear',
  confidence REAL DEFAULT 1.0,
  needs_confirm INTEGER DEFAULT 0,
  confirmed_at TEXT,
  ai_answer TEXT,
  verdict TEXT,
  error_type TEXT,
  explanation_zh TEXT,
  graded_at TEXT,
  raw_json TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  homework_id INTEGER NOT NULL,
  page INTEGER DEFAULT 1,
  zone TEXT DEFAULT '',
  title TEXT DEFAULT '',
  instruction TEXT DEFAULT '',
  word_bank TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT DEFAULT 'word',
  text TEXT NOT NULL,
  lemma TEXT NOT NULL,
  meaning_zh TEXT DEFAULT '',
  example_en TEXT DEFAULT '',
  reason_zh TEXT DEFAULT '',
  difficulty REAL DEFAULT 3.0,
  band TEXT DEFAULT 'medium',
  level INTEGER DEFAULT 0,
  error_count INTEGER DEFAULT 0,
  streak INTEGER DEFAULT 0,
  correct_count INTEGER DEFAULT 0,
  wrong_count INTEGER DEFAULT 0,
  band_pending INTEGER DEFAULT 0,
  band_target TEXT,
  interval_days REAL,
  next_due TEXT,
  last_reviewed_at TEXT,
  deleted_at TEXT,
  created_at TEXT,
  updated_at TEXT,
  UNIQUE(lemma, kind)
);
CREATE TABLE IF NOT EXISTS item_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  homework_id INTEGER,
  question_id INTEGER,
  origin TEXT DEFAULT 'error',
  verdict TEXT,
  created_at TEXT,
  UNIQUE(item_id, question_id, origin)
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  question_id INTEGER,
  mode TEXT DEFAULT 'manual',
  result TEXT,
  interval_days REAL,
  next_due TEXT,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_due ON items(next_due);
CREATE INDEX IF NOT EXISTS idx_items_level ON items(level);
CREATE TABLE IF NOT EXISTS dictation_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT,
  finished_at TEXT,
  total INTEGER DEFAULT 0,
  done INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS dictation_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  target_text TEXT NOT NULL,
  transcript TEXT DEFAULT '',
  score REAL DEFAULT 0,
  correct INTEGER DEFAULT 0,
  attempts INTEGER DEFAULT 0,
  round INTEGER DEFAULT 1,
  created_at TEXT,
  UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_dict_lines ON dictation_lines(session_id);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT,
  finished_at TEXT,
  targets TEXT NOT NULL,
  used TEXT DEFAULT '[]',
  turn INTEGER DEFAULT 0,
  max_turns INTEGER DEFAULT 6
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  note TEXT DEFAULT '',
  turn INTEGER DEFAULT 0,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_msg ON chat_messages(session_id, id);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT,
  ref TEXT,
  status TEXT,
  progress INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  message TEXT DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_q_hw ON questions(homework_id);
"""


def init_db() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with db() as c:
        c.executescript(SCHEMA)
        cols = {r[1] for r in c.execute("PRAGMA table_info(questions)")}
        if "item_type" not in cols:  # 老库补列
            c.execute("ALTER TABLE questions ADD COLUMN item_type TEXT DEFAULT 'fill_blank'")
        item_cols = {r[1] for r in c.execute("PRAGMA table_info(items)")}
        if "deleted_at" not in item_cols:  # 删除学习项用软删除，避免重新提炼时又冒出来
            c.execute("ALTER TABLE items ADD COLUMN deleted_at TEXT")
        c.execute("CREATE INDEX IF NOT EXISTS idx_items_deleted ON items(deleted_at)")
        # 会话大纲 / 总结
        for table, extra in (
            ("chat_sessions", ("outline", "summary")),
            ("dictation_sessions", ("outline", "summary", "length")),
        ):
            have = {r[1] for r in c.execute(f"PRAGMA table_info({table})")}
            for col in extra:
                if col not in have:
                    c.execute(f"ALTER TABLE {table} ADD COLUMN {col} TEXT")


# --------------------------------------------------------------------------- #
# 模型调用（OpenAI 兼容）
# --------------------------------------------------------------------------- #
def api_key() -> str:
    g = CFG["gateway"]
    env_name = g.get("api_key_env", "LITELLM_API_KEY")
    if os.environ.get(env_name):
        return os.environ[env_name]
    # 控制台「英语学习中心」槽位保存时写进来的密钥（容器里没有 .gbrain/env）。
    if str(g.get("api_key") or "").strip():
        return str(g["api_key"]).strip()
    f = Path(g.get("api_key_file", "")) if g.get("api_key_file") else None
    if f and f.exists():
        for line in f.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith(env_name + "="):
                return line.split("=", 1)[1].strip()
    raise RuntimeError(f"API key not found (env {env_name} or {f})")


def _post_chat(body: dict, timeout: int, base_url: str | None = None,
               key: str | None = None) -> dict:
    base = str(base_url or CFG["gateway"]["base_url"]).rstrip("/")
    req = urllib.request.Request(
        base + "/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {key or api_key()}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


_COOLDOWN: dict[str, float] = {}


def _cooling(model: str) -> bool:
    return time.time() < _COOLDOWN.get(model, 0)


def chat(model_cfg: dict, messages: list, max_tokens: int | None = None, temperature: float | None = None) -> str:
    """一次对话补全。

    reasoning_effort 默认 none（沿用 workdash 对推理模型空回复的修法）。
    * 402（网关余额/额度不足）不重试，直接给该模型设冷却，让上层降级到备用模型；
    * 429 / 5xx / 网络错误做退避重试；
    * 400 且带 reasoning_effort 时自动去掉该参数再试（部分模型不支持）。
    """
    body = {
        "model": model_cfg["model"],
        "messages": messages,
        "max_tokens": max_tokens or model_cfg.get("max_tokens", 4000),
        "temperature": model_cfg.get("temperature", 0.2),
    }
    eff = model_cfg.get("reasoning_effort")
    if eff:
        body["reasoning_effort"] = eff
    timeout = CFG["gateway"].get("timeout_seconds", 240)
    backoffs = CFG["gateway"].get("retry_backoff_seconds", [5, 15, 30])
    cooldown = CFG["gateway"].get("quota_cooldown_seconds", 600)
    last = ""
    bumped = False
    for attempt in range(len(backoffs) + 1):
        try:
            data = _post_chat(body, timeout,
                              base_url=model_cfg.get("base_url"),
                              key=model_cfg.get("api_key") or None)
            if not data.get("choices"):
                raise RuntimeError(f"gateway returned no choices: {str(data)[:300]}")
            ch = data["choices"][0]
            content = (ch.get("message") or {}).get("content") or ""
            if not content.strip():
                # 推理型模型可能把额度花在 reasoning 上；先去掉推理参数原样再来一次。
                if body.pop("reasoning_effort", None) is not None:
                    continue
                # 若仍被 length 截断，说明 max_tokens 太小（推理模型会先花预算思考），
                # 抬高一次额度再试，避免小调用（科目判断、短 JSON）全灭。
                if not bumped and ch.get("finish_reason") == "length":
                    bumped = True
                    body["max_tokens"] = max(256, int(body.get("max_tokens") or 0) * 4)
                    continue
                raise RuntimeError(f"gateway returned empty content (finish_reason={ch.get('finish_reason')})")
            return content
        except urllib.error.HTTPError as e:
            detail = e.read()[:300]
            last = f"gateway {e.code}: {detail!r}"
            if e.code == 400 and "reasoning_effort" in body:
                body.pop("reasoning_effort", None)  # 该模型不支持，去掉再试
                continue
            if e.code == 402:
                _COOLDOWN[body["model"]] = time.time() + cooldown
                raise RuntimeError(last)
            if e.code in (429, 500, 502, 503, 504) and attempt < len(backoffs):
                time.sleep(backoffs[attempt])
                continue
            raise RuntimeError(last)
        except (urllib.error.URLError, TimeoutError) as e:
            last = f"gateway unreachable: {e}"
            if isinstance(e, TimeoutError) or "timed out" in str(e).lower():
                # 超时不再退避重试，几秒的等待已经够难受了，直接交给上层换备用模型
                raise RuntimeError(f"gateway timeout: {e}")
            if attempt < len(backoffs):
                time.sleep(backoffs[attempt])
                continue
            raise RuntimeError(last)
    raise RuntimeError(last)


def chat_with_fallback(role: str, messages: list, max_tokens: int | None = None,
                       model: str | None = None) -> tuple[str, str]:
    """先试主模型，额度不足/不可用时降级到 <role>_fallback。返回 (输出, 实际使用的模型名)。

    主模型处于冷却期（刚撞过 402）时直接走备用模型，避免每个批次都白等重试。
    """
    try:
        reload_cfg()  # 后台线程（采集/自动批改）不经过 HTTP 中间件，这里补一次热加载
    except Exception:  # noqa: BLE001
        pass
    main = dict(CFG["models"][role])
    if model:
        main["model"] = model
    fb = CFG["models"].get(f"{role}_fallback")
    if not fb and role in ("vlm", "llm_grade"):
        # 视觉/批改槽位没有专属备用时，用学校代理兜底（它也支持读图），
        # 避免 step_plan 402/限流时整份作业直接失败。
        fb = CFG["models"].get("llm_fallback")
    def _order():
        if not (fb and fb.get("model") != main.get("model")):
            return [main]
        return [fb, main] if _cooling(main["model"]) else [main, fb]

    last_err: Exception | None = None
    for round_no in range(2):
        order = _order()
        for i, cfgm in enumerate(order):
            try:
                mt = max_tokens
                if max_tokens and cfgm.get("max_tokens"):
                    # 每个模型有自己的输出上限；降级到备用模型时不能沿用主模型的大额度
                    mt = min(int(max_tokens), int(cfgm["max_tokens"]))
                return chat(cfgm, messages, max_tokens=mt), (
                    cfgm["model"] if i == 0 else f'{cfgm["model"]}（{order[0]["model"]} 不可用，已降级）'
                )
            except RuntimeError as e:
                last_err = e
                if not any(k in str(e) for k in ("402", "429", "unreachable", "no choices", "timeout", "empty content")):
                    raise
        # 学校网关有多个上游，偶发单个上游余额不足；稍等再走一轮备用模型
        if round_no == 0 and last_err and "402" in str(last_err):
            time.sleep(15)
            continue
        break
    raise last_err if last_err else RuntimeError("no model available")


def _clean_reply(t: str) -> str:
    """去掉音频对话模型偶发的（情绪/语气说明）和 markdown 强调符。"""
    t = (t or "").strip()
    t = re.sub(r"（[^）]*）", "", t)
    t = t.replace("**", "").replace("__", "")
    return re.sub(r"[ \t]+\n", "\n", t).strip()


def _salvage_reply(raw: str) -> str:
    """模型偶尔不吐 JSON，直接从纯文本里捞出可用的回复。"""
    t = (raw or "").strip()
    if not t:
        return ""
    t = re.sub(r"^```[a-zA-Z]*\s*", "", t)
    t = re.sub(r"\s*```$", "", t).strip()
    m = re.search(r'"(?:reply|text|answer|message)"\s*:\s*"((?:[^"\\]|\\.)*)"', t)
    if m:
        try:
            return _clean_reply(json.loads('"' + m.group(1) + '"'))
        except Exception:  # noqa: BLE001
            return _clean_reply(m.group(1))
    t = re.sub(r"^(assistant|ai|tutor|teacher)\s*[::]\s*", "", t, flags=re.I)
    return _clean_reply(t.strip().strip('"'))


def parse_json(text: str) -> dict | list:
    """容忍 ```fence``` 与其他噪声的 JSON 解析。"""
    t = text.strip()
    t = re.sub(r"^```[a-zA-Z]*\s*", "", t)
    t = re.sub(r"\s*```$", "", t)
    try:
        return json.loads(t)
    except Exception:
        pass
    # 先尝试标准 JSON，再用 ast.literal_eval 兼容模型吐出来的 Python 单引号 dict
    for opener, closer in (("{", "}"), ("[", "]")):
        i, j = t.find(opener), t.rfind(closer)
        if i >= 0 and j > i:
            try:
                return json.loads(t[i : j + 1])
            except Exception:
                pass
            try:
                import ast
                py = t[i : j + 1]
                for pat, rep in (("true", "True"), ("false", "False"), ("null", "None")):
                    py = re.sub(rf"\b{pat}\b", rep, py)
                return ast.literal_eval(py)
            except Exception:
                continue
    fixed = _repair_json_text(t)
    if fixed != t:
        try:
            return json.loads(fixed)
        except Exception:
            pass
    salvaged = _salvage_json(t) or _salvage_json(fixed)
    if salvaged is not None:
        return salvaged
    raise ValueError(f"no JSON found in model output: {t[:200]!r}")


def _repair_json_text(t: str) -> str:
    """模型偶尔会在 JSON 里塞括号注释或尾逗号，先做一轮清洗。"""
    t = re.sub(r",\s*\([^()]*\)", ",", t)          # ... , ("说明") 
    t = re.sub(r"\s*\([^()]*\)\s*(?=[,}\]])", "", t)
    t = re.sub(r"/\*.*?\*/", "", t, flags=re.S)       # /* ... */
    t = re.sub(r"(?m)(?<![:\"])//[^\n\"]*$", "", t)  # // 行尾注释
    t = re.sub(r",\s*([\]}])", r"\1", t)              # 尾逗号
    return t


def _salvage_json(text: str):
    """输出被 max_tokens 截断时，回退到最后一个完整的题目对象并补齐括号。"""
    i = text.find("{")
    if i < 0:
        return None
    s = text[i:]
    stack: list[str] = []
    in_str = esc = False
    last_safe = None
    for idx, ch in enumerate(s):
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[": 
            stack.append(ch)
        elif ch in "}]":
            if not stack:
                continue
            stack.pop()
            if not stack:
                try:
                    return json.loads(s[: idx + 1])
                except Exception:
                    return None
            # items 数组里一个完整对象结束的位置
            if len(stack) == 2 and stack[-1] == "[" and ch == "}":
                last_safe = idx + 1
    if last_safe:
        for closers in ("]}", "]}}", "}]}}"):
            try:
                return json.loads(s[:last_safe] + closers)
            except Exception:
                continue
    return None


# --------------------------------------------------------------------------- #
# 解析
# --------------------------------------------------------------------------- #
def sniff(path: Path) -> str:
    head = path.open("rb").read(8)
    if head[:5] == b"%PDF-":
        return "pdf"
    if head[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if head[:4] == b"RIFF":
        return "webp"
    return path.suffix.lower().lstrip(".") or "unknown"


TEXT_PROMPT = """You are a homework digitizer. Below is the TEXT LAYER extracted from one page of a school English homework (printed questions; answers, if any, are typed).
Return STRICT JSON only, no markdown fence:
{{"page_title":str,
 "sections":[{{"zone":str,"title":str,"instruction":str,"word_bank":str}}],
 "items":[{{"no":str,"zone":str,"type":"fill_blank"|"choice"|"writing"|"other","printed_text":str,"blanks":str,"student_answer":str_or_null,"answer_source":"printed"|"none","legibility":"clear","confidence":0-1}}]}}
Rules:
- Rebuild the exercise items from the layout: merge wrapped lines into one question, and split at question numbers.
- type: "fill_blank" for gap-fill, "choice" for multiple-choice, "writing" for free-writing/composition tasks, "other" otherwise.
- printed_text: the question as printed, keep blanks as ___ (never insert any answer into it).
- If the student's typed answer is visibly part of the text, put it in student_answer and set answer_source "printed"; otherwise student_answer null.
- sections: each zone's printed heading/instruction/word bank (word_bank exact list separated by " • ", or "").
- Answer keys and scoring boxes are not items; skip them.
- Output JSON only.

PAGE TEXT:
{text}"""


def _log(msg: str) -> None:
    print(f"[ec] {msg}", file=sys.stderr, flush=True)


def _cfg_model(value: object, fallback: str, what: str) -> str:
    """模型名以控制台为准（config.json 由 WorkDash「模型管理」页写入）。

    掉到内置默认时留一条日志：否则「控制台改了却没生效」在边车侧查不到痕迹。
    """
    text = str(value or "").strip()
    if text:
        return text
    _log(f"{what}未在控制台配置，暂用内置默认 {fallback}")
    return fallback


# --------------------------------------------------------------------------- #
# 准备页进度：点击「开始对话 / 开始听写」后先展示进度，完成后再进正题
# --------------------------------------------------------------------------- #
_PREP_LOCK = threading.Lock()
_PREP: dict[tuple[str, int], dict] = {}


def _prep_begin(kind: str, sid: int, target: str, force: bool = False) -> tuple[dict, bool]:
    """建立或复用一次准备任务；返回 (state, 是否新任务)。"""
    key = (kind, int(sid))
    now = time.time()
    with _PREP_LOCK:
        st = _PREP.get(key)
        if st and not force:
            return st, False
        if st and force and st.get("status") == "running":
            return st, False
        st = {"events": [], "status": "running", "target": target,
              "error": "", "started": now, "finished": 0.0}
        _PREP[key] = st
        for k, v in list(_PREP.items()):
            if k != key and v.get("status") != "running" and now - float(v.get("started") or now) > 3600:
                _PREP.pop(k, None)
        return st, True


def _prep_push(kind: str, sid: int, obj: dict) -> None:
    with _PREP_LOCK:
        st = _PREP.get((kind, int(sid)))
        if not st:
            return
        st["events"].append(obj)
        if len(st["events"]) > 3000:
            del st["events"][: len(st["events"]) - 3000]


def _prep_log(kind: str, sid: int, msg: str, level: str = "info") -> None:
    _prep_push(kind, sid, {"kind": level, "msg": str(msg), "at": now_iso()})


def _prep_delta(kind: str, sid: int, slot: str, text: str) -> None:
    if text:
        _prep_push(kind, sid, {"kind": "delta", "slot": slot, "text": str(text), "at": now_iso()})


def _prep_reset(kind: str, sid: int, slot: str) -> None:
    _prep_push(kind, sid, {"kind": "reset", "slot": slot, "at": now_iso()})


def _prep_card(kind: str, sid: int, slot: str, data: dict) -> None:
    _prep_push(kind, sid, {"kind": "card", "slot": slot, "data": data, "at": now_iso()})


def _prep_finish(kind: str, sid: int, target: str | None = None, error: str = "") -> None:
    with _PREP_LOCK:
        st = _PREP.get((kind, int(sid)))
        if not st:
            return
        if target:
            st["target"] = target
        st["error"] = str(error or "")
        st["status"] = "error" if error else "done"
        st["finished"] = time.time()


def _prep_snapshot(kind: str, sid: int) -> dict | None:
    with _PREP_LOCK:
        st = _PREP.get((kind, int(sid)))
        if not st:
            return None
        return {"events": list(st["events"]), "status": st["status"],
                "target": st["target"], "error": st["error"]}


def text_extract(page_text: str) -> dict:
    """有文字层的页面：让文本模型按题结构化（比逐行切分可用得多）。"""
    mt = int(CFG.get("extract", {}).get("text_max_tokens", 6000))
    raw, _model = chat_with_fallback(
        "llm", [{"role": "user", "content": TEXT_PROMPT.format(text=page_text)}], max_tokens=mt)
    data = parse_json(raw)
    if not (data.get("items") or []):
        raise ValueError("text extraction returned no items")
    return data


VLM_PROMPT = """You are a homework digitizer. This is a page from a school English homework (printed questions, possibly with HANDWRITTEN answers).
Extract the page into STRICT JSON (no markdown fence, no comments, no trailing commas):
{"page_title":str,
 "items":[{"no":str,"zone":str,"type":"fill_blank"|"choice"|"writing"|"other","printed_text":str,"blanks":str,"student_answer":str_or_null,"answer_source":"printed"|"handwritten"|"none","legibility":"clear"|"unclear"|"illegible","confidence":0-1}],
 "sections":[{"zone":str,"title":str,"instruction":str,"word_bank":str}]}
Output "items" FIRST, and keep each "instruction" under 200 characters.
Rules for "items":
- COVERAGE: list EVERY numbered question/blank on the page, one item per number. Never merge two numbered questions into one item and never skip a number. If numbering restarts in a new zone, still include every item.
- A reading passage is context, not an item: output only the numbered questions that follow it. If a table / graphic organizer IS the exercise, output one item per row or pair the student must complete.
- type: "fill_blank" for gap-fill items, "choice" for multiple-choice, "writing" for free-writing / composition tasks (e.g. "Write 4-5 sentences..."), "other" otherwise.
- printed_text: the question as printed, keep blanks as ___ (never insert the student's answer into it). For "writing" items keep the full instruction.
- If one numbered question contains several blanks, keep it as ONE item and put all blanks in "blanks".
- blanks: what the blank/error spot is asking for, short.
- student_answer: exactly what the student wrote by hand, verbatim, keep spelling mistakes; null if nothing is written.
- If handwriting cannot be read reliably, set legibility accordingly and confidence < 0.6. Never guess.
- If TWO OR MORE alternative answers are written for one item, or text is crossed out / ambiguous, you MUST set legibility:"unclear" and confidence < 0.6, and put what you see in student_answer.
Rules for "sections" (the grader needs these, never drop them):
- zone: the section letter/label as printed (e.g. "A", "B", "D", "E").
- title: the zone heading as printed (e.g. "ZONE 1 CHOOSE WITH PRECISION").
- instruction: the full printed instruction line(s) for that zone, verbatim.
- word_bank: if the zone gives a word bank / options list, the exact list separated by " • "; else "".
- NEVER omit a printed word bank: the grader may only accept answers from it.
- Skip other headers and scoring boxes that are not items.
- Output JSON only."""

WRITING_HINT = re.compile(r"\b(write|writing|essay|paragraph|composition|reflection|summariz|translate)\w*", re.I)


def classify_item(printed: str) -> str:
    """文字层 PDF 的题型兜底判断（视觉路径由模型直接给 type）。"""
    t = (printed or "").strip()
    if "___" in t or re.search(r"_+\s*\(", t):
        return "fill_blank"
    if re.search(r"(^|\s)[A-D][.)]\s", t) or re.search(r"\bA[.\s].{1,80}\bB[.\s]", t):
        return "choice"
    if WRITING_HINT.search(t):
        return "writing"
    return "other"


WRITING_GRADE_PROMPT = """You are an experienced English teacher grading ONE free-writing task from a student's homework.

HOMEWORK: {title}
ASSIGNMENT (as printed): {instruction}
STUDENT WRITING: {answer}

Assess it as a teacher would:
1) Does it follow the assignment (length/points, content)?
2) Are the target grammar/vocabulary points (this unit: frequency adverbs/adverbials) used correctly? Quote each misuse.
3) List the real language errors (grammar / spelling / collocation), quoting the wrong bit. Do not invent errors.
Output STRICT JSON only, no markdown fence:
{{"ai_answer":str,"verdict":"correct"|"wrong"|"uncertain"|"no_answer","error_type":str_or_null,"explanation_zh":str,"confidence":0-1}}
- ai_answer: a corrected version of the student's text, kept as close to the original as possible.
- verdict: "wrong" if there is any real error that should be fixed, else "correct".
- explanation_zh: 给学生看的中文点评，2-3 句：先肯定优点，再逐个指出错误并给出改法。"""


GRADE_PROMPT = """You are an experienced English teacher.

HOMEWORK: {title}

ZONE INSTRUCTIONS AND WORD BANKS (authoritative):
{banks}

Below are exercise items. "printed_text" is the question as printed (___ marks blanks). "student_answer" is what the student wrote (may be empty).

{items}

TASK:
1) Solve every item YOURSELF independently (decide the correct answer; for "repair the error" items give the corrected sentence).
2) Do NOT judge the student. Only give the reference answer and other acceptable variants.
3) Output STRICT JSON only, no markdown fence:
{{"items":[{{"qid":int,"ai_answer":str,"accept":[str],"explanation_zh":str,"error_hint":str_or_null}}],"summary_zh":str}}
- ai_answer: the single best answer (for multiple blanks, join with ", ").
- accept: other equally correct answers (synonyms the word bank allows, article/plural variants); [] if none.
HARD RULES:
- If a zone gives a word bank, the correct answer MUST be one of the words in that bank. Never propose a word outside the bank; if the student's answer is in the bank and fits the frequency, it is correct.
- Judge the student's answer by the zone's own word bank and instruction, not by your own preference for a synonym.
error_hint: if this item is easy to get wrong, name the likely error type (spelling / grammar_tense / grammar_position / word_choice / collocation / incomplete); else null.
explanation_zh: 给学生看的中文解析，说明正确答案为什么对，一句话。"""


def render_pdf_pages(path: Path, hw_id: int) -> list[dict]:
    """把 PDF 每页渲染成 PNG，返回 [{page, image, text}]。"""
    outdir = OUT / str(hw_id)
    outdir.mkdir(parents=True, exist_ok=True)
    doc = fitz.open(path)
    pages = []
    dpi = CFG["extract"].get("render_dpi", 150)
    max_pages = int(CFG["extract"].get("max_pages", 8) or 0)
    for i, page in enumerate(doc):
        if max_pages and i >= max_pages:
            _log(f"render_pdf_pages: 只处理前 {max_pages} 页（{path.name}）")
            break
        pix = page.get_pixmap(dpi=dpi)
        img = outdir / f"p{i + 1}.png"
        pix.save(img)
        pages.append({"page": i + 1, "image": img, "text": (page.get_text() or "").strip()})
    doc.close()
    return pages


def _norm(s) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).strip()


def merge_passes(passes: list[dict]) -> dict:
    """多次识别互相校验。

    规则（对应「绝不猜」）：
      * 各次学生答案一致 → 视为可信，取最高置信度、清掉 unclear 标记（避免自报置信度抖动造成误标）；
      * 各次答案不一致 → 一律标为待确认，并把不同读法都记进 _conflict 供确认页显示。
    """
    base = dict(passes[0])
    items = list(base.get("items") or [])
    others = [list(p.get("items") or []) for p in passes[1:]]
    for i, it in enumerate(items):
        reads = [(it, str(it.get("student_answer") or ""))]
        for o in others:
            if i < len(o):
                reads.append((o[i], str(o[i].get("student_answer") or "")))
        norms = {_norm(v) for _o, v in reads if _norm(v)}
        if not norms:  # 各次都是空 → 没作答
            continue
        if len(norms) == 1:
            it["confidence"] = max(float(o.get("confidence") or 0) for o, _v in reads)
            if all(str(o.get("legibility") or "clear").lower() != "illegible" for o, _v in reads):
                it["legibility"] = "clear"
        else:
            it["_conflict"] = " / ".join(v or "空" for _o, v in reads)
            it["legibility"] = "unclear"
            it["confidence"] = min(float(o.get("confidence") or 0.4) for o, _v in reads)
        if not str(it.get("zone") or "").strip():
            for o, _v in reads[1:]:
                if str(o.get("zone") or "").strip():
                    it["zone"] = o["zone"]
                    break
    counts = {len(p.get("items") or []) for p in passes}
    if len(counts) > 1:  # 两次识别的题数不同 → 整页都需人工确认
        for it in items:
            note = "两次识别题数不一致"
            it["_conflict"] = f'{it.get("_conflict")} / {note}'.strip(" /")
            it["legibility"] = "unclear"
            it["confidence"] = min(float(it.get("confidence") or 0.4), 0.5)
    secs, seen = [], set()
    for p in passes:
        for s in (p.get("sections") or []):
            k = (_norm(s.get("zone")), _norm(s.get("instruction"))[:40])
            if k in seen:
                continue
            seen.add(k)
            secs.append(s)
    base["items"] = items
    base["sections"] = secs
    base["_passes"] = len(passes)
    return base


def vlm_extract(img_path: Path, retry_empty: bool = True) -> dict:
    b64 = base64.b64encode(img_path.read_bytes()).decode()
    msgs = [{"role": "user", "content": [
        {"type": "text", "text": VLM_PROMPT},
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
    ]}]
    n = max(1, int(CFG["extract"].get("verify_passes", 1)))
    passes = []
    last_err = ""
    for _ in range(n):
        try:
            raw, _model = chat_with_fallback("vlm", msgs)
            passes.append(parse_json(raw))
        except Exception as e:  # noqa: BLE001
            last_err = str(e)[:200]
    if not passes:
        # 模型偶尔会吐坏 JSON，值得原样再试一次（比整份作业失败便宜）
        try:
            raw, _model = chat_with_fallback("vlm", msgs)
            passes.append(parse_json(raw))
        except Exception as e:  # noqa: BLE001
            last_err = str(e)[:200]
    if not passes:
        raise RuntimeError(f"视觉识别失败：{last_err}")
    merged = merge_passes(passes)
    # 只有第一遍明显不可靠（没有题 / 置信度很低）才补第二遍
    if n == 1 and _extract_unreliable(merged):
        try:
            raw, _model = chat_with_fallback("vlm", msgs)
            merged = merge_passes(passes + [parse_json(raw)])
        except Exception as e:  # noqa: BLE001
            _log(f"视觉补第二遍失败（沿用第一遍）: {e}")
    # 整页返回 0 题经常是模型偶发漏答（不代表页面真没题）：再补一次，拿到题就用
    if retry_empty and not (merged.get("items") or []):
        for _ in range(2):
            try:
                raw, _model = chat_with_fallback("vlm", msgs)
                cand = parse_json(raw)
            except Exception as e:  # noqa: BLE001
                _log(f"空页补识别失败: {e}")
                continue
            if cand.get("items"):
                merged = merge_passes(passes + [cand])
                break
    return merged


def _score_extract(data: dict) -> float:
    """粗略衡量一次识别的可信度：题数 × 平均置信度（留一点题数权重）。"""
    items = data.get("items") or []
    if not items:
        return 0.0
    conf = [float(i.get("confidence") or 0) for i in items]
    return len(items) * (sum(conf) / len(conf))


def _extract_unreliable(data: dict) -> bool:
    items = data.get("items") or []
    if not items:
        return True
    conf = [float(i.get("confidence") or 0) for i in items]
    return (sum(conf) / len(conf)) < 0.5


KIND_PROMPT = """看一眼这张作业扫描件，判断它是不是英语作业。只输出 JSON：
{"language":"en"或"zh","subject":"english"或"math"或"chinese"或"other"}
判断依据是印刷题目用的语言和科目，不要受手写内容影响。不要输出别的内容。"""

KIND_TEXT_PROMPT = """下面是作业扫描件一页的 OCR 文字。判断它是不是英语作业。只输出 JSON：
{"language":"en"或"zh","subject":"english"或"math"或"chinese"或"other"}
判断依据是印刷题目用的语言和科目，不要受手写内容影响。不要输出别的内容。"""


def _classify_from_text(text: str) -> dict:
    try:
        raw, _m = chat_with_fallback(
            "llm",
            [{"role": "user", "content": KIND_TEXT_PROMPT + "\n\nOCR TEXT:\n" + text[:6000]}],
            max_tokens=2000)
        return parse_json(raw) or {}
    except Exception as e:  # noqa: BLE001
        _log(f"OCR 科目判断失败（回退视觉）: {e}")
        return {}


def _probe_png(png: bytes) -> dict:
    # 先 OCR 出文字，用文本模型判断语言/科目；OCR 不可用时再走视觉模型。
    if ocr_service.enabled():
        try:
            text = ocr_service.ocr_bytes(png, "page.png", max_pages=1)
        except Exception as e:  # noqa: BLE001
            _log(f"OCR 服务不可用（科目判断回退视觉）: {e}")
            text = ""
        if text:
            got = _classify_from_text(text)
            if got.get("subject") or got.get("language"):
                return got
    b64 = base64.b64encode(png).decode()
    msgs = [{"role": "user", "content": [
        {"type": "text", "text": KIND_PROMPT},
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
    ]}]
    try:
        raw, _m = chat_with_fallback("vlm", msgs, max_tokens=2000)
        return parse_json(raw) or {}
    except Exception as e:  # noqa: BLE001
        _log(f"科目判断失败（继续按英语处理）: {e}")
        return {}


def _probe_page_kind(img_path) -> dict:
    return _probe_png(Path(img_path).read_bytes())


def probe_pdf_bytes(data: bytes) -> dict:
    """只看第一页判断科目，供采集器在落盘前用。"""
    doc = fitz.open(stream=data, filetype="pdf")
    try:
        pix = doc[0].get_pixmap(dpi=110)
        return _probe_png(pix.tobytes("png"))
    finally:
        doc.close()


ROTATE_PROMPT = """判断这张试卷扫描件的方向。只输出 JSON：
{"rotation": 0}
rotation 是「顺时针转多少度才能让文字正过来」，只能是 0、90、180、270。
文字已经正着就填 0。不要输出别的内容。"""


def _text_axis(img_path) -> str:
    """判断文字行是横的还是竖的（不依赖模型）。

    扫描件转正后文字行是水平的；如果整页被转了 90/270，文字行就是竖的。
    用相邻像素差分的总和判断：横排文字的横向笔画多，dy 明显大于 dx。
    返回 "h"（0/180 候选）或 "v"（90/270 候选）。
    """
    try:
        pix = fitz.Pixmap(str(img_path))
        if pix.n != 1:
            pix = fitz.Pixmap(fitz.csGRAY, pix)
        factor = max(1, int(max(pix.width, pix.height) / 600))
        if factor > 1:
            pix.shrink(factor)
        w, h = pix.width, pix.height
        s, st = pix.samples, pix.stride
        dx = dy = 0
        for y in range(h - 1):
            b, b2 = y * st, (y + 1) * st
            for x in range(w - 1):
                v = s[b + x]
                dx += abs(s[b + x + 1] - v)
                dy += abs(s[b2 + x] - v)
        return "h" if dy >= dx else "v"
    except Exception as e:  # noqa: BLE001
        _log(f"方向轴判断失败（按横向处理）: {e}")
        return "h"


def _probe_rotation(img_path) -> int:
    b64 = base64.b64encode(img_path.read_bytes()).decode()
    msgs = [{"role": "user", "content": [
        {"type": "text", "text": ROTATE_PROMPT},
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
    ]}]
    try:
        raw, _m = chat_with_fallback("vlm", msgs, max_tokens=4000)
        angle = int((parse_json(raw) or {}).get("rotation") or 0)
        return angle % 360
    except Exception as e:  # noqa: BLE001
        _log(f"方向判断失败: {e}")
        return 0


def _rotate_img(src, angle: int, hw_id: int, page_no: int):
    """用 PyMuPDF 把图片转正（不用 Pillow）。"""
    d = OUT / str(hw_id)
    d.mkdir(parents=True, exist_ok=True)
    out = d / f"p{page_no}_r{angle}.png"
    doc = fitz.open()
    pix = fitz.Pixmap(str(src))
    w, h = pix.width, pix.height
    rect = fitz.Rect(0, 0, h, w) if angle in (90, 270) else fitz.Rect(0, 0, w, h)
    page = doc.new_page(width=rect.width, height=rect.height)
    page.insert_image(rect, filename=str(src), rotate=angle)
    page.get_pixmap(dpi=72).save(str(out))
    doc.close()
    return out


def _publish_rotation(src, angle: int, hw_id: int, page_no: int):
    """把转正后的图写回 p{page}.png；这样页面 /img 看到的也是正的。"""
    dst = OUT / str(hw_id) / f"p{page_no}.png"
    if not angle:
        return dst
    tmp = _rotate_img(src, angle, hw_id, page_no)
    if Path(tmp).resolve() != dst.resolve():
        shutil.copyfile(tmp, dst)
    return dst


def upsert_questions(hw_id: int, page_no: int, items: list[dict]) -> int:
    n = 0
    thr = CFG["extract"].get("confirm_confidence_below", 0.75)
    bad_leg = set(CFG["extract"].get("confirm_legibility", []))
    with db() as c:
        for it in items:
            conf = float(it.get("confidence") or 0)
            leg = (it.get("legibility") or "clear").lower()
            itype = str(it.get("type") or "").strip() or classify_item(str(it.get("printed_text") or ""))
            if itype not in ("fill_blank", "choice", "writing", "other"):
                itype = "other"
            conflict = it.get("_conflict")
            needs = 1 if (conf < thr or leg in bad_leg or conflict) else 0
            c.execute(
                """INSERT INTO questions(homework_id,page,zone,item_no,item_type,printed_text,blanks,student_answer,
                       answer_source,legibility,confidence,needs_confirm,raw_json)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    hw_id, page_no, str(it.get("zone") or ""), str(it.get("no") or ""), itype,
                    str(it.get("printed_text") or ""), str(it.get("blanks") or ""),
                    (None if it.get("student_answer") in (None, "", "null") else str(it.get("student_answer"))),
                    str(it.get("answer_source") or "none"), leg, conf, needs,
                    json.dumps(it, ensure_ascii=False),
                ),
            )
            n += 1
    return n


def upsert_sections(hw_id: int, page_no: int, sections: list[dict]) -> int:
    n = 0
    with db() as c:
        for s in sections or []:
            instr = str(s.get("instruction") or "").strip()
            bank = str(s.get("word_bank") or "").strip()
            if not (instr or bank):
                continue
            c.execute(
                "INSERT INTO sections(homework_id,page,zone,title,instruction,word_bank) VALUES(?,?,?,?,?,?)",
                (hw_id, page_no, str(s.get("zone") or ""), str(s.get("title") or ""), instr, bank),
            )
            n += 1
    return n


INSTR_RE = re.compile(r"^(?:[A-Z][.)]\s*)?(choose|write|complete|read|repair|fix|fill|answer|match|circle|use|translate)\b", re.I)
BANK_RE = re.compile(r"^word bank\s*:?\s*(.+)$", re.I)


def text_sections(lines: list[str]) -> list[dict]:
    """文字层 PDF 的板块说明兜底抓取（含 Word bank 行）。"""
    secs: list[dict] = []
    pending_bank = ""
    for ln in lines:
        s = ln.strip()
        m = BANK_RE.match(s)
        if m:
            if secs:
                secs[-1]["word_bank"] = (secs[-1]["word_bank"] + " • " + m.group(1)).strip(" •")
            else:
                pending_bank = m.group(1)
            continue
        if INSTR_RE.match(s) and len(s) > 12:
            zm = re.match(r"^([A-Z])[.)]\s*", s)
            secs.append({"zone": zm.group(1) if zm else "", "title": "", "instruction": s, "word_bank": pending_bank})
            pending_bank = ""
    return secs


def zone_banks(hw_id: int) -> dict:
    """zone → 说明/词库 文本，供批改时使用。"""
    out: dict[str, str] = {}
    with db() as c:
        for s in c.execute("SELECT * FROM sections WHERE homework_id=? ORDER BY page,id", (hw_id,)):
            key = (s["zone"] or "").strip().upper()
            txt = " ".join(x for x in [s["instruction"], f'word bank: {s["word_bank"]}' if s["word_bank"] else ""] if x)
            if key and key in out:
                out[key] += " | " + txt
            elif key:
                out[key] = txt
    return out


def job_set(jid: str, **kw) -> None:
    if not kw:
        return
    kw["updated_at"] = now_iso()
    sets = ", ".join(f"{k}=?" for k in kw)
    with db() as c:
        c.execute(f"UPDATE jobs SET {sets} WHERE id=?", list(kw.values()) + [jid])


def job_new(kind: str, ref: str, total: int = 0) -> str:
    jid = uuid.uuid4().hex[:12]
    with db() as c:
        c.execute(
            "INSERT INTO jobs(id,kind,ref,status,progress,total,message,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?)",
            (jid, kind, ref, "running", 0, total, "", now_iso(), now_iso()),
        )
    return jid


# --------------------------------------------------------------------------- #
# 作业入库
# --------------------------------------------------------------------------- #
def enqueue(path_str: str, title: str = "", subject: str = "",
            source_kind: str | None = None, source_ref: str = "") -> int:
    """只登记入库，不解析。邮箱采集器用它把作业放进待解析队列。"""
    path = Path(path_str).expanduser()
    if not path.exists():
        raise HTTPException(400, f"文件不存在：{path}")
    kind = sniff(path)
    if kind not in ("pdf", "png", "jpeg", "webp"):
        raise HTTPException(400, f"暂不支持的文件类型：{kind}（支持 PDF / 图片）")
    with db() as c:
        row = c.execute("SELECT id FROM homework WHERE file_path=? ORDER BY id LIMIT 1",
                        (str(path),)).fetchone()
        if row:
            return int(row["id"])
        if source_kind == "email" and source_ref:
            row = c.execute(
                "SELECT id FROM homework WHERE source_kind='email' AND source_ref=?",
                (source_ref,)).fetchone()
            if row:
                return int(row["id"])
        cur = c.execute(
            "INSERT INTO homework(title,subject,source_kind,source_ref,file_path,file_type,status,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?)",
            (title or path.stem, subject,
             source_kind or ("inbox" if INBOX in path.parents else "local"),
             source_ref or str(path),
             str(path), kind, "new", now_iso(), now_iso()),
        )
        return int(cur.lastrowid)


def parse_homework(hw_id: int, pre_checked: bool = False) -> int:
    """把队列里的待解析作业真正送进解析线程。"""
    with db() as c:
        row = c.execute("SELECT * FROM homework WHERE id=?", (hw_id,)).fetchone()
        if not row:
            raise HTTPException(404, "作业不存在")
        if row["status"] not in ("new", "failed"):
            return hw_id
        c.execute("UPDATE homework SET status='processing', error='', updated_at=? WHERE id=?",
                  (now_iso(), hw_id))
        path = Path(row["file_path"]).expanduser()
        kind = row["file_type"] or sniff(path)
    if not path.exists():
        with db() as c:
            c.execute("UPDATE homework SET status='failed', error='文件不存在', updated_at=? WHERE id=?",
                      (now_iso(), hw_id))
        raise HTTPException(400, f"文件不存在：{path}")
    jid = job_new("ingest", str(hw_id))
    threading.Thread(target=_ingest_worker, args=(hw_id, path, kind, jid, pre_checked),
                     daemon=True).start()
    return hw_id


def ingest(path_str: str, title: str = "", subject: str = "",
           source_kind: str | None = None, source_ref: str = "",
           pre_checked: bool = False) -> int:
    hw_id = enqueue(path_str, title=title, subject=subject,
                    source_kind=source_kind, source_ref=source_ref)
    return parse_homework(hw_id, pre_checked=pre_checked)


def _english_ratio(text: str) -> float:
    letters = sum(1 for ch in text if ch.isascii() and ch.isalpha())
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    total = letters + cjk
    return (letters / total) if total else 0.0


def _ingest_worker(hw_id: int, path: Path, kind: str, jid: str, pre_checked: bool = False) -> None:
    try:
        with db() as c:
            _hw = c.execute("SELECT source_kind FROM homework WHERE id=?", (hw_id,)).fetchone()
        is_email = bool(_hw and _hw["source_kind"] == "email")
        if kind == "pdf":
            pages = render_pdf_pages(path, hw_id)
            min_chars = CFG["extract"].get("text_layer_min_chars", 80)
            job_set(jid, total=len(pages))
            total_items = 0
            page_texts: list[str] = []
            doc_rot = 0  # 整份扫描件共用的旋转角度
            for p in pages:
                if len(p["text"]) >= min_chars:
                    # 有文字层：优先让文本模型按题结构化，失败才退回逐行
                    lines = [ln.strip() for ln in p["text"].splitlines() if ln.strip()]
                    try:
                        data = text_extract(p["text"])
                        secs = data.get("sections") or text_sections(lines)
                        page_items = data.get("items") or []
                        if not page_items:
                            raise ValueError("empty items from text extraction")
                    except Exception as e:  # noqa: BLE001
                        _log(f"text_extract failed (page {p['page']}): {e}")
                        secs = text_sections(lines)
                        page_items = [{
                            "no": str(i + 1), "zone": "", "printed_text": ln, "blanks": "",
                            "student_answer": None, "answer_source": "printed",
                            "legibility": "clear", "confidence": 1.0,
                        } for i, ln in enumerate(lines)]
                    upsert_sections(hw_id, p["page"], secs)
                    n = upsert_questions(hw_id, p["page"], page_items)
                    total_items += n
                else:
                    if not pre_checked and p["page"] == 1 and not page_texts:
                        page_kind = _probe_page_kind(p["image"])
                        lang = str(page_kind.get("language") or "").lower()
                        subj = str(page_kind.get("subject") or "").lower()
                        if (lang and lang != "en") or (subj and subj not in ("english", "")):
                            with db() as c:
                                c.execute("UPDATE homework SET pages=?, status='skipped', error=?, updated_at=? WHERE id=?",
                                          (len(pages), f"不是英语作业（{subj or '?'}/{lang or '?'}）", now_iso(), hw_id))
                            job_set(jid, status="done", message="不是英语作业，已跳过")
                            return
                    if p["page"] == 1:
                        # 先按原图识别；只要能识别出来就不转（用户要求）。
                        # 只有没题 / 置信度很低时才尝试旋转，转正后再写回页面图。
                        data = vlm_extract(p["image"])
                        if _extract_unreliable(data) or not (data.get("items") or []):
                            best = (_score_extract(data), 0, None, data)
                            for angle in (90, 180, 270):
                                try:
                                    cand = _rotate_img(p["image"], angle, hw_id, p["page"])
                                    d2 = vlm_extract(cand, retry_empty=False)
                                except Exception as e:  # noqa: BLE001
                                    _log(f"旋转 {angle}° 后识别失败: {e}")
                                    continue
                                sc = _score_extract(d2)
                                if sc > best[0]:
                                    best = (sc, angle, cand, d2)
                            if best[1]:
                                doc_rot = best[1]
                                p["image"] = _publish_rotation(
                                    p["image"], doc_rot, hw_id, p["page"])
                                data = best[3]
                                job_set(jid, message=f"第 {p['page']} 页已旋转 {doc_rot}° 后识别")
                    else:
                        if doc_rot:
                            p["image"] = _publish_rotation(p["image"], doc_rot, hw_id, p["page"])
                        data = vlm_extract(p["image"])
                    upsert_sections(hw_id, p["page"], data.get("sections") or [])
                    items = data.get("items") or []
                    page_texts.append(str(data.get("page_title") or ""))
                    page_texts.extend(str(i.get("printed_text") or "") for i in items)
                    page_texts.extend(str(sec.get("instruction") or "") for sec in (data.get("sections") or []))
                    n = upsert_questions(hw_id, p["page"], items)
                    total_items += n
                job_set(jid, progress=p["page"], message=f"已解析 {p['page']}/{len(pages)} 页，{total_items} 题")
            blob = " ".join(page_texts)
            if not pre_checked and len(blob) >= 120 and _english_ratio(blob) < 0.5:
                with db() as c:
                    c.execute("UPDATE homework SET pages=?, status='skipped', error=?, updated_at=? WHERE id=?",
                              (len(pages), "不是英语作业（整份英文占比过低）", now_iso(), hw_id))
                job_set(jid, status="done", message="不是英语作业，已跳过")
                return
            with db() as c:
                c.execute("UPDATE homework SET pages=?, status='extracted', updated_at=? WHERE id=?",
                          (len(pages), now_iso(), hw_id))
        else:
            outdir = OUT / str(hw_id)
            outdir.mkdir(parents=True, exist_ok=True)
            img = outdir / "p1.png"
            if kind != "png":
                # 用 PyMuPDF 把图片转成 PNG
                pix = fitz.Pixmap(str(path))
                pix.save(str(img))
            else:
                img.write_bytes(path.read_bytes())
            angle = _probe_rotation(img)
            if angle:
                img = _publish_rotation(img, angle, hw_id, 1)
            data = vlm_extract(img)
            upsert_sections(hw_id, 1, data.get("sections") or [])
            n = upsert_questions(hw_id, 1, data.get("items") or [])
            with db() as c:
                c.execute("UPDATE homework SET pages=1, status='extracted', updated_at=? WHERE id=?",
                          (now_iso(), hw_id))
            job_set(jid, progress=1, total=1, message=f"已解析 1 页，{n} 题")
        job_set(jid, status="done")
        # 有手写答案的作业自动批改；没有手写的解析完直接提炼学习项（词库 / 新词）。
        # 邮箱来源由采集器的 _wait_and_grade 统一批改，避免两个批改任务互相竞争。
        with db() as c:
            hand = c.execute(
                "SELECT COUNT(*) FROM questions WHERE homework_id=?"
                " AND student_answer IS NOT NULL AND TRIM(student_answer)<>''",
                (hw_id,)).fetchone()[0]
        if hand:
            if not is_email:
                try:
                    grade(hw_id)
                except Exception as e:  # noqa: BLE001
                    _log(f"手写作业自动批改失败: {e}")
        else:
            try:
                extract_learning_items(hw_id)
            except Exception as e:  # noqa: BLE001
                _log(f"自动提炼学习项失败: {e}")
    except Exception as e:  # noqa: BLE001
        with db() as c:
            c.execute("UPDATE homework SET status='failed', error=?, updated_at=? WHERE id=?",
                      (str(e)[:500], now_iso(), hw_id))
        job_set(jid, status="failed", message=str(e)[:300])


# --------------------------------------------------------------------------- #
# 批改
# --------------------------------------------------------------------------- #
def grade(hw_id: int, force: bool = False) -> str:
    with db() as c:
        hw = c.execute("SELECT * FROM homework WHERE id=?", (hw_id,)).fetchone()
        if not hw:
            raise HTTPException(404, "作业不存在")
        rows = c.execute("SELECT * FROM questions WHERE homework_id=? ORDER BY page,id", (hw_id,)).fetchall()
    if not rows:
        raise HTTPException(400, "没有解析出题目")
    todo = [dict(r) for r in rows if force or not r["verdict"]]
    if not todo:
        raise HTTPException(400, "所有题目都已批改（如需重判，勾选“重新批改全部”再提交）")
    jid = job_new("grade", str(hw_id), total=len(todo))
    threading.Thread(target=_grade_worker, args=(hw_id, hw["title"], todo, jid), daemon=True).start()
    return jid


def _norm_ans(v) -> str:
    t = unicodedata.normalize("NFKC", str(v or "")).strip().lower()
    t = re.sub(r"[;；/、]", ",", t)
    t = re.sub(r"[\.,!?;:'\"“”‘’()\[\]]", "", t)
    return re.sub(r"\s+", " ", t).strip()


def _lev(a: str, b: str) -> int:
    if a == b:
        return 0
    if abs(len(a) - len(b)) > 2:
        return 9
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def _judge_answer(student, ai_answer, accept) -> tuple[str, str | None]:
    """答案比对交给规则，模型只负责给参考答案。"""
    st = _norm_ans(student)
    if not st:
        return "no_answer", "incomplete"
    cands = [c for c in ([_norm_ans(ai_answer)] + [_norm_ans(a) for a in (accept or [])]) if c]
    if not cands:
        return "uncertain", None
    if st in cands:
        return "correct", None

    def no_art(x: str) -> str:
        return re.sub(r"\b(a|an|the)\b", "", x).replace("  ", " ").strip()

    if no_art(st) in {no_art(c) for c in cands}:
        return "correct", None
    for c in cands:
        if len(st) >= 5 and abs(len(st) - len(c)) <= 1 and _lev(st, c) <= 1:
            return "wrong", "spelling"
    return "wrong", None


def _grade_writeback(rows: list[dict], by_id: dict) -> None:
    with db() as c:
        for q in rows:
            r = by_id.get(q["id"])
            if not r:
                continue
            c.execute(
                "UPDATE questions SET ai_answer=?, verdict=?, error_type=?, explanation_zh=?, graded_at=? WHERE id=?",
                (str(r.get("ai_answer") or ""), str(r.get("verdict") or "uncertain"),
                 (r.get("error_type") or None), str(r.get("explanation_zh") or ""), now_iso(), q["id"]),
            )


def _retry_missing(hw_id: int, title: str, rows: list[dict], jid: str) -> None:
    """对模型漏判的题单独补判一次（通常只有 1-4 题）。"""
    banks = zone_banks(hw_id)
    banks_text = "\n".join(f"- zone {k}: {v}" for k, v in banks.items()) or "(本作业没有额外板块说明)"
    bs = CFG["grade"].get("batch_size", 4)
    for i in range(0, len(rows), bs):
        batch = rows[i : i + bs]
        listing = "\n".join(
            f'- qid={q["id"]} | zone: {(q.get("zone") or "?").upper()} | type: {q.get("item_type") or "fill_blank"}'
            f' | printed_text: {q["printed_text"]} | blanks: {q["blanks"]} | student_answer: {q["student_answer"] or "(空)"}'
            for q in batch
        )
        raw, used = chat_with_fallback("llm_grade", [{"role": "user", "content": GRADE_PROMPT.format(
            title=title, banks=banks_text, items=listing)}])
        data = parse_json(raw)
        got = {int(x["qid"]): x for x in (data.get("items") or []) if str(x.get("qid", "")).lstrip("-").isdigit()}
        by_id = {}
        for q in batch:
            x = got.get(q["id"])
            if not x:
                continue
            verdict, etype = _judge_answer(q.get("student_answer"), x.get("ai_answer"), x.get("accept"))
            if verdict == "correct":
                expl = "答案与参考答案一致。"
            elif verdict == "no_answer":
                expl = "这道题没有作答。"
            else:
                expl = str(x.get("explanation_zh") or "")
            by_id[q["id"]] = {
                "ai_answer": x.get("ai_answer") or "",
                "verdict": verdict,
                "error_type": (etype or x.get("error_hint")) if verdict in ("wrong", "no_answer") else None,
                "explanation_zh": expl,
            }
        _grade_writeback(batch, by_id)
        done = min(i + bs, len(rows))
        job_set(jid, progress=done, message=f"补判 {done}/{len(rows)} 题")


def _grade_worker(hw_id: int, title: str, rows: list[dict], jid: str) -> None:
    """批改。填空题按批送模型；写作题单独逐题评。任一环节失败都保留已完成的部分，可续跑。"""
    try:
        with db() as c:
            first_grade = c.execute(
                "SELECT COUNT(*) FROM questions WHERE homework_id=? AND verdict IS NOT NULL",
                (hw_id,)).fetchone()[0] == 0
        done = 0
        summaries = []
        bs = CFG["grade"].get("batch_size", 4)
        used_models = set()
        banks = zone_banks(hw_id)
        banks_text = "\n".join(f"- zone {k}: {v}" for k, v in banks.items()) or "(本作业没有额外板块说明)"
        fills = [r for r in rows if (r.get("item_type") or "fill_blank") != "writing"]
        writes = [r for r in rows if (r.get("item_type") or "") == "writing"]

        for i in range(0, len(fills), bs):
            batch = fills[i : i + bs]
            listing = "\n".join(
                f'- qid={q["id"]} | zone: {(q.get("zone") or "?").upper()} | type: {q.get("item_type") or "fill_blank"}'
                f' | printed_text: {q["printed_text"]} | blanks: {q["blanks"]} | student_answer: {q["student_answer"] or "(空)"}'
                for q in batch
            )
            raw, used = chat_with_fallback("llm_grade", [{"role": "user", "content": GRADE_PROMPT.format(
                title=title, banks=banks_text, items=listing)}])
            used_models.add(used)
            data = parse_json(raw)
            got = {int(x["qid"]): x for x in (data.get("items") or []) if str(x.get("qid", "")).lstrip("-").isdigit()}
            by_id = {}
            for q in batch:
                x = got.get(q["id"])
                if not x:
                    continue
                verdict, etype = _judge_answer(q.get("student_answer"), x.get("ai_answer"), x.get("accept"))
                if verdict == "correct":
                    expl = "答案与参考答案一致。"
                elif verdict == "no_answer":
                    expl = "这道题没有作答。"
                else:
                    expl = str(x.get("explanation_zh") or "")
                by_id[q["id"]] = {
                    "ai_answer": x.get("ai_answer") or "",
                    "verdict": verdict,
                    "error_type": (etype or x.get("error_hint")) if verdict in ("wrong", "no_answer") else None,
                    "explanation_zh": expl,
                }
            _grade_writeback(batch, by_id)
            done += len(batch)
            summaries.append(str(data.get("summary_zh") or ""))
            job_set(jid, progress=done, message=f"已批改 {done}/{len(rows)} 题")

        for q in writes:
            if not (q.get("student_answer") or "").strip():
                _grade_writeback([q], {q["id"]: {"ai_answer": "", "verdict": "no_answer",
                                                 "error_type": "incomplete", "explanation_zh": "这道写作题没有作答。"}})
            else:
                raw, used = chat_with_fallback("llm_grade", [{"role": "user", "content": WRITING_GRADE_PROMPT.format(
                    title=title, instruction=q["printed_text"], answer=q["student_answer"])}])
                used_models.add(used)
                r = parse_json(raw)
                _grade_writeback([q], {q["id"]: r})
            done += 1
            job_set(jid, progress=done, message=f"已批改 {done}/{len(rows)} 题（含写作）")

        # 若整批跑完后仍有未判题，单独补判一次（模型可能漏返回个别 qid）
        missing = [dict(r) for r in db().execute(
            "SELECT * FROM questions WHERE homework_id=? AND verdict IS NULL ORDER BY page,id", (hw_id,)).fetchall()]
        if missing:
            try:
                _retry_missing(hw_id, title, missing, jid)
            except Exception as e:  # noqa: BLE001
                _log(f"补判未判题失败: {e}")
        left = 0
        with db() as c:
            left = c.execute("SELECT COUNT(*) FROM questions WHERE homework_id=? AND verdict IS NULL", (hw_id,)).fetchone()[0]
            c.execute("UPDATE homework SET status='graded', error='', updated_at=? WHERE id=?", (now_iso(), hw_id))
        msg = (" ｜ ".join(s for s in summaries if s))[:300]
        model_note = "、".join(sorted(used_models))
        try:
            with db() as c:
                hw_row = dict(c.execute("SELECT * FROM homework WHERE id=?", (hw_id,)).fetchone())
                qs_all = [dict(r) for r in c.execute(
                    "SELECT * FROM questions WHERE homework_id=? ORDER BY page,id", (hw_id,))]
            brain.write_homework_results(hw_row, qs_all)
        except Exception as e:  # noqa: BLE001
            _log(f"brain homework write failed: {e}")
        if left:
            job_set(jid, status="done", message=f"已批改 {done} 题，仍剩 {left} 题未判（模型未返回该项）｜ 模型：{model_note}")
        else:
            job_set(jid, status="done", message=(f"批改完成（模型：{model_note}）" + (" ｜ " + msg if msg else ""))[:400])
        if CFG.get("extract", {}).get("auto_extract_items", True) and first_grade:
            try:
                extract_learning_items(hw_id)
            except Exception:  # noqa: BLE001
                pass
    except Exception as e:  # noqa: BLE001
        m = str(e)
        hint = ""
        if "402" in m or "余额" in m:
            hint = " —— 网关照会余额不足；已完成的结果已保留，充值后再点「继续批改」即可续跑。"
        job_set(jid, status="failed", message=(m[:200] + hint)[:400])


# --------------------------------------------------------------------------- #
# 学习项与复习排期
# --------------------------------------------------------------------------- #
def review_cfg() -> dict:
    return srs.cfg_with(CFG.get("review") or {})


def upsert_learning_item(conn, rec: dict, homework_id: int, question_id: int | None,
                         origin: str, verdict: str, seed_bonus: float, cfg: dict) -> tuple[int, bool]:
    """插入或合并一个学习项，返回 (item_id, 是否新建)。

    难度只用模型给的初值 + 错题加成；等级/分档/next_due 一律由 srs 规则决定。
    """
    from_wrong = origin in ("error", "uncertain")
    diff = float(rec["difficulty"]) + (seed_bonus if from_wrong else 0.0)
    diff = max(float(cfg["difficulty_min"]), min(float(cfg["difficulty_max"]), diff))
    # 规则去重：不只比 lemma+kind，还处理复数/时态/词形变化和跨类型的同词。
    row = None
    for cand in conn.execute("SELECT * FROM items").fetchall():
        if items_mod.same_item(rec, dict(cand)):
            row = cand
            break
    if row:
        item_id = row["id"]
        new_diff = max(float(row["difficulty"]), diff)
        band = row["band"]
        # 还没开始复习的项，难度变了就重算分档；已复习的项由滞回规则独占，不在这里改
        if (int(row["level"] or 0) == 0 and int(row["correct_count"] or 0) == 0
                and int(row["wrong_count"] or 0) == 0):
            band = srs.band_of(new_diff, cfg)
        conn.execute(
            "UPDATE items SET difficulty=?, band=?,"
            " meaning_zh=CASE WHEN meaning_zh='' THEN ? ELSE meaning_zh END,"
            " example_en=CASE WHEN example_en='' THEN ? ELSE example_en END,"
            " reason_zh=CASE WHEN reason_zh='' THEN ? ELSE reason_zh END, updated_at=? WHERE id=?",
            (new_diff, band, rec["meaning_zh"], rec["example_en"], rec["reason_zh"], now_iso(), item_id),
        )
        created = False
    else:
        cur = conn.execute(
            "INSERT INTO items(kind,text,lemma,meaning_zh,example_en,reason_zh,difficulty,band,level,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,0,?,?)",
            (rec["kind"], rec["text"], rec["lemma"], rec["meaning_zh"], rec["example_en"],
             rec["reason_zh"], diff, srs.band_of(diff, cfg), now_iso(), now_iso()),
        )
        item_id = cur.lastrowid
        created = True
    exists = conn.execute(
        "SELECT 1 FROM item_sources WHERE item_id=? AND homework_id IS ? AND question_id IS ? AND origin=?",
        (item_id, homework_id, question_id, origin)).fetchone()
    if not exists:
        conn.execute(
            "INSERT OR IGNORE INTO item_sources(item_id,homework_id,question_id,origin,verdict,created_at)"
            " VALUES(?,?,?,?,?,?)",
            (item_id, homework_id, question_id, origin, verdict, now_iso()),
        )
    return item_id, created


def _homework_date(hw) -> str:
    """优先用文件名/附件日期（邮件采集的作业），否则用入库日期。"""
    m = re.search(r"(20\d{2}-\d{2}-\d{2})", Path(str(hw["file_path"] or "")).name)
    if m:
        return m.group(1)
    return str(hw["created_at"] or "")[:10]


def extract_learning_items(hw_id: int) -> str:
    with db() as c:
        hw = c.execute("SELECT * FROM homework WHERE id=?", (hw_id,)).fetchone()
        if not hw:
            raise HTTPException(404, "作业不存在")
        qs = [dict(q) for q in c.execute(
            "SELECT * FROM questions WHERE homework_id=? ORDER BY page,id", (hw_id,))]
        banks = [dict(s) for s in c.execute(
            "SELECT * FROM sections WHERE homework_id=? ORDER BY page,id", (hw_id,))]
    with db() as c:
        running = c.execute("SELECT id, updated_at FROM jobs WHERE kind='items' AND ref=? AND status='running'",
                            (str(hw_id),)).fetchone()
    if running:
        try:
            age = (datetime.now(timezone.utc)
                   - datetime.fromisoformat(str(running["updated_at"]))).total_seconds()
        except Exception:  # noqa: BLE001
            age = 0
        if age < 900:  # 15 分钟内的任务还在正常跑
            return running["id"]
        job_set(running["id"], status="failed", message="任务超时，已重新开始")
    jid = job_new("items", str(hw_id))
    threading.Thread(target=_items_worker,
                     args=(hw_id, hw["title"], qs, banks, jid, _homework_date(hw)),
                     daemon=True).start()
    return jid


def _llm_text(msg: list, max_tokens: int | None = None) -> str:
    out, _model = chat_with_fallback("llm", msg, max_tokens=max_tokens)
    return out


def _items_worker(hw_id: int, title: str, qs: list[dict], banks: list[dict], jid: str,
                  hw_date: str = "") -> None:
    cfg = review_cfg()
    ex = CFG.get("extract", {})
    seed = float(ex.get("error_seed_bonus", 1.0))
    per = max(1, int(ex.get("items_per_batch", 6)))
    banks_text = "\n".join(
        f"- zone {s['zone']}: {s['instruction']} | word bank: {s['word_bank']}" for s in banks
    ) or "(none)"
    wrong_qs = [q for q in qs if str(q.get("verdict") or "") in ("wrong", "uncertain", "no_answer")]
    _log(f"items start hw={hw_id} title={title[:40]} qs={len(qs)} wrong={len(wrong_qs)} date={hw_date}")
    try:
        recs: list[dict] = []
        for i in range(0, len(wrong_qs), per):
            chunk = wrong_qs[i : i + per]
            try:
                recs += items_mod.extract_from_questions(_llm_text, title, chunk, banks_text)
            except Exception as e:  # noqa: BLE001
                _log(f"错题提炼失败（{title}）: {e}")
            job_set(jid, progress=min(i + per, len(wrong_qs)), total=len(wrong_qs),
                    message=f"从错题提炼 {min(i + per, len(wrong_qs))}/{len(wrong_qs)} 题")

        bank_recs: list[dict] = []
        if ex.get("include_word_bank", True):
            for s in banks:
                if not (s.get("word_bank") or "").strip():
                    continue
                try:
                    bank_recs += items_mod.extract_from_word_bank(_llm_text, s["word_bank"])
                except Exception as e:  # noqa: BLE001
                    _log(f"词库提炼失败（{title}）: {e}")

        # 作业正文本身也是学习材料：没批改 / 全对时，靠它保证至少能提炼出东西。
        content_recs: list[dict] = []
        if ex.get("include_homework_content", True):
            job_set(jid, message="正在从作业正文提炼…")
            _log(f"items content start hw={hw_id}")
            parts: list[str] = []
            for s in banks:
                line = " ".join(x for x in (s.get("instruction"), s.get("word_bank")) if x)
                if line:
                    parts.append(f"[{s.get('zone') or '?'}] {line}")
            for q in qs:
                text = str(q.get("printed_text") or "").strip()
                if not text:
                    continue
                blanks = str(q.get("blanks") or "").strip()
                parts.append(f"[{q.get('zone') or '?'}{q.get('item_no') or ''}] {text}"
                             + (f" ({blanks})" if blanks else ""))
            content = "\n".join(parts).strip()
            if content:
                try:
                    content_recs = items_mod.extract_from_homework_content(_llm_text, title, content)
                    _log(f"items content done hw={hw_id} recs={len(content_recs)}")
                except Exception as e:  # noqa: BLE001
                    _log(f"作业正文提炼失败（{title}）: {e}")

        # 当天的课程纪要 + 课本（有就读，没有就跳过）
        mat_recs: list[dict] = []
        mat_titles: list[str] = []
        if ex.get("include_materials", True) and hw_date:
            try:
                blocks = materials.for_homework(hw_date, days=int(ex.get("materials_days", 2)))
                mat_titles = [b["title"] for b in blocks]
                if blocks:
                    mat_recs = items_mod.extract_from_materials(_llm_text, blocks)
            except Exception as e:  # noqa: BLE001
                _log(f"课程纪要/课本提炼失败（{title}）: {e}")

        merged: list[tuple[str, dict]] = []
        for origin, lst in (("error", recs), ("word_bank", bank_recs),
                            ("content", content_recs), ("material", mat_recs)):
            for rec in lst:
                if not str(rec.get("text") or "").strip():
                    continue
                # 批内去重：同一个词的不同词形/复数/时态只留一条
                if any(items_mod.same_item(rec, old) for _o, old in merged):
                    continue
                merged.append((origin, rec))
        # 确定性规则：同一词根已有单词项时，丢掉以它开头的伪搭配（如 frequently studied）
        word_lemmas = {items_mod.lemma_of(rec["text"]) for _o, rec in merged if rec["kind"] == "word"}
        merged = [
            (o, rec) for o, rec in merged
            if not (rec["kind"] == "collocation"
                    and (items_mod.lemma_of(rec["text"]).split() or [""])[0] in word_lemmas)
        ]
        created = reused = 0
        with db() as c:
            for (_origin, rec) in merged:
                qid = rec.get("qid") if _origin == "error" else None
                verdict = next((q["verdict"] for q in wrong_qs if q.get("id") == qid), "") if qid else ""
                _id, is_new = upsert_learning_item(c, rec, hw_id, qid, _origin, verdict, seed, cfg)
                created += 1 if is_new else 0
                reused += 0 if is_new else 1
        extra = f"，课程纪要/课本 {len(mat_recs)} 条" if mat_recs else (
            f"，未找到 {hw_date} 的英语课程纪要/课本" if hw_date else "")
        job_set(jid, status="done",
                message=f"学习项：新增 {created} 个，合并已有 {reused} 个"
                        f"（错题 {len(recs)} 条，词库 {len(bank_recs)} 条，"
                        f"作业正文 {len(content_recs)} 条{extra}）")
        _log(f"items done hw={hw_id} new={created} reused={reused}")
        try:
            rows, rev = _items_with_reviews()
            for it in rows:
                it["_label"] = mastery.LABELS[mastery.state_of(rev.get(int(it["id"]), []))["state"]]
            brain.write_vocabulary(rows)
        except Exception as e:  # noqa: BLE001
            _log(f"brain vocab write failed: {e}")
    except Exception as e:  # noqa: BLE001
        job_set(jid, status="failed", message=str(e)[:300])


def extract_material_items() -> dict:
    """从课程纪要/课本/课件提炼学习项（需求 5：非作业来源也要进单词本）。

    只读文本层，不烧视觉模型；来源记为 origin='material'。
    """
    blocks = materials.sources_for_extraction()
    if not blocks:
        return {"ok": False, "error": "Class Summary 里没有可读的文本资料（扫描版 PDF 请走作业采集）",
                "created": 0, "reused": 0}
    try:
        recs = items_mod.extract_from_materials(_llm_text, blocks)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)[:300], "created": 0, "reused": 0}
    cfg = review_cfg()
    created = reused = 0
    with db() as c:
        for rec in recs:
            _id, is_new = upsert_learning_item(c, rec, None, None, "material", "seed", 0.0, cfg)
            created += 1 if is_new else 0
            reused += 0 if is_new else 1
    try:
        if created or reused:
            rows, rev = _items_with_reviews()
            for it in rows:
                it["_label"] = mastery.LABELS[mastery.state_of(rev.get(int(it["id"]), []))["state"]]
            brain.write_vocabulary(rows)
    except Exception as e:  # noqa: BLE001
        _log(f"brain vocab write failed: {e}")
    return {"ok": True, "created": created, "reused": reused,
            "materials": [b["title"] for b in blocks], "extracted": len(recs)}


ANNOTATION_PROMPT = """这张图是学生英语作业的一页扫描件。请只找页面上老师/批改者手写的「批注」，
例如红笔/彩笔的圈划、勾叉、旁批、纠错、评语以及常见改写标记（sp=拼写、w.w.=用词不当、
gr=语法、?、↑、划线等）。写在答题空格/横线上的学生答案不算批注，不要提取；印刷正文也不要提取。

把批注落成值得复习的英语学习项。Return STRICT JSON only, no markdown fence:
{{"annotations":[{{"text":str,"kind":"word"|"collocation"|"pattern"|"grammar","meaning_zh":str,"example_en":str,"reason_zh":str,"difficulty":1-5,"note_zh":str}}]}}
Rules:
- text: 这条批注对应的英语要点。若批注只是标记（如 sp / w.w. / gr / 只划线），把它所指向的印刷词或短语作为 text，kind 按内容判断。
- 只保留值得复习的语言要点；纯鼓励性评语（如“很好”）不用生成学习项。
- 一条批注一个 item；同一要点多处出现只留一次。看不清或不确定的不要猜。
- difficulty: 1 = 很容易 .. 5 = 很难（对中国高中生）。
- meaning_zh: 简短中文解释。example_en: 一句简短正确的例句（不要照抄作业原句）。
- reason_zh: 为什么值得复习，结合这条批注。
- note_zh: 这条批注的原文或简写（如“sp”“w.w.”“红笔圈出”），便于对照。
- Output JSON only."""


def _page_images(hw_id: int) -> list[Path]:
    """作业已渲染的页面图（p1.png, p2.png …），按页码排序。"""
    outdir = OUT / str(hw_id)
    if not outdir.exists():
        return []

    def _key(p: Path) -> int:
        m = re.search(r"(\d+)", p.stem)
        return int(m.group(1)) if m else 0

    return sorted((p for p in outdir.glob("p*.png") if p.is_file()), key=_key)


def _refresh_brain_vocab() -> None:
    """把当前学习项同步进 GBrain 的 Vocabulary 笔记（失败不影响主流程）。"""
    try:
        rows, rev = _items_with_reviews()
        for it in rows:
            it["_label"] = mastery.LABELS[mastery.state_of(rev.get(int(it["id"]), []))["state"]]
        brain.write_vocabulary(rows)
    except Exception as e:  # noqa: BLE001
        _log(f"brain vocab refresh failed: {e}")


def extract_annotations(hw_id: int) -> str:
    """识别作业页上的手写批注，并提炼成学习项（后台任务）。"""
    with db() as c:
        hw = c.execute("SELECT * FROM homework WHERE id=?", (hw_id,)).fetchone()
        if not hw:
            raise HTTPException(404, "作业不存在")
    pages = _page_images(hw_id)
    if not pages:
        raise HTTPException(400, "这份作业还没有页面图，先解析一次再识别批注")
    with db() as c:
        running = c.execute(
            "SELECT id, updated_at FROM jobs WHERE kind='annotations' AND ref=? AND status='running'",
            (str(hw_id),)).fetchone()
    if running:
        try:
            age = (datetime.now(timezone.utc)
                   - datetime.fromisoformat(str(running["updated_at"]))).total_seconds()
        except Exception:  # noqa: BLE001
            age = 0
        if age < 900:  # 15 分钟内的任务还在正常跑
            return running["id"]
        job_set(running["id"], status="failed", message="任务超时，已重新开始")
    jid = job_new("annotations", str(hw_id), total=len(pages))
    threading.Thread(target=_annotations_worker,
                     args=(hw_id, hw["title"], pages, jid), daemon=True).start()
    return jid


def _annotations_worker(hw_id: int, title: str, pages: list[Path], jid: str) -> None:
    cfg = review_cfg()
    _log(f"annotations start hw={hw_id} title={title[:40]} pages={len(pages)}")
    recs: list[dict] = []
    try:
        for i, img in enumerate(pages):
            try:
                b64 = base64.b64encode(img.read_bytes()).decode()
                msgs = [{"role": "user", "content": [
                    {"type": "text", "text": ANNOTATION_PROMPT},
                    {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                ]}]
                raw, _model = chat_with_fallback("vlm", msgs, max_tokens=1400)
                data = parse_json(raw)
            except Exception as e:  # noqa: BLE001
                _log(f"批注识别失败（{title} 第{i + 1}页）: {e}")
                job_set(jid, progress=i + 1, message=f"第 {i + 1}/{len(pages)} 页识别失败，继续")
                continue
            got = data.get("annotations") if isinstance(data, dict) else None
            for a in (got or []):
                if not isinstance(a, dict):
                    continue
                cleaned = items_mod._clean(a, from_wrong=False)
                if not cleaned:
                    continue
                note = str(a.get("note_zh") or "").strip()
                if note:
                    cleaned["reason_zh"] = cleaned["reason_zh"] or f"批注：{note}"
                recs.append(cleaned)
            job_set(jid, progress=i + 1,
                    message=f"识别批注 {i + 1}/{len(pages)} 页，累计 {len(recs)} 条")

        merged: list[dict] = []
        for rec in recs:
            if any(items_mod.same_item(rec, old) for old in merged):
                continue
            merged.append(rec)

        created = reused = 0
        with db() as c:
            for rec in merged:
                _id, is_new = upsert_learning_item(c, rec, hw_id, None, "annotation", "note", 0.0, cfg)
                created += 1 if is_new else 0
                reused += 0 if is_new else 1
        job_set(jid, status="done",
                message=f"批注识别：新增 {created} 个，合并已有 {reused} 个（{len(pages)} 页手写批注）")
        _log(f"annotations done hw={hw_id} new={created} reused={reused}")
        _refresh_brain_vocab()
    except Exception as e:  # noqa: BLE001
        job_set(jid, status="failed", message=str(e)[:300])


def _parse_bulk_items(text: str) -> list[dict]:
    """解析批量添加文本：每行「词 | 中文释义 | 类型」（后两项可省略）。"""
    out: list[dict] = []
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [p.strip() for p in re.split(r"\s*[|｜\t]\s*", line)]
        while len(parts) < 3:
            parts.append("")
        item_text, meaning, kind = parts[0], parts[1], parts[2].lower()
        if not item_text:
            continue
        if kind not in ("word", "collocation", "pattern", "grammar"):
            kind = "word"
        out.append({
            "kind": kind,
            "text": item_text,
            "lemma": items_mod.lemma_of(item_text),
            "meaning_zh": meaning,
            "example_en": "",
            "reason_zh": "手动添加",
            "difficulty": 3.0,
            "from_wrong": False,
            "qid": None,
        })
    # 批内去重
    merged: list[dict] = []
    for rec in out:
        if any(items_mod.same_item(rec, old) for old in merged):
            continue
        merged.append(rec)
    return merged


def _apply_review(item_id: int, result: str, mode: str = "manual", question_id: int | None = None) -> dict | None:
    cfg = review_cfg()
    with db() as c:
        row = c.execute("SELECT * FROM items WHERE id=? AND deleted_at IS NULL", (item_id,)).fetchone()
        if not row:
            return None
        state = {k: row[k] for k in ("level", "difficulty", "band", "error_count", "streak",
                                     "correct_count", "wrong_count", "band_pending", "band_target")}
        new = srs.apply_result(state, result, cfg=cfg)
        c.execute(
            "UPDATE items SET level=?, difficulty=?, band=?, error_count=?, streak=?, correct_count=?,"
            " wrong_count=?, band_pending=?, band_target=?, interval_days=?, next_due=?, last_reviewed_at=?,"
            " updated_at=? WHERE id=?",
            (new["level"], new["difficulty"], new["band"], new["error_count"], new["streak"],
             new["correct_count"], new["wrong_count"], new.get("band_pending") or 0,
             new.get("band_target"), new["interval_days"], new["next_due"], new["last_reviewed_at"],
             now_iso(), item_id),
        )
        c.execute(
            "INSERT INTO reviews(item_id,question_id,mode,result,interval_days,next_due,created_at)"
            " VALUES(?,?,?,?,?,?,?)",
            (item_id, question_id, mode, result, new["interval_days"], new["next_due"], now_iso()),
        )
    return new


# --------------------------------------------------------------------------- #
# 听写
# --------------------------------------------------------------------------- #
def _is_cloud_base(url: str) -> bool:
    u = str(url or "").lower()
    return "stepfun" in u or "step_plan" in u


def tts_spec() -> tuple[str, str]:
    """tts.model 支持 "local:<音色>" / "piper:<音色>" / "stepfun:<音色id>" / "magpie:<模型>"。"""
    sec = CFG.get("tts") or {}
    raw = str(sec.get("model") or "").strip()
    if str(sec.get("provider") or "").strip().lower() == "magpie":
        return "magpie", raw
    if ":" in raw:
        backend, _, rest = raw.partition(":")
        return backend.strip().lower(), rest.strip()
    if raw and re.match(r"^[a-z]{2}_[A-Z]{2}-", raw):
        return "piper", raw
    # 控制台可能只写了云端模型名，但把 base_url 指向了 stepfun；这时按云端处理
    if raw and _is_cloud_base(sec.get("base_url") or sec.get("stepfun_base") or ""):
        return "stepfun", raw
    return "piper", str(sec.get("voice") or raw or "en_US-lessac-medium")


def asr_spec() -> tuple[str, str]:
    """asr.model 支持 "local:<模型>" / "stepfun:<模型>" / "magpie:<模型>"。"""
    sec = CFG.get("asr") or {}
    raw = str(sec.get("model") or "").strip()
    if str(sec.get("provider") or "").strip().lower() == "magpie":
        return "magpie", raw
    if ":" in raw:
        backend, _, rest = raw.partition(":")
        return backend.strip().lower(), rest.strip()
    # 只写了云端模型名、base_url 是 stepfun 时，走云端 ASR
    if raw and _is_cloud_base(sec.get("base_url") or sec.get("stepfun_base") or ""):
        return "stepfun", raw
    return str(sec.get("backend") or "local-asr"), raw


def dict_cfg() -> dict:
    base = {
        "sentences_min": 5,
        "sentences_max": 8,
        "pass_ratio": 0.85,
        "length": "medium",
        "retry_wrong_once": True,
        "tts_voice": "en_US-lessac-medium",
        "tts_speed": 0.95,
        "tts_model_dir": "/opt/piper-voices",
    }
    # 语音合成参数以 config.tts 为准（控制台那个槽位写的就是它），dictation 段可以覆盖
    tts_sec = CFG.get("tts") or {}
    # 控制台改的是 tts.model；只要它长得像 piper 音色名（en_US-lessac-medium）就以它为准。
    backend, target = tts_spec()
    base["tts_backend"] = backend
    base["tts_cloud_model"] = _cfg_model(tts_sec.get("stepfun_model"), "stepaudio-2.5-tts", "云端 TTS 模型")
    base["tts_magpie_model"] = target if backend == "magpie" else ""
    model_name = target
    if backend == "magpie":
        # Magpie 的本地 TTS provider 模型 id 形如
        # local-tts/piper-en_US-lessac-medium；音色从模型 id 取。
        voice = target.rsplit("piper-", 1)[-1] if "piper-" in target else str(tts_sec.get("voice") or "")
        if not re.match(r"^[a-z]{2}_[A-Z]{2}-", voice):
            voice = "en_US-lessac-medium"
    elif backend == "stepfun":
        # model 字段可能是音色 id（cixingnansheng），也可能是 TTS 模型名
        # （stepaudio-2.5-tts）。后者不能当 voice_id 用，回落到默认音色。
        voice = model_name
        looks_like_model = (
            not voice
            or voice == base["tts_cloud_model"]
            or "tts" in voice.lower()
            or voice.startswith("stepaudio")
            or voice.startswith("step-tts")
        )
        if looks_like_model:
            voice = str(tts_sec.get("voice") or "").strip()
            if (not voice or voice == model_name or "tts" in voice.lower()
                    or voice.startswith("stepaudio") or voice.startswith("step-tts")):
                voice = "cixingnansheng"
    else:
        voice = model_name if re.match(r"^[a-z]{2}_[A-Z]{2}-", model_name) else str(tts_sec.get("voice") or model_name).strip()
    if voice.endswith(".onnx"):
        voice = voice[: -len(".onnx")]
    if voice:
        base["tts_voice"] = voice
    if str(tts_sec.get("model_dir") or "").strip():
        base["tts_model_dir"] = str(tts_sec["model_dir"]).strip()
    if tts_sec.get("speed"):
        base["tts_speed"] = float(tts_sec["speed"])
    base.update({k: v for k, v in (CFG.get("dictation") or {}).items() if not str(k).startswith("_")})
    if str(base.get("tts_voice") or "").endswith(".onnx"):
        base["tts_voice"] = str(base["tts_voice"])[: -len(".onnx")]
    return base


EXAMPLE_PROMPT = """You write dictation sentences for a Chinese senior-high English learner.

For each item below, write ONE short natural English sentence that CONTAINS the item's exact wording.
Return STRICT JSON only, no markdown fence:
{{"items":[{{"id":int,"sentence":str}}]}}

Rules:
- The sentence must contain the item text verbatim (same spelling; case may change).
- {wmin}-{wmax} words. No proper nouns, no quotes, no semicolons.
- difficulty easy: plain subject + verb + object; medium: add one clause or adverb; hard: natural but keep it inside the word range.
- Output JSON only, one sentence per item.

Items:
{listing}"""


# 听写句子长度档位：用户可以在听写首页选择，只影响“句子”长短，不改判分规则。
DICT_LENGTHS = {
    "short": {"min": 4, "max": 8, "label": "短句 4–8 词"},
    "medium": {"min": 6, "max": 14, "label": "中句 6–14 词"},
    "long": {"min": 10, "max": 18, "label": "长句 10–18 词"},
}


def _length_spec(key: str | None) -> tuple[str, int, int]:
    k = str(key or "medium").strip()
    if k not in DICT_LENGTHS:
        k = "medium"
    spec = DICT_LENGTHS[k]
    return k, int(spec["min"]), int(spec["max"])


def _word_count(text: str) -> int:
    return len(dict_mod.normalize_text(text).split())


def _example_sentences(rows: list[dict], wmin: int, wmax: int,
                       update_cache: bool = True) -> dict[int, str]:
    """按目标词数区间为 rows 生成/补齐听写句；返回 {item_id: sentence}。

    只重生成字数不在 [wmin, wmax] 内的项；最多两轮，第二轮专攻没命中的项。
    """
    by_id = {int(r["id"]): r for r in rows}
    pending = [r for r in rows
               if not (wmin <= _word_count(r.get("example_en") or "") <= wmax)]
    chosen: dict[int, str] = {}

    def _dist(w: int) -> int:
        return 0 if wmin <= w <= wmax else min(abs(w - wmin), abs(w - wmax))

    for attempt in range(2):
        if not pending:
            break
        listing = "\n".join(
            f'- id={r["id"]} | item: {r["text"]} | kind: {r["kind"]} | difficulty: {r["band"]}'
            f' | meaning: {r.get("meaning_zh") or ""}'
            for r in pending
        )
        prompt = EXAMPLE_PROMPT.format(listing=listing, wmin=wmin, wmax=wmax)
        if attempt:
            prompt += (f"\n\nIMPORTANT: count the words. Every sentence MUST contain "
                       f"{wmin}-{wmax} words, no more and no less.")
        try:
            raw = _call_slot("planner", [{"role": "user", "content": prompt}], max_tokens=1200)
            data = parse_json(raw) or {}
        except Exception as e:  # noqa: BLE001
            _log(f"dictation example generation failed: {e}")
            break
        if not isinstance(data, dict):
            break
        got = 0
        for rec in (data.get("items") or []):
            try:
                iid = int(rec.get("id"))
            except Exception:  # noqa: BLE001
                continue
            if iid not in by_id or iid in chosen:
                continue
            s = str(rec.get("sentence") or "").strip()
            if not s or not dict_mod.sentence_usable(s, by_id[iid].get("text") or ""):
                continue
            w = _word_count(s)
            if wmin <= w <= wmax:
                chosen[iid] = s
                got += 1
                continue
            if attempt == 0:
                continue  # 第一轮只收完全命中区间的句子
            old_wc = _word_count(by_id[iid].get("example_en") or "")
            if _dist(w) >= _dist(old_wc):
                continue
            chosen[iid] = s
            got += 1
        pending = [r for r in pending if int(r["id"]) not in chosen]
        if not got:
            break

    if update_cache and chosen:
        with db() as c:
            for iid, s in chosen.items():
                c.execute("UPDATE items SET example_en=?, updated_at=? WHERE id=?",
                          (s, now_iso(), iid))
    return chosen


def _dictation_pool(rows: list[dict]) -> list[dict]:
    """听写选词顺序：到期 → 新词 → 其它学过的。开始听写与预览共用，保证两边一致。"""
    plan = srs.due_plan(rows, cfg=review_cfg())
    ordered = list(plan["due"]) + list(plan["new"])
    taken = {r["id"] for r in ordered}
    rest = sorted(
        [r for r in rows if r["id"] not in taken and int(r.get("level") or 0) > 0],
        key=lambda r: (r.get("next_due") or ""),
    )
    return ordered + rest


def _dictation_pick(rows: list[dict], n: int) -> list[dict]:
    """本次听写会选中的词：优先有可用例句的，不够再用剩下的补满。"""
    cand = _dictation_pool(rows)[: max(n * 2, n + 4)]
    picked = dict_mod.pick_items(cand, n)
    if len(picked) < n:
        # 例句还没生成的词也补进来，先用词本身当听写目标；例句在后台补，
        # 避免用户点「开始听写」时卡在模型调用上。
        have = {r["id"] for r in picked}
        for r in cand:
            if len(picked) >= n:
                break
            if r["id"] not in have:
                picked.append(r)
    return picked


def start_dictation(item_ids: list[int] | None = None, length: str | None = None) -> int:
    cfg = dict_cfg()
    length_key, wmin, wmax = _length_spec(length if length is not None else cfg.get("length"))
    n = max(1, int(cfg["sentences_max"]))
    with db() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
    if not rows:
        raise HTTPException(400, "还没有学习项：先上传作业并批改")
    if item_ids:
        by_id = {r["id"]: r for r in rows}
        picked = [by_id[i] for i in item_ids if i in by_id][:n]
        if not picked:
            raise HTTPException(400, "这些学习项已经不在了")
    else:
        picked = _dictation_pick(rows, n)
    if not picked:
        raise HTTPException(400, "没有可听写的句子：先做一份作业并批改")
    # 按本次选择的长度补齐/重生成句子；字数已在区间内的项直接复用
    generated = _example_sentences(picked, wmin, wmax)
    with db() as c:
        sid = c.execute(
            "INSERT INTO dictation_sessions(created_at,total,done,length) VALUES(?,?,0,?)",
            (now_iso(), len(picked), length_key)).lastrowid
        for i, it in enumerate(picked, 1):
            target = (generated.get(int(it["id"]))
                      or str(it.get("example_en") or it.get("text") or "").strip())
            c.execute(
                "INSERT INTO dictation_lines(session_id,item_id,seq,target_text,created_at)"
                " VALUES(?,?,?,?,?)", (sid, it["id"], i, target, now_iso()))
    return int(sid)


def _multipart(fields: dict, filename: str, content_type: str, payload: bytes) -> tuple[bytes, str]:
    boundary = "----ec" + uuid.uuid4().hex
    out = []
    for k, v in fields.items():
        out.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode())
    out.append((f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
                f"Content-Type: {content_type}\r\n\r\n").encode() + payload + b"\r\n")
    out.append(f"--{boundary}--\r\n".encode())
    return b"".join(out), boundary


def _stepfun_asr(audio: bytes, acfg: dict, model: str = "") -> str:
    """走步进 /audio/transcriptions。key 复用网关的 key，可在 config 里改。"""
    base = str(acfg.get("stepfun_base") or acfg.get("base_url")
               or "https://api.stepfun.com/step_plan/v1").rstrip("/")
    model = model or _cfg_model(acfg.get("stepfun_model"), "stepaudio-2.5-asr", "云端 ASR 模型")
    key = str(acfg.get("api_key") or CFG.get("gateway", {}).get("api_key") or "")
    body, boundary = _multipart({"model": model}, "say.webm", "audio/webm", audio)
    req = urllib.request.Request(
        base + "/audio/transcriptions", data=body,
        headers={"Authorization": f"Bearer {key}",
                 "Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=int(acfg.get("timeout_seconds", 60))) as r:
            return str(json.load(r).get("text") or "").strip()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"云端 ASR 失败：{e}")


def _magpie_asr(audio: bytes, acfg: dict, model: str) -> str:
    """OpenAI transcription through the Magpie gateway (local ASR provider)."""
    base = str(acfg.get("base_url") or "").rstrip("/")
    if not base:
        raise HTTPException(502, "Magpie ASR 未配置 base_url")
    key = str(acfg.get("api_key") or CFG.get("gateway", {}).get("api_key") or "")
    body, boundary = _multipart({"model": model}, "say.webm", "audio/webm", audio)
    req = urllib.request.Request(
        base + "/audio/transcriptions", data=body,
        headers={"Authorization": f"Bearer {key}",
                 "Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=int(acfg.get("timeout_seconds", 120))) as r:
            return str(json.load(r).get("text") or "").strip()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")[:300]
        raise HTTPException(502, f"Magpie ASR 失败（{e.code}）：{detail}")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Magpie ASR 不可用：{e}")


def asr_transcribe(audio: bytes) -> str:
    acfg = CFG.get("asr") or {}
    backend, model = asr_spec()
    if backend in ("stepfun", "stepaudio"):
        try:
            return _stepfun_asr(audio, acfg, model)
        except Exception as e:  # noqa: BLE001
            _log(f"云端 ASR 失败，回退本地：{e}")
    if backend == "magpie":
        try:
            return _magpie_asr(audio, acfg, model)
        except Exception as e:  # noqa: BLE001
            _log(f"Magpie ASR 失败，回退本机 SenseVoice：{e}")
    local_base = str(acfg.get("local_url") or "").strip()
    if not local_base and backend != "magpie":
        b = str(acfg.get("base_url") or "").strip()
        local_base = "http://local-asr:8000" if _is_cloud_base(b) or not b else b
    if not local_base:
        local_base = "http://local-asr:8000"
    base = local_base.rstrip("/")
    timeout = int((CFG.get("asr") or {}).get("timeout_seconds", 120))
    req = urllib.request.Request(base + "/asr", data=audio,
                                 headers={"Content-Type": "application/octet-stream"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return str(json.load(r).get("text") or "").strip()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")[:300]
        if e.code == 422:
            return ""  # 没识别出语音
        raise HTTPException(502, f"ASR 失败（{e.code}）：{detail}")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"ASR 不可用：{e}")


# --------------------------------------------------------------------------- #
# 页面
# --------------------------------------------------------------------------- #
CSS = """
body{font-family:-apple-system,'Segoe UI',system-ui,sans-serif;margin:0;background:#faf9f7;color:#1f1d1a}
.wrap{max-width:1080px;margin:0 auto;padding:24px}
h1{font-size:20px;margin:0 0 4px}
a{color:#0b6bcb;text-decoration:none}
.card{background:#fff;border:1px solid #e6e2dc;border-radius:12px;padding:16px;margin:12px 0}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.tag{font-size:12px;padding:2px 8px;border-radius:999px;background:#eee;color:#555}
.tag.warn{background:#fff3cd;color:#8a6100}
.tag.ok{background:#e6f4ea;color:#1e6b34}
.tag.bad{background:#fdecec;color:#a12a2a}
.tag.info{background:#e8f0fe;color:#1a4fa0}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{border-bottom:1px solid #eee;padding:8px;text-align:left;vertical-align:top}
input[type=text],textarea{width:100%;border:1px solid #ddd;border-radius:8px;padding:6px 8px;font:inherit;background:#fffdf9}
select{border:1px solid #ddd;border-radius:8px;padding:6px 8px;font:inherit;background:#fffdf9;color:inherit}
button{border:1px solid #d6d1c9;background:#fff;border-radius:8px;padding:7px 12px;font:inherit;cursor:pointer}
button.primary{background:#1f1d1a;color:#fff;border-color:#1f1d1a}
button.danger{color:#a12a2a;border-color:#e5b5b0;background:#fff}
button.danger:hover{background:#fdecec}
button.danger.confirm{background:#a12b2b;color:#fff;border-color:#a12b2b}
img.page{max-width:100%;border:1px solid #e6e2dc;border-radius:8px}
.muted{color:#8a857d;font-size:13px}
pre{background:#f6f4f1;padding:10px;border-radius:8px;overflow:auto;font-size:12px}
.marks{margin-top:8px;line-height:2;font-size:15px}
.w-ok{background:#e6f6ec;color:#12693a;border-radius:6px;padding:2px 5px}
.w-bad{background:#fdeaea;color:#a12b2b;border-radius:6px;padding:2px 5px;text-decoration:line-through}
button.recording{background:#a12b2b;color:#fff;border-color:#a12b2b}
.answer{width:100%;box-sizing:border-box;font-size:20px;line-height:1.5;padding:16px 18px;min-height:58px;border:1px solid #ddd8d2;border-radius:12px;background:#fffbf7;font-family:inherit;color:inherit}
.answer:focus{outline:2px solid #e8b04b;border-color:#e8b04b}
.answer:disabled{background:#f6f3ee;color:#6b665f}
.quiz-top{display:flex;align-items:center;gap:12px;margin:0 0 14px}
.quiz-top .progress{flex:1;height:4px;background:#ece6de;border-radius:999px;overflow:hidden}
.quiz-top .progress i{display:block;height:100%;background:#1f1d1a;border-radius:999px;transition:width .3s}
.flash{background:#fff;border:1px solid #e6e2dc;border-radius:18px;min-height:168px;padding:20px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;box-shadow:0 6px 20px rgba(31,29,26,.06)}
.bigplay{width:68px;height:68px;border-radius:50%;background:#1f1d1a;color:#fff;border:0;font-size:17px;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer;padding-left:5px;box-shadow:0 4px 14px rgba(31,29,26,.16);transition:transform .12s ease,background .2s}
.bigplay:hover{transform:scale(1.05)}
.bigplay:active{transform:scale(.96)}
.bigplay.playing{background:#3a3733;font-size:15px}
.flashmsg{font-size:14px;color:#6b665f;min-height:20px}
.flash .replay{border:0;background:none;color:#0b6bcb;font-size:13px;padding:2px 6px;cursor:pointer}
.answer-row{margin-top:14px}
.result{background:#fff;border:1px solid #e6e2dc;border-left:4px solid #1e6b34;border-radius:12px;padding:12px 14px;margin-top:12px}
.result.bad{border-left-color:#a12a2a}
.result .sentence{font-size:15px;line-height:1.55;margin-top:8px;padding:8px 10px;background:#faf8f5;border-radius:8px}
.backlink{display:inline-block;margin-right:10px;color:#1f1d1a;font-weight:500}
.quizcol{max-width:760px;margin:0 auto}
.chatcol{max-width:760px;margin:0 auto;display:flex;flex-direction:column;height:calc(100vh - 28px)}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
.chip{font-size:12px;padding:3px 9px;border-radius:999px;background:#fff;border:1px solid #e2ddd6;color:#6b665f}
.chip.hit{background:#e6f4ea;border-color:#bfe3cb;color:#1e6b34}
.prepbar{height:6px;background:#ece6de;border-radius:999px;overflow:hidden;margin:14px 0}
.prepbar i{display:block;height:100%;width:32%;background:#1f1d1a;border-radius:999px;animation:prepmove 1.15s ease-in-out infinite}
.prepbar.done i{animation:none;width:100%;background:#2f7a3f}
.prepbar.failed i{animation:none;width:100%;background:#a12b2b}
@keyframes prepmove{0%{transform:translateX(-110%)}100%{transform:translateX(340%)}}
.preplog{font-size:13px;line-height:1.75;max-height:46vh;overflow:auto;padding-right:4px}
.prepcontent{margin:12px 0;padding:12px 14px;background:#fff;border:1px solid #e2ddd6;border-radius:12px}
.preptitle{font-size:12px;color:#8a8178;margin-bottom:6px}
.prep-opening{font-size:15px;line-height:1.7;white-space:pre-wrap}
.prep-raw{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;color:#6b645c;max-height:200px;overflow:auto}
.prep-theme{font-weight:700;font-size:15px}
.prep-focus{margin-top:8px}
.prep-questions{margin-top:8px;font-size:13px;line-height:1.7;color:#5b554d}
.prepbody.streaming::after{content:"▍";color:#b3aaa0;animation:prepblink 1s steps(1) infinite}
@keyframes prepblink{50%{opacity:0}}
.prepitem{padding:2px 0;color:#5b554d}
.prepitem:before{content:"· ";color:#b3aaa0}
.prepitem.ok{color:#2f7a3f}
.prepitem.ok:before{content:"✓ ";color:#2f7a3f}
.prepitem.warn{color:#a15c00}
.prepitem.warn:before{content:"! ";color:#a15c00}
.prepitem.error{color:#a12b2b}
.prepitem.error:before{content:"× ";color:#a12b2b}
.msgs{flex:1;overflow-y:auto;padding:4px 2px}
.msg{max-width:100%;padding:2px 0;margin:10px 0;font-size:16px;line-height:1.6;background:transparent;border:0;border-radius:0}
.msg.user{max-width:88%;padding:10px 14px;margin-left:auto;background:#1f1d1a;color:#fff;border-radius:14px;border-bottom-right-radius:6px}
.msg .say{margin-top:6px;border:0;background:none;color:#0b6bcb;font-size:13px;padding:0;cursor:pointer}
.msg .note{margin-top:6px;font-size:12px;color:#c05a2a}
.soundhint{display:none;background:#fff3cd;color:#8a6100;font-size:13px;padding:7px 10px;border-radius:8px;margin-bottom:8px;cursor:pointer}
.hint{display:none;font-size:13px;line-height:1.55;color:#7a5300;background:#fff8e6;border-left:3px solid #e0b347;padding:7px 10px;border-radius:6px;margin-top:8px}
.wave{display:inline-flex;align-items:center;gap:4px;height:26px;padding:2px 0}
.wave i{display:block;width:4px;height:6px;background:#b9b1a6;border-radius:2px}
.wave.on i{background:#1f1d1a;animation:eq .9s ease-in-out infinite}
.wave i:nth-child(2){animation-delay:.12s}
.wave i:nth-child(3){animation-delay:.24s}
.wave i:nth-child(4){animation-delay:.36s}
.wave i:nth-child(5){animation-delay:.48s}
@keyframes eq{0%,100%{height:6px}50%{height:24px}}
.chat-input{display:flex;gap:8px;padding-top:10px;border-top:1px solid #eee8e0;margin-top:6px;flex-wrap:wrap}
.chat-input .answer{flex:1}
.chat-input button{padding:12px 18px;border-radius:12px}
@media (max-width:560px){.wrap{padding:12px}.flash{min-height:150px;padding:16px}.bigplay{width:60px;height:60px;font-size:22px}}
"""


DELETE_JS = r"""
<script>
(function () {
  var pending = null, timer = null;

  function reset(btn) {
    if (!btn) return;
    btn.classList.remove('confirm');
    btn.textContent = '删除';
    btn.disabled = false;
    btn._confirmAt = 0;
    var cancel = btn.parentNode.querySelector('.del-cancel');
    if (cancel) cancel.remove();
    var tip = btn.parentNode.querySelector('.del-tip');
    if (tip) tip.remove();
  }
  function clearPending() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (pending) reset(pending);
    pending = null;
  }
  function bump(id, delta) {
    var el = document.getElementById(id);
    if (!el) return;
    var n = parseInt(el.textContent || '0', 10);
    if (!isNaN(n)) el.textContent = String(Math.max(0, n + delta));
  }
  function toast(msg, bad) {
    var t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);'
      + 'background:' + (bad ? '#a12b2b' : '#2b2b2b') + ';color:#fff;padding:10px 16px;'
      + 'border-radius:10px;font-size:14px;z-index:9999;box-shadow:0 4px 16px rgba(0,0,0,.2)';
    document.body.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 1800);
  }

  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('.del-btn') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-id');

    // 第一次点击只进入确认态，不提交
    if (!btn.classList.contains('confirm')) {
      clearPending();
      pending = btn;
      btn.classList.add('confirm');
      btn.textContent = '确认删除';
      btn._confirmAt = Date.now() + 300;
      var tip = document.createElement('span');
      tip.className = 'del-tip muted';
      tip.style.marginLeft = '6px';
      tip.style.fontSize = '12px';
      tip.textContent = '再点一次确认';
      btn.parentNode.appendChild(tip);
      var cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'del-cancel';
      cancel.textContent = '取消';
      cancel.style.marginLeft = '6px';
      cancel.onclick = function (ev) { ev.stopPropagation(); clearPending(); };
      btn.parentNode.appendChild(cancel);
      timer = setTimeout(clearPending, 5000);
      return;
    }

    // 第二次点击才真正删除；用 fetch 避免整页刷新跳回顶部
    if (btn._confirmAt && Date.now() < btn._confirmAt) return;
    clearPending();
    btn.disabled = true;
    btn.textContent = '删除中…';
    fetch('items/' + encodeURIComponent(id) + '/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'confirm=1&ajax=1'
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var rows = document.querySelectorAll('[data-item-id="' + id + '"]');
      for (var i = 0; i < rows.length; i++) rows[i].parentNode.removeChild(rows[i]);
      bump('all-items-count', -1);
      bump('items-total', -1);
      var state = btn.getAttribute('data-state');
      if (state) bump('count-' + state, -1);
      var bucket = btn.getAttribute('data-bucket');
      if (bucket === 'due') bump('due-total', -1);
      else if (bucket === 'new') bump('new-total', -1);
      else if (bucket === 'later') bump('later-total', -1);
      toast('已删除');
    }).catch(function (err) {
      toast('删除失败：' + (err.message || err), true);
      reset(btn);
    });
  });
})();
</script>
"""


BULK_JS = r"""<script>
(function () {
  function checks() {
    return Array.prototype.slice.call(document.querySelectorAll('.bulk-check'));
  }
  function selected() {
    return checks().filter(function (c) { return c.checked; });
  }
  function bump(id, delta) {
    var el = document.getElementById(id);
    if (!el) return;
    var n = parseInt(el.textContent || '0', 10);
    if (!isNaN(n)) el.textContent = String(Math.max(0, n + delta));
  }
  function toast(msg, bad) {
    var t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);'
      + 'background:' + (bad ? 'var(--error-strong)' : 'var(--surface-container-highest)') + ';color:var(--text-inverse);padding:10px 16px;'
      + 'border-radius:10px;font-size:14px;z-index:9999;box-shadow:0 4px 16px rgba(0,0,0,.2)';
    document.body.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 1800);
  }
  function refresh() {
    var n = selected().length;
    var el = document.getElementById('bulk-selected');
    if (el) el.textContent = String(n);
    var del = document.getElementById('bulk-delete');
    if (del) {
      del.disabled = n === 0;
      if (!del.classList.contains('confirm')) del.textContent = n ? ('批量删除 (' + n + ')') : '批量删除';
    }
  }

  document.addEventListener('change', function (e) {
    if (e.target && e.target.classList && e.target.classList.contains('bulk-check')) refresh();
  });

  var all = document.getElementById('bulk-all');
  if (all) all.onclick = function () { checks().forEach(function (c) { c.checked = true; }); refresh(); };
  var none = document.getElementById('bulk-none');
  if (none) none.onclick = function () { checks().forEach(function (c) { c.checked = false; }); refresh(); };

  var del = document.getElementById('bulk-delete');
  if (del) {
    var armed = false, timer = null;
    del.onclick = function () {
      var sel = selected();
      if (!sel.length) return;
      // 第一次点击进入确认态，第二次才真正删除
      if (!armed) {
        armed = true;
        del.classList.add('confirm');
        del.textContent = '确认删除 (' + sel.length + ')';
        timer = setTimeout(function () {
          armed = false;
          del.classList.remove('confirm');
          refresh();
        }, 5000);
        return;
      }
      if (timer) { clearTimeout(timer); timer = null; }
      armed = false;
      var ids = sel.map(function (c) { return c.value; }).join(',');
      del.disabled = true;
      del.textContent = '删除中…';
      fetch('items/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'confirm=1&ajax=1&ids=' + encodeURIComponent(ids)
      }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (data) {
        var removed = (data && data.removed) || [];
        var byState = {};
        removed.forEach(function (id) {
          var rows = document.querySelectorAll('[data-item-id="' + id + '"]');
          for (var i = 0; i < rows.length; i++) {
            var st = rows[i].getAttribute('data-state');
            if (st) byState[st] = (byState[st] || 0) + 1;
            rows[i].parentNode.removeChild(rows[i]);
          }
        });
        bump('items-total', -removed.length);
        bump('all-items-count', -removed.length);
        Object.keys(byState).forEach(function (st) { bump('count-' + st, -byState[st]); });
        del.classList.remove('confirm');
        toast('已删除 ' + removed.length + ' 个');
        refresh();
      }).catch(function (err) {
        toast('批量删除失败：' + (err.message || err), true);
        del.classList.remove('confirm');
        del.disabled = false;
        refresh();
      });
    };
  }
  refresh();
})();
</script>
"""


def page(title: str, body: str, refresh: int = 0, session: int | None = None,
         bare: bool = False, back: str | None = "") -> HTMLResponse:
    meta = f'<meta http-equiv="refresh" content="{refresh}">' if refresh else ""
    sess = f' data-session="{session}"' if session is not None else ""
    back_html = ""
    if back is not None:
        back_html = f'<a class="backlink" href="{back}">← 返回</a>'
    head = "" if bare else (
        '<h1>英语学习中心</h1>'
        f'<div class="muted" style="margin-bottom:4px">{back_html}'
        '<a href="">作业列表</a> · '
        '<a href="today">今日复习</a> · <a href="dictation">听写</a> · '
        '<a href="chat">对话</a> · <a href="items">学习项</a> · <a href="collect">邮箱采集</a></div>'
    )
    if back:
        head = head.replace('<a href="">作业列表</a> · ', '')
    return HTMLResponse(f"""<!doctype html><html lang="zh"><head><meta charset="utf-8">
<base href="{BASE_PATH}/">
<meta name="viewport" content="width=device-width,initial-scale=1">{meta}
<title>{title} · 英语学习中心</title><style>{CSS}</style></head>
<body{sess}><div class="wrap">{head}{body}</div></body></html>""")


@app.get("/", response_class=HTMLResponse)
def home() -> HTMLResponse:
    with db() as c:
        hws = c.execute("SELECT * FROM homework WHERE status<>'skipped' ORDER BY id DESC LIMIT 50").fetchall()
        counts = {}
        for r in c.execute(
            "SELECT homework_id, COUNT(*) n, SUM(needs_confirm) needs,"
            " SUM(CASE WHEN verdict='wrong' THEN 1 ELSE 0 END) wrong FROM questions GROUP BY homework_id"
        ):
            counts[r["homework_id"]] = {"n": r["n"], "needs": r["needs"] or 0, "wrong": r["wrong"] or 0}
        jobs = c.execute("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 5").fetchall()
        all_items = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
    plan = srs.due_plan(all_items, cfg=review_cfg())
    plan_card = (
        f'<div class="card"><div class="row"><b>今日：</b>'
        f'<span class="tag warn">到期 {plan["due_total"]}</span>'
        f'<span class="tag info">新词 {plan["new_total"]}</span>'
        f'<span class="tag">学习项共 {len(all_items)}</span>'
        f'<a href="today" style="margin-left:auto">去复习 →</a></div></div>'
    )
    rows = ""
    for h in hws:
        st = counts.get(h["id"], {"n": 0, "needs": 0, "wrong": 0})
        marks = f'{st["n"]} 题'
        if st["needs"]:
            marks += f'，<span class="tag warn">{st["needs"]} 待确认</span>'
        if st["wrong"]:
            marks += f'，<span class="tag bad">{st["wrong"]} 错</span>'
        rows += (
            f'<tr><td><a href="hw/{h["id"]}">{h["title"]}</a></td>'
            f'<td>{h["file_type"]}</td><td>{h["pages"]} 页</td>'
            f'<td><span class="tag {"ok" if h["status"] in ("extracted", "graded") else "warn"}">{h["status"]}</span></td>'
            f'<td>{marks}</td>'
            f'<td class="muted">{(h["created_at"] or "")[:19]}</td></tr>'
        )
    jobs_html = "".join(f'<div class="muted">[{j["kind"]}] {j["status"]} {j["progress"]}/{j["total"]} {j["message"]}</div>' for j in jobs)
    body = f"""
{plan_card}
<div class="card"><form method="post" action="ingest" class="row">
  <input type="text" name="path" style="flex:1;min-width:320px" placeholder="作业文件路径，如 /path/to/english-center/inbox/xxx.pdf 或 vault 里的原始文件">
  <input type="text" name="title" style="width:220px" placeholder="标题（可空）">
  <button class="primary" type="submit">解析</button>
</form>
<div class="muted">支持 PDF（有文字层直接抽，扫描件走视觉识别）与图片。解析是后台任务，稍后刷新本页。</div></div>
<div class="card"><table><tr><th>作业</th><th>类型</th><th>页数</th><th>状态</th><th>统计</th><th>导入时间</th></tr>{rows or '<tr><td colspan=6 class="muted">还没有作业</td></tr>'}</table></div>
<div class="card"><b>最近任务</b>{jobs_html or '<div class="muted">无</div>'}</div>"""
    return page("作业列表", body)


@app.post("/api/ingest")
def api_ingest(payload: dict) -> JSONResponse:
    hw_id = ingest(str(payload.get("path", "")), str(payload.get("title", "")))
    with db() as c:
        j = c.execute("SELECT id FROM jobs WHERE ref=? ORDER BY created_at DESC LIMIT 1", (str(hw_id),)).fetchone()
    return JSONResponse({"hw_id": hw_id, "job_id": j["id"] if j else None})


@app.post("/ingest")
def do_ingest(path: str = Form(...), title: str = Form("")) -> RedirectResponse:
    hw_id = ingest(path, title)
    return RedirectResponse(u(f"/hw/{hw_id}"), status_code=303)


@app.get("/today", response_class=HTMLResponse)
def today_page() -> HTMLResponse:
    cfg = review_cfg()
    with db() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
        recent = [dict(r) for r in c.execute(
            "SELECT r.item_id, r.result, r.created_at, r.interval_days, i.text FROM reviews r"
            " JOIN items i ON i.id=r.item_id AND i.deleted_at IS NULL ORDER BY r.id DESC LIMIT 12")]
    plan = srs.due_plan(rows, cfg=cfg)
    _now = srs.now_utc()
    due_ids, new_ids, later_ids = set(), set(), set()
    for it in rows:
        iid = int(it["id"])
        if int(it.get("level") or 0) <= 0:
            new_ids.add(iid)
        else:
            nd = srs.parse_dt(it.get("next_due"))
            (due_ids if nd is None or nd <= _now else later_ids).add(iid)

    def row_html(it: dict) -> str:
        band = it.get("band") or "medium"
        cls = {"easy": "ok", "medium": "info", "hard": "bad"}.get(band, "info")
        ex = it.get("example_en") or ""
        ex_html = f'<div class="muted">例：{ex}</div>' if ex else ""
        err = int(it.get("wrong_count") or 0)
        err_html = f'<span class="tag bad">错 {err}</span>' if err else ""
        lvl = int(it.get("level") or 0)
        lvl_txt = "新" if lvl == 0 else (f"L{lvl}" + ("·毕业" if lvl >= int(cfg["level_max"]) else ""))
        interval = it.get("interval_days")
        int_html = f'<div class="muted">上次间隔 {float(interval):.1f} 天</div>' if interval else ""
        return (
            f'<tr data-item-id="{it["id"]}"><td><b>{it["text"]}</b><div class="muted">{it.get("meaning_zh") or ""}</div>{ex_html}</td>'
            f'<td><span class="tag {cls}">{band}</span> <span class="tag">{lvl_txt}</span> {err_html}'
            f'<div class="muted">难度 {float(it.get("difficulty") or 0):.1f}</div>{int_html}</td>'
            f'<td class="muted">{it.get("kind")}</td>'
            f'<td class="muted">由练习结果判定</td></tr>'
        )

    due_rows = "".join(row_html(it) for it in plan["due"])
    new_rows = "".join(row_html(it) for it in plan["new"])

    def all_row_html(it: dict) -> str:
        band = it.get("band") or "medium"
        cls = {"easy": "ok", "medium": "info", "hard": "bad"}.get(band, "info")
        lvl = int(it.get("level") or 0)
        lvl_txt = "新" if lvl == 0 else (f"L{lvl}" + ("·毕业" if lvl >= int(cfg["level_max"]) else ""))
        nd = (it.get("next_due") or "")[:10]
        iid = int(it["id"])
        bucket = "due" if iid in due_ids else ("new" if iid in new_ids else "later")
        return (
            f'<tr data-item-id="{it["id"]}"><td><b>{it["text"]}</b><div class="muted">{it.get("meaning_zh") or ""}</div></td>'
            f'<td><span class="tag {cls}">{band}</span> <span class="tag">{lvl_txt}</span></td>'
            f'<td class="muted">{it.get("kind")}</td>'
            f'<td class="muted">{nd or "—"}</td>'
            f'<td><button class="danger del-btn" type="button" data-id="{it["id"]}" data-bucket="{bucket}"'
            f' style="padding:4px 10px;font-size:12px">删除</button></td></tr>'
        )

    all_items = sorted(rows, key=lambda it: (it.get("text") or "").lower())
    all_rows = "".join(all_row_html(it) for it in all_items)
    recent_html = "".join(
        f'<div class="muted" data-item-id="{r["item_id"]}">{r["created_at"][:16]} · {r["text"]} · '
        f'{ {"correct": "记住", "wrong": "没记住", "skip": "跳过"}.get(r["result"], r["result"]) }'
        f'{" · 下次 " + str(round(float(r["interval_days"]), 1)) + " 天" if r.get("interval_days") else ""}</div>'
        for r in recent
    )
    _chat_targets_now = _chat_targets(rows, int(chat_cfg()["targets"]))
    chat_chips = "".join(f'<span class="chip">{t["text"]}</span>' for t in _chat_targets_now) \
        or '<span class="muted">还没有可练的词</span>'
    _dict_targets_now = _dictation_pick(rows, max(1, int(dict_cfg()["sentences_max"])))
    dict_chips = "".join(
        f'<a class="chip" style="text-decoration:none" href="items/{t["id"]}"'
        f' title="{t.get("meaning_zh") or ""}">{t["text"]}</a>'
        for t in _dict_targets_now
    ) or '<span class="muted">还没有可听写的词</span>'
    body = f"""
<div class="card"><div class="row">
  <div><b>今天该练的</b><div class="muted">到期 <span id="due-total">{plan["due_total"]}</span> 个（取前 {len(plan["due"])}）·
  新词 <span id="new-total">{plan["new_total"]}</span> 个（取前 {len(plan["new"])}）· 未到期 <span id="later-total">{plan["later_total"]}</span> 个</div></div>
  <div class="row" style="margin-left:auto">
    <span class="muted">每天上限：复习 {cfg["review_per_day"]} / 新词 {cfg["new_per_day"]}</span>
    <form method="post" action="dictation/start"><button class="primary" type="submit">开始听写</button></form>
  </div>
</div>
<div class="chips" style="margin-top:10px;margin-bottom:0">{dict_chips}</div>
<div class="muted" style="margin-top:4px">本次听写会用这些词 · 点单词进复习记录，先过一遍再开始也行</div></div>
<div class="card"><div class="row"><b>口语对话</b>
<span class="muted">把今天这些词用进对话 · 不限轮次</span>
<form method="post" action="chat/start" style="margin-left:auto">
<button class="primary" type="submit">开始对话</button></form></div>
<div class="chips" style="margin-top:10px">{chat_chips}</div>
<div class="muted" style="margin-top:6px">AI 用英语说，你用英语答；用上的词当场记一次「记住了」。</div></div>
<div class="card"><b>到期复习</b>
<div class="muted" style="margin:4px 0 8px">掌握不靠手点。听写打对、对话里用对，才记账；有语法错误或词没用上，不算。</div>
<table><tr><th>学习项</th><th>状态</th><th>类型</th><th>判定</th></tr>
{due_rows or '<tr><td colspan=4 class="muted">今天没有到期的，休息。</td></tr>'}</table></div>
<div class="card"><b>新词</b>
<table><tr><th>学习项</th><th>状态</th><th>类型</th><th>判定</th></tr>
{new_rows or '<tr><td colspan=4 class="muted">没有待学的新词，去做作业吧。</td></tr>'}</table></div>
<div class="card"><div class="row"><b>全部学习项</b>
<span class="muted">共 <span id="all-items-count">{len(all_items)}</span> 个 · 删除后不会再出现在复习、听写和对话里</span></div>
<table><tr><th>学习项</th><th>状态</th><th>类型</th><th>下次复习</th><th>操作</th></tr>
{all_rows or '<tr><td colspan=5 class="muted">还没有学习项</td></tr>'}</table></div>
<div class="card"><b>最近复习记录</b>{recent_html or '<div class="muted">还没有记录</div>'}</div>"""
    return page("今日复习", body + DELETE_JS)


@app.post("/review/{item_id}")
def do_review_item(item_id: int, result: str = Form(...), back: str = Form("")) -> RedirectResponse:
    if result not in ("correct", "wrong", "skip"):
        raise HTTPException(400, "result 只能是 correct / wrong / skip")
    _apply_review(item_id, result)
    return RedirectResponse(back if back.startswith("/") else u("/today"), status_code=303)


@app.post("/items/{item_id}/delete", response_model=None)
def delete_item(item_id: int, confirm: str = Form(""), ajax: str = Form("")):
    """软删除学习项：保留历史，但不再进入任何复习/听写/对话候选。"""
    if confirm != "1":
        raise HTTPException(400, "删除需要二次确认")
    with db() as c:
        row = c.execute("SELECT id, text FROM items WHERE id=? AND deleted_at IS NULL",
                        (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "学习项不存在或已删除")
        stamp = now_iso()
        c.execute("UPDATE items SET deleted_at=?, updated_at=? WHERE id=?",
                  (stamp, stamp, item_id))
        # 正在进行的对话也把这个词从目标里拿掉，避免页面继续显示
        for s in c.execute("SELECT id, targets FROM chat_sessions WHERE finished_at IS NULL").fetchall():
            try:
                targets = json.loads(s["targets"] or "[]")
            except Exception:  # noqa: BLE001
                continue
            kept = [t for t in targets
                    if not (isinstance(t, dict) and str(t.get("id")) == str(item_id))]
            if len(kept) != len(targets):
                c.execute("UPDATE chat_sessions SET targets=? WHERE id=?",
                          (json.dumps(kept, ensure_ascii=False), s["id"]))
    _log(f"item deleted id={item_id} text={row['text'][:60]}")
    try:
        rows, rev = _items_with_reviews()
        for it in rows:
            it["_label"] = mastery.LABELS[mastery.state_of(rev.get(int(it["id"]), []))["state"]]
        brain.write_vocabulary(rows)
    except Exception as e:  # noqa: BLE001
        _log(f"brain vocab refresh after delete failed: {e}")
    if ajax == "1":
        return JSONResponse({"ok": True, "id": item_id})
    return RedirectResponse(u("/today"), status_code=303)


@app.post("/items/bulk-delete", response_model=None)
def bulk_delete_items(ids: str = Form(""), confirm: str = Form(""), ajax: str = Form("")):
    """批量软删除学习项（选中多行一次删除）。"""
    if confirm != "1":
        raise HTTPException(400, "删除需要二次确认")
    id_list: list[int] = []
    for part in (ids or "").split(","):
        part = part.strip()
        if part.isdigit():
            id_list.append(int(part))
    id_list = list(dict.fromkeys(id_list))
    if not id_list:
        raise HTTPException(400, "没有选中要删除的学习项")
    stamp = now_iso()
    removed: list[int] = []
    with db() as c:
        for item_id in id_list:
            row = c.execute("SELECT id, text FROM items WHERE id=? AND deleted_at IS NULL",
                            (item_id,)).fetchone()
            if not row:
                continue
            c.execute("UPDATE items SET deleted_at=?, updated_at=? WHERE id=?",
                      (stamp, stamp, item_id))
            removed.append(item_id)
            # 正在进行的对话也把这些词从目标里拿掉
            for s in c.execute(
                    "SELECT id, targets FROM chat_sessions WHERE finished_at IS NULL").fetchall():
                try:
                    targets = json.loads(s["targets"] or "[]")
                except Exception:  # noqa: BLE001
                    continue
                kept = [t for t in targets
                        if not (isinstance(t, dict) and str(t.get("id")) == str(item_id))]
                if len(kept) != len(targets):
                    c.execute("UPDATE chat_sessions SET targets=? WHERE id=?",
                              (json.dumps(kept, ensure_ascii=False), s["id"]))
    _log(f"items bulk deleted ids={removed}")
    if removed:
        _refresh_brain_vocab()
    if ajax == "1":
        return JSONResponse({"ok": True, "removed": removed, "count": len(removed)})
    return RedirectResponse(u("/items"), status_code=303)


@app.post("/items/bulk-add")
def bulk_add_items(text: str = Form("")) -> RedirectResponse:
    """批量添加学习项：每行「词 | 中文释义 | 类型」，类型可省略。"""
    recs = _parse_bulk_items(text)
    if not recs:
        msg = "没有可添加的学习项：每行一个，格式「词 | 中文释义 | 类型」"
        return RedirectResponse(u("/items?notice=" + urllib.parse.quote(msg)), status_code=303)
    cfg = review_cfg()
    created = reused = 0
    with db() as c:
        for rec in recs:
            _id, is_new = upsert_learning_item(c, rec, None, None, "manual", "manual", 0.0, cfg)
            created += 1 if is_new else 0
            reused += 0 if is_new else 1
    if created or reused:
        _refresh_brain_vocab()
    msg = f"批量添加：新增 {created} 个，合并已有 {reused} 个"
    _log(f"items bulk added new={created} reused={reused}")
    return RedirectResponse(u("/items?notice=" + urllib.parse.quote(msg)), status_code=303)


@app.post("/hw/{hw_id}/annotations")
def do_extract_annotations(hw_id: int) -> RedirectResponse:
    """识别这份作业上的手写批注并提炼学习项。"""
    try:
        extract_annotations(hw_id)
    except HTTPException as e:
        _log(f"annotations failed hw={hw_id}: {e.detail}")
    return RedirectResponse(u(f"/hw/{hw_id}"), status_code=303)


@app.post("/items/annotations/recent")
def do_extract_annotations_recent() -> RedirectResponse:
    """从最近一份已解析作业识别手写批注（学习项页的快捷入口）。"""
    with db() as c:
        hw = c.execute(
            "SELECT id FROM homework WHERE status IN ('extracted','graded') ORDER BY id DESC LIMIT 1"
        ).fetchone()
    if not hw:
        msg = "还没有已解析的作业，先在作业列表上传并解析一份"
    else:
        try:
            extract_annotations(int(hw["id"]))
            msg = "已开始识别最近一份作业的手写批注，稍后刷新查看学习项"
        except HTTPException as e:
            msg = "识别批注失败：" + str(e.detail)
    return RedirectResponse(u("/items?notice=" + urllib.parse.quote(msg)), status_code=303)


@app.get("/items", response_class=HTMLResponse)
def items_page(notice: str = "") -> HTMLResponse:
    cfg = review_cfg()
    with db() as c:
        rows = [dict(r) for r in c.execute(
            "SELECT * FROM items WHERE deleted_at IS NULL ORDER BY COALESCE(next_due,''), difficulty DESC, id")]
        rev: dict[int, list[dict]] = {}
        for r in c.execute("SELECT * FROM reviews ORDER BY created_at DESC"):
            rev.setdefault(int(r["item_id"]), []).append(dict(r))
    groups = {"learning": [], "maybe": [], "known": []}
    for it in rows:
        it["_m"] = mastery.state_of(rev.get(int(it["id"]), []))
        freq, last = mastery.recent_counts(rev.get(int(it["id"]), []), 14)
        it["_freq"] = freq
        it["_last"] = last
        groups[it["_m"]["state"]].append(it)
    stat = {
        "total": len(rows),
        "learning": len(groups["learning"]),
        "maybe": len(groups["maybe"]),
        "known": len(groups["known"]),
    }
    def table(items: list[dict]) -> str:
        trs = ""
        for it in items:
            m = it["_m"]
            cls = {"known": "ok", "maybe": "info", "learning": "bad"}[m["state"]]
            nd = (it["next_due"] or "")[:10]
            trs += (
                f'<tr data-item-id="{it["id"]}" data-state="{m["state"]}">'
                f'<td class="muted" style="width:28px"><input type="checkbox" class="bulk-check"'
                f' value="{it["id"]}" aria-label="选择 {it["text"]}"></td>'
                f'<td><a href="items/{it["id"]}"><b>{it["text"]}</b></a>'
                f'<div class="muted">{it["meaning_zh"] or ""}</div></td>'
                f'<td><span class="tag {cls}">{m["label"]}</span></td>'
                f'<td>{m["correct"]}/{m["attempts"]}'
                f'<div class="muted">{m["rate"]:.0%}</div></td>'
                f'<td>{it["_freq"]} 次'
                f'<div class="muted">{it["_last"] or "—"}</div></td>'
                f'<td class="muted">{nd or "—"}</td>'
                f'<td><button class="danger del-btn" type="button" data-id="{it["id"]}"'
                f' data-state="{m["state"]}" style="padding:4px 10px;font-size:12px">删除</button></td></tr>'
            )
        return (f'<table><tr><th class="muted" style="width:28px"></th><th>学习项</th><th>掌握度</th>'
                f'<th>正确/次数</th><th>近14天</th><th>下次复习</th><th>操作</th></tr>{trs}</table>') if items else \
            '<div class="muted" style="padding:6px 0">没有</div>'
    body = f"""
<div class="card"><div class="row"><b>学习项 <span id="items-total">{stat["total"]}</span> 个</b>
<span class="tag bad">没记住 <span id="count-learning">{stat["learning"]}</span></span>
<span class="tag info">可能记住 <span id="count-maybe">{stat["maybe"]}</span></span>
<span class="tag ok">完全记住 <span id="count-known">{stat["known"]}</span></span></div>
<div class="muted" style="margin-top:8px">掌握度按最近 10 次正确率判定：≥60% 可能记住；≥85% 且跨 14 天才是完全记住。点单词看每天出现几次。</div>
<div class="row" style="margin-top:10px"><form method="post" action="materials/extract">
<button type="submit">从课程纪要/课本提炼学习项</button></form>
<form method="post" action="items/annotations/recent">
<button type="submit">从最近作业识别手写批注</button></form>
<span class="muted" style="margin-left:8px">识别作业纸上老师的手写批注，自动沉淀成学习项</span></div>
{('<div class="tag ok" style="margin-top:10px">' + notice + '</div>') if notice else ''}</div>
<div class="card" id="bulk-add"><b>批量添加学习项</b>
<div class="muted" style="margin:6px 0">每行一个：<code>词或短语 | 中文释义 | 类型</code>，类型可省略（默认 word；可选 word / collocation / pattern / grammar）</div>
<form method="post" action="items/bulk-add">
<textarea name="text" rows="4" placeholder="abandon | 放弃 | word&#10;from time to time | 偶尔 | collocation&#10;not only ... but also | 不仅…而且 | pattern"></textarea>
<div class="row" style="margin-top:8px"><button class="primary" type="submit">批量添加</button>
<span class="muted">重复的词会自动合并，不会产生重复学习项</span></div>
</form></div>
<div class="card" id="bulk-bar"><div class="row"><b>批量删除</b>
<span class="muted">已选 <span id="bulk-selected">0</span> 个</span>
<button type="button" id="bulk-all">全选</button>
<button type="button" id="bulk-none">取消全选</button>
<button type="button" class="danger" id="bulk-delete" disabled>批量删除</button>
<span class="muted" style="margin-left:auto">删除后不会再出现在复习、听写和对话里</span></div></div>
<div class="card"><b>没记住</b>{table(groups["learning"])}</div>
<div class="card"><b>可能记住了</b>{table(groups["maybe"])}</div>
<div class="card"><b>完全记住了</b>{table(groups["known"])}</div>"""
    return page("学习项", body + DELETE_JS + BULK_JS)


@app.get("/items/{iid}", response_class=HTMLResponse)
def item_detail(iid: int) -> HTMLResponse:
    with db() as c:
        it = c.execute("SELECT * FROM items WHERE id=? AND deleted_at IS NULL", (iid,)).fetchone()
        if not it:
            raise HTTPException(404)
        rows = [dict(r) for r in c.execute(
            "SELECT * FROM reviews WHERE item_id=? ORDER BY created_at DESC", (iid,))]
    it = dict(it)
    m = mastery.state_of(rows)
    mcls = {"known": "ok", "maybe": "info", "learning": "bad"}[m["state"]]
    daily = mastery.daily_counts(rows)
    day_rows = "".join(
        f'<tr><td>{d["date"]}</td><td>{d["total"]}</td><td>{d["correct"]}</td>'
        f'<td>{d["wrong"]}</td></tr>' for d in daily
    ) or '<tr><td colspan=4 class="muted">还没有记录</td></tr>'
    log = "".join(
        f'<div class="muted" style="padding:2px 0">{r["created_at"][:16].replace("T"," ")} · '
        f'{"对" if r["result"] == "correct" else "错"} · {r["mode"]}</div>'
        for r in rows[:30]
    ) or '<div class="muted">—</div>'
    body = f"""
<div class="card"><a class="backlink" href="../items">← 返回学习项</a>
<div style="font-size:22px;font-weight:600;margin-top:8px">{it["text"]}</div>
<div class="muted">{it["meaning_zh"] or ""}</div>
<div style="margin-top:10px"><span class="tag {mcls}">{m["label"]}</span>
<span class="muted"> · 最近 {m["attempts"]} 次正确率 {m["rate"]:.0%} · 跨 {m["span_days"]} 天</span></div></div>
<div class="card"><b>每天出现几次</b>
<table style="margin-top:8px"><tr><th>日期</th><th>出现</th><th>对</th><th>错</th></tr>{day_rows}</table></div>
<div class="card"><b>最近记录</b>{log}</div>"""
    return page(it["text"], body)


@app.post("/hw/{hw_id}/items")
def do_extract_items(hw_id: int) -> RedirectResponse:
    extract_learning_items(hw_id)
    return RedirectResponse(u(f"/hw/{hw_id}"), status_code=303)


@app.post("/materials/extract")
def do_extract_material_items() -> RedirectResponse:
    try:
        res = extract_material_items()
    except Exception as e:  # noqa: BLE001
        _log(f"material extract failed: {e}")
        res = {"ok": False, "error": str(e)[:160]}
    if res.get("ok"):
        msg = f"已从资料提炼：新增 {res.get('created', 0)} 个，合并 {res.get('reused', 0)} 个"
    else:
        msg = "提炼失败：" + str(res.get("error") or "未知错误")
    return RedirectResponse(u("/items?notice=" + urllib.parse.quote(msg)), status_code=303)


@app.post("/api/materials/extract")
def api_extract_material_items() -> JSONResponse:
    return JSONResponse(extract_material_items())


@app.get("/api/plan")
def api_plan() -> JSONResponse:
    """给听写/对话模块用的今日计划（JSON）。"""
    cfg = review_cfg()
    with db() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
    return JSONResponse(srs.due_plan(rows, cfg=cfg))


@app.get("/api/items")
def api_items(kind: str = "", limit: int = 0) -> JSONResponse:
    """给 WorkDash 顶栏轮播用的学习项 JSON（默认全部；kind=word 只要单词）。"""
    sql = (
        "SELECT id, kind, text, lemma, meaning_zh, example_en, reason_zh,"
        " difficulty, band, level, next_due FROM items WHERE deleted_at IS NULL"
    )
    params: list = []
    if kind:
        sql += " AND kind=?"
        params.append(kind)
    sql += " ORDER BY id"
    if limit and limit > 0:
        sql += " LIMIT ?"
        params.append(int(limit))
    with db() as c:
        rows = [dict(r) for r in c.execute(sql, params)]
    return JSONResponse({"items": rows})


# --------------------------------------------------------------------------- #
# 语音对话（取材本周的词与错题）
# --------------------------------------------------------------------------- #
def chat_cfg() -> dict:
    base = {"targets": 5, "max_turns": 0, "max_tokens": 1200, "temperature": 0.6, "model": ""}
    # 模型名统一从 models.chat 这个变量取，代码里不写死任何模型
    mcfg = CFG.get("models", {}).get("chat") or {}
    if mcfg.get("model"):
        base["model"] = str(mcfg["model"])
        # 对话只出 1-2 句，上限压到 4000：某些网关对超大 max_tokens 会直接返回空回复
        base["max_tokens"] = min(int(mcfg.get("max_tokens") or base["max_tokens"]), 4000)
        base["temperature"] = float(mcfg.get("temperature") or base["temperature"])
    base.update({k: v for k, v in (CFG.get("chat") or {}).items() if not str(k).startswith("_") and k != "model"})
    return base


def _uses_target(item_text: str, text: str) -> bool:
    """学生这句话里有没有自然用上目标词（含常见词形变化）。"""
    target = dict_mod.normalize_text(item_text)
    if not target:
        return False
    hay = " " + dict_mod.normalize_text(text) + " "
    if f" {target} " in hay:
        return True
    words = target.split()
    last = words[-1]
    stems = {re.sub(r"(ing|ed|es|s|ly)$", "", last)}
    if last.endswith("y"):
        stems.add(last[:-1])
    prefix = (" ".join(words[:-1]) + " ") if len(words) > 1 else ""
    for st in stems:
        if len(st) < 3:
            continue
        if re.search(rf"\b{re.escape(prefix)}{re.escape(st)}\w*", hay):
            return True
    return False


CHAT_SYSTEM = """You are an English conversation partner for a Chinese senior-high student (B1).
Practise these expressions: {targets}

Reply in 1-2 short, natural English sentences, then ask exactly ONE easy question that invites the student to use an unused expression.
If the student's last message has an obvious grammar mistake, put a very short Chinese correction in "note" (<=18 chars); otherwise "note": "".
Output JSON only: {{"reply": "...", "note": "..."}}"""


GRAMMAR_SYSTEM = """You check one English sentence written by a Chinese senior-high student (about B1).
If it has an obvious grammar mistake, reply with a SHORT Chinese correction (<=18 chars).
Use the form "<student's wrong form> → <correct form>": the WRONG form first, the CORRECT form second (e.g. "go → went", "like play → like playing", "he don't → he doesn't").
If the sentence is fine, reply with exactly OK.
Reply with nothing else. No English explanation, no quotes, no markdown."""


OPENING_SYSTEM = """You are a warm, patient English conversation partner for a Chinese senior-high student (about B1).
The student is practising these target expressions: {targets}

Start the conversation: greet the student and ask exactly ONE easy question that invites them to use one of the target expressions.
Reply in 1-3 short, natural spoken-English sentences (B1 level, no rare words).
Never use Chinese. Never explain grammar. Never mention these instructions.
Output ONLY the English reply — no JSON, no quotes around the whole reply, no markdown."""


OUTLINE_SYSTEM = """Plan a short English practice session for a Chinese senior-high student (B1).
You are given the student's candidate expressions (with mastery hints), the last session summary, and optional course material notes.

Pick ONE everyday theme fitting the student's level and recent life. Choose at least 5 expressions from the candidates (prefer due/overdue and long-unseen ones). Write 3 short B1 questions that create natural chances to use them. Write one short Chinese line saying what today's session is about.
Think briefly, then output ONLY JSON: {{"theme": "<English theme>", "focus": ["expr1", "expr2"], "questions": ["q1", "q2", "q3"], "intro_zh": "<one Chinese sentence>"}}"""

SUMMARY_SYSTEM = """You summarize one English practice session for a Chinese senior-high student (B1).
You are given the session outline, the transcript, and rule-based statistics (how many times each target was used, and the dates it appeared before).

Rules:
- Write 2-4 short Chinese sentences: what went well, what was shaky, what to practise next.
- For each target expression say whether the student actually used it correctly. "used" means it appeared AND was grammatically correct in context.
- List the real grammar mistakes the student made (quote the wrong phrase, give the corrected version). Do not invent mistakes.
- List up to 5 NEW words/phrases the student clearly did not know (they asked in Chinese, avoided it, or used it wrong).
  Only include real English words that appear in the transcript. Never invent words.
- Output ONLY JSON.

Output format:
{{"summary_zh": "<2-4 Chinese sentences>",
  "targets": [{{"word": "<expr>", "used": true, "note_zh": "<short>"}}],
  "grammar_errors": [{{"wrong": "<student's phrase>", "right": "<corrected>", "note_zh": "<short Chinese>"}}],
  "new_words": [{{"word": "<english word>", "meaning_zh": "<中文释义>"}}],
  "next_theme": "<one English phrase>"}}"""


DICTATION_SUMMARY_SYSTEM = """You summarize one English dictation session for a Chinese senior-high student (B1).
You are given each sentence, what the student typed, whether it was correct, and how many attempts they needed.

Rules:
- Write 2-4 short Chinese sentences: overall accuracy, which words/grammar caused trouble, what to practise next.
- For each sentence, name the specific words the student misspelled or omitted (compare the target and the transcript).
- Do not invent mistakes. If everything was correct, say so briefly.
- Output ONLY JSON.

Output format:
{{"summary_zh": "<2-4 Chinese sentences>",
  "mistakes": [{{"target_word": "<word>", "typed": "<what they wrote>", "note_zh": "<short>"}}],
  "next_focus": ["<expression>", "<expression>"]}}"""


def _model_cfg(role: str) -> dict:
    """取某个槽位的完整配置（含它自己的 base_url / api_key）。"""
    m = CFG.get("models", {})
    cfg = dict(m.get(role) or {})
    if not cfg.get("model"):
        cfg = dict(m.get("llm") or {})
    return cfg


def _call_slot(role: str, messages: list, max_tokens: int | None = None) -> str:
    cfg = _model_cfg(role)
    mt = max_tokens or int(cfg.get("max_tokens") or 800)
    try:
        return chat(cfg, messages, max_tokens=mt)
    except Exception as e:  # noqa: BLE001
        # 总结 / 大纲等槽位也可能撞上 402；统一走 llm 的备用链路，别让总结直接空掉
        _log(f"{role} 主模型失败，走备用: {e}")
        raw, _m = chat_with_fallback("llm", messages, max_tokens=mt)
        return raw


def _stream_slot(role: str, messages: list, max_tokens: int | None = None,
                 on_delta=None, on_reset=None, progress=None,
                 fallback_max_tokens: int | None = None, response_format=None) -> str:
    """流式调用某个槽位；失败时先 reset 已输出的半截内容，再整段走备用链路。"""
    cfg = _model_cfg(role)
    mt = max_tokens or int(cfg.get("max_tokens") or 800)
    raw = ""
    try:
        for piece in _stream_chunks(cfg, messages, mt, response_format=response_format):
            raw += piece
            if on_delta:
                on_delta(piece)
        if raw.strip():
            return raw
    except Exception as e:  # noqa: BLE001
        _log(f"{role} stream failed: {e}")
        if raw and on_reset:
            on_reset()
        if progress:
            if raw:
                progress("流式生成中断，正在换备用模型…", "warn")
            else:
                progress("主模型没有返回内容，正在换备用模型…", "warn")
    raw2 = _call_slot(role, messages, max_tokens=(fallback_max_tokens or mt))
    if on_delta and raw2:
        on_delta(raw2)
    return raw2


def _chat_targets(rows: list[dict], n: int) -> list[dict]:
    """挑本轮目标词：到期/新词全带上，不设固定个数；至少 n 个。"""
    plan = srs.due_plan(rows, cfg=review_cfg())
    pool = list(plan["due"]) + list(plan["new"])
    pool.sort(key=lambda r: -int(r.get("wrong_count") or 0))
    out: list[dict] = []
    seen: set[int] = set()

    def add(r: dict) -> None:
        rid = r.get("id")
        text = (r.get("text") or "").strip()
        if rid in seen or not text:
            return
        seen.add(rid)
        out.append(r)

    for r in pool:
        # 对话目标词优先短词/短语，太长的句子不适合塞进口语目标
        if len((r.get("text") or "").split()) > 3:
            continue
        add(r)
    # 不够 n 个就从全部学习项里补，保证单轮不少于 n 个
    if len(out) < n:
        for r in rows:
            if len(out) >= n:
                break
            add(r)
    return out


def start_chat() -> int:
    cfg = chat_cfg()
    with db() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
    if not _chat_targets(rows, int(cfg["targets"])):
        raise HTTPException(400, "还没有学习项：先做一份作业并批改，再来对话")
    with db() as c:
        sid = c.execute(
            "INSERT INTO chat_sessions(created_at,targets,used,turn,max_turns) VALUES(?,?,?,0,?)",
            (now_iso(), "[]", "[]", int(cfg["max_turns"]))).lastrowid
        c.execute(
            "INSERT INTO chat_messages(session_id,role,text,note,turn,created_at)"
            " VALUES(?,?,?,?,?,?)",
            (sid, "ai", "…", "", 0, now_iso()))
    _start_chat_prepare(int(sid))
    return int(sid)


def _clean_opening(raw: str) -> str:
    t = (raw or "").strip()
    if not t:
        return ""
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\s*", "", t)
        t = re.sub(r"\s*```$", "", t).strip()
    if t.startswith("{") or '"reply"' in t:
        data = parse_json(t) or {}
        if isinstance(data, dict) and data.get("reply"):
            return _clean_reply(str(data["reply"]))
        return _salvage_reply(t)
    t = re.sub(r"^(reply|assistant|ai|tutor|teacher)\s*[::]\s*", "", t, flags=re.I)
    return _clean_reply(t.strip().strip('"'))


def _generate_chat_opening(sid: int, progress=None, on_delta=None, on_reset=None) -> str:
    """生成开场白并写回占位消息；已生成过则直接复用。"""
    def note(msg: str, level: str = "info") -> None:
        if progress:
            progress(msg, level)

    cfg = chat_cfg()
    with db() as c:
        ses = c.execute("SELECT * FROM chat_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        existing = c.execute(
            "SELECT text FROM chat_messages WHERE session_id=? AND role='ai' AND turn=0"
            " ORDER BY id LIMIT 1", (sid,)).fetchone()
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
    if existing and existing["text"] and existing["text"] != "…":
        return str(existing["text"])
    targets = _chat_targets(rows, int(cfg["targets"]))
    if not targets:
        raise HTTPException(400, "还没有学习项：先做一份作业并批改，再来对话")
    note(f"已选好 {len(targets)} 个目标词")
    listing = "\n".join(f"- {t['text']}（{t.get('meaning_zh') or ''}）" for t in targets)
    msgs = [
        {"role": "system", "content": OPENING_SYSTEM.format(targets=listing)},
        {"role": "user", "content": "Start the conversation now: greet me and ask one easy question."},
    ]
    note("正在生成开场白…")
    raw = ""
    try:
        if on_delta or on_reset:
            raw = _stream_slot("chat", msgs, max_tokens=int(cfg["max_tokens"]),
                               on_delta=on_delta, on_reset=on_reset, progress=progress)
        else:
            raw = _call_slot("chat", msgs, max_tokens=int(cfg["max_tokens"]))
    except Exception as e:  # noqa: BLE001
        _log(f"chat start failed: {e}")
    reply = _clean_opening(raw)
    if not reply:
        reply = "Hi! How was your day? Anything interesting happen?"
    with db() as c:
        c.execute(
            "UPDATE chat_sessions SET targets=? WHERE id=?"
            " AND (targets IS NULL OR targets='' OR targets='[]')",
            (json.dumps([{"id": t["id"], "text": t["text"], "meaning": t.get("meaning_zh") or ""}
                         for t in targets], ensure_ascii=False), sid))
        c.execute(
            "UPDATE chat_messages SET text=? WHERE session_id=? AND role='ai' AND turn=0",
            (reply, sid))
    return reply


def _chat_prepare_worker(sid: int) -> None:
    """准备页后台任务：开场白和大纲并行生成，先出开场白，再补语音。"""
    try:
        with ThreadPoolExecutor(max_workers=2) as ex:
            f_open = ex.submit(
                _generate_chat_opening, sid,
                progress=lambda m, lv="info": _prep_log("chat", sid, m, lv))
            f_out = ex.submit(
                _generate_chat_outline, sid,
                progress=lambda m, lv="info": _prep_log("chat", sid, m, lv),
                on_delta=lambda t: _prep_delta("chat", sid, "chat_outline", t),
                on_reset=lambda: _prep_reset("chat", sid, "chat_outline"))
            reply = f_open.result()
            _prep_log("chat", sid, "开场白已就绪", "ok")
            _prep_log("chat", sid, "正在准备开场白语音…")
            try:
                tts_for(reply)
            except Exception as e:  # noqa: BLE001
                _log(f"chat prep tts failed sid={sid}: {e}")
                _prep_log("chat", sid, "开场语音稍后重试", "warn")
            res = f_out.result()
            o = res.get("outline") or {}
            _prep_card("chat", sid, "chat_outline", o)
            focus = "、".join((o.get("focus") or [])[:6])
            _prep_log("chat", sid,
                      f"对话大纲已就绪：{o.get('theme') or ''}" + (f"（重点：{focus}）" if focus else ""),
                      "ok")
        _prep_log("chat", sid, "准备完成，正在进入对话…", "ok")
        _prep_finish("chat", sid, u(f"/chat/{sid}"))
    except Exception as e:  # noqa: BLE001
        _log(f"chat prepare failed sid={sid}: {e}")
        _prep_log("chat", sid, f"准备失败：{e}", "error")
        _prep_finish("chat", sid, error=str(e))


def _start_chat_prepare(sid: int, force: bool = False) -> None:
    _st, created = _prep_begin("chat", sid, u(f"/chat/{sid}"), force=force)
    if created:
        threading.Thread(target=_chat_prepare_worker, args=(sid,), daemon=True).start()


def _chat_summary(targets: list[dict], used: set[int]) -> str:
    hit = [t for t in targets if t["id"] in used]
    miss = [t for t in targets if t["id"] not in used]
    parts = [f"这轮对话结束：目标词用上了 {len(hit)}/{len(targets)} 个。"]
    if hit:
        parts.append("用上的：" + "、".join(t["text"] for t in hit) + "。")
    if miss:
        parts.append("还没用上的：" + "、".join(t["text"] for t in miss) + "，下次对话还会出现。")
    return "".join(parts)


DICTATION_JS = r"""
(function () {
  var data = JSON.parse(document.getElementById('dict-data').textContent);
  var root = document.getElementById('quiz');
  var idx = 0;
  var results = [];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  function marksHtml(marks) {
    return (marks || []).map(function (m) {
      return '<span class="' + (m.ok ? 'w-ok' : 'w-bad') + '">' + esc(m.word) + '</span>';
    }).join(' ');
  }
  function audioUrl(line) { return 'dictation/' + data.sid + '/line/' + line.seq + '.wav'; }

  function renderQuestion() {
    var line = data.lines[idx];
    var plays = 0;
    var audio = new Audio(audioUrl(line));
    audio.preload = 'auto';

    root.innerHTML =
      '<div class="quiz-top">' +
        '<a class="backlink" href="dictation">← 返回</a>' +
        '<div class="progress"><i style="width:' + Math.round(idx / data.lines.length * 100) + '%"></i></div>' +
        '<span class="muted">' + (idx + 1) + ' / ' + data.lines.length + '</span>' +
      '</div>' +
      '<div class="flash">' +
        '<button class="bigplay" id="play" type="button" aria-label="播放句子">播放</button>' +
        '<div class="flashmsg" id="flashmsg">正在准备音频…</div>' +
        '<button class="replay" id="replay" type="button">再听一遍</button>' +
      '</div>' +
      '<div class="answer-row">' +
        '<input id="ans" class="answer" type="text" autocomplete="off" autocapitalize="off" ' +
        'spellcheck="false" placeholder="把听到的整句打在这里，回车提交">' +
        '<div class="row" style="margin-top:10px">' +
          '<button class="primary" id="submit" type="button">提交批改</button>' +
          '<span class="muted" id="hint">标点、大小写不影响判分</span>' +
        '</div>' +
      '</div>' +
      '<div id="fb"></div>';

    var msg = document.getElementById('flashmsg');
    var playBtn = document.getElementById('play');

    function play() {
      plays += 1;
      audio.currentTime = 0;
      var p = audio.play();
      if (p && p.catch) {
        p.catch(function () { msg.textContent = '浏览器拦了自动播放，点上面的圆按钮'; });
      }
    }
    audio.onplay = function () {
      playBtn.classList.add('playing');
      playBtn.textContent = '播放中';
      msg.textContent = '正在播放…';
    };
    audio.onended = function () {
      playBtn.classList.remove('playing');
      playBtn.textContent = '播放';
      msg.textContent = plays > 1 ? '还想听就再点一次' : '听完了，把整句打出来';
    };
    playBtn.onclick = play;
    document.getElementById('replay').onclick = play;

    // 预取下一句音频，切过去不用等
    var nx = data.lines[idx + 1];
    if (nx) { try { fetch(audioUrl(nx)).catch(function () {}); } catch (e) {} }

    play();  // 第一次进入就自动播报

    var input = document.getElementById('ans');
    var submitBtn = document.getElementById('submit');
    var hint = document.getElementById('hint');

    function submit() {
      var text = input.value.trim();
      if (!text) { input.focus(); return; }
      input.disabled = true;
      submitBtn.disabled = true;
      hint.textContent = '批改中…';
      fetch('api/dictation/line/' + line.id + '/text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text })
      })
        .then(function (res) {
          return res.json().then(function (j) {
            if (!res.ok) throw new Error(j.detail || ('HTTP ' + res.status));
            return j;
          });
        })
        .then(function (r) { showResult(line, text, r); })
        .catch(function (e) {
          input.disabled = false;
          submitBtn.disabled = false;
          hint.textContent = '批改失败：' + (e.message || e);
        });
    }
    submitBtn.onclick = submit;
    input.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } };
    // 手机上不自动聚焦，否则键盘会把播放卡顶出屏幕
    if (!window.matchMedia || !window.matchMedia('(pointer: coarse)').matches) input.focus();
  }

  function showResult(line, text, r) {
    results.push({ line: line, text: text, r: r });
    var fb = document.getElementById('fb');
    fb.innerHTML =
      '<div class="result' + (r.correct ? '' : ' bad') + '">' +
      '<div class="row"><span class="tag ' + (r.correct ? 'ok' : 'bad') + '">' +
      (r.correct ? '打对了' : '有词不对') + ' · ' + Math.round((r.score || 0) * 100) + '%</span>' +
      '<button class="primary" id="next" type="button" style="margin-left:auto">' +
      (idx + 1 < data.lines.length ? '下一句' : '看本次结果') + '</button></div>' +
      '<div class="marks">' + marksHtml(r.marks) + '</div>' +
      '<div class="sentence"><span class="muted">原句　</span>' + esc(r.target) + '</div>' +
      '</div>';
    var btn = document.getElementById('next');
    btn.onclick = function () {
      idx += 1;
      if (idx < data.lines.length) renderQuestion();
      else finish();
    };
    btn.focus();
    document.getElementById('hint').textContent = '已提交';
  }

  function finish() {
    var ok = results.filter(function (x) { return x.r.correct; }).length;
    var wrong = results.filter(function (x) { return !x.r.correct; });
    var html =
      '<div class="result" style="border-left-color:#1f1d1a">' +
      '<div class="row"><b>本次听写结束</b>' +
      '<span class="tag ' + (ok === results.length ? 'ok' : 'info') + '">' +
      ok + ' / ' + results.length + ' 句一次打对</span></div>';
    if (wrong.length) {
      html += '<div class="muted" style="margin-top:10px">没打对的句子，再听一遍重新打一次最管用：</div>' +
        '<div class="sentence">' + wrong.map(function (x) {
          return '<div style="margin:2px 0">· ' + esc(x.r.target) + '</div>';
        }).join('') + '</div>' +
        '<form method="post" action="dictation/' + data.sid + '/again" style="margin-top:14px">' +
        '<button class="primary" type="submit">重练这 ' + wrong.length + ' 句</button>' +
        '</form>' +
        '<div class="row" style="margin-top:10px"><a href="dictation">再来一组新的</a>' +
        '<a href="today">回到今日复习 →</a></div>';
    } else {
      html += '<div class="muted" style="margin-top:10px">全部一次打对，这几个词的下次复习时间已经往后推了。</div>' +
        '<div class="row" style="margin-top:14px"><a href="dictation">再来一组</a>' +
        '<a href="today">回到今日复习 →</a></div>';
    }
    html += '</div>';
    root.innerHTML = html;
  }

  if (!data.lines.length) {
    root.innerHTML = '<div class="result"><div class="muted">这次没有句子。</div></div>';
    return;
  }
  renderQuestion();
})();
"""


@app.get("/dictation", response_class=HTMLResponse)
def dictation_home() -> HTMLResponse:
    cfg = dict_cfg()
    with db() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
        recent = [dict(r) for r in c.execute(
            "SELECT s.*,"
            " (SELECT COUNT(*) FROM dictation_lines l WHERE l.session_id=s.id AND l.attempts>0) answered,"
            " (SELECT COUNT(*) FROM dictation_lines l WHERE l.session_id=s.id AND l.correct=1) ok"
            " FROM dictation_sessions s ORDER BY s.id DESC LIMIT 5")]
        last_len = c.execute(
            "SELECT length FROM dictation_sessions WHERE length IS NOT NULL AND length<>''"
            " ORDER BY id DESC LIMIT 1").fetchone()
    plan = srs.due_plan(rows, cfg=review_cfg())
    _dict_targets_now = _dictation_pick(rows, max(1, int(cfg["sentences_max"])))
    dict_chips = "".join(
        f'<a class="chip" style="text-decoration:none" href="items/{t["id"]}"'
        f' title="{t.get("meaning_zh") or ""}">{t["text"]}</a>'
        for t in _dict_targets_now
    ) or '<span class="muted">还没有可听写的词</span>'
    sel_len = (str(last_len[0]) if last_len and last_len[0] in DICT_LENGTHS
               else str(cfg.get("length") or "medium"))
    if sel_len not in DICT_LENGTHS:
        sel_len = "medium"
    len_options = "".join(
        f'<option value="{k}"{" selected" if k == sel_len else ""}>{spec["label"]}</option>'
        for k, spec in DICT_LENGTHS.items()
    )
    ready = sum(1 for r in rows
                if dict_mod.sentence_usable(r.get("example_en") or "", r.get("text") or ""))
    hist = "".join(
        f'<div class="muted" style="padding:3px 0">{r["created_at"][5:16].replace("T", " ")} · '
        f'完成 {r["answered"]}/{r["total"]} · 一次打对 {r["ok"]}</div>'
        for r in recent
    ) or '<div class="muted">还没有听写记录</div>'
    body = f"""
<div class="card"><div class="row"><b>今日听写</b>
<span class="tag warn">到期 {plan["due_total"]}</span>
<span class="tag info">新词 {plan["new_total"]}</span>
<span class="muted">每次 {cfg["sentences_min"]}–{cfg["sentences_max"]} 句 · 通过线 {int(float(cfg.get("typing_pass_ratio") or cfg["pass_ratio"]) * 100)}%</span>
<form method="post" action="dictation/start" style="margin-left:auto;display:flex;gap:6px;align-items:center" onsubmit="var b=this.querySelector('button');b.disabled=true;b.textContent='正在准备…';document.getElementById('dict-prep').style.display='block'"><select name="length" title="句子长度">{len_options}</select><button class="primary" type="submit">开始听写</button></form>
</div>
<div class="chips" style="margin-top:10px;margin-bottom:0">{dict_chips}</div>
<div class="muted" style="margin-top:4px">本次听写会用这些词 · 点单词进复习记录，先过一遍再开始也行</div>
<div class="muted" style="margin-top:6px">到期优先、其次新词。每句听一遍，把整句打出来；句子里藏着这次要复习的词，词写错就不算过。可听写的句子 {ready} 条。</div>
<div id="dict-prep" class="muted" style="display:none;margin-top:8px;color:var(--warn,#e6a23c)">正在准备本次听写（生成句子 / 大纲）。模型响应慢时可能要 1–2 分钟，请不要重复点击。</div></div>
<div class="card"><b>最近几次</b>{hist}</div>"""
    return page("听写", body)


@app.post("/dictation/start")
async def dictation_start(request: Request) -> HTMLResponse:
    try:
        form = await request.form()
        length = str(form.get("length") or "").strip() or None
        sid = start_dictation(length=length)
    except HTTPException as e:
        return page("听写", f'<div class="card"><b>没法开始</b><div class="muted">{e.detail}</div>'
                           f'<div style="margin-top:8px"><a href="dictation">返回</a></div></div>')
    _start_dictation_prepare(sid)
    return RedirectResponse(u(f"/prepare/dictation/{sid}"), status_code=303)


def _generate_dictation_outline(sid: int, progress=None, on_delta=None, on_reset=None) -> dict:
    """生成并缓存听写大纲；progress/on_delta/on_reset 用于准备页实时输出。"""
    def note(msg: str, level: str = "info") -> None:
        if progress:
            progress(msg, level)

    with db() as c:
        ses = c.execute("SELECT * FROM dictation_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        if ses["outline"]:
            try:
                o = json.loads(ses["outline"])
                if isinstance(o, dict) and o.get("theme"):
                    return _outline_norm(o)
            except Exception:  # noqa: BLE001
                pass
        items_rows = [dict(r) for r in c.execute(
            "SELECT DISTINCT i.* FROM dictation_lines l JOIN items i ON i.id=l.item_id"
            " WHERE l.session_id=? ORDER BY l.seq", (sid,))]
        rev: dict[int, list[dict]] = {}
        for r in c.execute("SELECT * FROM reviews ORDER BY created_at DESC"):
            rev.setdefault(int(r["item_id"]), []).append(dict(r))
        prev = [r["summary"] for r in c.execute(
            "SELECT summary FROM dictation_sessions WHERE id<>? AND summary IS NOT NULL"
            " AND summary<>'' ORDER BY id DESC LIMIT 1", (sid,))]
    words = [it["text"] for it in items_rows]
    note(f"已选好 {len(words)} 个词，正在分析掌握度…")
    info = []
    for it in items_rows:
        m = mastery.state_of(rev.get(int(it["id"]), []))
        freq, last = mastery.recent_counts(rev.get(int(it["id"]), []), 14)
        info.append(
            f"- {it['text']}（{it.get('meaning_zh') or ''}）"
            f"[{m['label']} 正确率{m['rate']:.2f}/{m['attempts']}次"
            f"，近14天{freq}次" + (f"，上次 {last}" if last else "") + "]")
    prev_text = ""
    for s in prev:
        try:
            prev_text = json.loads(s).get("summary_zh") or ""
        except Exception:  # noqa: BLE001
            prev_text = str(s)[:400]
    note("正在读取课程纪要和课本…")
    course = ""
    try:
        course = materials.context_block(days=14, recent_limit=2, evergreen_limit=1)
    except Exception as e:  # noqa: BLE001
        _log(f"materials failed: {e}")
    user = ("Mode: dictation (the student types whole sentences after hearing them).\n"
            "Target expressions and their mastery:\n"
            + ("\n".join(info) or ", ".join(words))
            + "\nPrevious session summary:\n" + (prev_text or "(none)")
            + (("\nCourse material notes:\n" + course) if course else ""))
    note("正在生成听写大纲…")
    msgs = [
        {"role": "system", "content": OUTLINE_SYSTEM},
        {"role": "user", "content": user},
    ]
    try:
        if on_delta or on_reset:
            raw = _stream_slot("planner", msgs, max_tokens=8000,
                               on_delta=on_delta, on_reset=on_reset, progress=progress,
                               fallback_max_tokens=4000,
                               response_format={"type": "json_object"})
        else:
            raw = _call_slot("planner", msgs, max_tokens=8000)
        o = _outline_norm(parse_json(raw) or {})
    except Exception as e:  # noqa: BLE001
        _log(f"dictation outline failed: {e}")
        o = {}
    if not o.get("theme"):
        o = {"theme": "Sentence dictation", "focus": words,
             "intro_zh": "把听到的整句写出来，重点词一个字母都不能错。"}
    with db() as c:
        c.execute("UPDATE dictation_sessions SET outline=? WHERE id=?",
                  (json.dumps(o, ensure_ascii=False), sid))
    return o


def _dictation_prepare_worker(sid: int) -> None:
    """准备页后台任务：大纲和每句音频并行，AI 内容边生成边推给页面。"""
    try:
        with db() as c:
            n = c.execute("SELECT COUNT(*) FROM dictation_lines WHERE session_id=?", (sid,)).fetchone()[0]
            lines = [dict(r) for r in c.execute(
                "SELECT seq,target_text FROM dictation_lines WHERE session_id=? ORDER BY seq", (sid,))]
        _prep_log("dictation", sid, f"本次共 {n} 句，正在并行准备大纲和音频…")
        total = len(lines)
        outline_done = False
        with ThreadPoolExecutor(max_workers=2) as ex:
            f_out = ex.submit(
                _generate_dictation_outline, sid,
                progress=lambda m, lv="info": _prep_log("dictation", sid, m, lv),
                on_delta=lambda t: _prep_delta("dictation", sid, "dictation_outline", t),
                on_reset=lambda: _prep_reset("dictation", sid, "dictation_outline"))
            for i, line in enumerate(lines, 1):
                if not outline_done and f_out.done():
                    o = f_out.result()
                    _prep_card("dictation", sid, "dictation_outline", o)
                    _prep_log("dictation", sid, f"大纲已就绪：{o.get('theme') or ''}", "ok")
                    outline_done = True
                text = str(line.get("target_text") or "").strip()
                if not text:
                    continue
                _prep_log("dictation", sid, f"正在准备第 {i}/{total} 句音频…")
                try:
                    tts_for(text)
                except Exception as e:  # noqa: BLE001
                    _log(f"dictation prep tts failed sid={sid} seq={line['seq']}: {e}")
                    _prep_log("dictation", sid, f"第 {i} 句音频稍后重试", "warn")
            if not outline_done:
                o = f_out.result()
                _prep_card("dictation", sid, "dictation_outline", o)
                _prep_log("dictation", sid, f"大纲已就绪：{o.get('theme') or ''}", "ok")
        _prep_log("dictation", sid, "准备完成，正在进入听写…", "ok")
        _prep_finish("dictation", sid, u(f"/dictation/{sid}"))
    except Exception as e:  # noqa: BLE001
        _log(f"dictation prepare failed sid={sid}: {e}")
        _prep_log("dictation", sid, f"准备失败：{e}", "error")
        _prep_finish("dictation", sid, error=str(e))


def _start_dictation_prepare(sid: int, force: bool = False) -> None:
    _st, created = _prep_begin("dictation", sid, u(f"/dictation/{sid}"), force=force)
    if created:
        threading.Thread(target=_dictation_prepare_worker, args=(sid,), daemon=True).start()


_DICT_SUMMARIZING: set[int] = set()


def _dictation_summary(sid: int) -> None:
    """听写结束后生成中文总结（需求 1/2），写回会话并落一页 GBrain。"""
    if sid in _DICT_SUMMARIZING:
        return
    _DICT_SUMMARIZING.add(sid)
    try:
        with db() as c:
            ses = c.execute("SELECT * FROM dictation_sessions WHERE id=?", (sid,)).fetchone()
            if not ses or ses["summary"]:
                return
            rows = [dict(r) for r in c.execute(
                "SELECT l.seq,l.target_text,l.transcript,l.correct,l.attempts,i.text AS item_text"
                " FROM dictation_lines l JOIN items i ON i.id=l.item_id"
                " WHERE l.session_id=? ORDER BY l.seq", (sid,))]
        listing = "\n".join(
            f"- #{r['seq']} target: {r['target_text']} | typed: {r['transcript'] or '(empty)'}"
            f" | correct: {'yes' if r['correct'] else 'no'} | attempts: {r['attempts']}"
            for r in rows)
        try:
            raw = _call_slot("summary", [
                {"role": "system", "content": DICTATION_SUMMARY_SYSTEM},
                {"role": "user", "content": "Dictation results:\n" + listing[:6000]},
            ], max_tokens=800)
            data = parse_json(raw) or {}
        except Exception as e:  # noqa: BLE001
            _log(f"dictation summary failed: {e}")
            data = {"summary_zh": "这次听写总结没生成出来，下次再试。", "mistakes": []}
        with db() as c:
            c.execute("UPDATE dictation_sessions SET summary=? WHERE id=?",
                      (json.dumps(data, ensure_ascii=False), sid))
        try:
            lines = [f"- {data.get('summary_zh') or ''}"]
            for m in (data.get("mistakes") or [])[:10]:
                lines.append(f"- {m.get('target_word')}: 写成 {m.get('typed')}（{m.get('note_zh')}）")
            if data.get("next_focus"):
                lines += ["", "## 下次重点", ", ".join(data["next_focus"])]
            brain.write_page("summaries", f"听写总结 {datetime.now():%Y-%m-%d %H:%M}", "\n".join(lines))
        except Exception as e:  # noqa: BLE001
            _log(f"brain dictation summary write failed: {e}")
    finally:
        _DICT_SUMMARIZING.discard(sid)


@app.get("/dictation/{sid}", response_class=HTMLResponse)
def dictation_session(sid: int) -> HTMLResponse:
    with db() as c:
        ses = c.execute("SELECT * FROM dictation_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        lines = [dict(r) for r in c.execute(
            "SELECT id, seq FROM dictation_lines WHERE session_id=? ORDER BY seq", (sid,))]
    ses = dict(ses)
    summ_html = ""
    if ses.get("summary"):
        try:
            s = json.loads(ses["summary"])
        except Exception:  # noqa: BLE001
            s = {}
        if s:
            parts = [f'<div style="font-size:14px;line-height:1.7">{s.get("summary_zh") or ""}</div>']
            mistakes = s.get("mistakes") or []
            if mistakes:
                parts.append('<div style="margin-top:8px;font-size:12px;color:var(--text-secondary)">'
                             '拼写/漏词</div>')
                for m in mistakes[:10]:
                    parts.append(f'<div style="font-size:13px">'
                                 f'{m.get("target_word") or ""} → {m.get("typed") or "(空)"}'
                                 f'<span class="muted">（{m.get("note_zh") or ""}）</span></div>')
            if s.get("next_focus"):
                parts.append('<div class="muted" style="margin-top:8px;font-size:12px">下次重点：'
                             + "、".join(s["next_focus"]) + '</div>')
            summ_html = ('<div class="card" style="margin-top:12px"><b>AI 总结</b>'
                         + "".join(parts) + '</div>')
    data_json = json.dumps({"sid": sid, "lines": [{"id": l["id"], "seq": l["seq"]} for l in lines]})
    body = f"""
<div class="quizcol" id="quiz"></div>
{summ_html}
<script type="application/json" id="dict-data">{data_json}</script>
<script>{DICTATION_JS}</script>"""
    return page("听写", body, session=sid, bare=True)


@app.post("/dictation/{sid}/again")
def dictation_again(sid: int) -> RedirectResponse:
    with db() as c:
        ses = c.execute("SELECT length FROM dictation_sessions WHERE id=?", (sid,)).fetchone()
        rows = c.execute(
            "SELECT DISTINCT item_id FROM dictation_lines"
            " WHERE session_id=? AND correct=0 AND attempts>0", (sid,)
        ).fetchall()
    ids = [int(r["item_id"]) for r in rows]
    if not ids:
        return RedirectResponse(u("/dictation"), status_code=303)
    prev_len = str(ses["length"]) if ses and ses["length"] else None
    try:
        new_sid = start_dictation(item_ids=ids, length=prev_len)
    except HTTPException:
        return RedirectResponse(u("/dictation"), status_code=303)
    return RedirectResponse(u(f"/dictation/{new_sid}"), status_code=303)


@app.post("/api/dictation/line/{line_id}/text")
async def dictation_submit_text(line_id: int, payload: dict = Body(...)) -> JSONResponse:
    """听写：学生打字交整句，这里判对错（判分是规则，不是模型）。"""
    text = str(payload.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "还没输入句子")
    cfg = dict_cfg()
    with db() as c:
        row = c.execute(
            "SELECT l.*, i.text AS item_text FROM dictation_lines l"
            " LEFT JOIN items i ON i.id=l.item_id WHERE l.id=?", (line_id,)).fetchone()
    if not row:
        raise HTTPException(404, "没有这句")

    ratio = float(cfg.get("typing_pass_ratio") or cfg["pass_ratio"])
    # 打字是学生自己敲的，拼错就是错，不给近似词容错
    res = dict_mod.score_answer(str(row["target_text"]), text, ratio, fuzzy=False)
    # 目标词本身没写对（哪怕整句只错一个词）就不算过：听写是练这个词的。
    item_words = set(dict_mod.normalize_text(row["item_text"] or "").split())
    if item_words & {dict_mod.normalize_text(w) for w in res["missing"]}:
        res["correct"] = False

    attempts = int(row["attempts"] or 0) + 1
    with db() as c:
        c.execute("UPDATE dictation_lines SET transcript=?, score=?, correct=?, attempts=?, round=? WHERE id=?",
                  (text, res["score"], 1 if res["correct"] else 0, attempts, attempts, line_id))
        c.execute("UPDATE dictation_sessions SET done=(SELECT COUNT(*) FROM dictation_lines"
                  " WHERE session_id=? AND attempts>0) WHERE id=?",
                  (row["session_id"], row["session_id"]))
        c.execute("UPDATE dictation_sessions SET finished_at=?"
                  " WHERE id=? AND finished_at IS NULL"
                  " AND total<=(SELECT COUNT(*) FROM dictation_lines WHERE session_id=? AND attempts>0)",
                  (now_iso(), row["session_id"], row["session_id"]))
    if attempts == 1:
        _apply_review(int(row["item_id"]), "correct" if res["correct"] else "wrong", mode="dictation")
    with db() as c:
        fin = c.execute("SELECT finished_at, summary FROM dictation_sessions WHERE id=?",
                        (row["session_id"],)).fetchone()
    if fin and fin["finished_at"] and not fin["summary"]:
        threading.Thread(target=_dictation_summary, args=(int(row["session_id"]),), daemon=True).start()
    return JSONResponse({
        **res,
        "transcript": text,
        "attempts": attempts,
        "target": str(row["target_text"]),
    })


def _tts_magpie(text: str, cfg: dict) -> Path:
    """OpenAI speech through Magpie's local TTS provider."""
    sec = CFG.get("tts") or {}
    model = str(cfg.get("tts_magpie_model") or "").strip()
    if not model:
        raise RuntimeError("Magpie TTS 未配置模型")
    key = hashlib.sha1(f"mg|{model}|{cfg['tts_voice']}|{text}".encode()).hexdigest()[:16]
    out = OUT / "tts" / f"{key}.wav"
    if out.exists() and out.stat().st_size > 1000:
        return out
    base = str(sec.get("base_url") or "").rstrip("/")
    if not base:
        raise RuntimeError("Magpie TTS 未配置 base_url")
    token = str(sec.get("api_key") or CFG.get("gateway", {}).get("api_key") or "")
    body = json.dumps({
        "model": model,
        "input": text,
        "voice": cfg["tts_voice"],
        "response_format": "wav",
    }).encode()
    req = urllib.request.Request(base + "/audio/speech", data=body,
                                 headers={"Authorization": f"Bearer {token}",
                                          "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=int(sec.get("timeout_seconds", 60))) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")[:200]
        raise RuntimeError(f"HTTP {e.code}: {detail}") from e
    if len(data) < 1000:
        raise RuntimeError("Magpie TTS 返回空音频")
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".part.wav")
    tmp.write_bytes(data)
    tmp.replace(out)
    return out


def _tts_stepfun(text: str, cfg: dict) -> Path:
    """云端 TTS；同一句话同一音色只合成一次。"""
    sec = CFG.get("tts") or {}
    key = hashlib.sha1(f"sf|{cfg['tts_voice']}|{text}".encode()).hexdigest()[:16]
    out = OUT / "tts" / f"{key}.wav"
    if out.exists() and out.stat().st_size > 1000:
        return out
    base = str(sec.get("stepfun_base") or sec.get("base_url")
               or "https://api.stepfun.com/step_plan/v1").rstrip("/")
    token = str(sec.get("api_key") or CFG.get("gateway", {}).get("api_key") or "")
    body = json.dumps({"model": _cfg_model(cfg.get("tts_cloud_model"), "stepaudio-2.5-tts", "云端 TTS 模型"),
                       "input": text, "voice": cfg["tts_voice"],
                       "response_format": "wav"}).encode()
    req = urllib.request.Request(base + "/audio/speech", data=body,
                                 headers={"Authorization": f"Bearer {token}",
                                          "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=int(sec.get("timeout_seconds", 60))) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")[:200]
        raise RuntimeError(f"HTTP {e.code}: {detail}") from e
    if len(data) < 1000:
        raise RuntimeError("云端 TTS 返回空音频")
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".part.wav")
    tmp.write_bytes(data)
    tmp.replace(out)
    return out


def tts_for(text: str) -> Path:
    """按配置选后端；云端失败自动回本地 piper。"""
    cfg = dict_cfg()
    if str(cfg.get("tts_backend")) == "magpie":
        try:
            return _tts_magpie(text, cfg)
        except Exception as e:  # noqa: BLE001
            _log(f"Magpie TTS 失败，回退本机 piper：{e}")
    if str(cfg.get("tts_backend")) == "stepfun":
        try:
            return _tts_stepfun(text, cfg)
        except Exception as e:  # noqa: BLE001
            _log(f"云端 TTS 失败，回退 piper：{e}")
    vdir = dict_mod.resolve_voice_dir(str(cfg["tts_model_dir"]), str(cfg["tts_voice"]),
                                      BASE / "models")
    return dict_mod.tts_synthesize(text, OUT / "tts", str(vdir),
                                   str(cfg["tts_voice"]), float(cfg["tts_speed"]))


LOCAL_TTS_VOICE = "en_US-lessac-medium"


@app.get("/v1/models")
def openai_voice_models() -> dict:
    """OpenAI-compatible model list for Magpie's local TTS provider."""
    return {
        "object": "list",
        "data": [
            {
                "id": f"piper-{LOCAL_TTS_VOICE}",
                "object": "model",
                "owned_by": "workdash-local",
                "created": 0,
            }
        ],
    }


@app.post("/v1/audio/speech")
async def openai_speech(request: Request) -> Response:
    """OpenAI speech endpoint backed by the local Piper voice.

    Magpie's TTS picker speaks this shape: {"model", "input", "voice",
    "response_format"}. Only WAV is produced; callers that ask for mp3
    still get a valid WAV body, which browsers and most clients accept.
    """
    body = await request.json()
    text = str(body.get("input") or body.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "empty input")
    if len(text) > 4000:
        raise HTTPException(413, "input too long")

    cfg = dict_cfg()
    voice = str(body.get("voice") or LOCAL_TTS_VOICE).strip()
    model = str(body.get("model") or "").strip()
    # Accept "piper-<voice>" as the model id, and ignore OpenAI voice names
    # (alloy, nova, ...) or cloud voice ids that don't name a local Piper model.
    if model.startswith("piper-"):
        voice = model[len("piper-"):]
    if not re.match(r"^[a-z]{2}_[A-Z]{2}-", voice):
        voice = LOCAL_TTS_VOICE
    if voice.endswith(".onnx"):
        voice = voice[: -len(".onnx")]

    try:
        vdir = dict_mod.resolve_voice_dir(
            str(cfg["tts_model_dir"]), voice, BASE / "models"
        )
        path = dict_mod.tts_synthesize(
            text, OUT / "tts", str(vdir), voice, float(cfg["tts_speed"])
        )
    except Exception as exc:  # noqa: BLE001
        _log(f"local TTS failed: {exc}")
        raise HTTPException(502, f"TTS failed: {exc}") from exc
    return Response(
        content=path.read_bytes(),
        media_type="audio/wav",
        headers={"X-WorkDash-TTS": f"piper:{voice}"},
    )


@app.get("/dictation/{sid}/line/{seq}.wav")
def dictation_audio(sid: int, seq: int) -> FileResponse:
    with db() as c:
        row = c.execute("SELECT * FROM dictation_lines WHERE session_id=? AND seq=?", (sid, seq)).fetchone()
    if not row:
        raise HTTPException(404, "没有这句")
    try:
        f = tts_for(str(row["target_text"]))
    except Exception as e:  # noqa: BLE001
        _log(f"tts failed: {e}")
        raise HTTPException(500, f"TTS 失败：{e}")
    return FileResponse(f, media_type="audio/wav")


@app.post("/api/dictation/line/{line_id}")
async def dictation_submit(line_id: int, audio: UploadFile = File(...)) -> JSONResponse:
    data = await audio.read()
    if not data:
        raise HTTPException(400, "没有录到声音")
    cfg = dict_cfg()
    with db() as c:
        row = c.execute(
            "SELECT l.*, i.text AS item_text FROM dictation_lines l"
            " LEFT JOIN items i ON i.id=l.item_id WHERE l.id=?", (line_id,)).fetchone()
    if not row:
        raise HTTPException(404, "没有这句")
    transcript = asr_transcribe(data)
    res = dict_mod.score_answer(str(row["target_text"]), transcript, float(cfg["pass_ratio"]))
    # 目标词本身没说出来（哪怕整句只错一个词）就不算过：听写是练这个词的。
    item_words = set(dict_mod.normalize_text(row["item_text"] or "").split())
    if item_words & {dict_mod.normalize_text(w) for w in res["missing"]}:
        res["correct"] = False
    attempts = int(row["attempts"] or 0) + 1
    reveal = bool(res["correct"]) or attempts >= 2 or not bool(cfg["retry_wrong_once"])
    with db() as c:
        c.execute("UPDATE dictation_lines SET transcript=?,score=?,correct=?,attempts=?,round=? WHERE id=?",
                  (transcript, res["score"], 1 if res["correct"] else 0, attempts, attempts, line_id))
        c.execute("UPDATE dictation_sessions SET done=(SELECT COUNT(*) FROM dictation_lines"
                  " WHERE session_id=? AND attempts>0) WHERE id=?",
                  (row["session_id"], row["session_id"]))
        c.execute("UPDATE dictation_sessions SET finished_at=?"
                  " WHERE id=? AND finished_at IS NULL"
                  " AND total<=(SELECT COUNT(*) FROM dictation_lines WHERE session_id=? AND attempts>0)",
                  (now_iso(), row["session_id"], row["session_id"]))
    if attempts == 1:
        _apply_review(int(row["item_id"]), "correct" if res["correct"] else "wrong", mode="dictation")
    with db() as c:
        fin2 = c.execute("SELECT finished_at, summary FROM dictation_sessions WHERE id=?",
                         (row["session_id"],)).fetchone()
    if fin2 and fin2["finished_at"] and not fin2["summary"]:
        threading.Thread(target=_dictation_summary, args=(int(row["session_id"]),), daemon=True).start()
    return JSONResponse({
        **res,
        "transcript": transcript,
        "attempts": attempts,
        "target": str(row["target_text"]) if reveal else "",
        "allow_retry": (not res["correct"]) and attempts < 2 and bool(cfg["retry_wrong_once"]),
    })


@app.get("/api/job/{jid}")
def job_status(jid: str) -> JSONResponse:
    with db() as c:
        j = c.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone()
        hw = c.execute("SELECT status,error FROM homework WHERE id=?", (j["ref"],)).fetchone() if j and j["kind"] == "ingest" else None
    return JSONResponse({"job": dict(j) if j else None, "homework": dict(hw) if hw else None})


CHAT_JS = r"""
(function () {
  var data = JSON.parse(document.getElementById('chat-data').textContent);
  var msgs = document.getElementById('msgs');
  var input = document.getElementById('msg-input');
  var sendBtn = document.getElementById('send');
  var counter = document.getElementById('counter');
  var micBtn = document.getElementById('mic');
  var ended = !!data.finished;

  // —— 连续语音（VAD）：一直开着麦，你不说话就自动提交 ——
  var live = false, stream = null, ac = null, analyser = null, buf = null;
  var speaking = false, speechAt = 0, silenceAt = 0;
  var noiseFloor = 0.01, threshold = 0.02;
  var rec = null, chunks = [], aiBusy = false, loopTimer = null;
  var curAudio = null, aiSpeaking = false, bargeAt = 0;
  var playingId = null;
  var hintDismissed = false;
  try { hintDismissed = sessionStorage.getItem('ec_sound_hint') === '1'; } catch (e) {}
  var subsOn = localStorage.getItem('ec_subs') !== '0';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  function audioUrl(id) { return 'chat/' + data.sid + '/msg/' + id + '.wav'; }
  function status(t) { counter.textContent = t; }
  function setHint(t) {
    var el = document.getElementById('hint');
    el.textContent = t || '';
    el.style.display = t ? 'block' : 'none';
  }
  function scrollDown() { msgs.scrollTop = msgs.scrollHeight; }
  function soundHint(on) {
    var el = document.getElementById('soundhint');
    if (!el) return;
    if (on && hintDismissed) { el.style.display = 'none'; return; }
    el.style.display = on ? 'block' : 'none';
  }
  function dismissSoundHint() {
    hintDismissed = true;
    try { sessionStorage.setItem('ec_sound_hint', '1'); } catch (e) {}
    soundHint(false);
  }
  function markWave(id, on) {
    document.querySelectorAll('.wave[data-mid="' + id + '"]').forEach(function (w) {
      w.classList.toggle('on', on);
    });
  }

  function playId(id, onEnd) {
    var a = new Audio(audioUrl(id));
    curAudio = a;
    aiSpeaking = true;
    bargeAt = 0;
    playingId = id;
    markWave(id, true);
    if (live) status('AI 说…（你开口就停）');
    a.onended = function () {
      if (a._aborted) return;
      aiSpeaking = false;
      if (curAudio === a) curAudio = null;
      playingId = null;
      markWave(id, false);
      if (live) status('听你说…');
      if (onEnd) onEnd();
    };
    a.play().catch(function (err) {
      if (!err || err.name === 'NotAllowedError') soundHint(true);
      if (a._aborted) return;
      aiSpeaking = false;
      if (curAudio === a) curAudio = null;
      playingId = null;
      markWave(id, false);
      if (onEnd) onEnd();
    });
    return a;
  }

  // 你开口：立刻掐掉 AI 的声音
  function stopAiAudio() {
    if (playingId) markWave(playingId, false);
    playingId = null;
    if (curAudio) {
      curAudio._aborted = true;
      try { curAudio.pause(); } catch (e) {}
      curAudio = null;
    }
    aiSpeaking = false;
    bargeAt = 0;
  }
  function waveHtml(id) {
    var bars = '<i></i><i></i><i></i><i></i><i></i>';
    return '<div class="wave' + (id === playingId ? ' on' : '') + '" data-mid="' + id + '">' + bars + '</div>';
  }

  function bubble(m, autoplay, onEnd) {
    if (data.messages.indexOf(m) === -1) data.messages.push(m);
    var el = document.createElement('div');
    el.className = 'msg ' + (m.role === 'ai' ? 'ai' : 'user');
    el._msg = m;
    var hide = m.role === 'ai' && subsOn === false && m.id;
    var html = hide ? waveHtml(m.id) : '<div>' + esc(m.text) + '</div>';
    if (m.role === 'ai' && m.id) html += '<button class="say" type="button">播放</button>';
    el.innerHTML = html;
    msgs.appendChild(el);
    scrollDown();
    var btn = el.querySelector('.say');
    if (btn) {
      btn.onclick = function () { dismissSoundHint(); playId(m.id); };
      if (autoplay) playId(m.id, onEnd);
    } else if (onEnd) { onEnd(); }
    return el;
  }

  function showSummary(text) {
    ended = true;
    input.disabled = true;
    sendBtn.disabled = true;
    micBtn.disabled = true;
    document.getElementById('upload').disabled = true;
    stopLive();
    var el = document.createElement('div');
    el.className = 'result';
    el.style.borderLeftColor = '#1f1d1a';
    el.innerHTML = '<div style="font-size:15px;line-height:1.6">' + esc(text) + '</div>' +
      '<div class="row" style="margin-top:10px"><a href="chat">再来一轮</a>' +
      '<a href="today">回到今日复习 →</a></div>';
    msgs.appendChild(el);
    scrollDown();
    status('已结束');
  }

  function renderAiSummary(sm) {
    var el = document.createElement('div');
    el.className = 'result';
    el.style.borderLeftColor = '#4a6fa5';
    var h = '<div style="font-size:13px;font-weight:600;margin-bottom:6px">AI 总结</div>';
    h += '<div style="font-size:14px;line-height:1.7">' + esc(sm.summary_zh || '（没有内容）') + '</div>';
    var st = sm.rule_stats || [];
    if (st.length) {
      h += '<div style="margin-top:10px;font-size:12px;color:var(--text-secondary)">目标词出现次数</div>';
      h += '<div style="margin-top:4px">' + st.map(function (x) {
        return '<span class="chip' + (x.said ? ' hit' : '') + '" style="margin:0 4px 4px 0">' +
          esc(x.word) + ' · ' + x.said + ' 次</span>';
      }).join('') + '</div>';
    }
    if (sm.added_words && sm.added_words.length) {
      h += '<div style="margin-top:10px;font-size:12px;color:var(--text-secondary)">已加入单词本</div>';
      h += '<div style="margin-top:4px">' + sm.added_words.map(function (w) {
        return '<span class="chip" style="margin:0 4px 4px 0">' + esc(w) + '</span>';
      }).join('') + '</div>';
    }
    var ge = sm.grammar_errors || [];
    if (ge.length) {
      h += '<div style="margin-top:10px;font-size:12px;color:var(--text-secondary)">语法错误</div>';
      h += '<div style="margin-top:4px;font-size:13px;line-height:1.6">' + ge.map(function (e) {
        return '<div>✗ ' + esc(e.wrong || '') + ' → ✓ ' + esc(e.right || '') +
          (e.note_zh ? '<span class="muted">（' + esc(e.note_zh) + '）</span>' : '') + '</div>';
      }).join('') + '</div>';
    }
    if (sm.next_theme) {
      h += '<div class="muted" style="margin-top:8px;font-size:12px">下次建议：' + esc(sm.next_theme) + '</div>';
    }
    h += '<div class="row" style="margin-top:10px"><a href="items">看单词本</a><a href="chat">再来一轮</a></div>';
    el.innerHTML = h;
    msgs.appendChild(el);
    scrollDown();
    status('已结束');
  }

  // 从还在流式输出的 JSON 里，把 "reply" 的值先抠出来显示
  function partialReply(buf) {
    buf = buf || '';
    var m = /"reply"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(buf);
    if (m) {
      try { return JSON.parse('"' + m[1] + '"'); } catch (e) {
        return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
      }
    }
    var t = buf.trim();
    // 非推理模型会直出纯文本；只要不是半截 JSON，就边收边显示
    if (!t || t.charAt(0) === '{' || t.charAt(0) === '[') return '';
    t = t.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '');
    return t;
  }

  function send(text, onDone) {
    if (ended) { if (onDone) onDone(); return; }
    text = String(text || '').trim();
    if (!text) { if (onDone) onDone(); return; }
    dismissSoundHint();
    input.value = '';
    input.disabled = true;
    sendBtn.disabled = true;
    setHint('');
    bubble({ role: 'user', text: text }, false);
    status('思考中…');

    var el = document.createElement('div');
    el.className = 'msg ai';
    el.innerHTML = '<div class="dots">···</div>';
    msgs.appendChild(el);
    scrollDown();

    var raw = '', shown = '', finish = null;
    var autoplay = true;  // 文字回复默认自动播放；Safari 下未定义会抛 Can't find variable

    function render() {
      var t = partialReply(raw);
      if (t && t !== shown) {
        shown = t;
        el.innerHTML = '<div>' + esc(t) + '</div>';
        scrollDown();
      }
    }

    function finishTurn(r) {
      if (finish) return;
      finish = true;
      var reply = (r && r.reply) || partialReply(raw) || '';
      var note = (r && r.note) || '';
      el.innerHTML = '<div>' + esc(reply) + '</div>' +
        (r && r.message_id ? '<button class="say" type="button">播放</button>' : '');
      if (r && r.message_id) {
        data.messages.push({ id: r.message_id, role: 'ai', text: reply, note: note });
        el._msg = data.messages[data.messages.length - 1];
        var btn = el.querySelector('.say');
        if (btn) btn.onclick = function () { dismissSoundHint(); playId(r.message_id); };
      }
      if (r && r.turn) data.turn = r.turn;
      setHint(note);
      input.disabled = false;
      sendBtn.disabled = false;
      if (!live) status('第 ' + ((r && r.turn ? r.turn : data.turn) + 1) + ' 轮');
      if (window.matchMedia && !window.matchMedia('(pointer: coarse)').matches) input.focus();
      if (r && r.message_id && autoplay) playId(r.message_id, onDone);
      else if (onDone) onDone();
    }

    fetch('api/chat/' + data.sid + '/say-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text })
    }).then(function (res) {
      if (!res.ok) {
        return res.json().then(function (j) { throw new Error(j.detail || ('HTTP ' + res.status)); });
      }
      if (!res.body || !res.body.getReader) throw new Error('浏览器不支持流式读取');
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) { if (!finish) finishTurn(null); return; }
          buf += dec.decode(r.value, { stream: true });
          var parts = buf.split('\n\n');
          buf = parts.pop();
          parts.forEach(function (part) {
            part.split('\n').forEach(function (line) {
              if (line.indexOf('data:') !== 0) return;
              var j;
              try { j = JSON.parse(line.slice(5)); } catch (e) { return; }
              if (j.delta) { raw += j.delta; render(); }
              if (j.error) { el.innerHTML = '<div>出错了：' + esc(j.error) + '</div>'; }
              if (j.done) finishTurn(j);
            });
          });
          return pump();
        });
      }
      return pump();
    }).catch(function (e) {
      el.innerHTML = '<div>出错了：' + esc(e.message || String(e)) + '</div>';
      input.disabled = false;
      sendBtn.disabled = false;
      if (onDone) onDone();
    });
  }

  function sendAudio(blob, onDone) {
    var fd = new FormData();
    fd.append('audio', blob, 'say.webm');
    status('识别中…');
    fetch('api/chat/' + data.sid + '/say-audio', { method: 'POST', body: fd })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.detail || r.status); return j; }); })
      .then(function (j) {
        if (!j.text) { status('没听清，再说一次'); if (onDone) onDone(); return; }
        status('思考中…');
        send(j.text, onDone);
      })
      .catch(function (e) {
        bubble({ role: 'ai', text: '语音识别失败：' + (e.message || e) }, false);
        if (onDone) onDone();
      });
  }

  // ---------- VAD ----------
  function level() {
    analyser.getByteTimeDomainData(buf);
    var sum = 0;
    for (var i = 0; i < buf.length; i++) {
      var v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  function startSeg() {
    chunks = [];
    var mime = window.MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = function () {
      var blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      rec = null;
      if (!live) return;
      if (blob.size < 1600) { status('听你说…'); return; }
      aiBusy = true;
      sendAudio(blob, function () { aiBusy = false; status('听你说…'); });
    };
    rec.start();
    status('正在听…');
  }

  function stopSeg() {
    speaking = false;
    silenceAt = 0;
    if (rec && rec.state === 'recording') rec.stop();
  }

  function tick() {
    if (!live) return;
    var lv = level();
    var now = performance.now();
    if (!aiBusy) {
      if (aiSpeaking) {
        // AI 正在说话：你开口超过 0.2 秒就打断它
        if (lv > threshold * 1.8) {
          if (!bargeAt) bargeAt = now;
          else if (now - bargeAt > 200) {
            stopAiAudio();
            speaking = true;
            speechAt = now;
            silenceAt = 0;
            startSeg();
          }
        } else {
          bargeAt = 0;
        }
      } else if (!speaking) {
        if (lv > threshold) {
          speaking = true;
          speechAt = now;
          silenceAt = 0;
          startSeg();
        }
      } else {
        if (lv < threshold) {
          if (!silenceAt) silenceAt = now;
          else if (now - silenceAt > 1000) stopSeg();
        } else {
          silenceAt = 0;
        }
        if (now - speechAt > 15000) stopSeg();
      }
    }
    loopTimer = setTimeout(tick, 80);
  }

  async function toggleLive() {
    if (live) { stopLive(); return; }
    if (ended) return;
    dismissSoundHint();
    if (!window.isSecureContext || !navigator.mediaDevices || !window.MediaRecorder) {
      bubble({ role: 'ai', text: '当前是 http 打开的，浏览器禁止网页使用麦克风。要给站点配 https，或在 Chrome 的 chrome://flags/#unsafely-treat-insecure-origin-as-secure 里把本站加进白名单。' }, false);
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (e) {
      bubble({ role: 'ai', text: '拿不到麦克风：' + (e.message || e) + '（看看地址栏的麦克风权限）' }, false);
      return;
    }
    ac = new (window.AudioContext || window.webkitAudioContext)();
    var src = ac.createMediaStreamSource(stream);
    analyser = ac.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.5;
    src.connect(analyser);
    buf = new Uint8Array(analyser.fftSize);
    live = true;
    micBtn.textContent = '停止语音';
    status('听你说…');
    await calibrate();
    tick();
  }

  function calibrate() {
    return new Promise(function (resolve) {
      var samples = [], n = 0;
      var iv = setInterval(function () {
        samples.push(level());
        if (++n >= 8) {
          clearInterval(iv);
          var avg = samples.reduce(function (a, b) { return a + b; }, 0) / samples.length;
          noiseFloor = avg;
          threshold = Math.max(0.015, Math.min(0.06, avg * 3 + 0.008));
          resolve();
        }
      }, 80);
    });
  }

  function stopLive() {
    live = false;
    speaking = false;
    stopAiAudio();
    if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; }
    if (rec && rec.state === 'recording') rec.stop();
    if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
    if (ac) { try { ac.close(); } catch (e) {} ac = null; }
    if (micBtn) micBtn.textContent = '开始语音';
  }

  // ---------- 绑定 ----------
  sendBtn.onclick = function () { send(input.value); };
  input.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); send(input.value); } };
  micBtn.onclick = toggleLive;
  document.getElementById('end').onclick = function () {
    if (ended) return;
    fetch('api/chat/' + data.sid + '/end', { method: 'POST' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        showSummary(j.summary || '本轮结束。');
        status('正在总结…');
        return fetch('api/chat/' + data.sid + '/summary', { method: 'POST' })
          .then(function (r) { return r.json(); })
          .then(function (s) { renderAiSummary(s.summary || {}); });
      })
      .catch(function (e) { bubble({ role: 'ai', text: '结束失败：' + (e.message || e) }, false); });
  };
  document.getElementById('soundhint').onclick = function () {
    dismissSoundHint();
    if (lastAi && lastAiText && lastAiText !== '…') playId(lastAi);
  };
  document.getElementById('upload').onclick = function () { document.getElementById('file').click(); };
  document.getElementById('file').onchange = function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) sendAudio(f, null);
    e.target.value = '';
  };
  document.addEventListener('visibilitychange', function () {
    if (document.hidden && live) stopLive();
  });

  function applySubs() {
    document.getElementById('subs').textContent = subsOn ? '隐藏英文' : '显示英文';
    // 清掉旧气泡，按当前开关重画（不自动播放，避免重播）
    msgs.innerHTML = '';
    data.messages.forEach(function (m) { bubble(m, false); });
  }

  document.getElementById('subs').onclick = function () {
    subsOn = !subsOn;
    localStorage.setItem('ec_subs', subsOn ? '1' : '0');
    applySubs();
  };

  data.messages.forEach(function (m) { bubble(m, false); });
  // 开场白还在后台生成（占位是 …）：短轮询刷新，生成好就自动显示
  var waitingOpening = !ended && data.messages.some(function (m) { return m.text === '…'; });
  if (waitingOpening) {
    var wk = 'chatwait-' + data.sid;
    var wn = parseInt(sessionStorage.getItem(wk) || '0', 10);
    if (wn < 15) {
      sessionStorage.setItem(wk, String(wn + 1));
      setTimeout(function () { location.reload(); }, 2000);
    }
  }
  document.getElementById('subs').textContent = subsOn ? '隐藏英文' : '显示英文';
  status(ended ? '已结束' : '第 ' + (data.turn + 1) + ' 轮');
  var lastAi = null, lastAiText = '';
  for (var i = data.messages.length - 1; i >= 0; i--) {
    if (data.messages[i].role === 'ai' && data.messages[i].id) {
      lastAi = data.messages[i].id;
      lastAiText = data.messages[i].text || '';
      break;
    }
  }
  if (lastAi && lastAiText !== '…') playId(lastAi);
  for (var n = data.messages.length - 1; n >= 0; n--) {
    if (data.messages[n].note) { setHint(data.messages[n].note); break; }
  }
  if (!ended) input.focus();
  // 预热本地识别模型，第一次说话不用等加载
  fetch('api/chat/warm', { method: 'POST' }).catch(function () {});
})();
"""


@app.get("/chat", response_class=HTMLResponse)
def chat_home() -> HTMLResponse:
    cfg = chat_cfg()
    with db() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id")]
        sess = [dict(r) for r in c.execute(
            "SELECT s.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id=s.id AND m.role='user') rounds"
            " FROM chat_sessions s ORDER BY s.id DESC LIMIT 5")]
    targets = _chat_targets(rows, int(cfg["targets"]))
    chips = "".join(f'<span class="chip">{t["text"]}</span>' for t in targets) or '<span class="muted">还没有可练的词</span>'
    hist = "".join(
        f'<div class="muted" style="padding:3px 0">{r["created_at"][5:16].replace("T", " ")} · '
        f'{r["rounds"]} 轮 · {"已结束" if r["finished_at"] else "进行中"}</div>'
        for r in sess
    ) or '<div class="muted">还没有对话记录</div>'
    body = f"""
<div class="card"><div class="row"><b>本周对话</b>
<span class="muted">不限轮次 · 目标词 {len(targets)} 个</span>
<form method="post" action="chat/start" style="margin-left:auto" onsubmit="var b=this.querySelector('button');b.disabled=true;b.textContent='正在准备…';document.getElementById('chat-prep').style.display='block'">
<button class="primary" type="submit">开始对话</button></form></div>
<div style="margin-top:10px">{chips}</div>
<div class="muted" style="margin-top:8px">AI 会说英语并抛问题，尽量把上面的词用进回答里。用上的词会记一次「记住了」。</div>
<div id="chat-prep" class="muted" style="display:none;margin-top:8px;color:var(--warn,#e6a23c)">正在生成开场白 / 本次大纲。模型响应慢时可能要 1–2 分钟，请不要重复点击。</div></div>
<div class="card"><b>最近几次</b>{hist}</div>"""
    return page("对话", body)


@app.post("/chat/start")
def chat_start() -> HTMLResponse:
    try:
        sid = start_chat()
    except HTTPException as e:
        return page("对话", f'<div class="card"><b>没法开始</b><div class="muted">{e.detail}</div>'
                           f'<div style="margin-top:8px"><a href="chat">返回</a></div></div>')
    return RedirectResponse(u(f"/prepare/chat/{sid}"), status_code=303)


@app.get("/chat/{sid}", response_class=HTMLResponse)
def chat_session(sid: int) -> HTMLResponse:
    with db() as c:
        ses = c.execute("SELECT * FROM chat_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        msgs = [dict(r) for r in c.execute(
            "SELECT id, role, text, note FROM chat_messages WHERE session_id=? ORDER BY id", (sid,))]
        targets = json.loads(ses["targets"] or "[]")
        used = set(json.loads(ses["used"] or "[]"))
    chips = "".join(
        f'<span class="chip{" hit" if t["id"] in used else ""}" data-id="{t["id"]}">{t["text"]}</span>'
        for t in targets)
    data_json = json.dumps({
        "sid": sid, "turn": int(ses["turn"]), "finished": bool(ses["finished_at"]),
        "messages": msgs,
    }, ensure_ascii=False)
    body = f"""
<div class="chatcol">
<div class="quiz-top"><a class="backlink" href="chat">← 返回</a>
<span class="muted" id="counter">第 {int(ses["turn"]) + 1} 轮</span>
<button id="subs" type="button" style="margin-left:auto">隐藏英文</button>
<button id="end" type="button" {"disabled" if ses["finished_at"] else ""}>结束对话</button></div>
<div id="soundhint" class="soundhint">浏览器拦了自动播放，点这里开声音</div>
<div class="msgs" id="msgs"></div>
<div class="hint" id="hint"></div>
<div class="chat-input">
<input id="msg-input" class="answer" type="text" autocomplete="off" placeholder="用英语回答…" {"" if not ses["finished_at"] else "disabled"}>
<button class="primary" id="send" type="button" {"" if not ses["finished_at"] else "disabled"}>发送</button>
<button id="mic" type="button" title="连续语音对话">开始语音</button>
<button id="upload" type="button" title="上传录音文件">录音文件</button>
<input id="file" type="file" accept="audio/*" hidden>
</div>
</div>
<script type="application/json" id="chat-data">{data_json}</script>
<script>{CHAT_JS}</script>"""
    return page("对话", body, session=sid, bare=True)


def _chat_prepare(sid: int, text: str) -> dict:
    cfg = chat_cfg()
    with db() as c:
        ses = c.execute("SELECT * FROM chat_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        if ses["finished_at"]:
            raise HTTPException(400, "这轮对话已经结束了")
        targets = json.loads(ses["targets"] or "[]")
        used = set(json.loads(ses["used"] or "[]"))
        turn = int(ses["turn"]) + 1
    with db() as c:
        c.execute("INSERT INTO chat_messages(session_id,role,text,note,turn,created_at)"
                  " VALUES(?,?,?,?,?,?)", (sid, "user", text, "", turn, now_iso()))
    # 先看这句用到了哪些还没掌握的目标词，但是否记账等模型判完语法再定
    candidates = [t["id"] for t in targets
                  if t["id"] not in used and _uses_target(t["text"], text)]
    with db() as c:
        c.execute("UPDATE chat_sessions SET turn=? WHERE id=?", (turn, sid))
    remaining = [t for t in targets if t["id"] not in used]
    listing = ", ".join(t["text"] for t in remaining) or "(all used, keep chatting)"
    with db() as c:
        hist = [dict(r) for r in c.execute(
            "SELECT role, text, note FROM chat_messages WHERE session_id=? ORDER BY id", (sid,))][-12:]
        outline = c.execute("SELECT outline FROM chat_sessions WHERE id=?", (sid,)).fetchone()
    sysmsg = CHAT_SYSTEM.format(targets=listing)
    try:
        ol = json.loads((outline["outline"] if outline else "") or "{}")
    except Exception:  # noqa: BLE001
        ol = {}
    if ol.get("theme"):
        sysmsg += f"\nToday's theme: {ol.get('theme')}."
    msgs = [{"role": "system", "content": sysmsg}]
    for h in hist:
        if h["role"] == "ai":
            # 按 JSON 形态回放，模型才不会学着用纯文本作答
            msgs.append({"role": "assistant", "content": json.dumps(
                {"reply": h["text"], "note": h.get("note") or ""}, ensure_ascii=False)})
        else:
            msgs.append({"role": "user", "content": h["text"]})
    return {"cfg": cfg, "msgs": msgs, "candidates": candidates, "used": used, "turn": turn}


def _chat_split(raw: str) -> tuple[str, str]:
    raw = raw or ""
    try:
        data = parse_json(raw)
        reply = str((data or {}).get("reply") or "").strip()
        note = str((data or {}).get("note") or "").strip()
        if not reply and isinstance(data, dict):
            for k in ("text", "answer", "message", "content"):
                if data.get(k):
                    reply = str(data[k]).strip()
                    break
        return _clean_reply(reply), _clean_reply(note)
    except Exception:  # noqa: BLE001
        # 非推理模型（如 stepaudio）会直出纯文本，属正常情况，不再刷日志
        return _salvage_reply(raw), ""


def _grammar_note(text: str) -> str:
    """快速语法纠错（与主回复并行跑，不拖慢出字）。返回短中文提示或空串。"""
    text = (text or "").strip()
    if len(text.split()) < 3:
        return ""
    try:
        cfg = _model_cfg("chat")
        out = chat(cfg, [{"role": "system", "content": GRAMMAR_SYSTEM},
                         {"role": "user", "content": text}],
                   max_tokens=80, temperature=0.2)
    except Exception as e:  # noqa: BLE001
        _log(f"grammar note failed: {e}")
        return ""
    out = (out or "").strip().strip('"').strip()
    if not out or out.upper().rstrip(".") in ("OK", "NONE", "NO", "N/A"):
        return ""
    out = out.splitlines()[0].strip().replace("**", "")
    if "→" in out:
        left, right = (p.strip() for p in out.split("→", 1))
        # 模型偶尔把整句重述一遍；这种宁可不提示，也好过显示半截乱码
        if not left or not right or len(left) > 20 or len(right) > 24:
            return ""
        return f"{left} → {right}"[:44]
    return out if len(out) <= 24 else ""


def _chat_save(sid: int, text: str, reply: str, note: str, ctx: dict) -> tuple[int, list[int]]:
    # 判定门槛：句子没有语法问题、且不少于 4 个词，才算真的会用这个词
    newly: list[int] = []
    used = ctx["used"]
    if not note and len(text.split()) >= 4:
        for iid in ctx["candidates"]:
            used.add(iid)
            newly.append(iid)
            _apply_review(int(iid), "correct", mode="chat")
    with db() as c:
        c.execute("UPDATE chat_sessions SET used=? WHERE id=?", (json.dumps(sorted(used)), sid))
    with db() as c:
        mid = c.execute("INSERT INTO chat_messages(session_id,role,text,note,turn,created_at)"
                        " VALUES(?,?,?,?,?,?)", (sid, "ai", reply, note, ctx["turn"], now_iso())).lastrowid
    return int(mid), newly


@app.post("/api/chat/{sid}/say")
def chat_say(sid: int, payload: dict = Body(...)) -> JSONResponse:
    text = str(payload.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "还没输入内容")
    ctx = _chat_prepare(sid, text)
    cfg = ctx["cfg"]
    raw = ""
    try:
        main = dict(CFG["models"].get("chat") or CFG["models"]["llm"])
        if cfg.get("model"):
            main["model"] = cfg["model"]
        main["max_tokens"] = int(cfg["max_tokens"])
        main["temperature"] = float(cfg.get("temperature") or 0.6)
        try:
            raw = chat(main, ctx["msgs"], max_tokens=int(cfg["max_tokens"]))
        except Exception as e:  # noqa: BLE001
            _log(f"chat say 主模型失败，换备用: {e}")
            raw, _m = chat_with_fallback("llm", ctx["msgs"], max_tokens=int(cfg["max_tokens"]))
        reply, note = _chat_split(raw)
    except Exception as e:  # noqa: BLE001
        _log(f"chat say failed: {e}")
        reply, note = _salvage_reply(raw), ""
    if not reply:
        # 主模型偶发空回复：再走一次备用链路，别直接对用户说“没听清”
        try:
            raw2, _m = chat_with_fallback("llm", ctx["msgs"], max_tokens=int(cfg["max_tokens"]))
            reply, note = _chat_split(raw2)
        except Exception as e:  # noqa: BLE001
            _log(f"chat say 空回复重试失败: {e}")
    if not reply:
        reply = "Sorry, I didn't catch that — could you say it once more?"
    try:
        gnote = _grammar_note(text)
    except Exception:  # noqa: BLE001
        gnote = ""
    if gnote:
        note = gnote
    mid, newly = _chat_save(sid, text, reply, note, ctx)
    return JSONResponse({"reply": reply, "note": note, "used": newly, "turn": ctx["turn"],
                         "done": False, "message_id": mid})


def _stream_chunks(cfgm: dict, msgs: list, max_tokens: int, response_format=None):
    """逐块吐模型的原始输出（JSON 文本），首字通常 0.3–1 秒。"""
    body = {
        "model": cfgm["model"],
        "messages": msgs,
        "max_tokens": max_tokens,
        "temperature": cfgm.get("temperature", 0.5),
        "stream": True,
    }
    if response_format:
        body["response_format"] = response_format
    eff = cfgm.get("reasoning_effort")
    if eff:
        body["reasoning_effort"] = eff
    base = str(cfgm.get("base_url") or CFG["gateway"]["base_url"]).rstrip("/")
    key = str(cfgm.get("api_key") or CFG["gateway"]["api_key"])
    req = urllib.request.Request(
        base + "/chat/completions", data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + key},
    )
    with urllib.request.urlopen(req, timeout=90) as r:
        for line in r:
            s = line.decode("utf-8", "ignore").strip()
            if not s.startswith("data:"):
                continue
            payload = s[5:].strip()
            if payload == "[DONE]":
                break
            try:
                d = json.loads(payload)
            except Exception:  # noqa: BLE001
                continue
            for ch in d.get("choices") or []:
                piece = (ch.get("delta") or {}).get("content") or ""
                if piece:
                    yield piece


@app.post("/api/chat/{sid}/say-stream")
def chat_say_stream(sid: int, payload: dict = Body(...)):
    text = str(payload.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "还没输入内容")
    ctx = _chat_prepare(sid, text)
    cfg = ctx["cfg"]
    main = dict(CFG["models"].get("chat") or CFG["models"]["llm"])
    if cfg.get("model"):
        main["model"] = cfg["model"]
    main["max_tokens"] = int(cfg["max_tokens"])
    main["temperature"] = float(cfg.get("temperature") or 0.6)

    def sse(obj: dict) -> str:
        return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"

    def gen():
        raw = ""
        note_box: dict = {}

        def _run_grammar():
            note_box["note"] = _grammar_note(text)

        gth = threading.Thread(target=_run_grammar, daemon=True)
        gth.start()
        try:
            for piece in _stream_chunks(main, ctx["msgs"], int(cfg["max_tokens"]),
                                        response_format={"type": "json_object"}):
                raw += piece
                yield sse({"delta": piece})
        except Exception as e:  # noqa: BLE001
            _log(f"chat stream 失败: {e}")
        reply, note = _chat_split(raw)
        if not reply:
            # 推理模型可能把预算全花在 reasoning 上；改用非流式 chat()，
            # 它会自动去掉 reasoning_effort 并把 max_tokens 抬高后重试。
            try:
                raw2 = chat(main, ctx["msgs"], max_tokens=int(cfg["max_tokens"]))
                if raw2:
                    raw = raw2
                    yield sse({"delta": raw2})
                    reply, note = _chat_split(raw2)
            except Exception as e2:  # noqa: BLE001
                _log(f"chat stream 空回复重试失败: {e2}")
        if not reply:
            reply = "Sorry, I didn't catch that — could you say it once more?"
        try:
            gth.join(timeout=4)
        except Exception:  # noqa: BLE001
            pass
        if note_box.get("note"):
            note = note_box["note"]
        mid, newly = _chat_save(sid, text, reply, note, ctx)
        yield sse({"done": True, "reply": reply, "note": note, "used": newly,
                   "turn": ctx["turn"], "message_id": mid})

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def _items_with_reviews(include_deleted: bool = False) -> tuple[list[dict], dict[int, list[dict]]]:
    where = "" if include_deleted else " WHERE deleted_at IS NULL"
    with db() as c:
        items = [dict(r) for r in c.execute(f"SELECT * FROM items{where} ORDER BY id")]
        rev: dict[int, list[dict]] = {}
        for r in c.execute("SELECT * FROM reviews ORDER BY created_at DESC"):
            rev.setdefault(int(r["item_id"]), []).append(dict(r))
    return items, rev


def _cand_lines(cands: list[dict]) -> str:
    out = []
    for c in cands:
        bits = [f"- {c['text']}"]
        if c.get("meaning"):
            bits.append(f"（{c['meaning']}）")
        bits.append(f"[{c['label']} 正确率{c['rate']:.2f}/{c['attempts']}次")
        bits.append(f"近14天出现{c['freq_14d']}次")
        if c.get("last_seen"):
            bits.append(f"上次 {c['last_seen']}")
        bits.append("]")
        out.append(" ".join(bits))
    return "\n".join(out) or "(no candidates)"


def _outline_norm(data: dict) -> dict:
    """把模型可能本地化的大纲字段统一成前端使用的英文键。"""
    if not isinstance(data, dict):
        return {}
    theme = data.get("theme") or data.get("今日练习主题") or data.get("主题") or data.get("topic") or ""
    focus = (data.get("focus") or data.get("核心练习表达") or data.get("目标表达")
             or data.get("focus_expressions") or [])
    questions = (data.get("questions") or data.get("对话练习题") or data.get("问题")
                 or data.get("practice_questions") or [])
    intro = (data.get("intro_zh") or data.get("中文说明") or data.get("说明")
             or data.get("intro") or "")
    if isinstance(focus, str):
        focus = [x.strip() for x in re.split(r"[,，、|/]", focus) if x.strip()]
    if isinstance(questions, str):
        questions = [x.strip() for x in re.split(r"\n+|(?<=[?？])\s*", questions) if x.strip()]
    return {
        "theme": str(theme).strip(),
        "focus": [str(x).strip() for x in (focus or []) if str(x).strip()][:8],
        "questions": [str(x).strip() for x in (questions or []) if str(x).strip()][:6],
        "intro_zh": str(intro).strip(),
    }


def _generate_chat_outline(sid: int, progress=None, on_delta=None, on_reset=None) -> dict:
    """生成并缓存对话大纲；progress/on_delta/on_reset 用于准备页实时输出。"""
    def note(msg: str, level: str = "info") -> None:
        if progress:
            progress(msg, level)

    with db() as c:
        ses = c.execute("SELECT * FROM chat_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        if ses["outline"]:
            try:
                cached = json.loads(ses["outline"])
                if isinstance(cached, dict):
                    return {"outline": _outline_norm(cached), "cached": True}
            except Exception:  # noqa: BLE001
                pass
        prev = c.execute(
            "SELECT summary FROM chat_sessions WHERE summary IS NOT NULL AND summary != ''"
            " ORDER BY id DESC LIMIT 2").fetchall()
    note("正在整理可选的目标词…")
    items, rev = _items_with_reviews()
    cands = mastery.pick_candidates(items, rev, limit=12)
    prev_text = "\n".join(
        (json.loads(r["summary"]).get("summary_zh") or "") for r in prev
        if r["summary"] and str(r["summary"]).startswith("{")) or "(none)"
    note("正在读取课程纪要和课本…")
    course = ""
    try:
        course = materials.context_block()
    except Exception as e:  # noqa: BLE001
        _log(f"materials failed: {e}")
    payload = (f"Candidates (from the student's own item list):\n{_cand_lines(cands)}\n\n"
               f"Last sessions summary:\n{prev_text}\n\n"
               + (f"Course material (dated, use it as reference only):\n{course}\n\n" if course else "")
               + "Plan today's session.")
    note("正在生成对话大纲…")
    msgs = [
        {"role": "system", "content": OUTLINE_SYSTEM},
        {"role": "user", "content": payload},
    ]
    try:
        if on_delta or on_reset:
            raw = _stream_slot("planner", msgs, max_tokens=8000,
                               on_delta=on_delta, on_reset=on_reset, progress=progress,
                               fallback_max_tokens=4000,
                               response_format={"type": "json_object"})
        else:
            raw = _call_slot("planner", msgs, max_tokens=8000)
        data = _outline_norm(parse_json(raw) or {})
    except Exception as e:  # noqa: BLE001
        _log(f"outline failed: {e}")
        data = {}
    if not data.get("theme"):
        data = {"theme": "Daily life", "focus": [c["text"] for c in cands[:3]],
                "questions": ["What do you usually do after school?",
                              "How was your weekend?"],
                "intro_zh": "今天随便聊聊日常。"}
    # 还没开口时，把本轮的训练词对齐到大纲的重点词
    if int(ses["turn"] or 0) == 0 and data.get("focus"):
        wanted = {str(x).strip().lower() for x in data["focus"]}
        by_text = {str(i["text"]).strip().lower(): i for i in items}
        picked = [by_text[w] for w in wanted if w in by_text]
        if picked:
            tgt = [{"id": int(i["id"]), "text": i["text"],
                    "meaning": i.get("meaning_zh") or ""} for i in picked[:5]]
            with db() as c:
                c.execute("UPDATE chat_sessions SET targets=? WHERE id=?",
                          (json.dumps(tgt, ensure_ascii=False), sid))
            data["targets"] = [t["text"] for t in tgt]
    with db() as c:
        c.execute("UPDATE chat_sessions SET outline=? WHERE id=?",
                  (json.dumps(data, ensure_ascii=False), sid))
    return {"outline": data, "candidates": cands}


@app.post("/api/chat/{sid}/outline")
def chat_outline(sid: int) -> JSONResponse:
    return JSONResponse(_generate_chat_outline(sid))


def _ensure_prepare(kind: str, sid: int) -> None:
    with _PREP_LOCK:
        if (kind, int(sid)) in _PREP:
            return
    if kind == "chat":
        _start_chat_prepare(sid)
    else:
        _start_dictation_prepare(sid)


@app.get("/prepare/{kind}/{sid}", response_class=HTMLResponse)
def prepare_page(kind: str, sid: int, retry: int = 0) -> HTMLResponse:
    if kind not in ("chat", "dictation"):
        raise HTTPException(404)
    table = "chat_sessions" if kind == "chat" else "dictation_sessions"
    with db() as c:
        if not c.execute(f"SELECT id FROM {table} WHERE id=?", (sid,)).fetchone():
            raise HTTPException(404)
    if retry:
        if kind == "chat":
            _start_chat_prepare(sid, force=True)
        else:
            _start_dictation_prepare(sid, force=True)
    else:
        _ensure_prepare(kind, sid)
    label = "对话" if kind == "chat" else "听写"
    target = u(f"/{kind}/{sid}")
    body = """
<div class="card">
  <div class="row"><b>正在准备__LABEL__</b><span class="muted" id="prep-status">请稍候…</span></div>
  <div class="prepbar" id="prepbar"><i></i></div>
  <div id="prep-content"></div>
  <div class="preplog" id="prep-log"><div class="prepitem">正在连接准备进度…</div></div>
  <div id="prep-actions" style="display:none;margin-top:12px">
    <button id="prep-retry" type="button">重试</button>
    <a class="backlink" href="__KIND_ATTR__" style="margin-left:10px">返回</a>
  </div>
</div>
<script>
(function () {
  var kind = __KIND_JS__;
  var sid = __SID__;
  var target = __TARGET__;
  var logEl = document.getElementById('prep-log');
  var bar = document.getElementById('prepbar');
  var statusEl = document.getElementById('prep-status');
  var actions = document.getElementById('prep-actions');
  var es = null, done = false;
  var outlineBuf = {};

  function add(msg, cls) {
    var d = document.createElement('div');
    d.className = 'prepitem ' + (cls || '');
    d.textContent = msg;
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
    if (msg && msg.indexOf('正在生成对话大纲') >= 0) renderPartialOutline('chat_outline', '');
    if (msg && msg.indexOf('正在生成听写大纲') >= 0) renderPartialOutline('dictation_outline', '');
  }
  function escText(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  function slotTitle(slot, final) {
    var base = slot === 'opening' ? 'AI 开场白'
      : (slot === 'chat_outline' ? '本次对话大纲'
      : (slot === 'dictation_outline' ? '本次听写大纲' : 'AI 生成内容'));
    return base + (final ? '' : '（实时生成）');
  }
  function slotBody(slot) {
    var wrap = document.getElementById('prep-slot-' + slot);
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'prepcontent';
      wrap.id = 'prep-slot-' + slot;
      var title = document.createElement('div');
      title.className = 'preptitle';
      title.textContent = slotTitle(slot, false);
      var body = document.createElement('div');
      body.className = 'prepbody' + (slot === 'opening' ? ' prep-opening' : '');
      body.id = 'prep-body-' + slot;
      wrap.appendChild(title);
      wrap.appendChild(body);
      document.getElementById('prep-content').appendChild(wrap);
    }
    return document.getElementById('prep-body-' + slot);
  }
  var BS = String.fromCharCode(92);
  function unescapeJson(s) {
    try { return JSON.parse('"' + s + '"'); } catch (e) {}
    s = String(s == null ? '' : s);
    var out = '', i = 0;
    while (i < s.length) {
      var c = s.charAt(i);
      if (c === BS && i + 1 < s.length) {
        var n = s.charAt(i + 1);
        if (n === 'n') out += String.fromCharCode(10);
        else if (n === 't') out += String.fromCharCode(9);
        else if (n === 'r') out += String.fromCharCode(13);
        else if (n === 'b') out += String.fromCharCode(8);
        else if (n === 'f') out += String.fromCharCode(12);
        else if (n === 'u' && i + 6 <= s.length) {
          var hex = s.substr(i + 2, 4), code = parseInt(hex, 16);
          if (hex.length === 4 && !isNaN(code)) { out += String.fromCharCode(code); i += 6; continue; }
          out += n;
        } else { out += n; }
        i += 2;
      } else { out += c; i += 1; }
    }
    return out;
  }
  function readString(raw, key) {
    var at = raw.indexOf('"' + key + '"');
    if (at < 0) return null;
    var i = raw.indexOf(':', at + key.length + 2);
    if (i < 0) return null;
    i += 1;
    while (i < raw.length) {
      var c = raw.charAt(i);
      if (c === ' ' || c === String.fromCharCode(9) || c === String.fromCharCode(10) || c === String.fromCharCode(13)) { i += 1; continue; }
      break;
    }
    if (raw.charAt(i) !== '"') return null;
    i += 1;
    var start = i;
    while (i < raw.length) {
      var ch = raw.charAt(i);
      if (ch === BS) { i += 2; continue; }
      if (ch === '"') break;
      i += 1;
    }
    if (i >= raw.length) return null;
    return unescapeJson(raw.substring(start, i));
  }
  function readArray(raw, key) {
    var at = raw.indexOf('"' + key + '"');
    if (at < 0) return null;
    var b = raw.indexOf('[', at + key.length + 2);
    if (b < 0) return null;
    var i = b + 1, out = [], closed = false;
    while (i < raw.length) {
      var c = raw.charAt(i);
      if (c === ']') { closed = true; break; }
      if (c === '"') {
        i += 1;
        var start = i;
        while (i < raw.length) {
          var ch = raw.charAt(i);
          if (ch === BS) { i += 2; continue; }
          if (ch === '"') break;
          i += 1;
        }
        if (i >= raw.length) break;
        out.push(unescapeJson(raw.substring(start, i)));
        i += 1;
      } else { i += 1; }
    }
    if (out.length === 0 && !closed) return null;
    return out;
  }
  function fieldText(raw, keys) {
    for (var i = 0; i < keys.length; i++) {
      var v = readString(raw, keys[i]);
      if (v != null) return v;
    }
    return '';
  }
  function fieldList(raw, keys) {
    for (var i = 0; i < keys.length; i++) {
      var v = readArray(raw, keys[i]);
      if (v != null) return v;
    }
    return [];
  }
  function renderPartialOutline(slot, raw) {
    var body = slotBody(slot);
    var theme = fieldText(raw, ['theme', '今日练习主题', '主题', 'topic']);
    var intro = fieldText(raw, ['intro_zh', '中文说明', '说明', 'intro']);
    var focus = fieldList(raw, ['focus', '核心练习表达', '目标表达', 'focus_expressions']);
    var questions = fieldList(raw, ['questions', '对话练习题', '问题', 'practice_questions']);
    var h = '<div class="prep-theme">' + escText(theme || '正在生成大纲…') + '</div>';
    if (intro) {
      h += '<div class="muted" style="margin-top:4px">' + escText(intro) + '</div>';
    }
    if (focus.length) {
      h += '<div class="prep-focus">' + focus.map(function (x) {
        return '<span class="chip" style="margin:0 5px 4px 0">' + escText(x) + '</span>';
      }).join('') + '</div>';
    }
    if (slot !== 'dictation_outline' && questions.length) {
      h += '<div class="prep-questions">' + questions.slice(0, 5).map(function (q) {
        return '· ' + escText(q);
      }).join('<br>') + '</div>';
    }
    body.innerHTML = h;
    body.classList.add('streaming');
  }
  function appendDelta(slot, text) {
    if (slot.indexOf('outline') >= 0) {
      outlineBuf[slot] = (outlineBuf[slot] || '') + (text || '');
      renderPartialOutline(slot, outlineBuf[slot]);
      return;
    }
    var body = slotBody(slot);
    body.textContent += text || '';
    body.classList.add('streaming');
  }
  function resetSlot(slot) {
    if (slot.indexOf('outline') >= 0) {
      outlineBuf[slot] = '';
      renderPartialOutline(slot, '');
      return;
    }
    var body = slotBody(slot);
    body.textContent = '';
    body.classList.remove('streaming');
  }
  function renderCard(slot, data) {
    if (slot.indexOf('outline') >= 0) outlineBuf[slot] = '';
    var body = slotBody(slot);
    var wrap = document.getElementById('prep-slot-' + slot);
    if (wrap) {
      var t = wrap.querySelector('.preptitle');
      if (t) t.textContent = slotTitle(slot, true);
    }
    body.classList.remove('streaming');
    if (slot === 'opening') {
      body.className = 'prepbody prep-opening';
      body.textContent = data.text || '';
      return;
    }
    body.className = 'prepbody';
    var h = '<div class="prep-theme">' + escText(data.theme || '') + '</div>';
    if (data.intro_zh) {
      h += '<div class="muted" style="margin-top:4px">' + escText(data.intro_zh) + '</div>';
    }
    if (data.focus && data.focus.length) {
      h += '<div class="prep-focus">' + data.focus.map(function (x) {
        return '<span class="chip" style="margin:0 5px 4px 0">' + escText(x) + '</span>';
      }).join('') + '</div>';
    }
    if (slot !== 'dictation_outline' && data.questions && data.questions.length) {
      h += '<div class="prep-questions">' + data.questions.slice(0, 5).map(function (q) {
        return '· ' + escText(q);
      }).join('<br>') + '</div>';
    }
    body.innerHTML = h;
  }
  function fail(msg) {
    if (done) return;
    done = true;
    if (es) { es.close(); es = null; }
    bar.className = 'prepbar failed';
    statusEl.textContent = '准备失败';
    if (msg) add(msg, 'error');
    actions.style.display = 'block';
  }
  function connect() {
    if (es) es.close();
    es = new EventSource('api/prepare/' + kind + '/' + sid + '/stream');
    es.onmessage = function (e) {
      var d;
      try { d = JSON.parse(e.data); } catch (_) { return; }
      if (d.slot === 'opening') return;
      if (d.kind === 'delta') { appendDelta(d.slot, d.text); return; }
      if (d.kind === 'reset') { resetSlot(d.slot); return; }
      if (d.kind === 'card') { renderCard(d.slot, d.data || {}); return; }
      add(d.msg, d.kind);
    };
    es.addEventListener('end', function (e) {
      var d = {};
      try { d = JSON.parse(e.data || '{}'); } catch (_) {}
      if (d.status === 'error') { fail(d.error || '准备失败'); return; }
      if (done) return;
      done = true;
      if (es) { es.close(); es = null; }
      bar.className = 'prepbar done';
      statusEl.textContent = '准备完成，正在进入…';
      setTimeout(function () { location.replace(d.target || target); }, 5000);
    });
    es.onerror = function () {
      if (!done) statusEl.textContent = '连接中断，正在重试…';
    };
  }
  document.getElementById('prep-retry').onclick = function () {
    location.href = '?retry=1';
  };
  connect();
})();
</script>
"""
    body = (body.replace("__LABEL__", label)
                .replace("__KIND_ATTR__", kind)
                .replace("__KIND_JS__", json.dumps(kind))
                .replace("__SID__", str(sid))
                .replace("__TARGET__", json.dumps(target)))
    return page(f"准备{label}", body)


@app.get("/api/prepare/{kind}/{sid}/stream")
async def prepare_stream(kind: str, sid: int, request: Request) -> StreamingResponse:
    if kind not in ("chat", "dictation"):
        raise HTTPException(404)
    table = "chat_sessions" if kind == "chat" else "dictation_sessions"
    with db() as c:
        if not c.execute(f"SELECT id FROM {table} WHERE id=?", (sid,)).fetchone():
            raise HTTPException(404)
    _ensure_prepare(kind, sid)

    async def gen():
        sent = 0
        last_ping = 0.0
        while True:
            if await request.is_disconnected():
                break
            st = _prep_snapshot(kind, sid)
            if st is None:
                yield "event: end\ndata: " + json.dumps(
                    {"status": "error", "error": "准备任务不存在"}, ensure_ascii=False) + "\n\n"
                break
            events = st["events"]
            while sent < len(events):
                ev = events[sent]
                sent += 1
                yield "data: " + json.dumps(ev, ensure_ascii=False) + "\n\n"
            if st["status"] in ("done", "error"):
                payload = {"status": st["status"], "target": st["target"], "error": st["error"]}
                yield "event: end\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
                break
            now2 = time.time()
            if now2 - last_ping >= 5:
                last_ping = now2
                yield ": ping\n\n"
            await asyncio.sleep(0.3)

    return StreamingResponse(gen(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    })


@app.post("/api/chat/{sid}/summary")
def chat_summary(sid: int) -> JSONResponse:
    with db() as c:
        ses = c.execute("SELECT * FROM chat_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        msgs = [dict(r) for r in c.execute(
            "SELECT role, text, note FROM chat_messages WHERE session_id=? ORDER BY id", (sid,))]
        outline = ses["outline"] or ""
        targets = json.loads(ses["targets"] or "[]")
    # 规则统计：每个目标词被说了几次 + 历史每天出现几次（需求 1 的「几号出现了几次」）
    stats = []
    with db() as c:
        for t in targets:
            n = sum(1 for m in msgs if m["role"] == "user" and _uses_target(t["text"], m["text"]))
            dates = [{"date": r["d"], "count": r["n"]} for r in c.execute(
                "SELECT substr(created_at,1,10) AS d, COUNT(*) AS n FROM reviews"
                " WHERE item_id=? GROUP BY d ORDER BY d", (t["id"],))]
            stats.append({"word": t["text"], "said": n, "item_id": t["id"], "dates": dates})
    transcript = "\n".join(
        ("S: " if m["role"] == "user" else "T: ") + m["text"] for m in msgs if m["text"])
    payload = (f"Outline: {outline or '(none)'}\n\n"
               f"Rule stats (times said in THIS session / dates it appeared before):\n"
               + "\n".join(
                   f"- {x['word']}: this session {x['said']}; history "
                   + (", ".join(f"{d['date']}×{d['count']}" for d in x["dates"]) or "(none)")
                   for x in stats)
               + f"\n\nTranscript:\n{transcript[-6000:]}")
    try:
        raw = _call_slot("summary", [
            {"role": "system", "content": SUMMARY_SYSTEM},
            {"role": "user", "content": payload},
        ])
        data = parse_json(raw) or {}
    except Exception as e:  # noqa: BLE001
        _log(f"summary failed: {e}")
        data = {"summary_zh": "这次总结没生成出来，下次再试。", "targets": [], "new_words": []}

    # 新词入库（去重），来源标记为对话总结
    added = []
    item_rows, _rev = _items_with_reviews(include_deleted=True)
    known = {(i.get("lemma") or "").strip().lower() for i in item_rows}
    known |= {(i.get("text") or "").strip().lower() for i in item_rows}
    lower = transcript.lower()
    for w in (data.get("new_words") or [])[:5]:
        word = str(w.get("word") or "").strip()
        if not word or len(word) > 40:
            continue
        if word.lower() in known or word.lower() not in lower:
            continue
        # 规则去重：went/go、classes/class 这类词形变化也算重复
        if any(items_mod.same_item({"kind": "word", "text": word}, it) for it in item_rows):
            continue
        with db() as c:
            c.execute(
                "INSERT INTO items(kind,text,lemma,meaning_zh,example_en,reason_zh,difficulty,band,level,"
                "error_count,streak,correct_count,wrong_count,band_pending,created_at,updated_at)"
                " VALUES('word',?,?,?,?,?,3.0,'medium',0,0,0,0,0,0,?,?)",
                (word, word.lower(), str(w.get("meaning_zh") or ""), "", "对话中遇到的新词",
                 now_iso(), now_iso()))
        known.add(word.lower())
        item_rows.append({"kind": "word", "text": word})
        added.append(word)

    data["rule_stats"] = stats
    data["added_words"] = added
    with db() as c:
        c.execute("UPDATE chat_sessions SET summary=? WHERE id=?",
                  (json.dumps(data, ensure_ascii=False), sid))
    try:
        lines = [f"- 主题：{data.get('next_theme') or (json.loads(outline).get('theme') if outline.startswith('{') else '') or '对话'}",
                 f"- 句子：{data.get('summary_zh') or ''}", "", "## 目标词"]
        for x in stats:
            hist = "、".join(f"{d['date']}×{d['count']}" for d in x.get("dates") or [])
            lines.append(f"- {x['word']}：本次出现 {x['said']} 次" + (f"；历史 {hist}" if hist else ""))
        errs = data.get("grammar_errors") or []
        if errs:
            lines += ["", "## 语法错误"]
            for e in errs[:8]:
                lines.append(f"- {e.get('wrong') or ''} → {e.get('right') or ''}"
                             + (f"（{e.get('note_zh')}）" if e.get("note_zh") else ""))
        if added:
            lines += ["", "## 新词"] + [f"- {w}" for w in added]
        lines += ["", "## 原文", transcript[-1500:]]
        brain.write_page("summaries", f"对话总结 {datetime.now():%Y-%m-%d %H:%M}", "\n".join(lines))
    except Exception as e:  # noqa: BLE001
        _log(f"brain write failed: {e}")
    return JSONResponse({"summary": data})


@app.get("/collect", response_class=HTMLResponse)
def collect_page() -> HTMLResponse:
    st = collect.status()
    ps = {}
    try:
        ps = json.loads(collect._state_get("last_parse", "{}"))
    except Exception:  # noqa: BLE001
        ps = {}
    rows = ""
    with db() as c:
        pending = c.execute("SELECT COUNT(*) FROM homework WHERE status='new'"
                            " OR (status='failed' AND error LIKE '服务重启%')").fetchone()[0]
        hw = [dict(r) for r in c.execute(
            "SELECT * FROM homework WHERE source_kind='email' AND status<>'skipped' ORDER BY id DESC LIMIT 12")]
    for h in hw:
        rows += (f'<tr><td><a href="hw/{h["id"]}">{h["title"][:48]}</a></td>'
                 f'<td><span class="tag {"warn" if h["status"] in ("new","processing") else "ok"}">'
                 f'{h["status"]}</span></td>'
                 f'<td class="muted">{h["created_at"][:16]}</td></tr>')
    summary = ""
    if st:
        summary = (f'<div class="muted">上次采集：扫描 {st.get("scanned", 0)} 封 · '
                   f'PDF {st.get("pdf", 0)} 个 · 新入队 {st.get("pending", st.get("saved", 0))} 份 · '
                   f'跳过中文 {st.get("skipped_zh", 0)} · 重复 {st.get("skipped_dup", 0)} · '
                   f'{st.get("seconds", 0)} 秒</div>')
        if st.get("error"):
            summary += f'<div class="tag bad" style="margin-top:6px">{st["error"]}</div>'
    parse_note = ""
    if ps:
        parse_note = (f'<div class="muted">上次解析：{ps.get("total", 0)} 份 · '
                      f'解析 {ps.get("parsed", 0)} · 批改 {ps.get("graded", 0)} · '
                      f'跳过 {ps.get("skipped", 0)} · 失败 {ps.get("failed", 0)} · '
                      f'{(ps.get("at") or "")[:16]}</div>')
    body = f"""
<div class="card"><div class="row"><b>邮箱作业采集</b>
<form method="post" action="collect/run">
<button class="primary" type="submit">扫描最近 90 天</button></form>
<form method="post" action="collect/parse" style="margin-left:8px">
<button type="submit">立即解析待处理（{pending}）</button></form></div>
<div class="muted" style="margin-top:6px">采集只负责把 PDF 放进待解析队列；每天 19:00 自动解析、批改、提炼学习项。
提前点「立即解析」也可以。存到 GBrain 的 English Learning Center/Homework，按邮件时间命名。</div>
{summary}{parse_note}</div>
<div class="card"><b>已收录</b>
<table style="margin-top:8px"><tr><th>作业</th><th>状态</th><th>时间</th></tr>
{rows or '<tr><td colspan=3 class="muted">还没有</td></tr>'}</table></div>"""
    return page("邮箱采集", body)


@app.post("/collect/run")
def collect_run() -> RedirectResponse:
    def job():
        try:
            collect.collect(days=90)
        except Exception as e:  # noqa: BLE001
            _log(f"collect failed: {e}")
    threading.Thread(target=job, daemon=True).start()
    return RedirectResponse(u("/collect"), status_code=303)


@app.post("/collect/parse")
def collect_parse() -> RedirectResponse:
    def job():
        try:
            collect.process_pending()
        except Exception as e:  # noqa: BLE001
            _log(f"parse pending failed: {e}")
    threading.Thread(target=job, daemon=True).start()
    return RedirectResponse(u("/collect"), status_code=303)


@app.get("/api/collect/status")
def collect_status() -> JSONResponse:
    return JSONResponse(collect.status())


@app.post("/api/chat/warm")
def chat_warm() -> JSONResponse:
    """预热本地识别模型（它空闲 15 分钟会卸载），第一次说话不用等加载。"""
    def _warm() -> None:
        try:
            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(16000)
                w.writeframes(b"\x00\x00" * 3200)
            base = str((CFG.get("asr") or {}).get("base_url") or "http://local-asr:8000").rstrip("/")
            req = urllib.request.Request(base + "/asr", data=buf.getvalue(),
                                         headers={"Content-Type": "audio/wav"})
            urllib.request.urlopen(req, timeout=90).read()
        except Exception:  # noqa: BLE001
            pass

    threading.Thread(target=_warm, daemon=True).start()
    return JSONResponse({"ok": True})


@app.post("/api/chat/{sid}/end")
def chat_end(sid: int) -> JSONResponse:
    with db() as c:
        ses = c.execute("SELECT * FROM chat_sessions WHERE id=?", (sid,)).fetchone()
        if not ses:
            raise HTTPException(404)
        if ses["finished_at"]:
            targets = json.loads(ses["targets"] or "[]")
            used = set(json.loads(ses["used"] or "[]"))
            return JSONResponse({"done": True, "summary": _chat_summary(targets, used)})
        targets = json.loads(ses["targets"] or "[]")
        used = set(json.loads(ses["used"] or "[]"))
        c.execute("UPDATE chat_sessions SET finished_at=? WHERE id=?", (now_iso(), sid))
    return JSONResponse({"done": True, "summary": _chat_summary(targets, used)})


@app.post("/api/chat/{sid}/say-audio")
async def chat_say_audio(sid: int, audio: UploadFile = File(...)) -> JSONResponse:
    data = await audio.read()
    if not data:
        raise HTTPException(400, "没有录到声音")
    return JSONResponse({"text": asr_transcribe(data)})


@app.get("/chat/{sid}/msg/{mid}.wav")
def chat_audio(sid: int, mid: int) -> FileResponse:
    with db() as c:
        row = c.execute("SELECT * FROM chat_messages WHERE id=? AND session_id=? AND role='ai'",
                        (mid, sid)).fetchone()
    if not row:
        raise HTTPException(404, "没有这句")
    try:
        f = tts_for(str(row["text"]))
    except Exception as e:  # noqa: BLE001
        _log(f"chat tts failed: {e}")
        raise HTTPException(500, f"TTS 失败：{e}")
    return FileResponse(f, media_type="audio/wav")


@app.get("/hw/{hw_id}", response_class=HTMLResponse)
def hw_page(hw_id: int) -> HTMLResponse:
    with db() as c:
        hw = c.execute("SELECT * FROM homework WHERE id=?", (hw_id,)).fetchone()
        if not hw:
            raise HTTPException(404, "作业不存在")
        qs = c.execute("SELECT * FROM questions WHERE homework_id=? ORDER BY page,id", (hw_id,)).fetchall()
        secs = c.execute("SELECT * FROM sections WHERE homework_id=? ORDER BY page,id", (hw_id,)).fetchall()
        its = c.execute(
            "SELECT i.* FROM items i JOIN item_sources s ON s.item_id=i.id"
            " WHERE s.homework_id=? AND i.deleted_at IS NULL GROUP BY i.id ORDER BY i.id", (hw_id,)).fetchall()
        jobs = c.execute("SELECT * FROM jobs WHERE ref=? ORDER BY created_at DESC LIMIT 3", (str(hw_id),)).fetchall()
    pages = sorted({q["page"] for q in qs})
    imgs = "".join(
        f'<div style="flex:1;min-width:300px"><div class="muted">第 {p} 页</div>'
        f'<img class="page" src="img/{hw_id}/{p}"></div>' for p in pages
    )
    rows = ""
    for q in qs:
        try:
            _raw = json.loads(q["raw_json"] or "{}")
        except Exception:  # noqa: BLE001
            _raw = {}
        conflict = _raw.get("_conflict") or ""
        if q["needs_confirm"]:
            reason = f"两次识别不一致：{conflict}" if conflict else f"字迹 {q['legibility']}，置信 {q['confidence']:.2f}"
            badge = f'<span class="tag warn">待确认 · {reason}</span>'
        else:
            badge = f'<span class="tag ok">已确认识别 {q["answer_source"]}</span>'
        type_tag = "" if q["item_type"] in ("fill_blank", None, "") else f'<span class="tag info">{q["item_type"]}</span>'
        verdict = ""
        if q["verdict"]:
            cls = {"correct": "ok", "wrong": "bad"}.get(q["verdict"], "info")
            if q["item_type"] == "writing":
                verdict = (f'<div><span class="tag {cls}">{q["verdict"]}</span> <span class="muted">{q["error_type"] or ""}</span></div>'
                           f'<div class="muted">参考改写：{q["ai_answer"]}</div>'
                           f'<div>{q["explanation_zh"]}</div>')
            else:
                verdict = (f'<div><span class="tag {cls}">{q["verdict"]}</span> '
                           f'<b>正确答案：{q["ai_answer"]}</b></div>'
                           f'<div class="muted">{q["error_type"] or ""}</div><div>{q["explanation_zh"]}</div>')
        rows += f"""<tr>
  <td class="muted">{q["page"]}-{q["item_no"]}</td>
  <td>{q["printed_text"]}<div class="muted">{q["blanks"]}</div></td>
  <td><form method="post" action="q/{q["id"]}/confirm"><textarea name="student_answer" rows="2">{q["student_answer"] or ""}</textarea>
      <div class="row" style="margin-top:6px">{type_tag}{badge}<button type="submit">确认</button></div></form></td>
  <td>{verdict}</td></tr>"""
    job_html = "".join(f'<div class="muted">[{j["kind"]}] {j["status"]} {j["progress"]}/{j["total"]} {j["message"]}</div>' for j in jobs)
    running = any(j["status"] == "running" for j in jobs)
    secs_html = ""
    if secs:
        _sec_items = "".join(
            f'<div style="margin:6px 0"><span class="tag info">{(s["zone"] or "?").upper()}</span> '
            f'<b>{s["title"]}</b><div class="muted">{s["instruction"]}</div>'
            + (f'<div>词库：{s["word_bank"]}</div>' if s["word_bank"] else "")
            + "</div>"
            for s in secs
        )
        secs_html = f'<div class="card"><b>板块说明（解析所得，批改按此判分）</b>{_sec_items}</div>'
    if its:
        _trs = ""
        for it in its:
            _cls = {"easy": "ok", "medium": "info", "hard": "bad"}.get(it["band"], "info")
            _trs += (
                f'<tr><td><b>{it["text"]}</b><div class="muted">{it["meaning_zh"] or ""}</div></td>'
                f'<td>{it["kind"]}</td><td><span class="tag {_cls}">{it["band"]}</span></td>'
                f'<td>{it["level"]}</td><td>{float(it["difficulty"]):.1f}</td></tr>'
            )
        items_html = (f'<div class="card"><b>本作业的学习项 {len(its)} 个</b>'
                      f'<table><tr><th>学习项</th><th>类型</th><th>难度档</th><th>等级</th><th>难度</th></tr>{_trs}</table>'
                      f'<div class="row" style="margin-top:8px"><div class="muted" style="flex:1">'
                      f'去「<a href="today">今日复习</a>」按规则排期练习；上传当天 Class Summary 后可重新提炼。</div>'
                      f'<form method="post" action="hw/{hw_id}/annotations">'
                      f'<button type="submit">识别手写批注</button></form>'
                      f'<form method="post" action="hw/{hw_id}/items">'
                      f'<button type="submit">重新提炼（含课程纪要/课本）</button></form></div></div>')
    else:
        last_items = next((j for j in jobs if j["kind"] == "items"), None)
        if last_items and last_items["status"] == "running":
            hint = "正在提炼学习项，页面会自动刷新…"
        elif last_items and last_items["status"] == "failed":
            hint = f"上次提炼失败：{last_items['message'] or '未知原因'}"
        elif last_items and last_items["status"] == "done":
            hint = ("已尝试从错题、试卷词库、作业正文、当天课程纪要/课本提炼，暂时没有找到可学项。"
                    if ("新增 0 个" in (last_items["message"] or "")
                        and "合并已有 0 个" in (last_items["message"] or ""))
                    else (last_items["message"] or ""))
        else:
            hint = "还没有提炼过；可以点右侧按钮立即提炼。"
        items_html = ('<div class="card"><div class="row"><b>本作业还没有学习项</b>'
                      f'<form method="post" action="hw/{hw_id}/annotations" style="margin-left:auto">'
                      '<button type="submit">识别手写批注</button></form>'
                      f'<form method="post" action="hw/{hw_id}/items">'
                      '<button class="primary" type="submit">抽取学习项</button></form></div>'
                      f'<div class="muted" style="margin-top:6px">{hint}</div></div>')
    body = f"""
<div class="card"><div class="row"><b style="font-size:16px">{hw["title"]}</b>
<span class="tag {'ok' if hw['status'] in ('extracted','graded') else 'warn'}">{hw["status"]}</span>
<span class="muted">{hw["file_path"]}</span>
<form method="post" action="hw/{hw_id}/grade" class="row" style="margin-left:auto">
<label class="muted" style="display:flex;gap:4px;align-items:center"><input type="checkbox" name="force" value="1">重新批改全部</label>
<button class="primary" type="submit">独立做题并批改</button></form>
</div>
{f'<div class="muted" style="margin-top:8px">任务：{job_html}</div>' if job_html else ''}
{f'<div style="margin-top:8px;color:#a12a2a">{hw["error"]}</div>' if hw["error"] else ''}</div>
<div class="card"><div class="row">{imgs or '<div class="muted">无页面图</div>'}</div></div>
{secs_html}
{items_html}
<div class="card"><table><tr><th>题号</th><th>印刷题目</th><th>你的答案（可改）</th><th>批改</th></tr>{rows or '<tr><td colspan=4 class="muted">没有解析出题目</td></tr>'}</table></div>"""
    return page(hw["title"], body, refresh=5 if running else 0)


@app.get("/img/{hw_id}/{page_no}")
def img(hw_id: int, page_no: int):
    f = OUT / str(hw_id) / f"p{page_no}.png"
    if not f.exists():
        raise HTTPException(404)
    from fastapi.responses import FileResponse
    return FileResponse(f, media_type="image/png")


@app.post("/q/{qid}/confirm")
def confirm(qid: int, student_answer: str = Form("")) -> RedirectResponse:
    with db() as c:
        row = c.execute("SELECT homework_id FROM questions WHERE id=?", (qid,)).fetchone()
        if not row:
            raise HTTPException(404)
        c.execute("UPDATE questions SET student_answer=?, needs_confirm=0, confirmed_at=?, answer_source='handwritten' WHERE id=?",
                  (student_answer.strip() or None, now_iso(), qid))
    return RedirectResponse(u(f"/hw/{row['homework_id']}"), status_code=303)


@app.post("/hw/{hw_id}/grade")
def do_grade(hw_id: int, force: str = Form("0")) -> RedirectResponse:
    try:
        grade(hw_id, force=force in ("1", "true", "on"))
    except HTTPException:
        pass  # 没有可批改的题目时不报错，回到页面看提示
    return RedirectResponse(u(f"/hw/{hw_id}"), status_code=303)


init_db()
# 容器重启会杀掉后台线程；把上次残留的 running/processing 标成中断，避免新任务被卡住。
try:
    with db() as c:
        c.execute("UPDATE jobs SET status='failed', message='服务重启，任务已中断，请重试', updated_at=?"
                  " WHERE status='running'", (now_iso(),))
        c.execute("UPDATE homework SET status='failed', error='服务重启，解析已中断，请重新解析', updated_at=?"
                  " WHERE status='processing'", (now_iso(),))
except Exception as _e:  # noqa: BLE001
    _log(f"startup cleanup failed: {_e}")
try:
    brain.ensure_folders()
except Exception as _e:  # noqa: BLE001
    _log(f"brain folders init failed: {_e}")


def _auto_collect_loop() -> None:
    """每天本地 00:30 / 06:30 / 12:30 / 18:30 扫一次邮箱；只登记到待解析队列，不在这里解析。

    18:30 那次保证 19:00 解析前当天新到的邮件已经入队。
    """
    time.sleep(120)
    while True:
        try:
            collect.collect(days=90)
        except Exception as e:  # noqa: BLE001
            _log(f"auto collect failed: {e}")
        now = datetime.now(LOCAL_TZ)
        slots = [now.replace(hour=h, minute=30, second=0, microsecond=0) for h in (0, 6, 12, 18)]
        nxt = next((s for s in slots if s > now), None)
        if nxt is None:
            nxt = now.replace(hour=0, minute=30, second=0, microsecond=0) + timedelta(days=1)
        time.sleep(max(60, (nxt - now).total_seconds()))


def _daily_parse_loop() -> None:
    """每天 19:00 后解析待处理队列；容器重启也会补跑当天未完成的一次。"""
    while True:
        try:
            now = datetime.now(LOCAL_TZ)
            today = now.strftime("%Y-%m-%d")
            last = collect._state_get("last_parse_date_1900", "")
            if now.hour >= 19 and last != today:
                with db() as c:
                    n = c.execute("SELECT COUNT(*) FROM homework WHERE status='new'"
                                  " OR (status='failed' AND error LIKE '服务重启%')").fetchone()[0]
                if n:
                    _log(f"每日解析开始：{n} 份待处理")
                    collect.process_pending()
                collect._state_set("last_parse_date_1900", today)
        except Exception as e:  # noqa: BLE001
            _log(f"daily parse failed: {e}")
        time.sleep(300)


if os.environ.get("EC_COLLECT_AUTO", "1") != "0":
    threading.Thread(target=_auto_collect_loop, daemon=True).start()
threading.Thread(target=_daily_parse_loop, daemon=True).start()

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "3030")))
