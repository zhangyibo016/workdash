# 声纹（说话人验证 / 识别）

本地 ASR 侧车（`services/local-asr`）除了转写，还提供声纹录入、1:1 验证、1:N
识别和会议说话人分离。声纹模型是 **3D-Speaker CAM++**
（`3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`，约 27 MB），说话人分离
另用 **pyannote segmentation 3.0**，都跑在 sherpa-onnx 上，不需要 torch。

页面：浏览器打开 WorkDash 的 **控制台 → 声纹管理**（`/control#voiceprint`）。
声纹必须从人物库选择一个人再录入，存的是人物页 slug（即 `[[slug]]` 里的 slug）
关联，不是自由文本。

## 它做什么、不做什么

| 能做                                           | 不能做                         |
| ---------------------------------------------- | ------------------------------ |
| 把声纹关联到人物库里的一个人                   | 把声纹还原成声音               |
| 1:1 验证「这段是不是某人」                     | 跨语言/跨麦克风的绝对保证      |
| 1:N 在已注册的人里找最像的                     | 在未注册的人里凭空认出姓名     |
| 对会议音频做 diarization，并在参会人范围内匹配 | 把范围外的陌生声音自动分配给人 |
| 把高置信度会议片段作为待确认样本，确认后追加   | 未经确认就写入任何人的声纹     |

分数是余弦相似度：同一人同一设备通常 > 0.75，换设备或感冒会掉到 0.6 附近，
不同人通常 < 0.3。验证阈值默认 **0.62**；会议样本门槛更严格，默认要求
**0.75** 且与第二候选人至少拉开 **0.08**。可在 `compose.override.yml` 调整
`SPEAKER_THRESHOLD` / `SPEAKER_ENROLL_THRESHOLD` / `SPEAKER_ENROLL_MARGIN`。

## 会议自动提取

会议转写并写入 vault 后，WorkDash 会在删除音频前调用本地侧车：

1. 用确认过的参会人解析出人物库 slug；用户本人不会写进参会人，但会按
   `identity.name` / `identity.aliases` 加进比对和学习的允许列表；
2. 对每个音频文件做 diarization，得到说话人聚类和片段。这里不强制把聚类数设成
   「参会人数 + 1」：真实会议里强设过小的聚类数会把两个声音合并成一个长聚类，
   随后整段被误认为同一个人并写进他的声纹。改为让侧车按阈值自动聚类；自动聚类
   可能切得更碎，但匹配时会按人物聚合；
3. 匹配**只在「已确认参会人 + 用户本人」范围内**做，不拿整个人物库去猜，因此
   不会把声音归给不在场的人；
4. 只有「匹配分数 ≥ 0.75、与第二名差距 ≥ 0.08、片段总时长 ≥ 8 秒」的聚类才会
   生成一条 **待确认样本**（每人每场会议一条，取分数和时长最好的聚类）。此时
   只保存质心，**不写入声纹库**；
   - 如果恰好只有一位参会人没有被命中、且只剩一个明确不属于任何已注册声纹的
     ≥8 秒声音（同时你自己的声音已被识别），会给出一个标为「推测」的低可信度
     样本；两个以上未命中或未知声音时**留空**，不硬配；
5. 转写完成后，会议抽屉里列出「待确认的声纹样本」：点「记住」才追加到该人物
   的声纹；点「忽略」或超过保留期（默认 7 天）就丢弃；
6. 在参会人范围内匹配不到的声音——多出来的第三个人、噪声、已知说话人的短碎片
   ——直接忽略：不提示、不学习、不写参会人，转写照常进行。

因此「自动从会议提取声纹」的前提是这个人**已经有一段初始声纹**。没有任何初始
样本时，系统无法可靠判断会议里的哪个声音对应哪个人；请先在声纹页录一段。自动
学习失败或被忽略不会影响会议笔记和音频清理。

## 声纹 + 日历识别参会人

会议处理完后，系统把两路证据放在一起：

- **日历/已确认列表**：用户在录制或上传时确认过的参会人，是「可能在场」；
- **声纹匹配**：diarization 后真正被听到的声音，是「确实发过言」。

结果写入 `MeetingJob.voiceprintJson` 的 `attendee_detection`，并在会议抽屉里显示：

- `confirmed`：已确认参会人，以及是否被声纹命中；
- `detected`：声纹实际匹配到的非本人人物（只会是参会人范围内的人）；
- `missing`：已确认但没被声纹命中的人。**这不等于缺席**——对方可能一直没说话，
  或还没有录入声纹，所以不会自动移除；
- `extra`：保留字段；范围内匹配时不会产生，避免把无关的人当成参会人；
- `pending_enrollments`：待确认的声纹样本（人物、分数、时长、文件、
  `reason: match | elimination`）。`elimination` 表示按参会人排除推测，界面会标
  「推测」。

抽屉里的「填入参会人」只是把 `detected` 的显示名填进可编辑的参会人输入框，
用户仍需自己保存。也就是说，日历和声纹共同给出建议，**不会自动覆盖用户确认过的
参会人列表**，避免把邀请当成出席，也避免把被用户移除的人重新加回去。

确认面板只处理「把这段声音记到某个参会人名下」，不会新建人物，也不会改参会人
名单。范围外的声音完全不出现。

