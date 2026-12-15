# 英语学习中心边车：作业解析 / 确认页 / 批改 / 复习排期 / 听写
# 与 services/local-asr 同一套边车模式：小镜像、无 GPU、只依赖共享的 litellm 网关。
FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      libglib2.0-0 libgl1 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# 听写用的本地 TTS：声音模型直接烘进镜像，运行时不需要外网
RUN python -c "from pathlib import Path; from piper.download_voices import download_voice; \
    d = Path('/opt/piper-voices'); d.mkdir(parents=True, exist_ok=True); \
    download_voice('en_US-lessac-medium', d)"

COPY server.py items.py srs.py dictation.py mastery.py materials.py collect.py brain.py ocr_service.py ./

ENV EC_HOME=/data/english-center
EXPOSE 3030
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "3030", "--timeout-keep-alive", "300"]
