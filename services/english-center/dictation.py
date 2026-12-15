#!/usr/bin/env python3
"""听写的纯逻辑：句子选择、TTS 合成、判分。

边界：
  * 句子内容来自学习项（item.example_en），不临时让模型自由发挥；
    只有缺例句时才让 LLM 补一句（并写回 item，后面复用）。
  * 判分是确定性算法（词级对齐 + 错误率阈值），LLM 不参与对错判定。
  * TTS 用本地 piper（离线），模型文件在镜像里，不依赖任何云服务。
"""

from __future__ import annotations

import hashlib
import re
import threading
import wave
from difflib import SequenceMatcher
from pathlib import Path


# --------------------------------------------------------------------------- #
# 判分
# --------------------------------------------------------------------------- #
def normalize_text(text: str) -> str:
    t = str(text or "").lower().replace("’", "'").replace("‘", "'")
    t = re.sub(r"[^a-z0-9' ]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def _similar(a: str, b: str) -> bool:
    """两个词是不是「同一个词被听岔了」：拼写相近，或短词互为前缀。"""
    if a == b:
        return True
    if len(a) >= 4 and len(b) >= 4 and (a.startswith(b) or b.startswith(a)):
        return True
    return SequenceMatcher(None, a, b).ratio() >= 0.8


def score_answer(target: str, hypothesis: str, pass_ratio: float = 0.85,
                 fuzzy: bool = True) -> dict:
    """把学生复述的句子和目标句做词级对齐。

    返回：
      score      0-1，目标词里被正确说出的比例
      correct    是否达标（score >= pass_ratio；长句给一个词的容错）
      marks      逐词标记 [{word, ok}]，给小票式反馈
      missing    漏掉/说错的词，extra 多说的词
    """
    tw = normalize_text(target).split()
    hw = normalize_text(hypothesis).split()
    if not tw:
        return {"score": 0.0, "correct": False, "marks": [], "missing": [], "extra": []}

    # 编辑距离对齐。fuzzy=True 时近似词不算错（给语音识别用）；
    # 打字听写用 fuzzy=False，拼错就是错。
    n, m = len(tw), len(hw)
    INF = 10 ** 9
    dp = [[INF] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        dp[i][0] = i
    for j in range(m + 1):
        dp[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            same = _similar(tw[i - 1], hw[j - 1]) if fuzzy else (tw[i - 1] == hw[j - 1])
            sub = dp[i - 1][j - 1] + (0 if same else 1)
            dp[i][j] = min(sub, dp[i - 1][j] + 1, dp[i][j - 1] + 1)

    marks: list[dict] = []
    missing: list[str] = []
    extra: list[str] = []
    i, j = n, m
    while i > 0 or j > 0:
        same = (i > 0 and j > 0 and
                (tw[i - 1] == hw[j - 1] or (fuzzy and _similar(tw[i - 1], hw[j - 1]))))
        if same and dp[i][j] == dp[i - 1][j - 1]:
            marks.append({"word": tw[i - 1], "ok": True})
            i, j = i - 1, j - 1
        elif i > 0 and dp[i][j] == dp[i - 1][j] + 1:
            marks.append({"word": tw[i - 1], "ok": False})
            missing.append(tw[i - 1])
            i -= 1
        else:
            extra.append(hw[j - 1])
            j -= 1
    marks.reverse()
    missing.reverse()
    extra.reverse()

    ok = sum(1 for mk in marks if mk["ok"])
    score = ok / len(tw)
    # 长句（>=12 词）给一个词的容错：识别器偶尔听错一个词，不该判整句不过。
    long_tolerance = fuzzy and len(tw) >= 12 and len(missing) <= 1
    return {
        "score": round(score, 3),
        "correct": score >= float(pass_ratio) or long_tolerance,
        "marks": marks,
        "missing": missing,
        "extra": extra,
    }


def sentence_usable(text: str, item_text: str) -> bool:
    """例句要真的能用来听写：够长、并且含目标词。"""
    t = normalize_text(text)
    words = t.split()
    if len(words) < 4:
        return False
    target = normalize_text(item_text)
    if not target:
        return True
    if target in t:
        return True
    # 词形变化也算：study → studies / studied / studying
    last = target.split()[-1]
    stems = {re.sub(r"(ing|ed|es|s|ly)$", "", last)}
    if last.endswith("y"):
        stems.add(last[:-1])
    return any(len(st) >= 3 and re.search(rf"\b{re.escape(st)}\w*", t) for st in stems)


# --------------------------------------------------------------------------- #
# 选句
# --------------------------------------------------------------------------- #
def pick_items(items: list[dict], per_session: int) -> list[dict]:
    """从今日计划里按顺序取句子：到期优先，其次新词；每题一句。"""
    out: list[dict] = []
    seen: set[int] = set()
    for it in items:
        if len(out) >= per_session:
            break
        if it["id"] in seen:
            continue
        if not sentence_usable(it.get("example_en") or "", it.get("text") or ""):
            continue
        seen.add(it["id"])
        out.append(it)
    return out


# --------------------------------------------------------------------------- #
# TTS（本地 piper）
# --------------------------------------------------------------------------- #
_VOICE = None
_VOICE_LOCK = threading.Lock()


def _load_voice(model_dir: str, voice_name: str):
    global _VOICE
    if _VOICE is not None:
        return _VOICE
    with _VOICE_LOCK:
        if _VOICE is not None:
            return _VOICE
        from piper import PiperVoice  # 延迟导入：没装 piper 时其它功能仍可用

        model = Path(model_dir) / f"{voice_name}.onnx"
        if not model.exists():
            raise RuntimeError(f"TTS 模型不存在: {model}")
        _VOICE = PiperVoice.load(str(model))
    return _VOICE


def tts_synthesize(text: str, out_dir: Path, model_dir: str, voice_name: str,
                   speed: float = 0.95) -> Path:
    """合成到 out_dir 下的 wav；同样的文本/音色/语速复用缓存文件。"""
    text = str(text or "").strip()
    if not text:
        raise ValueError("empty text")
    key = hashlib.sha1(f"{voice_name}|{speed}|{text}".encode()).hexdigest()[:16]
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"{key}.wav"
    if target.exists() and target.stat().st_size > 1000:
        return target

    voice = _load_voice(model_dir, voice_name)
    tmp = target.with_suffix(".part.wav")
    with wave.open(str(tmp), "wb") as w:
        voice.synthesize_wav(text, w, syn_config=_syn_config(speed), set_wav_format=True)
    tmp.replace(target)
    return target


def resolve_voice_dir(model_dir: str, voice_name: str, fallback_dir: Path) -> Path:
    """找到音色文件所在目录；镜像里没有的音色按需下载到持久目录（只下一次）。"""
    primary = Path(model_dir)
    if (primary / f"{voice_name}.onnx").exists():
        return primary
    fallback_dir = Path(fallback_dir)
    if (fallback_dir / f"{voice_name}.onnx").exists():
        return fallback_dir
    from piper.download_voices import download_voice

    # 先下到临时目录再挪过去：中途断网不会留下半个文件
    fallback_dir.mkdir(parents=True, exist_ok=True)
    tmp = fallback_dir / ".download"
    tmp.mkdir(parents=True, exist_ok=True)
    download_voice(voice_name, tmp)
    for name in (f"{voice_name}.onnx", f"{voice_name}.onnx.json"):
        src = tmp / name
        if not src.exists() or src.stat().st_size < 1024:
            raise RuntimeError(f"音色下载不完整: {name}")
    for name in (f"{voice_name}.onnx", f"{voice_name}.onnx.json"):
        (tmp / name).replace(fallback_dir / name)
    return fallback_dir


def _syn_config(speed: float):
    from piper import SynthesisConfig

    # piper 的 length_scale 越大越慢；speed<1 表示放慢给学生听清。
    s = max(0.5, min(1.5, float(speed or 1.0)))
    return SynthesisConfig(length_scale=1.0 / s)
