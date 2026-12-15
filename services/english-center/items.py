#!/usr/bin/env python3
"""从批改结果里提炼学习项。

边界：这里只向模型要「学什么」（词/搭配/句型/语法点 + 释义 + 难度初值），
不问「什么时候复习」——排期一律交给 srs.py 的固定规则。
"""

from __future__ import annotations

import json
import re

EXTRACT_PROMPT = """You are an English teacher building a personal review list from a student's homework.

HOMEWORK: {title}
ZONE NOTES (instructions and word banks that were printed on the paper):
{banks}

Below are the questions the student got WRONG or where the answer could not be confirmed.
{items}

Extract the MINIMAL learning items the student must review.
Return STRICT JSON only, no markdown fence:
{{"items":[{{"kind":"word"|"collocation"|"pattern"|"grammar","text":str,"meaning_zh":str,"example_en":str,"difficulty":1-5,"reason_zh":str,"qid":int}}]}}
Rules:
- text: the item itself. "word" = one lexical item; "collocation" = a FIXED multi-word chunk that cannot be swapped freely (e.g. "from time to time", "once in a while"); "pattern" = a sentence frame; "grammar" = a rule name in English (e.g. "frequency adverb goes after be").
- Do NOT label a plain verb phrase or "adverb + verb" as a collocation (e.g. "frequently studied" is NOT a collocation — use kind "word" and text "frequently" instead).
- Extract only what is worth reviewing for THIS student. Do not restate whole sentences; do not invent items unrelated to the errors.
- difficulty: how hard this item is for a Chinese senior-high learner: 1 = very easy, 5 = very hard.
- meaning_zh: short Chinese meaning or explanation.
- example_en: one short, correct example sentence (do not reuse the homework sentence).
- reason_zh: why this student should review it, tied to their actual error.
- qid: the id of the question it came from.
- Merge duplicates: if several questions hit the same item, return it once.
- Output JSON only."""

WORD_BANK_PROMPT = """You are an English teacher. This is a word bank / target vocabulary list printed on a homework:
{bank}

Return STRICT JSON only, no markdown fence:
{{"items":[{{"kind":"word"|"collocation","text":str,"meaning_zh":str,"example_en":str,"difficulty":1-5}}]}}
Rules:
- Keep each entry exactly as printed (lowercase is fine), one item per entry, no duplicates.
- difficulty: 1 = very easy .. 5 = very hard for a Chinese senior-high learner.
- example_en: one short, correct example sentence that uses the entry.
- meaning_zh: short Chinese meaning.
- Output JSON only."""


def lemma_of(text: str) -> str:
    t = str(text or "").strip().lower()
    t = t.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    t = re.sub(r"\s+", " ", t)
    t = t.strip(" .。;；,!?！？:：\"'()（）[]【】")
    m = re.match(r"^(?:a|an|the)\s+(.+)$", t)
    if m:
        t = m.group(1).strip()
    return t

