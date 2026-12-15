#!/usr/bin/env python3
"""掌握度与出现频次：纯规则，不依赖 LLM。

判定口径（用户定的「按正确率」）：
  * 只看最近 window 次记录（默认 10 次）；
  * 最近 3 次里正确率 >= maybe_rate（0.60）→ 可能记住了；
  * 至少 4 次、正确率 >= known_rate（0.85）、且这些记录横跨 >= known_span_days 天
    → 完全记住了（跨天是为了防止一天猛刷就把词判成掌握）；
  * 其余一律算没记住。答错会直接把正确率拉下来，不需要额外的降级逻辑。

出现频次同样只用记录算：每条 review 就是一次「出现」，按日期聚合即可。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

DEFAULTS: dict = {
    "window": 10,
    "maybe_rate": 0.60,
    "known_rate": 0.85,
    "maybe_min_attempts": 3,
    "known_min_attempts": 4,
    "known_span_days": 14,
}

LABELS = {"learning": "没记住", "maybe": "可能记住了", "known": "完全记住了"}


def cfg_with(override: dict | None) -> dict:
    out = dict(DEFAULTS)
    for k, v in (override or {}).items():
        if k in out:
            out[k] = v
    return out


def _dt(value) -> datetime | None:
    if not value:
        return None
    try:
        d = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except Exception:  # noqa: BLE001
        return None


def state_of(reviews: list[dict], cfg: dict | None = None) -> dict:
    """reviews 按时间倒序传入（最新在前）。返回 state + 统计。"""
    cfg = cfg_with(cfg)
    rows = [r for r in (reviews or []) if (r.get("result") or "") in ("correct", "wrong")]
    window = rows[: int(cfg["window"])]
    total = len(window)
    correct = sum(1 for r in window if r["result"] == "correct")
    rate = (correct / total) if total else 0.0
    dates = [d for d in (_dt(r.get("created_at")) for r in window) if d]
    span = (max(dates) - min(dates)).days if len(dates) >= 2 else 0

    if total >= int(cfg["known_min_attempts"]) and rate >= float(cfg["known_rate"]) \
            and span >= int(cfg["known_span_days"]):
        state = "known"
    elif total >= int(cfg["maybe_min_attempts"]) and rate >= float(cfg["maybe_rate"]):
        state = "maybe"
    else:
        state = "learning"

    return {
        "state": state,
        "label": LABELS[state],
        "attempts": total,
        "correct": correct,
        "rate": round(rate, 2),
        "span_days": span,
        "last_result": window[0]["result"] if window else "",
        "last_at": window[0].get("created_at") if window else "",
    }


def daily_counts(reviews: list[dict]) -> list[dict]:
    """按日期聚合出现次数：今天 3 次（对 2 / 错 1）这样的口径。"""
    bucket: dict[str, dict] = {}
    for r in reviews or []:
        d = _dt(r.get("created_at"))
        if not d:
            continue
        key = d.astimezone(timezone.utc).strftime("%Y-%m-%d")
        b = bucket.setdefault(key, {"date": key, "total": 0, "correct": 0, "wrong": 0})
        b["total"] += 1
        if r.get("result") == "correct":
            b["correct"] += 1
        elif r.get("result") == "wrong":
            b["wrong"] += 1
    return [bucket[k] for k in sorted(bucket, reverse=True)]


def recent_counts(reviews: list[dict], days: int = 14) -> tuple[int, str]:
    """近 N 天出现次数 + 最后一次出现日期。"""
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    n = 0
    last = ""
    for r in reviews or []:
        d = _dt(r.get("created_at"))
        if not d:
            continue
        if d >= cutoff:
            n += 1
        if not last:
            last = d.strftime("%Y-%m-%d")
    return n, last


def pick_candidates(items: list[dict], reviews_by_item: dict[int, list[dict]],
                    now: datetime | None = None, limit: int = 12) -> list[dict]:
    """给大纲挑词：到期 > 没记住 > 可能记住 > 完全记住但很久没出现。"""
    now = now or datetime.now(timezone.utc)
    out = []
    for it in items:
        rows = reviews_by_item.get(int(it["id"]), [])
        st = state_of(rows)
        freq, last = recent_counts(rows)
        due = _dt(it.get("next_due"))
        overdue = (now - due).total_seconds() / 86400 if due else 999
        silent_days = 999
        if last:
            ld = _dt(last + "T00:00:00+00:00")
            if ld:
                silent_days = (now - ld).days
        # 完全记住的词只在「很久没出现」时回炉
        if st["state"] == "known" and silent_days < 30:
            continue
        score = 0.0
        if due and due <= now:
            score += 100 + min(overdue, 60)
        score += {"learning": 60, "maybe": 30, "known": 10}[st["state"]]
        score += min(freq, 10) * 2          # 最近出现越多，越值得再巩固
        score += min(silent_days, 60) * 0.5  # 越久没出现越该复习
        out.append({
            "id": int(it["id"]),
            "text": it["text"],
            "meaning": it.get("meaning_zh") or "",
            "state": st["state"],
            "label": st["label"],
            "rate": st["rate"],
            "attempts": st["attempts"],
            "freq_14d": freq,
            "last_seen": last,
            "silent_days": silent_days if silent_days < 999 else None,
            "due": it.get("next_due") or "",
            "_score": score,
        })
    out.sort(key=lambda x: -x["_score"])
    for x in out:
        x.pop("_score", None)
    return out[:limit]
