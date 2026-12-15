#!/usr/bin/env python3
"""把学习中心的产物写进 GBrain（English Learning Center 目录）。

GBrain 索引的是 $HOME/brain 下的 .md 文件；这里只往
`English Learning Center/` 里写，不碰其他任何既有内容。
"""

from __future__ import annotations

import os
import re
from datetime import datetime
from pathlib import Path

BRAIN_DIR = Path(os.environ.get("EC_BRAIN_DIR", "/brain-english"))

# 用户要求的固定结构：作业 / 对话 / 总结 / 单词本 / 资料
FOLDERS = {
    "homework": "Homework",
    "sessions": "Sessions",
    "summaries": "Summaries",
    "vocabulary": "Vocabulary",
    "materials": "Materials",
}


def _slug(text: str, limit: int = 40) -> str:
    s = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", (text or "").strip()).strip("-")
    return (s[:limit] or "note")


def ensure_folders() -> None:
    """一次性建好 English Learning Center 下的固定子目录。"""
    for name in FOLDERS.values():
        (BRAIN_DIR / name).mkdir(parents=True, exist_ok=True)


def write_page(folder: str, title: str, body: str, when: datetime | None = None,
               replace: bool = False) -> str:
    """写一页 markdown。folder 可以是 FOLDERS 的 key 或直接的中文/英文名。

    replace=False 时同一天同名会追加序号，避免覆盖已有笔记。
    """
    when = when or datetime.now()
    name = FOLDERS.get(folder, folder)
    d = BRAIN_DIR / name
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{when:%Y-%m-%d}_{_slug(title)}.md"
    if path.exists() and not replace:
        i = 2
        while (d / f"{when:%Y-%m-%d}_{_slug(title)}-{i}.md").exists():
            i += 1
        path = d / f"{when:%Y-%m-%d}_{_slug(title)}-{i}.md"
    if not body.lstrip().startswith("#"):
        body = f"# {title}\n\n{body}"
    path.write_text(body if body.endswith("\n") else body + "\n", encoding="utf-8")
    return str(path)


def write_homework_results(hw: dict, questions: list[dict]) -> str:
    """批改完后把整份作业的题目/答案/判定写成一页，供 GBrain 检索。"""
    raw_title = str(hw.get("title") or f"作业 {hw.get('id')}")
    title = f"批改结果 · {raw_title}"
    lines = []
    meta = []
    if hw.get("created_at"):
        meta.append(f"收录：{str(hw['created_at'])[:10]}")
    if hw.get("file_path"):
        meta.append(f"原件：{hw['file_path']}")
    if meta:
        lines.append("- " + " ｜ ".join(meta))
    wrong = [q for q in questions if str(q.get("verdict") or "") in ("wrong", "uncertain", "no_answer")]
    right = [q for q in questions if str(q.get("verdict") or "") == "correct"]
    lines.append(f"- 题目 {len(questions)} 道：对 {len(right)}，错/待定 {len(wrong)}")
    if wrong:
        lines += ["", "## 错题 / 待复习"]
        for q in wrong:
            stem = (q.get("printed_text") or "").strip().replace("\n", " ")[:180]
            ans = (q.get("student_answer") or "").strip() or "（未作答）"
            ai = (q.get("ai_answer") or "").strip()
            why = (q.get("explanation_zh") or "").strip()
            bit = f"- **{q.get('item_no') or q.get('id')}** {stem}\n  - 学生：{ans}"
            if ai:
                bit += f" ｜ 正确：{ai}"
            if why:
                bit += f"\n  - 说明：{why[:160]}"
            lines.append(bit)
    if right:
        lines += ["", "## 做对"]
        for q in right[:40]:
            stem = (q.get("printed_text") or "").strip().replace("\n", " ")[:120]
            lines.append(f"- {q.get('item_no') or q.get('id')} {stem}")
    return write_page("homework", title, "\n".join(lines), replace=True)


def write_vocabulary(items: list[dict]) -> str:
    """把当前学习项按掌握度写成一页单词本（同一天覆盖更新）。"""
    groups: dict[str, list[dict]] = {"没记住": [], "可能记住了": [], "完全记住了": []}
    for it in items:
        label = str(it.get("_label") or "没记住")
        groups.setdefault(label, []).append(it)
    lines = []
    for label in ("没记住", "可能记住了", "完全记住了"):
        rows = sorted(groups.get(label, []), key=lambda x: -(float(x.get("wrong_count") or 0)))
        if not rows:
            continue
        lines.append(f"## {label}（{len(rows)}）")
        for it in rows[:120]:
            text = str(it.get("text") or "").strip()
            meaning = str(it.get("meaning_zh") or "").strip()
            kind = str(it.get("kind") or "word")
            due = str(it.get("next_due") or "")[:10]
            bit = f"- **{text}**"
            if meaning:
                bit += f" — {meaning}"
            bit += f" 〔{kind}"
            if due:
                bit += f"，下次 {due}"
            bit += "〕"
            lines.append(bit)
        lines.append("")
    return write_page("vocabulary", "单词本", "\n".join(lines).strip(), replace=True)
