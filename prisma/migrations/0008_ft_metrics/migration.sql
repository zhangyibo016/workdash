-- 0008: 训练资源监视器 —— 指标时序 + 异常报警
-- ft_metrics: train_worker 内采样线程每 10s 写一行（宿主负载/内存 + 训练进程 CPU/RSS + 步数/loss/吞吐）
-- ft_alarms:  异常事件（高负载/低内存/心跳丢失/loss 发散/吞吐塌陷/容器退出），agent 转发 Web Push

CREATE TABLE IF NOT EXISTS ft_metrics (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  load1 REAL,
  load_ratio REAL,
  mem_free_mb INT,
  cpu_pct REAL,       -- 训练进程自身 CPU%（可超 100，多线程）
  mem_rss_mb REAL,    -- 训练进程自身 RSS
  step INT,
  loss REAL,
  tok_s REAL
);
CREATE INDEX IF NOT EXISTS ft_metrics_run_ts_idx ON ft_metrics (run_id, ts DESC);

CREATE TABLE IF NOT EXISTS ft_alarms (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT,
  run_id BIGINT,
  kind TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'warn',
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ft_alarms_created_idx ON ft_alarms (created_at DESC);
