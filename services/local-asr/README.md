# local-asr

本地语音侧车：ASR（SenseVoice-small）+ 声纹（CAM++）+ 说话人分离
（pyannote segmentation），sherpa-onnx 推理，无 torch。

- `POST /asr`：原始音频 body，返回 `{"text", "elapsed_sec"}`
- `POST /v1/audio/transcriptions`：OpenAI 兼容，给 Magpie 用
- `/v1/speaker/*`：声纹录入/验证/识别/会议 diarization，见 `docs/voiceprint.md`
- `GET /health`：模型是否加载、VAD 是否启用、分离模型是否存在

## 切段

长音频先用 **Silero VAD** 按停顿切成语音段，再逐段解码；没有停顿的长独白由
`VAD_MAX_SPEECH`（默认 30 秒）强制切开。VAD 模型缺失或推理报错时自动回退到
旧的固定 30 秒切片；VAD 判定整段无人声时直接返回 422，不再让模型对着静音
幻觉出「我。」这类短语。

调参现在在**控制台 `/control` → 本地语音侧车**卡片里改：线程、空闲卸载、VAD 开关/阈值/断句静音/单段上限，保存即生效，并写入
`~/workdash/local-asr/settings.json`（容器内 `/data/local-asr/settings.json`，权限 600），重启不丢。改线程数会卸载模型，下一条转写重新加载（约 25 秒）。也可以直接调接口：

```bash
curl -s localhost:8000/v1/settings
curl -s -X PATCH -H 'content-type: application/json' \
  -d '{"num_threads":4,"vad_enabled":false}' localhost:8000/v1/settings
curl -s -X POST localhost:8000/v1/settings/reload
```

环境变量仍是默认值；下面的表用于首次部署（`compose.override.yml`）：

| 变量                       | 默认                      | 作用                          |
| -------------------------- | ------------------------- | ----------------------------- |
| `ASR_VAD`                  | `1`                       | `0` 关闭 VAD，退回固定切片    |
| `VAD_MODEL`                | `/models/silero_vad.onnx` | VAD 模型路径                  |
| `VAD_THRESHOLD`            | `0.5`                     | 越高越不容易被判成语音        |
| `VAD_MIN_SILENCE`          | `0.5`                     | 停顿多久算一段结束            |
| `VAD_MIN_SPEECH`           | `0.25`                    | 短于这个的碎片丢弃            |
| `VAD_MAX_SPEECH`           | `30`                      | 单段上限（秒）                |
| `NUM_THREADS`              | `6`                       | onnxruntime 线程数            |
| `SPEAKER_THRESHOLD`        | `0.62`                    | 1:1 / 1:N 判定阈值            |
| `SPEAKER_ENROLL_THRESHOLD` | `0.75`                    | 会议自动学习的最低匹配分      |
| `SPEAKER_ENROLL_MARGIN`    | `0.08`                    | 会议自动学习与第二名的差距    |
| `MAX_DIARIZE_SECONDS`      | `1800`                    | 会议 diarization 最多处理时长 |

## 模型

- ASR：`~/workdash/asr-models/sherpa-onnx-sense-voice-.../model.int8.onnx`
- VAD：`~/workdash/asr-models/silero_vad.onnx`
- 声纹：`~/workdash/asr-models/speaker/3dspeaker_speech_campplus_...onnx`
- 分离：`~/workdash/asr-models/speaker/sherpa-onnx-pyannote-segmentation-3-0/model.onnx`

模型按需加载，空闲 `IDLE_UNLOAD_SECONDS`（900 秒）后释放；释放后的第一次请求
要重新加载（实测 ~25 秒，6 线程），之后单次转写很快（33 秒音频约 1.7 秒，
RTF ≈ 0.05）。`server.py` 以只读方式挂进容器，改代码 `docker compose restart
local-asr` 即可，不用重建镜像。