# 规则去重用的不规则变化表（只收常见词，够覆盖高中作业即可）
_IRREGULAR = {
    "went": "go", "gone": "go", "goes": "go",
    "did": "do", "done": "do", "does": "do",
    "had": "have", "has": "have",
    "was": "be", "were": "be", "been": "be", "is": "be", "are": "be", "am": "be",
    "made": "make", "took": "take", "taken": "take",
    "got": "get", "gotten": "get", "came": "come",
    "saw": "see", "seen": "see", "ate": "eat", "eaten": "eat",
    "gave": "give", "given": "give", "wrote": "write", "written": "write",
    "ran": "run", "bought": "buy", "brought": "bring",
    "thought": "think", "taught": "teach", "caught": "catch",
    "found": "find", "felt": "feel", "left": "leave", "kept": "keep",
    "slept": "sleep", "spoke": "speak", "spoken": "speak",
    "broke": "break", "broken": "break", "chose": "choose", "chosen": "choose",
    "drove": "drive", "driven": "drive", "fell": "fall", "fallen": "fall",
    "forgot": "forget", "forgotten": "forget", "knew": "know", "known": "know",
    "lost": "lose", "met": "meet", "paid": "pay", "said": "say",
    "sold": "sell", "sent": "send", "sat": "sit", "stood": "stand",
    "told": "tell", "understood": "understand", "wore": "wear", "worn": "wear",
    "won": "win", "began": "begin", "begun": "begin", "drank": "drink",
    "drunk": "drink", "swam": "swim", "swum": "swim", "sang": "sing",
    "sung": "sing", "rode": "ride", "ridden": "ride", "flew": "fly",
    "flown": "fly", "grew": "grow", "grown": "grow", "threw": "throw",
    "thrown": "throw", "built": "build", "spent": "spend", "lent": "lend",
    "heard": "hear", "held": "hold", "led": "lead", "meant": "mean",
    "showed": "show", "shown": "show", "better": "good", "best": "good",
    "worse": "bad", "worst": "bad", "children": "child", "people": "person",
    "men": "man", "women": "woman", "feet": "foot", "teeth": "tooth",
}


def _base_forms(text: str) -> set[str]:
    """一个词可能的基础形集合；只做保守的屈折变化，避免误合并。"""
    n = lemma_of(text)
    out = {n}
    if not n or " " in n:
        return out
    if n in _IRREGULAR:
        out.add(_IRREGULAR[n])
    w = n
    # 复数 / 三单
    if len(w) > 3 and w.endswith("ies"):
        out.add(w[:-3] + "y")
    elif len(w) > 3 and w.endswith("es"):
        out.add(w[:-2])
        out.add(w[:-1])
    elif len(w) > 2 and w.endswith("s") and not w.endswith(("ss", "us", "is")):
        out.add(w[:-1])
    # 过去式 / 过去分词
    if len(w) > 4 and w.endswith("ied"):
        out.add(w[:-3] + "y")
    elif len(w) > 3 and w.endswith("ed"):
        stem = w[:-2]
        out.add(stem)
        out.add(stem + "e")
        if len(stem) > 2 and stem[-1] == stem[-2]:
            out.add(stem[:-1])
    # 现在分词
    if len(w) > 4 and w.endswith("ing"):
        stem = w[:-3]
        out.add(stem)
        out.add(stem + "e")
        if len(stem) > 2 and stem[-1] == stem[-2]:
            out.add(stem[:-1])
    # 形容词/副词
    if len(w) > 4 and w.endswith("ly"):
        out.add(w[:-2])
    if len(w) > 4 and w.endswith("er"):
        out.add(w[:-2])
        out.add(w[:-1])
    if len(w) > 5 and w.endswith("est"):
        out.add(w[:-3])
        out.add(w[:-2])
    return {x for x in out if len(x) >= 2}


def item_key(rec: dict) -> str:
    """用于批内去重的键：单词用基础形，短语/句型用规范化文本。"""
    kind = str(rec.get("kind") or "word")
    if kind == "word":
        forms = sorted(_base_forms(rec.get("text") or ""))
        return "word:" + (forms[0] if forms else lemma_of(rec.get("text")))
    return kind + ":" + lemma_of(rec.get("text"))


_STOP = {"a", "an", "the", "to", "of", "for", "in", "on", "at", "by", "with", "and", "or",
         "be", "is", "are", "was", "were", "form", "usage", "use", "using"}


