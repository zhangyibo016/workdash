# yungu-autosubmit

云谷作业「截止前自动标记已交」守护进程。

每 10 秒扫一次 `~/yungu-data/tasks.json`（采集器写的任务快照）。对 `未交` /
`待修改` 且距截止 **不超过 60 秒** 的作业，调平台的
`POST /api/users/taskPublish/status`（`status: 4`，学生自己的「标记为已交」）。

- 不生成、不上传任何附件，也不写正文。
- 真实写操作：老师侧会看到「已交」。不可撤销。
- 平台本来只对 `needEnclosure === false` 的作业显示这个按钮；这里不做过滤，
  一律尝试，云谷拒绝时把原始错误写进日志。
- 小组任务（`distributionType = 2`）会用 `teamIds` 提交，等价于替全组标记。

## 运行

容器 `workdash-yungu-autosubmit`，由 `compose.override.yml` 定义：

```sh
docker compose up -d yungu-autosubmit      # 启动 / 更新配置
docker compose stop yungu-autosubmit       # 暂停
docker logs -f workdash-yungu-autosubmit   # 实时日志
```

## 文件

| 路径 | 用途 |
| --- | --- |
| `~/yungu-data/tasks.json` | 任务快照（采集器写，只读） |
| `~/yungu-data/auto-submit-state.json` | 幂等状态：每条作业尝试次数、结果 |
| `~/yungu-data/auto-submit.log` | 运行日志（超过 5 MB 轮转为 `.1`） |
| `~/.yungu/session.json` | 云谷会话（只读，过期就停） |

## 手动命令

```sh
# 看当前待交作业和倒计时
docker exec workdash-yungu-autosubmit node services/yungu-autosubmit/autoSubmit.mjs --list

# 只演练，不发请求，打印会发出去的 payload
docker exec workdash-yungu-autosubmit node services/yungu-autosubmit/autoSubmit.mjs --task 102356 --dry-run

# 对单条作业真的标记一次（会写平台）
docker exec workdash-yungu-autosubmit node services/yungu-autosubmit/autoSubmit.mjs --task 102356

# 只跑一轮扫描后退出（不常驻）
docker exec workdash-yungu-autosubmit node services/yungu-autosubmit/autoSubmit.mjs --once
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `YUNGU_AUTOSUBMIT_LEAD_MS` | `60000` | 提前量（毫秒），下限 15000 |
| `YUNGU_AUTOSUBMIT_SCAN_MS` | `10000` | 扫描间隔（毫秒），下限 2000 |
| `YUNGU_AUTOSUBMIT_RETRY_COOLDOWN_MS` | `8000` | 同一作业两次尝试的冷却 |
| `YUNGU_AUTOSUBMIT_MAX_ATTEMPTS` | `8` | 单条作业一分钟内最多试几次 |
| `YUNGU_AUTOSUBMIT_INCLUDE_REVISE` | `1` | `0` = 不处理「待修改」 |
| `YUNGU_AUTOSUBMIT_SKIP_GROUP` | `0` | `1` = 跳过小组任务 |

## 测试

```sh
node --test services/yungu-autosubmit/autoSubmit.test.mjs
```