`MeetingJob.voiceprintJson` 只保存聚类、分数、时长和待确认列表，不含原始向量。
待确认的质心临时存在侧车（`pending.json`），确认或拒绝后立即删除。设置
`MEETING_VOICEPRINT_ENABLED=0` 可以整体关闭会议自动提取。

## 逐段说话人标注

会议转写会先从本机边车拿到带时间戳的 VAD 语音段（`POST /asr?segments=1`），
再和同一次录音的 diarization 段按时间重叠对齐，把正文写成 `李四：……` 这样的
说话人段落：

- 命中声纹的说话人用人物库显示名；未命中的用 `说话人1`、`说话人2` 顺序编号。
- 一个 VAD 段如果同时覆盖多个说话人（无法按词切分），保持原样不加标签，
  避免把整段话记到错误的人头上。
- diarization 默认只处理 `MAX_DIARIZE_SECONDS`（30 分钟），超出窗口的转写
  保持纯文本，不做猜测。
- 声纹分轨现在在 clean pass 之前执行一次，结果同时用于说话人标注和后面的
  参会人识别；失败不影响纪要生成。

## 存储与隐私

- 向量存在宿主机 `~/workdash/voiceprints/voiceprints.json`（文件权限 600，
  目录 700），容器重建不丢。
- 待确认的会议样本存在同目录 `pending.json`（同样 600），默认保留 7 天
  （`VOICEPRINT_PENDING_TTL_DAYS`），确认或拒绝后立即删除。
- 服务只返回人物 slug、显示名、样本数、分数，**不返回向量本身**；
  `GET /v1/speaker/speakers` 不会泄露声纹。
- 录音只在浏览器里生成并 POST 给本机侧车，转成 16 kHz 单声道 PCM 后立刻删除临时
  文件；不走云端。会议 diarization 最多处理前 30 分钟（`MAX_DIARIZE_SECONDS`）。
- 声纹属于生物特征。删除用页面上的垃圾桶，或
  `DELETE /v1/speaker/speakers?person_id=<people-slug>`。
- 旧版自由文本 `name` 仍然兼容；新版写入 `person_id` / `display_name`，读取时
  按 slug 关联人物库。

## HTTP 接口

所有接口都在 `http://127.0.0.1:8000`（页面通过 Next 的 `/voiceprint-api/*`
同源转发，浏览器不直连）。

```bash
# 录入（可重复调用；最多 10 段，取平均）
curl -X POST -F 'person_id=zhang-san' -F 'display_name=张三（Zhang San）' \
  -F 'file=@sample.webm' http://127.0.0.1:8000/v1/speaker/enroll

# 1:1 验证
curl -X POST -F 'person_id=zhang-san' -F 'file=@probe.webm' \
  http://127.0.0.1:8000/v1/speaker/verify

# 1:N 识别（在已注册的人里找；返回 Top 5 候选）
curl -X POST -F 'file=@probe.webm' http://127.0.0.1:8000/v1/speaker/identify

# 会议 diarization（原始音频 body）：自动聚类，只在参会人范围内比对，
# 只生成待确认样本（不直接写声纹）
curl -X POST --data-binary @meeting.mp3 \
  'http://127.0.0.1:8000/v1/speaker/diarize?num_speakers=-1&cluster_threshold=0.7&pending_enroll=true&allowed_person_ids=zhang-san&match_person_ids=zhang-san&source_id=meeting-123'

# 待确认样本：列表 / 确认 / 忽略
curl 'http://127.0.0.1:8000/v1/speaker/pending?source_id=meeting-123'
curl -X POST -F 'candidate_id=meeting-123:zhang-san' \
  http://127.0.0.1:8000/v1/speaker/pending/confirm
curl -X POST -F 'candidate_id=meeting-123:zhang-san' \
  http://127.0.0.1:8000/v1/speaker/pending/reject

# 列表 / 删除
curl http://127.0.0.1:8000/v1/speaker/speakers
curl -X DELETE 'http://127.0.0.1:8000/v1/speaker/speakers?person_id=zhang-san'
```

`enroll` 返回的 `consistency` 是新样本与已有样本平均向量的相似度：低于 0.5 会带
`warning`，说明这段可能不是同一人/同一设备，建议重录而不是硬加进去。

`diarize` 返回 `clusters`、`segments`、`matched`、`enrolled`、
`enroll_reason` 和 `pending_enrollments`。直接调用时 `enroll=true` 仍会立即写入
（兼容旧调用）；会议流程使用 `pending_enroll=true`，因此 `enrolled` 为 false，
样本只出现在 `pending_enrollments` 里。`enroll_reason` 会说明为什么没有学习，
例如 `not_confirmed_attendee`、`score_below_enroll_threshold`、`ambiguous_match`、
`cluster_too_short`、`already_learned`、`max_samples`。

## 运维

- 声纹模型：`~/workdash/asr-models/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`
- 分离模型：`~/workdash/asr-models/speaker/sherpa-onnx-pyannote-segmentation-3-0/model.onnx`
- 与 ASR 一样按需加载，空闲 `IDLE_UNLOAD_SECONDS`（默认 900 秒）后释放内存。
- `server.py` 以只读方式挂进容器，改完 `docker compose restart local-asr` 即可生效，
  不需要重建镜像。
- 健康检查：`curl http://127.0.0.1:8000/health`，看 `speaker_loaded` /
  `speaker_model_present` / `segmentation_model_present` / `diarizer_loaded` /
  `voiceprint_file_present`。
