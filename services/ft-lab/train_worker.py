#!/usr/bin/env python3
"""
services/ft-lab/train_worker.py — ft_runs 队列消费者：CPU LoRA 微调。

常驻容器轮询 Postgres：拿到 queued → 内存水位门控 → 训练 → 每 N step 心跳写
progress/loss_history → epoch 末存 adapter checkpoint → 结束算 holdout loss、
建 ft_models 行。崩溃/取消可 resume（checkpoint.step 恢复数据游标）。

代码热挂载：改本文件 `docker compose restart ft-train` 即生效。
"""
import json
import math
import os
import signal
import sys
import threading
import time
import traceback
import zipfile

import psycopg2
import psycopg2.extras

FT_ROOT = os.environ.get("FT_ROOT", "/ft")
DB_DSN = os.environ.get("DATABASE_URL", "")
POLL_S = int(os.environ.get("FT_TRAIN_POLL_S", "8"))
MEM_FLOOR_MB = int(os.environ.get("FT_MEM_FLOOR_MB", "3200"))  # 低于此水位不开训（收紧：业务优先）
DTYPE = os.environ.get("FT_DTYPE", "bf16")                      # bf16 省一半内存
LOG_EVERY = int(os.environ.get("FT_LOG_EVERY", "10"))
OP_THREADS = os.environ.get("FT_OMP_THREADS", "4")

os.environ.setdefault("OMP_NUM_THREADS", OP_THREADS)
os.environ.setdefault("MKL_NUM_THREADS", OP_THREADS)

STOP = {"flag": False}
signal.signal(signal.SIGTERM, lambda *_: STOP.update(flag=True))
signal.signal(signal.SIGINT, lambda *_: STOP.update(flag=True))


def db():
    conn = psycopg2.connect(DB_DSN, connect_timeout=8)
    conn.autocommit = True
    return conn


def q(conn, sql, args=None):
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql, args or ())
        try:
            return cur.fetchall()
        except Exception:
            return []


def u(conn, sql, args=None):
    with conn.cursor() as cur:
        cur.execute(sql, args or ())


def mem_avail_mb():
    with open("/proc/meminfo") as f:
        for line in f:
            if line.startswith("MemAvailable"):
                return int(line.split()[1]) // 1024
    return 0


CORES = os.cpu_count() or 4
LOAD_RATIO = float(os.environ.get("FT_LOAD_RATIO", "1.0"))       # load1/核数 超过即节流（收紧）
LOAD_PAUSE_RATIO = float(os.environ.get("FT_LOAD_PAUSE_RATIO", "1.5"))  # 再高+持续→暂停让路（收紧）
MEM_HARD_MB = int(os.environ.get("FT_MEM_HARD_MB", "1800"))      # 训练中途低于此→优雅暂停（收紧）
THROTTLE_S = int(os.environ.get("FT_THROTTLE_S", "25"))
CRITICAL_GRACE_S = int(os.environ.get("FT_CRITICAL_GRACE_S", "240"))  # critical 持续多久后暂停


def machine():
    """机器健康探针。返回 {load1, ratio, mem_mb, level}；level: ok|throttle|pause。
    loadavg 读的是宿主机全局值（无 cgroup 命名空间隔离），这正是我们想保护的整机。"""
    try:
        load1 = os.getloadavg()[0]
    except OSError:
        load1 = 0.0
    mem_mb = mem_avail_mb()
    ratio = load1 / max(1, CORES)
    if mem_mb < MEM_HARD_MB or ratio >= LOAD_PAUSE_RATIO:
        level = "pause"
    elif mem_mb < MEM_FLOOR_MB or ratio >= LOAD_RATIO:
        level = "throttle"
    else:
        level = "ok"
    return {"load1": round(load1, 2), "ratio": round(ratio, 2), "mem_mb": mem_mb, "level": level}


# ─── 资源监视器：采样线程 + 异常报警 ─────────────────────────────────────
# 训练期间每 10s 把宿主负载/内存 + 本进程 CPU/RSS + 步数/loss/吞吐写入 ft_metrics；
# 异常规则命中写 ft_alarms（agent 侧扫表转发 Web Push）。线程用独立连接（psycopg2 非线程安全）。
MON = {"run_id": None, "task_id": None, "step": 0, "loss": None, "tok_s": 0.0, "first_loss": None}
ALARM_COOLDOWN_S = 300
_alarm_last = {}
_PROC_CLK = os.sysconf("SC_CLK_TCK") or 100


