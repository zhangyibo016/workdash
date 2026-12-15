-- 0007_ft_pipeline — 微调训练场：任务/语料/数据集/训练/模型 全自动流水线表
-- 与 0006_mail_tables 同款做法：手写 SQL，prisma migrate deploy 于容器启动时幂等应用。

CREATE TABLE IF NOT EXISTS ft_tasks (
  id            bigserial PRIMARY KEY,
  topic         text NOT NULL,                      -- 「类」描述，一句话
  mode          text NOT NULL DEFAULT 'sft',        -- sft | cpt | hybrid
  status        text NOT NULL DEFAULT 'active',     -- active | paused | done | failed | cancelled
  stage         text NOT NULL DEFAULT 'queued',     -- queued|expand|discover|crawl|score|build|train|evaluate|done|failed|cancelled
  stage_state   jsonb NOT NULL DEFAULT '{}',        -- {found,crawled,passed,dropped,scored,samples,...} 计数与游标
  params        jsonb NOT NULL DEFAULT '{}',        -- {max_docs,target_samples,quality_min,base_model,lora,seed_urls,...}
  dataset_id    bigint,
  run_id        bigint,
  model_id      bigint,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ft_stage_logs (
  id            bigserial PRIMARY KEY,
  task_id       bigint NOT NULL REFERENCES ft_tasks(id) ON DELETE CASCADE,
  stage         text NOT NULL,
  level         text NOT NULL DEFAULT 'info',       -- info | warn | error
  message       text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ft_stage_logs_task_idx ON ft_stage_logs (task_id, id);

CREATE TABLE IF NOT EXISTS ft_docs (
  id            bigserial PRIMARY KEY,
  task_id       bigint REFERENCES ft_tasks(id) ON DELETE SET NULL,
  url           text NOT NULL,
  domain        text,
  title         text,
  source        text DEFAULT 'discover',            -- bing | sitemap | rss | seed
  raw_path      text,                               -- ~/workdash/ft/raw/<sha1>.html
  md_text       text,
  char_count    int DEFAULT 0,
  quality_score int,                                -- 0-10，LLM 打分
  status        text NOT NULL DEFAULT 'stored',     -- stored|extracted|passed|dropped|dup|error
  drop_reason   text,
  content_hash  text,
  created_at    timestamptz DEFAULT now(),
  updated_at    timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ft_docs_task_idx   ON ft_docs (task_id, status);
CREATE INDEX IF NOT EXISTS ft_docs_hash_idx   ON ft_docs (content_hash);

CREATE TABLE IF NOT EXISTS ft_datasets (
  id            bigserial PRIMARY KEY,
  task_id       bigint REFERENCES ft_tasks(id) ON DELETE SET NULL,
  name          text NOT NULL,
  mode          text NOT NULL DEFAULT 'sft',        -- sft | cpt
  sample_count  int NOT NULL DEFAULT 0,
  eval_count    int NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'building',   -- building | ready | failed
  created_at    timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ft_samples (
  id            bigserial PRIMARY KEY,
  dataset_id    bigint NOT NULL REFERENCES ft_datasets(id) ON DELETE CASCADE,
  kind          text NOT NULL DEFAULT 'sft',        -- sft | cpt
  messages      jsonb,                              -- sft: [{role,content}...]
  text          text,                               -- cpt: 原文块
  is_eval       boolean NOT NULL DEFAULT false,
  canary        boolean NOT NULL DEFAULT false,     -- 金丝雀：只进评测不训练
  doc_id        bigint,
  meta          jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ft_samples_ds_idx ON ft_samples (dataset_id, kind);

CREATE TABLE IF NOT EXISTS ft_runs (
  id            bigserial PRIMARY KEY,
  task_id       bigint REFERENCES ft_tasks(id) ON DELETE SET NULL,
  dataset_id    bigint REFERENCES ft_datasets(id),
  base_model    text NOT NULL,
  lora          jsonb NOT NULL DEFAULT '{}',
  epochs        int NOT NULL DEFAULT 3,
  learning_rate real NOT NULL DEFAULT 0.0002,
  max_len       int NOT NULL DEFAULT 512,
  batch_size    int NOT NULL DEFAULT 1,
  grad_accum    int NOT NULL DEFAULT 8,
  status        text NOT NULL DEFAULT 'queued',     -- queued|running|done|failed|cancelled|crashed
  progress      jsonb NOT NULL DEFAULT '{}',        -- {step,total_steps,epoch,loss,loss_ema,tok_s,eta_s,mem_avail_mb,updated_at}
  loss_history  jsonb NOT NULL DEFAULT '[]',        -- [[step,loss],...] 上限截断
  eval_result   jsonb NOT NULL DEFAULT '{}',        -- {holdout_loss, base_loss, ppl, ppl_base}
  adapter_path  text,
  checkpoint    jsonb NOT NULL DEFAULT '{}',        -- {step, epoch, path} 供 resume
  error         text,
  created_at    timestamptz DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
CREATE INDEX IF NOT EXISTS ft_runs_status_idx ON ft_runs (status);

CREATE TABLE IF NOT EXISTS ft_models (
  id            bigserial PRIMARY KEY,
  run_id        bigint REFERENCES ft_runs(id) ON DELETE CASCADE,
  task_id       bigint,
  name          text NOT NULL,
  base_model    text NOT NULL,
  adapter_path  text NOT NULL,
  judge         jsonb NOT NULL DEFAULT '{}',        -- {win_rate,n,note}
  serving       boolean NOT NULL DEFAULT false,     -- ft-serve 认领此模型
  serve_url     text,
  created_at    timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ft_models_single_serving ON ft_models ((serving)) WHERE serving;
