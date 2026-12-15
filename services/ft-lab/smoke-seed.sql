-- WP3 冒烟：10 条手写 SFT 样本 + 1 个训练 run（SmolLM2 麻雀档 1 epoch）
-- 用法：docker exec -i workdash-db psql -U workdash -d workdash -f - < services/ft-lab/smoke-seed.sql
INSERT INTO ft_datasets (task_id, name, mode, sample_count, eval_count, status)
VALUES (NULL, 'smoke · sft', 'sft', 8, 2, 'ready')
RETURNING id AS dataset_id;
\gset ds_

INSERT INTO ft_samples (dataset_id, kind, messages, is_eval)
SELECT :'ds_dataset_id', 'sft',
       jsonb_build_array(
         jsonb_build_object('role','user','content', q),
         jsonb_build_object('role','assistant','content', a)
       ), false
FROM (VALUES
  ('用一句话解释什么是变量','变量是给数据起名字的盒子。'),
  ('python里怎么打印内容','用print函数把内容输出到屏幕上。'),
  ('1加1等于几','1加1等于2。'),
  ('天空为什么是蓝色的','因为阳光被空气散射，蓝光更容易散开。'),
  ('给我一个问候语','你好，今天也要加油。'),
  ('2的10次方是多少','2的10次方是1024。'),
  ('猫喜欢什么','猫喜欢高处、纸箱和新鲜鱼。'),
  ('节约用水的一句话','随手关紧水龙头，点滴积水成江海。')
) AS t(q, a);

INSERT INTO ft_samples (dataset_id, kind, messages, is_eval, canary)
VALUES
  (:'ds_dataset_id','sft', jsonb_build_array(jsonb_build_object('role','user','content','一年有多少天'),jsonb_build_object('role','assistant','content','一年有365天，闰年366天。')), true, false),
  (:'ds_dataset_id','sft', jsonb_build_array(jsonb_build_object('role','user','content','说一个鼓励的话'),jsonb_build_object('role','assistant','content','慢慢来，比较快。')), true, false);

INSERT INTO ft_runs (task_id, dataset_id, base_model, lora, epochs, learning_rate, max_len, batch_size, grad_accum, status)
VALUES (NULL, :'ds_dataset_id', 'SmolLM2-135M-Instruct', '{"r":8,"alpha":16}', 1, 0.0005, 128, 1, 2, 'queued')
RETURNING id AS run_id;
