FROM python:3.11-slim

# ffmpeg: universal audio decoding (m4a/mp3/whatever → 16 kHz mono WAV).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir sherpa-onnx==1.13.8 fastapi uvicorn python-multipart

WORKDIR /srv
COPY server.py /srv/server.py

EXPOSE 8000
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