def _phrase_tokens(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z']+", lemma_of(text)) if w not in _STOP}


def same_item(a: dict, b: dict) -> bool:
    """规则判定两个学习项是否是同一个（跨 kind 的单词/搭配也判）。"""
    ak = str(a.get("kind") or "word")
    bk = str(b.get("kind") or "word")
    a_text = str(a.get("text") or "")
    b_text = str(b.get("text") or "")
    an, bn = lemma_of(a_text), lemma_of(b_text)
    if not an or not bn:
        return False
    if an == bn:
        # 同名一律视为重复（语法点也按规范化文本判）
        return True
    if ak == "grammar" or bk == "grammar":
        ta, tb = _phrase_tokens(a_text), _phrase_tokens(b_text)
        return (ak == bk == "grammar" and bool(ta) and bool(tb)
                and (ta <= tb or tb <= ta or len(ta & tb) / len(ta | tb) >= 0.8))
    if ak == "word" and bk == "word":
        return bool(_base_forms(a_text) & _base_forms(b_text))
    # 一个单词、一个短语：短语里恰好只有这个词才算重复
    if ak == "word" or bk == "word":
        return an == bn
    # 搭配/句型：只和同类型比；词元完全相同、长度只差一个词、或高度重叠才算重复。
    if ak != bk:
        return False
    ta, tb = _phrase_tokens(a_text), _phrase_tokens(b_text)
    if not ta or not tb:
        return False
    if ta == tb:
        return True
    small, large = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    if small <= large and len(small) >= 2 and len(large) - len(small) <= 1:
        return True
    return len(ta & tb) / len(ta | tb) >= 0.8


def _clamp(v: float, lo: float = 1.0, hi: float = 5.0) -> float:
    return max(lo, min(hi, float(v)))


def _clean(rec: dict, from_wrong: bool) -> dict | None:
    text = str(rec.get("text") or "").strip()
    if not text:
        return None
    kind = str(rec.get("kind") or "word").strip().lower()
    if kind not in ("word", "collocation", "pattern", "grammar"):
        kind = "word"
    try:
        diff = _clamp(rec.get("difficulty") or 3)
    except Exception:  # noqa: BLE001
        diff = 3.0
    return {
        "kind": kind,
        "text": text,
        "lemma": lemma_of(text),
        "meaning_zh": str(rec.get("meaning_zh") or "").strip(),
        "example_en": str(rec.get("example_en") or "").strip(),
        "reason_zh": str(rec.get("reason_zh") or "").strip(),
        "difficulty": diff,
        "from_wrong": from_wrong,
        "qid": rec.get("qid"),
    }


def extract_from_questions(chat_fn, title: str, questions: list[dict], banks_text: str) -> list[dict]:
    """questions: [{id, printed_text, blanks, student_answer, ai_answer, verdict, error_type, zone}]"""
    if not questions:
        return []
    listing = "\n".join(
        f'- qid={q["id"]} | zone: {(q.get("zone") or "?").upper()} | question: {q.get("printed_text")}'
        f' | blanks: {q.get("blanks") or "-"} | student: {q.get("student_answer") or "(空)"}'
        f' | correct: {q.get("ai_answer") or "?"} | verdict: {q.get("verdict")}'
        f' | error_type: {q.get("error_type") or "-"}'
        for q in questions
    )
    raw = chat_fn([{"role": "user", "content": EXTRACT_PROMPT.format(
        title=title, banks=banks_text or "(no zone notes)", items=listing)}])
    data = _loads(raw)
    out = []
    for rec in (data.get("items") or []):
        cleaned = _clean(rec, from_wrong=True)
        if cleaned:
            out.append(cleaned)
    return out


def extract_from_word_bank(chat_fn, bank: str) -> list[dict]:
    bank = (bank or "").strip()
    if not bank:
        return []
    raw = chat_fn([{"role": "user", "content": WORD_BANK_PROMPT.format(bank=bank)}])
    data = _loads(raw)
    out = []
    for rec in (data.get("items") or []):
        cleaned = _clean(rec, from_wrong=False)
        if cleaned:
            out.append(cleaned)
    return out


HOMEWORK_CONTENT_PROMPT = """You are an English teacher building a review list from the printed content of a homework paper.
The student has NOT necessarily answered it, so this is about what the paper is teaching — not about mistakes.

HOMEWORK: {title}

PAPER CONTENT (questions, instructions, and word banks):
{content}

Extract the most useful target learning items the student should master from THIS paper:
- target vocabulary (kind "word")
- fixed chunks (kind "collocation")
- sentence frames (kind "pattern")
- grammar rules actually practised here (kind "grammar", name the rule in English)

Return STRICT JSON only, no markdown fence:
{{"items":[{{"kind":"word"|"collocation"|"pattern"|"grammar","text":str,"meaning_zh":str,"example_en":str,"difficulty":1-5,"reason_zh":str}}]}}

Rules:
- Only include items actually supported by the paper content. Never invent.
- Prefer high-frequency, reusable expressions over one-off proper nouns or names.
- At most 12 items. Merge duplicates.
- text: for "word" one lexical item; for "grammar" a short rule name in English.
- meaning_zh: short Chinese meaning/explanation. example_en: one short correct example.
- difficulty: 1 = very easy .. 5 = very hard for a Chinese senior-high learner.
- Output JSON only."""


def extract_from_homework_content(chat_fn, title: str, content: str) -> list[dict]:
    content = (content or "").strip()
    if len(content) < 40:
        return []
    raw = chat_fn([{"role": "user", "content": HOMEWORK_CONTENT_PROMPT.format(
        title=title, content=content[:6500])}])
    data = _loads(raw)
    out: list[dict] = []
    seen: set[str] = set()
    for rec in (data.get("items") or []):
        cleaned = _clean(rec, from_wrong=False)
        if not cleaned:
            continue
        key = item_key(cleaned)
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
    return out


MATERIAL_PROMPT = """You are an English teacher building a review list for a Chinese senior-high student (B1).
The material below comes from class notes / textbook units — NOT from homework.

{material}

Extract the most useful learning items the student should master from THIS material:
- target vocabulary (kind "word")
- fixed chunks (kind "collocation")
- sentence frames (kind "pattern")
- grammar rules actually taught here (kind "grammar", name the rule in English)

Return STRICT JSON only, no markdown fence:
{{"items":[{{"kind":"word"|"collocation"|"pattern"|"grammar","text":str,"meaning_zh":str,"example_en":str,"difficulty":1-5,"reason_zh":str}}]}}

Rules:
- Only include items that are actually supported by the material text. Never invent.
- Prefer high-frequency, reusable expressions over one-off proper nouns.
- At most 10 items per material block. Merge duplicates.
- text: for "word" one lexical item; for "grammar" a short rule name in English.
- meaning_zh: short Chinese meaning/explanation. example_en: one short correct example.
- difficulty: 1 = very easy .. 5 = very hard for a Chinese senior-high learner.
- Output JSON only."""


def extract_from_materials(chat_fn, blocks: list[dict]) -> list[dict]:
    """blocks: [{title, text}] 课件/课本正文；返回去重后的学习项。"""
    if not blocks:
        return []
    material = "\n\n".join(
        f"=== {b.get('title') or 'material'} ===\n{str(b.get('text') or '')[:3500]}"
        for b in blocks
    )[:12000]
    raw = chat_fn([{"role": "user", "content": MATERIAL_PROMPT.format(material=material)}])
    data = _loads(raw)
    out: list[dict] = []
    seen: set[tuple] = set()
    for rec in (data.get("items") or []):
        cleaned = _clean(rec, from_wrong=False)
        if not cleaned:
            continue
        key = (cleaned["lemma"], cleaned["kind"])
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
    return out



def _loads(raw: str) -> dict:
    t = (raw or "").strip()
    t = re.sub(r"^```[a-zA-Z]*\s*", "", t)
    t = re.sub(r"\s*```$", "", t)
    for candidate in (t, t[t.find("{"): t.rfind("}") + 1] if "{" in t else ""):
        if not candidate:
            continue
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except Exception:  # noqa: BLE001
            continue
    return {"items": []}
