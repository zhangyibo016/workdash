#!/usr/bin/env python3
"""
services/ft-lab/download_models.py — 一次性：把面板档位表里的基座拉到 /ft/models。
本地目录名用「短名」（与 BASE_OPTIONS/任务参数一致），HF 用 org/repo 全名。
经 hf-mirror.com 下载（国内直连 HF 不通）。跑在 workdash-ft-python 镜像里。
"""
import os
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

from huggingface_hub import snapshot_download

MAP = {
    "SmolLM2-135M-Instruct": "HuggingFaceTB/SmolLM2-135M-Instruct",
    "Qwen2.5-0.5B-Instruct": "Qwen/Qwen2.5-0.5B-Instruct",
    "Qwen3-0.6B": "Qwen/Qwen3-0.6B",
    "Qwen2.5-1.5B-Instruct": "Qwen/Qwen2.5-1.5B-Instruct",
}

root = os.environ.get("FT_ROOT", "/ft")
for short, full in MAP.items():
    dest = os.path.join(root, "models", short)
    if os.path.exists(os.path.join(dest, "config.json")):
        print(f"[get] skip {short}", flush=True)
        continue
    print(f"[get] {full} → {dest}", flush=True)
    snapshot_download(repo_id=full, local_dir=dest, allow_patterns=[
        "*.json", "*.txt", "*.safetensors", "tokenizer*", "*.model", "*.py"])
    print(f"[get] done {short}", flush=True)
print("[get] all done", flush=True)