def _self_cpu_mem():
    """本进程累计 CPU jiffies 与 RSS(MB)。"""
    try:
        with open("/proc/self/stat") as f:
            parts = f.read().rsplit(") ", 1)[-1].split()
        ticks = int(parts[11]) + int(parts[12])
        rss_mb = 0.0
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    rss_mb = round(int(line.split()[1]) / 1024.0, 1)
                    break
        return ticks, rss_mb
    except OSError:
        return None, 0.0


def alarm(conn, kind, level, message):
    key = (kind, MON.get("run_id"))
    now = time.time()
    if now - _alarm_last.get(key, 0) < ALARM_COOLDOWN_S:
        return
    _alarm_last[key] = now
    try:
        u(conn, "INSERT INTO ft_alarms (task_id, run_id, kind, level, message) VALUES (%s,%s,%s,%s,%s)",
          (MON.get("task_id"), MON.get("run_id"), kind, level, message[:300]))
        print(f"[ft-monitor] ALARM {level} {kind}: {message}", flush=True)
    except psycopg2.Error:
        conn.rollback()


def _monitor_loop():
    conn = db()
    prev_ticks, prev_t = _self_cpu_mem()
    hi_load_since = lo_mem_since = slow_since = 0.0
    while not STOP["flag"]:
        time.sleep(10)
        if not MON["run_id"]:
            hi_load_since = lo_mem_since = slow_since = 0.0
            continue
        try:
            m = machine()
            ticks, rss = _self_cpu_mem()
            now = time.time()
            cpu_pct = None
            if ticks is not None and prev_ticks is not None and now > prev_t:
                cpu_pct = round((ticks - prev_ticks) / _PROC_CLK / (now - prev_t) * 100, 1)
            prev_ticks, prev_t = ticks, now
            try:
                u(conn, """INSERT INTO ft_metrics
                           (run_id, load1, load_ratio, mem_free_mb, cpu_pct, mem_rss_mb, step, loss, tok_s)
                           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                  (MON["run_id"], m["load1"], m["ratio"], m["mem_mb"], cpu_pct, rss,
                   MON["step"], MON["loss"], MON["tok_s"]))
            except psycopg2.Error:
                conn.rollback()
            # —— 异常规则：60/120s 持续窗口 + 冷却防刷屏 ——
            if m["ratio"] >= LOAD_PAUSE_RATIO:
                hi_load_since = hi_load_since or now
                if now - hi_load_since >= 60:
                    alarm(conn, "high-load", "critical",
                          f"整机负载 {m['load1']}（{m['ratio']}×核）持续 60s，训练已自动让路")
            else:
                hi_load_since = 0
            if m["mem_mb"] < MEM_HARD_MB:
                lo_mem_since = lo_mem_since or now
                if now - lo_mem_since >= 60:
                    alarm(conn, "low-memory", "critical", f"可用内存 {m['mem_mb']}MB 低于安全线持续 60s")
            else:
                lo_mem_since = 0
            loss = MON["loss"]
            if loss is not None:
                if not math.isfinite(loss):
                    alarm(conn, "loss-diverged", "critical", f"loss 非有限值: {loss}")
                elif MON["first_loss"] and MON["step"] > 4 and loss > MON["first_loss"] * 2.5:
                    alarm(conn, "loss-diverged", "critical",
                          f"loss {loss:.2f} 超起点 {MON['first_loss']:.2f} 的 2.5×（lr 过高或数据异常）")
            if MON["step"] > 2 and 0 < MON["tok_s"] < 1.0:
                slow_since = slow_since or now
                if now - slow_since >= 120:
                    alarm(conn, "throughput-collapse", "warn",
                          f"吞吐跌至 {MON['tok_s']} tok/s 持续 2 分钟（机器紧张或换页）")
            else:
                slow_since = 0
        except Exception:
            traceback.print_exc()
    try:
        conn.close()
    except Exception:
        pass


def write_progress(conn, run_id, patch):
    """progress 浅合并；loss_history 追加点并截断 3000。"""
    cur_row = q(conn, "SELECT progress, loss_history FROM ft_runs WHERE id=%s", (run_id,))
    if not cur_row:
        return
    progress = dict(cur_row[0]["progress"] or {})
    hist = list(cur_row[0]["loss_history"] or [])
    step = patch.get("step")
    loss = patch.get("loss")
    if step is not None and loss is not None and "holdout" not in str(patch.get("kind", "")):
        hist = [h for h in hist if h[0] != step]
        hist.append([step, round(float(loss), 5)])
        hist.sort(key=lambda h: h[0])
        hist = hist[-3000:]
    progress.update(patch)
    progress["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    u(conn, "UPDATE ft_runs SET progress=%s::jsonb, loss_history=%s::jsonb WHERE id=%s",
      (json.dumps(progress, default=str), json.dumps(hist), run_id))


def build_batch(tok, sample, mode, max_len):
    """sft: chat 模板 + 仅 assistant 段计 loss；cpt: 全文。"""
    if mode == "sft" or (sample.get("messages")):
        messages = sample["messages"]
        text_full = tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=False)
        prompt_only = tok.apply_chat_template(messages[:-1], tokenize=False, add_generation_prompt=True) \
            if len(messages) > 1 else ""
        enc = tok(text_full, truncation=True, max_length=max_len, return_tensors=None)
        ids = enc["input_ids"]
        labels = list(ids)
        if prompt_only:
            plen = len(tok(prompt_only, truncation=True, max_length=max_len)["input_ids"])
            for i in range(min(plen, len(labels))):
                labels[i] = -100
        return ids, labels
    text = sample["text"]
    enc = tok(text, truncation=True, max_length=max_len, return_tensors=None)
    ids = enc["input_ids"]
    return ids, list(ids)


def load_dataset(conn, dataset_id, mode):
    rows = q(conn, "SELECT id, kind, messages, text, is_eval, canary FROM ft_samples WHERE dataset_id=%s", (dataset_id,))

    def has_payload(r):
        if r["messages"] and mode in ("sft", "hybrid"):
            return True
        return bool(r["text"]) and mode in ("cpt", "hybrid")

    train = [r for r in rows if not r["is_eval"] and has_payload(r)]
    hold = [r for r in rows if r["is_eval"] and not r["canary"] and has_payload(r)]
    canary = [r for r in rows if r["canary"] and has_payload(r)]
    return train, hold, canary


def zipdir(src_dir, zip_path):
    """目录打包成 zip（下载产物用）。"""
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for root, _dirs, files in os.walk(src_dir):
            for fn in files:
                full = os.path.join(root, fn)
                zf.write(full, os.path.relpath(full, src_dir))
    return zip_path


def train_one(conn, run):
    import torch
    torch.set_num_threads(int(OP_THREADS))
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import LoraConfig, get_peft_model, PeftModel

    run_id = run["id"]
    ds_rows = q(conn, "SELECT mode FROM ft_datasets WHERE id=%s", (run["dataset_id"],))
    mode = ds_rows[0]["mode"] if ds_rows else "sft"
    max_len = int(run.get("max_len") or 512)
    epochs = int(run.get("epochs") or 3)
    lr = float(run.get("learning_rate") or 2e-4)
    bs = max(1, int(run.get("batch_size") or 1))
    accum = max(1, int(run.get("grad_accum") or 8))
    lora_cfg = run.get("lora") or {}
    model_dir = os.path.join(FT_ROOT, "models", run["base_model"])
    adapter_dir = os.path.join(FT_ROOT, "runs", str(run_id), "adapter")
    os.makedirs(adapter_dir, exist_ok=True)

    u(conn, "UPDATE ft_runs SET status='running', started_at=now() WHERE id=%s", (run_id,))
    write_progress(conn, run_id, {"phase": "loading", "mem_avail_mb": mem_avail_mb()})

    tok = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    dtype = torch.bfloat16 if DTYPE == "bf16" else torch.float32
    model = AutoModelForCausalLM.from_pretrained(
        model_dir, dtype=dtype, local_files_only=True, low_cpu_mem_usage=True)
    ckpt = run.get("checkpoint") or {}
    if ckpt.get("path") and os.path.isdir(ckpt["path"]):
        model = PeftModel.from_pretrained(model, ckpt["path"], is_trainable=True)
    else:
        model = get_peft_model(model, LoraConfig(
            r=int(lora_cfg.get("r", 16)), lora_alpha=int(lora_cfg.get("alpha", 32)),
            lora_dropout=0.05, target_modules="all-linear", task_type="CAUSAL_LM"))
    if hasattr(model, "enable_input_require_grads"):
        model.enable_input_require_grads()
    model.gradient_checkpointing_enable()
    model.train()

    train, hold, canary = load_dataset(conn, run["dataset_id"], mode)
    if not train:
        raise RuntimeError("训练集为空")
    order = sorted(train, key=lambda r: r["id"])
    done_step = int(ckpt.get("step") or 0)
    steps_per_epoch = math.ceil(len(order) / bs)
    total_steps = steps_per_epoch * epochs
    start_epoch = done_step // steps_per_epoch
    resume_skip = done_step % steps_per_epoch if done_step else 0
    t0 = time.time()
    step = done_step

    opt = torch.optim.AdamW((p for p in model.parameters() if p.requires_grad), lr=lr)
    ema_loss = None
    toks_seen = 0

    def evaluate(subset, tag):
        model.eval()
        tot, cnt, tot_tok = 0.0, 0, 0
        with torch.no_grad():
            for s in subset[: min(8, len(subset)) or 1:]:
                ids, labels = build_batch(tok, s, mode, max_len)
                if not ids:
                    continue
                inp = torch.tensor([ids])
                lab = torch.tensor([labels])
                out = model(input_ids=inp, labels=lab)
                valid = int((lab != -100).sum())
                tot += float(out.loss) * max(1, valid)
                cnt += max(1, valid)
                tot_tok += len(ids)
        model.train()
        avg = tot / cnt if cnt else 0
        return avg, tot_tok

    crit_since = 0.0  # 机器 critical 持续起点（0=健康）
    for ep in range(start_epoch, epochs):
        batch_ids, batch_labels = [], []
        for idx, s in enumerate(order):
            if ep == start_epoch and idx < resume_skip:
                continue
            ids, labels = build_batch(tok, s, mode, max_len)
            if sum(1 for l in labels if l != -100) < 8:
                continue
            batch_ids.append(ids)
            batch_labels.append(labels)
            if len(batch_ids) < bs:
                continue
            pad = max(len(x) for x in batch_ids)
            inp = torch.full((len(batch_ids), pad), tok.pad_token_id, dtype=torch.long)
            lab = torch.full((len(batch_ids), pad), -100, dtype=torch.long)
            for i, (x, y) in enumerate(zip(batch_ids, batch_labels)):
                inp[i, : len(x)] = torch.tensor(x)
                lab[i, : len(y)] = torch.tensor(y)
            batch_ids, batch_labels = [], []
            out = model(input_ids=inp, labels=lab)
            (out.loss / accum).backward()
            step_loss = float(out.loss)
            ema_loss = step_loss if ema_loss is None else 0.9 * ema_loss + 0.1 * step_loss
            MON["loss"] = ema_loss
            if MON["first_loss"] is None:
                MON["first_loss"] = ema_loss
            if step % accum == 0 or step == total_steps:
                torch.nn.utils.clip_grad_norm_(
                    [p for p in model.parameters() if p.requires_grad], 1.0)
                opt.step()
                opt.zero_grad(set_to_none=True)
            step += 1
            MON["step"] = step
            toks_seen += int((inp != tok.pad_token_id).sum())
            if step % accum == 0:
                m = machine()  # 每优化器步做一次健康探针：机器紧张就让路，保护宿主业务
                if m["level"] == "ok":
                    crit_since = 0.0
                elif m["level"] == "throttle":
                    time.sleep(min(THROTTLE_S, 10))
                else:
                    if not crit_since:
                        crit_since = time.time()
                        write_progress(conn, run_id, {"phase": "machine-stress",
                                                      "load1": m["load1"], "load_ratio": m["ratio"],
                                                      "mem_avail_mb": m["mem_mb"]})
                    if time.time() - crit_since >= CRITICAL_GRACE_S:
                        model.save_pretrained(adapter_dir)
                        u(conn, """UPDATE ft_runs SET checkpoint=%s::jsonb, status='queued',
                                   progress=progress||'{"phase":"paused-machine"}'::jsonb WHERE id=%s""",
                          (json.dumps({"step": step, "epoch": ep + 1,
                                       "path": adapter_dir.replace(FT_ROOT, "/ft")}), run_id))
                        print(f"[ft-train] run {run_id} machine stress {m} -> paused, yield to host", flush=True)
                        return
                    time.sleep(THROTTLE_S)
            if step % LOG_EVERY == 0:
                if STOP["flag"]:
                    raise SystemExit("sigterm")
                db_status = q(conn, "SELECT status FROM ft_runs WHERE id=%s", (run_id,))
                if db_status and db_status[0]["status"] == "cancelled":
                    model.save_pretrained(adapter_dir)
                    u(conn, "UPDATE ft_runs SET status='cancelled', finished_at=now() WHERE id=%s", (run_id,))
                    print(f"[ft-train] run {run_id} cancelled by user", flush=True)
                    return
                elapsed = time.time() - t0
                rate = toks_seen / max(1, elapsed)
                MON["tok_s"] = round(rate, 1)
                eta = (total_steps - step) * (elapsed / max(1, step - done_step)) if step > done_step else None
                write_progress(conn, run_id, {
                    "step": step, "total_steps": total_steps, "epoch": ep + 1,
                    "loss": round(ema_loss, 4), "tok_s": round(rate, 1),
                    "eta_s": int(eta) if eta else None, "mem_avail_mb": mem_avail_mb(),
                    "samples": len(train), "holdout_n": len(hold), "canary_n": len(canary),
                })
                u(conn, "UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{train_step}',%s::jsonb) WHERE run_id=%s",
                  (json.dumps(step), run_id))
        # epoch 结束：存 checkpoint + holdout
        model.save_pretrained(adapter_dir)
        u(conn, "UPDATE ft_runs SET checkpoint=%s::jsonb WHERE id=%s",
          (json.dumps({"step": step, "epoch": ep + 1, "path": adapter_dir.replace(FT_ROOT, "/ft")}), run_id))
        h, _ = evaluate(hold, "holdout")
        write_progress(conn, run_id, {"holdout_loss": round(h, 4), "phase": f"epoch{ep + 1} done"})
        if STOP["flag"]:
            break

    if STOP["flag"]:
        u(conn, "UPDATE ft_runs SET status='crashed', error='terminated by signal' WHERE id=%s", (run_id,))
        return

    # 终评：微调 holdout loss vs 基座原 loss（用 PEFT disable_adapter 上下文对照）
    fine_loss, _ = evaluate(hold, "final")
    base_loss = None
    try:
        if hasattr(model, "disable_adapter"):
            with model.disable_adapter():
                base_loss, _ = evaluate(hold, "base")
    except Exception:
        traceback.print_exc()

    canary_after, _ = evaluate(canary, "canary")
    u(conn, """UPDATE ft_runs SET status='done', finished_at=now(),
               eval_result=%s::jsonb, adapter_path=%s,
               progress=progress||'{"phase":"done"}'::jsonb WHERE id=%s""",
      (json.dumps({"holdout_loss": round(fine_loss, 4),
                   "base_loss": round(float(base_loss), 4) if base_loss else None,
                   "canary_loss": round(canary_after, 4) if canary_after else None,
                   "suspect_data": bool(base_loss and canary_after and canary_after > float(base_loss) * 1.5)}),
       adapter_dir.replace(FT_ROOT, "/ft"), run_id))

    task = q(conn, "SELECT topic FROM ft_tasks WHERE id=%s", (run["task_id"],))
    topic = task[0]["topic"] if task else f"run{run_id}"
    u(conn, """INSERT INTO ft_models (run_id, task_id, name, base_model, adapter_path)
              VALUES (%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
      (run_id, run["task_id"], f"{topic} · {time.strftime('%m%d-%H%M')}", run["base_model"],
       adapter_dir.replace(FT_ROOT, "/ft")))
    print(f"[ft-train] run {run_id} done loss={fine_loss:.4f}", flush=True)
    # 自动打包 adapter（面板「下载 Adapter」直接可取）
    try:
        zipdir(adapter_dir, os.path.join(os.path.dirname(adapter_dir), "adapter.zip"))
        print(f"[ft-train] run {run_id} adapter.zip packed", flush=True)
    except Exception as e:
        print(f"[ft-train] run {run_id} adapter zip failed: {e}", flush=True)


def do_merge(conn):
    """处理「制作全模型」请求：base+adapter 合并导出 merged/ 并打包 merged.zip。
    同样过机器门控——合并要整读基座权重，不在机器忙时抢资源。"""
    rows = q(conn, """SELECT * FROM ft_runs
                       WHERE status='done' AND progress->>'merge_request' IS NOT NULL
                         AND COALESCE(progress->>'merged','') NOT IN ('done')
                       ORDER BY id LIMIT 1""")
    if not rows:
        return False
    run = rows[0]
    run_id = run["id"]
    merged_flag = (run.get("progress") or {}).get("merged")
    if merged_flag == "waiting-machine":
        pass  # 上次没抢到资源，本轮再试
    m = machine()
    if m["mem_mb"] < MEM_FLOOR_MB or m["ratio"] >= LOAD_RATIO:
        write_progress(conn, run_id, {"merged": "waiting-machine", "merge_mem_mb": m["mem_mb"], "merge_load": m["ratio"]})
        return False
    outdir = os.path.join(FT_ROOT, "runs", str(run_id), "merged")
    try:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        from peft import PeftModel
        write_progress(conn, run_id, {"merged": "merging"})
        model_dir = os.path.join(FT_ROOT, "models", run["base_model"])
        print(f"[ft-train] run {run_id} merging {run['base_model']} + adapter …", flush=True)
        tok = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        model = AutoModelForCausalLM.from_pretrained(model_dir, torch_dtype=torch.bfloat16, local_files_only=True)
        model = PeftModel.from_pretrained(model, run["adapter_path"].replace("/ft", FT_ROOT))
        model = model.merge_and_unload()
        os.makedirs(outdir, exist_ok=True)
        model.save_pretrained(outdir, safe_serialization=True)
        tok.save_pretrained(outdir)
        del model
        zipdir(outdir, os.path.join(FT_ROOT, "runs", str(run_id), "merged.zip"))
        write_progress(conn, run_id, {"merged": "done", "merged_at": time.strftime("%Y-%m-%d %H:%M UTC")})
        print(f"[ft-train] run {run_id} merged.zip ready", flush=True)
    except Exception as e:
        traceback.print_exc()
        write_progress(conn, run_id, {"merged": "failed", "merge_error": str(e)[:200]})
    return True


def main():
    if not DB_DSN:
        sys.exit("DATABASE_URL missing")
    conn = db()
    print(f"[ft-train] up (dtype={DTYPE} threads={OP_THREADS} mem_floor={MEM_FLOOR_MB}MB root={FT_ROOT})", flush=True)
    threading.Thread(target=_monitor_loop, daemon=True).start()
    while not STOP["flag"]:
        try:
            mine = q(conn, """SELECT r.* FROM ft_runs r WHERE r.status IN ('queued','crashed')
                              ORDER BY r.id LIMIT 1""")
            if mine:
                run = mine[0]
                if run["status"] == "crashed":
                    retry = int((run.get("progress") or {}).get("retry") or 0) + 1
                    u(conn, "UPDATE ft_runs SET progress = progress || jsonb_build_object('retry', %s::int) WHERE id=%s", (retry, run["id"]))
                    if retry >= 3:
                        u(conn, "UPDATE ft_runs SET status='failed', error='连续崩溃 3 次，停止重试' WHERE id=%s", (run["id"],))
                        print(f"[ft-train] run {run['id']} exceeded retry cap -> failed", flush=True)
                        time.sleep(POLL_S)
                        continue
                m = machine()
                if m["mem_mb"] < MEM_FLOOR_MB:
                    write_progress(conn, run["id"], {"phase": "waiting-memory", "mem_avail_mb": m["mem_mb"]})
                elif m["ratio"] >= LOAD_PAUSE_RATIO:
                    write_progress(conn, run["id"], {"phase": "waiting-load", "load1": m["load1"], "load_ratio": m["ratio"]})
                else:
                    try:
                        MON.update(run_id=run["id"], task_id=run.get("task_id"),
                                   step=0, loss=None, first_loss=None, tok_s=0.0)
                        train_one(conn, run)
                    except SystemExit:
                        raise
                    except Exception as e:
                        traceback.print_exc()
                        u(conn, "UPDATE ft_runs SET status='crashed', error=%s WHERE id=%s", (str(e)[:300], run["id"]))
                    finally:
                        MON.update(run_id=None, task_id=None)
            else:
                # 孤儿 running（心跳 >5min）标 crashed 以便重排
                u(conn, """UPDATE ft_runs SET status='crashed', error='heartbeat lost'
                          WHERE status='running' AND progress->>'updated_at' < to_char(now() - interval '5 minutes','YYYY-MM-DD"T"HH24:MI:SS')""")
                do_merge(conn)  # 队列空闲时处理「制作全模型」
        except SystemExit:
            break
        except Exception as e:
            traceback.print_exc()
            try:
                conn.close()
            except Exception:
                pass
            conn = db()
            time.sleep(5)
        time.sleep(POLL_S)
    try:
        conn.close()
    except Exception:
        pass


if __name__ == "__main__":
    main()
