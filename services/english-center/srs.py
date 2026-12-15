#!/usr/bin/env python3
"""复习调度引擎：纯规则，不依赖 LLM，也不依赖数据库。

职责边界（这是整个系统最关键的一条）：
  * LLM 只提供学习项的 **难度初值**（1.0-5.0）和释义；
  * 等级升降、下次复习时间、每日配额、难度分档，全部由本文件里的固定规则计算；
  * 同一个输入永远得到同一个结果（除了 now 参数）。

所有系数都可以通过 config["review"] 覆盖，默认值见 DEFAULTS。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

DEFAULTS: dict = {
    # 等级 → 基础间隔（天）。等级 5 = 毕业，之后一直低频复习，不退出。
    "intervals_days": {1: 1.0, 2: 3.0, 3: 7.0, 4: 21.0, 5: 60.0},
    "level_max": 5,
    # 答错后的下限间隔（天）；答错同时也降一级
    "wrong_interval_days": 0.5,
    # 难度分档对间隔的乘数：越难间隔越短
    "band_multiplier": {"easy": 1.25, "medium": 1.0, "hard": 0.6},
    # 难度 → 分档阈值（连续量，避免在边界抖动）
    "band_thresholds": {"easy_max": 2.0, "hard_min": 4.0},
    # 滞回：连续 N 次同向信号才换档
    "band_change_signals": 2,
    "difficulty_step_up": 0.5,     # 每次答错难度 +0.5
    "difficulty_step_down": 0.25,  # 连续答对时难度 -0.25
    "difficulty_min": 1.0,
    "difficulty_max": 5.0,
    # 错得越多间隔越短：interval *= penalty ** error_count，且有下限
    "error_penalty_per_error": 0.85,
    "error_penalty_floor": 0.5,
    # 每连续答对 N 次，抵消一次历史错误（让错题有机会恢复正常）
    "error_decay_every_correct": 3,
    # 每日配额
    "review_per_day": 30,
    "new_per_day": 15,
    # 新词取用顺序：easy_first | hard_first | source_order
    "new_order": "easy_first",
}


def _merge(base: dict, override: dict | None) -> dict:
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        else:
            out[k] = v
    return out


def cfg_with(override: dict | None) -> dict:
    return _merge(DEFAULTS, override)


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def parse_dt(value) -> datetime | None:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:  # noqa: BLE001
        return None


def _base_interval(level: int, cfg: dict) -> float:
    table = cfg["intervals_days"]
    for key in (str(level), level):
        if key in table:
            return float(table[key])
    return 1.0


def band_of(difficulty: float, cfg: dict | None = None) -> str:
    cfg = cfg if cfg is not None else cfg_with(None)
    th = cfg["band_thresholds"]
    if difficulty <= float(th["easy_max"]):
        return "easy"
    if difficulty >= float(th["hard_min"]):
        return "hard"
    return "medium"


def error_penalty(error_count: int, cfg: dict) -> float:
    return max(float(cfg["error_penalty_floor"]),
               float(cfg["error_penalty_per_error"]) ** max(0, int(error_count)))


def interval_days(state: dict, cfg: dict | None = None) -> float:
    """按当前状态算下一次间隔（天）。这是唯一的「排期」入口。"""
    cfg = cfg if cfg is not None else cfg_with(None)
    level = int(state.get("level") or 1)
    level = max(1, min(level, int(cfg["level_max"])))
    base = _base_interval(level, cfg)
    mult = float(cfg["band_multiplier"].get(state.get("band") or "medium", 1.0))
    days = base * mult * error_penalty(int(state.get("error_count") or 0), cfg)
    return max(0.5, round(days, 3))


def _update_band(state: dict, cfg: dict) -> None:
    """难度分档 + 双次滞回：连续 N 次指向同一档才真正换档。"""
    target = band_of(float(state.get("difficulty") or 3.0), cfg)
    current = state.get("band") or target
    if target == current:
        state["band"] = current
        state["band_pending"] = 0
        state["band_target"] = None
        return
    if state.get("band_target") == target:
        state["band_pending"] = int(state.get("band_pending") or 0) + 1
    else:
        state["band_target"] = target
        state["band_pending"] = 1
    if state["band_pending"] >= int(cfg["band_change_signals"]):
        state["band"] = target
        state["band_pending"] = 0
        state["band_target"] = None


def apply_result(state: dict, result: str, now: datetime | None = None,
                 cfg: dict | None = None) -> dict:
    """记录一次复习结果，返回更新后的状态（不改原 dict）。

    state 需要含：level, difficulty, band, error_count, streak, correct_count, wrong_count
    result: correct | wrong | skip
    """
    cfg = cfg if cfg is not None else cfg_with(None)
    now = now or now_utc()
    s = dict(state)
    s["level"] = int(s.get("level") or 0)
    s["difficulty"] = float(s.get("difficulty") or 3.0)
    s["error_count"] = int(s.get("error_count") or 0)
    s["streak"] = int(s.get("streak") or 0)
    s["correct_count"] = int(s.get("correct_count") or 0)
    s["wrong_count"] = int(s.get("wrong_count") or 0)
    s["band"] = s.get("band") or band_of(s["difficulty"], cfg)

    if result == "correct":
        s["correct_count"] += 1
        s["streak"] += 1
        s["level"] = min(s["level"] + 1, int(cfg["level_max"]))
        if s["streak"] >= 2:
            s["difficulty"] = max(float(cfg["difficulty_min"]),
                                  s["difficulty"] - float(cfg["difficulty_step_down"]))
        every = int(cfg.get("error_decay_every_correct") or 0)
        if every and s["correct_count"] % every == 0 and s["error_count"] > 0:
            s["error_count"] -= 1
    elif result == "wrong":
        s["wrong_count"] += 1
        s["error_count"] += 1
        s["streak"] = 0
        s["level"] = max(1, s["level"] - 1)
        s["difficulty"] = min(float(cfg["difficulty_max"]),
                              s["difficulty"] + float(cfg["difficulty_step_up"]))
    elif result == "skip":
        s["streak"] = 0
    else:
        raise ValueError(f"unknown result: {result!r}")

    _update_band(s, cfg)
    days = interval_days(s, cfg)
    if result == "wrong":
        days = min(days, float(cfg["wrong_interval_days"]))
    s["interval_days"] = round(days, 3)
    s["next_due"] = (now + timedelta(days=days)).isoformat()
    s["last_reviewed_at"] = now.isoformat()
    return s


def due_plan(items: list[dict], now: datetime | None = None,
             cfg: dict | None = None) -> dict:
    """从全部学习项里挑出今天要练的：先到期复习（按逾期/错次/难度排序），再新词。"""
    cfg = cfg if cfg is not None else cfg_with(None)
    now = now or now_utc()
    due, new, later = [], [], []
    for it in items:
        level = int(it.get("level") or 0)
        if level <= 0:
            new.append(it)
            continue
        nd = parse_dt(it.get("next_due"))
        if nd is None or nd <= now:
            due.append((it, nd or now))
        else:
            later.append(it)

    due.sort(key=lambda pair: (
        pair[1],
        -int(pair[0].get("wrong_count") or 0),
        -float(pair[0].get("difficulty") or 0),
    ))
    order = (cfg.get("new_order") or "easy_first")
    if order == "hard_first":
        new.sort(key=lambda i: (-float(i.get("difficulty") or 0), i.get("id") or 0))
    elif order == "source_order":
        new.sort(key=lambda i: (i.get("created_at") or "", i.get("id") or 0))
    else:
        new.sort(key=lambda i: (float(i.get("difficulty") or 0), i.get("id") or 0))

    return {
        "due": [it for it, _ in due[: int(cfg["review_per_day"])]],
        "new": new[: int(cfg["new_per_day"])],
        "due_total": len(due),
        "new_total": len(new),
        "later_total": len(later),
    }


def _self_test() -> None:
    cfg = cfg_with(None)
    print("=== 难度分档 ===")
    for d in (1.0, 2.0, 2.5, 3.0, 3.9, 4.0, 5.0):
        print(f"  difficulty={d:<4} -> {band_of(d, cfg)}")

    print("\n=== 连续答对（medium，3.0 起，无历史错误）===")
    s = {"level": 0, "difficulty": 3.0, "band": "medium", "error_count": 0,
         "streak": 0, "correct_count": 0, "wrong_count": 0}
    base = now_utc()
    for i in range(1, 8):
        s = apply_result(s, "correct", base, cfg)
        print(f"  第{i}次正确 -> level={s['level']} band={s['band']} diff={s['difficulty']:.2f} "
              f"interval={s['interval_days']}天")

    print("\n=== 一个错过的词（错 2 次后连续答对）===")
    s = {"level": 2, "difficulty": 3.0, "band": "medium", "error_count": 0,
         "streak": 0, "correct_count": 0, "wrong_count": 0}
    s = apply_result(s, "wrong", base, cfg)
    print(f"  错1次 -> level={s['level']} band={s['band']} diff={s['difficulty']:.2f} "
          f"err={s['error_count']} interval={s['interval_days']}天")
    s = apply_result(s, "wrong", base, cfg)
    print(f"  错2次 -> level={s['level']} band={s['band']} diff={s['difficulty']:.2f} "
          f"err={s['error_count']} interval={s['interval_days']}天")
    for i in (1, 2, 3):
        s = apply_result(s, "correct", base, cfg)
        print(f"  对{i}次 -> level={s['level']} band={s['band']} diff={s['difficulty']:.2f} "
              f"err={s['error_count']} interval={s['interval_days']}天")

    print("\n=== 每日计划（due 上限 30、新词上限 15）===")
    fake = []
    for i in range(40):
        fake.append({"id": i, "level": 0, "difficulty": 1.0 + (i % 5) * 0.5, "next_due": None})
    for i in range(40, 80):
        fake.append({"id": i, "level": 2, "difficulty": 3.0, "next_due": (base - timedelta(days=1)).isoformat(),
                     "wrong_count": i % 3})
    plan = due_plan(fake, base, cfg)
    print(f"  到期 {plan['due_total']} → 取 {len(plan['due'])}；新词 {plan['new_total']} → 取 {len(plan['new'])}")


if __name__ == "__main__":
    _self_test()
