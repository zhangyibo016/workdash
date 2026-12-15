#!/usr/bin/env python3
"""Local ASR sidecar for the WorkDash meeting pipeline.

SenseVoice-small via sherpa-onnx (ONNX runtime, no torch), exposed as a tiny
HTTP service. Designed for a small always-on box:

  * lazy load  — the model is loaded on the first request, not at boot
  * idle unload — after IDLE_UNLOAD_SECONDS with no requests the model is
    dropped and its memory released; the next request reloads it
  * bounded work — input audio is converted to 16 kHz mono float32 PCM via
    ffmpeg and cut at speech boundaries with Silero VAD (falling back to
    fixed 30 s slices when VAD is unavailable or finds nothing), so RAM stays
    flat for hour-long meetings and segments do not end mid-word

It also hosts the voiceprint (speaker verification) endpoints. Those use a
separate CAM++ embedding model, loaded lazily on first use and unloaded on the
same idle timer. Enrolled embeddings live in a JSON file under
VOICEPRINT_DIR so they survive container rebuilds; the file is chmod 600 and
never exposed through the API (only names, sample counts and scores are).
"""

import array
import asyncio
import gc
import json
import os
import subprocess
import tempfile
import threading
import time
import traceback
import uuid

import sherpa_onnx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse

MODEL_DIR = os.environ.get("MODEL_DIR", "/models")
IDLE_UNLOAD_SECONDS = int(os.environ.get("IDLE_UNLOAD_SECONDS", "900"))
NUM_THREADS = int(os.environ.get("NUM_THREADS", "4"))
SLICE_SECONDS = float(os.environ.get("SLICE_SECONDS", "30"))
SAMPLE_RATE = 16000

MODEL_FILE = os.path.join(MODEL_DIR, "model.int8.onnx")
TOKENS_FILE = os.path.join(MODEL_DIR, "tokens.txt")

# VAD: cut long recordings at pauses instead of every SLICE_SECONDS.
# VAD_MAX_SPEECH caps a single segment so a monologue without pauses still gets
# decoded in bounded chunks; 30 s matches SenseVoice's training window, so a
# forced cut is no worse than the old blind slicing.
VAD_MODEL_FILE = os.environ.get("VAD_MODEL", os.path.join(MODEL_DIR, "silero_vad.onnx"))
ASR_VAD_ENABLED = str(os.environ.get("ASR_VAD", "1")).strip().lower() not in {
    "0",
    "false",
    "off",
    "no",
}
VAD_THRESHOLD = float(os.environ.get("VAD_THRESHOLD", "0.5"))
VAD_MIN_SILENCE = float(os.environ.get("VAD_MIN_SILENCE", "0.5"))
VAD_MIN_SPEECH = float(os.environ.get("VAD_MIN_SPEECH", "0.25"))
VAD_MAX_SPEECH = float(os.environ.get("VAD_MAX_SPEECH", "30"))

# Runtime-tunable settings, editable from the WorkDash console (/control).
# Defaults come from env; a JSON file in SETTINGS_DIR overrides them and
# survives container rebuilds. Changing num_threads unloads the ASR model so
# the next request reloads it with the new thread count.
SETTINGS_DIR = os.environ.get("SETTINGS_DIR", "/data/local-asr")
SETTINGS_FILE = os.environ.get("SETTINGS_FILE", os.path.join(SETTINGS_DIR, "settings.json"))

DEFAULT_SETTINGS = {
    "num_threads": NUM_THREADS,
    "idle_unload_seconds": IDLE_UNLOAD_SECONDS,
    "vad_enabled": ASR_VAD_ENABLED,
    "vad_threshold": VAD_THRESHOLD,
    "vad_min_silence": VAD_MIN_SILENCE,
    "vad_min_speech": VAD_MIN_SPEECH,
    "vad_max_speech": VAD_MAX_SPEECH,
}

# key: (type, min, max)
SETTINGS_BOUNDS = {
    "num_threads": (int, 1, 8),
    "idle_unload_seconds": (int, 0, 86400),
    "vad_enabled": (bool, None, None),
    "vad_threshold": (float, 0.05, 0.95),
    "vad_min_silence": (float, 0.1, 3.0),
    "vad_min_speech": (float, 0.05, 3.0),
    "vad_max_speech": (float, 5.0, 60.0),
}


def _validated_setting(key, value):
    kind, low, high = SETTINGS_BOUNDS[key]
    if kind is bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)) and value in (0, 1):
            return bool(value)
        raise ValueError(f"{key} must be a boolean")
    if kind is int:
        if isinstance(value, bool):
            raise ValueError(f"{key} must be an integer")
        try:
            number = int(value)
        except (TypeError, ValueError):
            raise ValueError(f"{key} must be an integer") from None
    else:
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise ValueError(f"{key} must be a number") from None
    if number < low or number > high:
        raise ValueError(f"{key} must be between {low} and {high}")
    return number


def _load_settings_file():
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        print(f"[local-asr] settings file ignored ({exc})", flush=True)
        return {}
    if not isinstance(raw, dict):
        print("[local-asr] settings file ignored (not an object)", flush=True)
        return {}
    clean = {}
    for key, value in raw.items():
        if key not in SETTINGS_BOUNDS:
            continue
        try:
            clean[key] = _validated_setting(key, value)
        except ValueError as exc:
            print(f"[local-asr] setting ignored: {exc}", flush=True)
    return clean


def _save_settings_file(settings):
    os.makedirs(SETTINGS_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=SETTINGS_DIR, prefix=".settings-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(settings, f, ensure_ascii=False, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, SETTINGS_FILE)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


_settings = {**DEFAULT_SETTINGS, **_load_settings_file()}

# Voiceprint (speaker verification) settings.
SPEAKER_MODEL_FILE = os.environ.get(
    "SPEAKER_MODEL",
    os.path.join(MODEL_DIR, "speaker", "3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"),
)
SEGMENTATION_MODEL_FILE = os.environ.get(
    "SEGMENTATION_MODEL",
    os.path.join(
        MODEL_DIR,
        "speaker",
        "sherpa-onnx-pyannote-segmentation-3-0",
        "model.onnx",
    ),
)
VOICEPRINT_DIR = os.environ.get("VOICEPRINT_DIR", "/data/voiceprints")
VOICEPRINT_FILE = os.environ.get(
    "VOICEPRINT_FILE", os.path.join(VOICEPRINT_DIR, "voiceprints.json")
)
# Meeting diarization may only *propose* a sample. The centroid waits here until
# the user confirms it in the meeting drawer, so a guessed match never becomes a
# permanent biometric record on its own.
PENDING_FILE = os.environ.get(
    "VOICEPRINT_PENDING_FILE", os.path.join(VOICEPRINT_DIR, "pending.json")
)
PENDING_TTL_DAYS = float(os.environ.get("VOICEPRINT_PENDING_TTL_DAYS", "7"))
SPEAKER_THRESHOLD = float(os.environ.get("SPEAKER_THRESHOLD", "0.62"))
# Automatic meeting extraction is deliberately stricter than ad-hoc verify:
# a wrong sample permanently pollutes a person's centroid.
SPEAKER_ENROLL_THRESHOLD = float(
    os.environ.get("SPEAKER_ENROLL_THRESHOLD", "0.75")
)
SPEAKER_ENROLL_MARGIN = float(os.environ.get("SPEAKER_ENROLL_MARGIN", "0.08"))
EMBED_WINDOW_SECONDS = float(os.environ.get("EMBED_WINDOW_SECONDS", "4"))
MAX_SPEAKER_SECONDS = float(os.environ.get("MAX_SPEAKER_SECONDS", "60"))
MIN_SPEAKER_SECONDS = float(os.environ.get("MIN_SPEAKER_SECONDS", "1"))
MAX_ENROLL_SAMPLES = int(os.environ.get("MAX_ENROLL_SAMPLES", "10"))
MAX_DIARIZE_SECONDS = float(os.environ.get("MAX_DIARIZE_SECONDS", "1800"))
MIN_DIARIZE_CLUSTER_SECONDS = float(
    os.environ.get("MIN_DIARIZE_CLUSTER_SECONDS", "8")
)

app = FastAPI()


@app.exception_handler(Exception)
async def unhandled_error(request: Request, exc: Exception):
    """Surface the failure instead of Starlette's opaque "Internal Server Error".

    The meeting pipeline puts the response body into the job error, so a short
    detail here is what the user sees in the recording summary.
    """
    detail = f"{type(exc).__name__}: {exc}"
    print(f"[local-asr] unhandled error on {request.url.path}: {detail}", flush=True)
    traceback.print_exc()
    return JSONResponse(status_code=500, content={"detail": detail[:500]})


_state = {
    "recognizer": None,
    "loaded_at": None,
    "last_used": None,
    "lock": threading.Lock(),
    "loads": 0,
    "unloads": 0,
    "speaker": None,
    "speaker_loaded_at": None,
    "speaker_last_used": None,
    "speaker_loads": 0,
    "speaker_unloads": 0,
    "diarizer": None,
    "diarizer_key": None,
    "diarizer_loaded_at": None,
    "diarizer_last_used": None,
    "diarizer_loads": 0,
    "diarizer_unloads": 0,
}

# Serializes voiceprint file reads/writes. Separate from _state["lock"] because
# embedding work is slow and must not block ASR requests.
_vp_lock = threading.RLock()
# Serializes ASR model load + decode. Heavy work runs in worker threads so the
# event loop stays responsive (health/settings/voiceprint UI) during a long
# meeting transcription or a cold model load.
_asr_lock = threading.Lock()
# The diarizer is expensive to build and holds an embedding extractor of its
# own. Serialize construction/use so a second meeting cannot reload it midway.
_diarizer_lock = threading.Lock()


def _load() -> None:
    if not (os.path.exists(MODEL_FILE) and os.path.exists(TOKENS_FILE)):
        raise RuntimeError(
            f"model files missing in {MODEL_DIR} (need model.int8.onnx + tokens.txt)"
        )
    _state["recognizer"] = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=MODEL_FILE,
        tokens=TOKENS_FILE,
        num_threads=_settings["num_threads"],
        use_itn=True,
    )
    _state["loaded_at"] = time.time()
    _state["loads"] += 1
    print(f"[local-asr] model loaded (load #{_state['loads']})", flush=True)


def _unload() -> None:
    _state["recognizer"] = None
    gc.collect()
    _state["unloads"] += 1
    print(f"[local-asr] model unloaded after idle (unload #{_state['unloads']})", flush=True)


def _load_speaker() -> None:
    if not os.path.exists(SPEAKER_MODEL_FILE):
        raise RuntimeError(
            f"speaker embedding model missing: {SPEAKER_MODEL_FILE} "
            "(expected a CAM++/WeSpeaker ONNX file)"
        )
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=SPEAKER_MODEL_FILE,
        num_threads=_settings["num_threads"],
        debug=False,
        provider="cpu",
    )
    if not config.validate():
        raise RuntimeError(f"invalid speaker embedding model: {SPEAKER_MODEL_FILE}")
    _state["speaker"] = sherpa_onnx.SpeakerEmbeddingExtractor(config)
    _state["speaker_loaded_at"] = time.time()
    _state["speaker_loads"] += 1
    print(
        f"[local-asr] speaker model loaded (load #{_state['speaker_loads']}, "
        f"dim={_state['speaker'].dim})",
        flush=True,
    )


def _unload_speaker() -> None:
    _state["speaker"] = None
    gc.collect()
    _state["speaker_unloads"] += 1
    print(
        "[local-asr] speaker model unloaded after idle "
        f"(unload #{_state['speaker_unloads']})",
        flush=True,
    )


def _diarizer_config(num_clusters: int, cluster_threshold: float):
    if not os.path.exists(SEGMENTATION_MODEL_FILE):
        raise RuntimeError(
            f"speaker segmentation model missing: {SEGMENTATION_MODEL_FILE}"
        )
    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
                model=SEGMENTATION_MODEL_FILE,
                window_shift_ratio=0.1,
            ),
            num_threads=_settings["num_threads"],
            debug=False,
            provider="cpu",
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=SPEAKER_MODEL_FILE,
            num_threads=_settings["num_threads"],
            debug=False,
            provider="cpu",
        ),
        clustering=sherpa_onnx.FastClusteringConfig(
            num_clusters=num_clusters,
            threshold=cluster_threshold,
        ),
        min_duration_on=0.3,
        min_duration_off=0.5,
    )
    if not config.validate():
        raise RuntimeError("invalid speaker diarization config")
    return config


def _unload_diarizer() -> None:
    _state["diarizer"] = None
    _state["diarizer_key"] = None
    gc.collect()
    _state["diarizer_unloads"] += 1
    print(
        "[local-asr] diarizer unloaded after idle "
        f"(unload #{_state['diarizer_unloads']})",
        flush=True,
    )


def _get_diarizer(num_clusters: int, cluster_threshold: float):
    key = (int(num_clusters), round(float(cluster_threshold), 4))
    with _diarizer_lock:
        if _state["diarizer"] is None or _state["diarizer_key"] != key:
            if _state["diarizer"] is not None:
                _unload_diarizer()
            _state["diarizer"] = sherpa_onnx.OfflineSpeakerDiarization(
                _diarizer_config(*key)
            )
            _state["diarizer_key"] = key
            _state["diarizer_loaded_at"] = time.time()
            _state["diarizer_loads"] += 1
            print(
                "[local-asr] diarizer loaded "
                f"(load #{_state['diarizer_loads']}, clusters={key[0]}, "
                f"threshold={key[1]})",
                flush=True,
            )
        _state["diarizer_last_used"] = time.time()
        return _state["diarizer"]


def _idle_watcher() -> None:
    while True:
        time.sleep(60)
        with _state["lock"]:
            if (
                _state["recognizer"] is not None
                and _state["last_used"] is not None
                and time.time() - _state["last_used"] > _settings["idle_unload_seconds"]
            ):
                _unload()
            if (
                _state["speaker"] is not None
                and _state["speaker_last_used"] is not None
                and time.time() - _state["speaker_last_used"] > _settings["idle_unload_seconds"]
            ):
                _unload_speaker()
            if (
                _state["diarizer"] is not None
                and _state["diarizer_last_used"] is not None
                and time.time() - _state["diarizer_last_used"] > _settings["idle_unload_seconds"]
            ):
                _unload_diarizer()


threading.Thread(target=_idle_watcher, daemon=True).start()


def _get_recognizer() -> sherpa_onnx.OfflineRecognizer:
    with _state["lock"]:
        if _state["recognizer"] is None:
            _load()
        _state["last_used"] = time.time()
        return _state["recognizer"]


def _to_pcm_f32(src_path: str, max_seconds: float | None = None) -> str:
    """Any audio/video input → 16 kHz mono float32 PCM on disk (ffmpeg handles it all).

    Float32 rather than WAV because sherpa-onnx wants normalized samples in
    [-1, 1]; a raw stream lets us read slices straight into ``array('f')``
    without numpy and without the ``wave`` module (which cannot read float
    WAV files).

    ``max_seconds`` caps the decode. Meeting diarization uses it so a 3-hour
    upload cannot consume unbounded memory/CPU; transcription leaves it unset.
    """
    out = tempfile.NamedTemporaryFile(suffix=".pcm", delete=False)
    out.close()
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", src_path,
    ]
    if max_seconds and max_seconds > 0:
        command += ["-t", f"{max_seconds:.3f}"]
    command += [
        "-ac", "1", "-ar", str(SAMPLE_RATE),
        "-f", "f32le", "-acodec", "pcm_f32le", out.name,
    ]
    subprocess.run(command, check=True)
    return out.name


def _decode_pcm_fixed(path: str, recognizer, with_segments: bool = False):
    """Legacy path: fixed-size slices, no VAD. Used as a fallback."""
    slice_seconds = float(SLICE_SECONDS)
    slice_bytes = int(slice_seconds * SAMPLE_RATE) * 4  # 4 bytes per f32 sample

    texts = []
    segments = []
    offset = 0.0
    with open(path, "rb") as f:
        while True:
            raw = f.read(slice_bytes)
            if not raw:
                break
            raw = raw[: len(raw) - (len(raw) % 4)]
            if not raw:
                break
            samples = array.array("f")
            samples.frombytes(raw)
            span = len(samples) / SAMPLE_RATE

            stream = recognizer.create_stream()
            stream.accept_waveform(SAMPLE_RATE, samples)
            recognizer.decode_stream(stream)
            text = (stream.result.text or "").strip()
            if text:
                texts.append(text)
                segments.append(
                    {
                        "start": round(offset, 2),
                        "end": round(offset + span, 2),
                        "text": text,
                    }
                )
            offset += span
    if with_segments:
        return "".join(texts), segments
    return "".join(texts)


def _decode_one(recognizer, samples) -> str:
    stream = recognizer.create_stream()
    stream.accept_waveform(SAMPLE_RATE, samples)
    recognizer.decode_stream(stream)
    return (stream.result.text or "").strip()


def _vad_config():
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = VAD_MODEL_FILE
    config.silero_vad.threshold = _settings["vad_threshold"]
    config.silero_vad.min_silence_duration = _settings["vad_min_silence"]
    config.silero_vad.min_speech_duration = _settings["vad_min_speech"]
    config.silero_vad.max_speech_duration = _settings["vad_max_speech"]
    config.silero_vad.window_size = 512
    config.sample_rate = SAMPLE_RATE
    config.num_threads = 1
    config.provider = "cpu"
    config.debug = False
    return config


def _decode_pcm_vad(path: str, recognizer, with_segments: bool = False):
    """Cut the PCM stream at speech boundaries, then decode each segment.

    VAD also drops silence, so an hour-long recording with pauses spends far
    less time inside the acoustic model than blind slicing would. The VAD
    reports each segment's start as a cumulative sample index, which lets the
    meeting pipeline line transcript turns up with diarization clusters.
    """
    config = _vad_config()
    if not config.validate():
        raise RuntimeError(f"invalid VAD model: {VAD_MODEL_FILE}")

    vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)
    window = max(1, int(config.silero_vad.window_size))
    window_bytes = window * 4
    texts = []
    segments = []

    def drain() -> None:
        while not vad.empty():
            segment = vad.front
            text = _decode_one(recognizer, segment.samples)
            if text:
                texts.append(text)
                start = max(0.0, float(segment.start) / SAMPLE_RATE)
                segments.append(
                    {
                        "start": round(start, 2),
                        "end": round(start + len(segment.samples) / SAMPLE_RATE, 2),
                        "text": text,
                    }
                )
            vad.pop()

    with open(path, "rb") as f:
        while True:
            raw = f.read(window_bytes)
            if not raw:
                break
            raw = raw[: len(raw) - (len(raw) % 4)]
            if not raw:
                break
            samples = array.array("f")
            samples.frombytes(raw)
            vad.accept_waveform(samples)
            drain()

    vad.flush()
    drain()
    if with_segments:
        return "".join(texts), segments
    return "".join(texts)


def _decode_pcm(path: str, recognizer, with_segments: bool = False):
    """Prefer VAD segmentation; fall back to fixed slices only if VAD breaks.

    An empty VAD result is trusted: it means the clip really has no speech, and
    running the fixed slicer on silence makes SenseVoice hallucinate short
    phrases ("我。"), which then pollute meeting notes.
    """
    if _settings["vad_enabled"] and os.path.exists(VAD_MODEL_FILE):
        try:
            return _decode_pcm_vad(path, recognizer, with_segments=with_segments)
        except Exception as exc:  # noqa: BLE001 — never fail a job over VAD
            print(f"[local-asr] VAD segmentation failed, using fixed slices: {exc}", flush=True)
    return _decode_pcm_fixed(path, recognizer, with_segments=with_segments)


def _transcribe_file(src_path: str, with_segments: bool = False):
    """Convert + decode one audio file. Blocking; call from a worker thread."""
    pcm_path = _to_pcm_f32(src_path)
    try:
        with _asr_lock:
            recognizer = _get_recognizer()
            decoded = _decode_pcm(pcm_path, recognizer, with_segments=with_segments)
    finally:
        try:
            os.unlink(pcm_path)
        except OSError:
            pass
    with _state["lock"]:
        _state["last_used"] = time.time()
    return decoded


def _transcribe_bytes(data: bytes) -> str:
    """Transcribe one uploaded audio blob, reusing the same ffmpeg + slicing path."""
    if not data:
        raise HTTPException(status_code=400, detail="empty request body")
    tmp_in = tempfile.NamedTemporaryFile(suffix=".upload", delete=False)
    try:
        tmp_in.write(data)
        tmp_in.close()
        text = _transcribe_file(tmp_in.name)
    finally:
        try:
            os.unlink(tmp_in.name)
        except OSError:
            pass
    if not text:
        raise HTTPException(status_code=422, detail="no speech recognized in audio")
    return text


# ---------------------------------------------------------------------------
# Voiceprint: speaker embedding + enrollment store
# ---------------------------------------------------------------------------


def _get_speaker():
    with _state["lock"]:
        if _state["speaker"] is None:
            _load_speaker()
        _state["speaker_last_used"] = time.time()
        return _state["speaker"]


def _l2(vec):
    norm = sum(v * v for v in vec) ** 0.5
    if norm <= 0:
        raise HTTPException(status_code=422, detail="empty speaker embedding")
    return [v / norm for v in vec]


def _cosine(a, b):
    return sum(x * y for x, y in zip(a, b))


def _centroid(vectors):
    return _l2([sum(col) / len(vectors) for col in zip(*vectors)])


def _read_pcm_samples(path: str, max_seconds: float | None = None):
    limit = MAX_SPEAKER_SECONDS if max_seconds is None else max_seconds
    max_bytes = int(limit * SAMPLE_RATE) * 4
    with open(path, "rb") as f:
        raw = f.read(max_bytes)
    raw = raw[: len(raw) - (len(raw) % 4)]
    samples = array.array("f")
    samples.frombytes(raw)
    return samples


def _embed_samples(extractor, samples):
    """Average L2-normalized embeddings over fixed windows.

    One long clip is a poor unit for CAM++: background noise in any part drags
    the mean around. Windowing keeps a cough or a door slam from dominating.
    """
    window = max(1, int(EMBED_WINDOW_SECONDS * SAMPLE_RATE))
    min_len = max(1, int(MIN_SPEAKER_SECONDS * SAMPLE_RATE))
    vectors = []
    for start in range(0, len(samples), window):
        part = samples[start : start + window]
        if len(part) < min_len and vectors:
            continue
        stream = extractor.create_stream()
        stream.accept_waveform(SAMPLE_RATE, part)
        stream.input_finished()
        if not extractor.is_ready(stream):
            continue
        vectors.append(_l2(extractor.compute(stream)))
    if not vectors:
        raise HTTPException(
            status_code=422,
            detail=f"audio too short or silent (need >= {MIN_SPEAKER_SECONDS:g}s of speech)",
        )
    return _centroid(vectors)


def _embed_upload(data: bytes):
    if not data:
        raise HTTPException(status_code=400, detail="empty request body")
    extractor = _get_speaker()
    tmp_in = tempfile.NamedTemporaryFile(suffix=".upload", delete=False)
    pcm_path = None
    try:
        tmp_in.write(data)
        tmp_in.close()
        pcm_path = _to_pcm_f32(tmp_in.name)
        samples = _read_pcm_samples(pcm_path)
    finally:
        for path in (tmp_in.name, pcm_path):
            if path:
                try:
                    os.unlink(path)
                except OSError:
                    pass
    duration = len(samples) / SAMPLE_RATE
    if duration < MIN_SPEAKER_SECONDS:
        raise HTTPException(
            status_code=422,
            detail=f"audio too short ({duration:.1f}s, need >= {MIN_SPEAKER_SECONDS:g}s)",
        )
    embedding = _embed_samples(extractor, samples)
    with _state["lock"]:
        _state["speaker_last_used"] = time.time()
    return embedding, duration


def _load_store():
    if not os.path.exists(VOICEPRINT_FILE):
        return {"version": 2, "speakers": {}}
    try:
        with open(VOICEPRINT_FILE, "r", encoding="utf-8") as f:
            store = json.load(f)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=500, detail=f"voiceprint store unreadable: {exc}"
        ) from exc
    store.setdefault("version", 1)
    store.setdefault("speakers", {})
    # v1 keyed records by free-text name. v2 keys by the canonical people-note
    # slug; migrate in memory so existing enrollment survives the upgrade.
    if int(store.get("version") or 1) < 2:
        for person_id, rec in store["speakers"].items():
            rec.setdefault("person_id", person_id)
            rec.setdefault("display_name", person_id)
            rec.setdefault("samples_meta", [])
        store["version"] = 2
    return store


def _save_store(store):
    os.makedirs(VOICEPRINT_DIR, mode=0o700, exist_ok=True)
    try:
        os.chmod(VOICEPRINT_DIR, 0o700)
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(dir=VOICEPRINT_DIR, prefix=".voiceprints-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(store, f, ensure_ascii=False, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, VOICEPRINT_FILE)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def _load_pending():
    if not os.path.exists(PENDING_FILE):
        return {"version": 1, "entries": {}}
    try:
        with open(PENDING_FILE, "r", encoding="utf-8") as f:
            pending = json.load(f)
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=500, detail=f"pending voiceprint store unreadable: {exc}"
        ) from exc
    pending.setdefault("version", 1)
    pending.setdefault("entries", {})
    return pending


def _save_pending(pending):
    os.makedirs(VOICEPRINT_DIR, mode=0o700, exist_ok=True)
    try:
        os.chmod(VOICEPRINT_DIR, 0o700)
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(dir=VOICEPRINT_DIR, prefix=".pending-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(pending, f, ensure_ascii=False, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, PENDING_FILE)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def _prune_pending(pending):
    """Drop expired proposals so unconfirmed centroids do not accumulate."""
    cutoff = time.time() - PENDING_TTL_DAYS * 86400
    entries = pending["entries"]
    expired = [
        key
        for key, entry in entries.items()
        if float(entry.get("created_ts") or 0) < cutoff
    ]
    for key in expired:
        del entries[key]
    return bool(expired)


def _pending_public(entry):
    return {
        "candidate_id": entry.get("candidate_id"),
        "source_id": entry.get("source_id"),
        "person_id": entry.get("person_id"),
        "display_name": entry.get("display_name"),
        "score": entry.get("score"),
        "margin": entry.get("margin"),
        "duration_seconds": entry.get("duration_sec"),
        "file": entry.get("file"),
        "cluster": entry.get("cluster"),
        "start": entry.get("start"),
        "end": entry.get("end"),
        "reason": entry.get("reason") or "match",
        "confidence": entry.get("confidence") or "high",
        "created_at": entry.get("created_at"),
    }


def _speaker_summary(person_id, rec):
    return {
        "person_id": rec.get("person_id") or person_id,
        # `name` stays for older clients; new clients should use person_id.
        "name": rec.get("person_id") or person_id,
        "display_name": rec.get("display_name") or person_id,
        "samples": len(rec.get("embeddings") or []),
        "created_at": rec.get("created_at"),
        "updated_at": rec.get("updated_at"),
        "last_duration_sec": rec.get("last_duration_sec"),
        "last_source": rec.get("last_source"),
    }


def _person_key(value) -> str:
    key = str(value or "").strip()
    if not key:
        raise HTTPException(status_code=400, detail="person_id is required")
    if len(key) > 80 or "/" in key or "\\" in key:
        raise HTTPException(status_code=400, detail="invalid person_id")
    return key


def _find_record(store, key):
    """Resolve by canonical id or display name, including legacy records."""
    wanted = str(key or "").strip().lower()
    if not wanted:
        return None, None
    for person_id, rec in store["speakers"].items():
        if str(person_id).lower() == wanted:
            return person_id, rec
        if str(rec.get("display_name") or "").strip().lower() == wanted:
            return person_id, rec
    return None, None


def _append_embedding(rec, embedding, *, source, duration_sec=None, source_id=None):
    embeddings = rec.setdefault("embeddings", [])
    if len(embeddings) >= MAX_ENROLL_SAMPLES:
        return False
    embeddings.append(embedding)
    rec.setdefault("samples_meta", []).append(
        {
            "source": source,
            "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "duration_sec": round(duration_sec, 2) if duration_sec else None,
            "source_id": source_id,
        }
    )
    rec["last_source"] = source
    if duration_sec:
        rec["last_duration_sec"] = round(duration_sec, 2)
    return True


@app.get("/v1/speaker/speakers")
def list_speakers():
    with _vp_lock:
        store = _load_store()
    rows = [_speaker_summary(n, r) for n, r in store["speakers"].items()]
    rows.sort(key=lambda r: r.get("updated_at") or "", reverse=True)
    return {
        "speakers": rows,
        "threshold": SPEAKER_THRESHOLD,
        "model_loaded": _state["speaker"] is not None,
        "max_samples": MAX_ENROLL_SAMPLES,
    }


@app.delete("/v1/speaker/speakers")
def delete_speaker(person_id: str = "", name: str = ""):
    key = _person_key(person_id or name)
    with _vp_lock:
        store = _load_store()
        resolved, rec = _find_record(store, key)
        if rec is None:
            raise HTTPException(status_code=404, detail=f"unknown speaker: {key}")
        del store["speakers"][resolved]
        _save_store(store)
    return {
        "ok": True,
        "person_id": resolved,
        "name": resolved,
        "deleted": True,
    }


@app.post("/v1/speaker/enroll")
async def enroll_speaker(
    file: UploadFile = File(...),
    person_id: str = Form(""),
    name: str = Form(""),
    display_name: str = Form(""),
    replace: bool = Form(False),
):
    """Append one recording to a people-linked voiceprint (or start a new one)."""
    key = _person_key(person_id or name)
    display = (display_name or "").strip() or key
    if len(display) > 80:
        raise HTTPException(status_code=400, detail="display_name too long")

    data = await file.read()
    embedding, duration = await asyncio.to_thread(_embed_upload, data)
    now = time.strftime("%Y-%m-%dT%H:%M:%S%z")

    with _vp_lock:
        store = _load_store()
        rec = store["speakers"].get(key)
        created = False
        if rec is None or replace:
            rec = {
                "person_id": key,
                "display_name": display,
                "created_at": now,
                "embeddings": [],
                "samples_meta": [],
            }
            store["speakers"][key] = rec
            created = True
        rec["person_id"] = key
        rec["display_name"] = display
        embeddings = rec.setdefault("embeddings", [])
        if len(embeddings) >= MAX_ENROLL_SAMPLES:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"{display} already has {len(embeddings)} samples "
                    f"(max {MAX_ENROLL_SAMPLES}); delete it first to re-enroll"
                ),
            )
        consistency = None
        if embeddings:
            consistency = round(_cosine(embedding, _centroid(embeddings)), 4)
        _append_embedding(
            rec,
            embedding,
            source="manual",
            duration_sec=duration,
        )
        rec["updated_at"] = now
        _save_store(store)

    return {
        "ok": True,
        "person_id": key,
        # Backwards-compatible aliases for older UI builds.
        "name": key,
        "display_name": display,
        "created": created,
        "samples": len(embeddings),
        "duration_sec": round(duration, 2),
        "consistency": consistency,
        "warning": (
            "这一段的声纹和已有样本差得比较多，确认是同一个人、同一设备再说"
            if consistency is not None and consistency < 0.5
            else None
        ),
    }


@app.post("/v1/speaker/verify")
async def verify_speaker(
    file: UploadFile = File(...),
    person_id: str = Form(""),
    name: str = Form(""),
    threshold: float = Form(0.0),
):
    """1:1 check: does this recording match the enrolled person?"""
    key = _person_key(person_id or name)
    with _vp_lock:
        store = _load_store()
        resolved, rec = _find_record(store, key)
        if rec is None or not rec.get("embeddings"):
            raise HTTPException(status_code=404, detail=f"no voiceprint enrolled for {key}")
        centroid = _centroid(rec["embeddings"])
        display = rec.get("display_name") or resolved

    data = await file.read()
    embedding, duration = await asyncio.to_thread(_embed_upload, data)
    score = _cosine(embedding, centroid)
    effective = threshold if threshold and threshold > 0 else SPEAKER_THRESHOLD
    return {
        "ok": True,
        "person_id": resolved,
        "name": resolved,
        "display_name": display,
        "score": round(score, 4),
        "threshold": effective,
        "match": score >= effective,
        "duration_sec": round(duration, 2),
        "samples": len(rec["embeddings"]),
    }


def _match_store(store, embedding, threshold, person_ids=None):
    """Score one embedding against enrolled centroids, best first.

    ``person_ids`` narrows the candidate set. Meetings pass the confirmed
    attendees (+ the user themself), so a voice is never attributed to somebody
    who was not supposed to be in the room.
    """
    allowed = {str(value) for value in person_ids} if person_ids else None
    rows = []
    for person_id, rec in store["speakers"].items():
        if not rec.get("embeddings"):
            continue
        if allowed is not None and person_id not in allowed:
            continue
        score = _cosine(embedding, _centroid(rec["embeddings"]))
        rows.append(
            {
                "person_id": person_id,
                "display_name": rec.get("display_name") or person_id,
                "score": score,
            }
        )
    rows.sort(key=lambda row: row["score"], reverse=True)
    best = rows[0] if rows else None
    second = rows[1] if len(rows) > 1 else None
    return rows, best, second


@app.post("/v1/speaker/identify")
async def identify_speaker(
    file: UploadFile = File(...),
    threshold: float = Form(0.0),
):
    """1:N check: which enrolled person does this recording sound like?"""
    with _vp_lock:
        store = _load_store()
    if not any(r.get("embeddings") for r in store["speakers"].values()):
        raise HTTPException(status_code=404, detail="no speakers enrolled yet")

    data = await file.read()
    embedding, duration = await asyncio.to_thread(_embed_upload, data)
    scored, best, second = _match_store(store, embedding, threshold)
    best_score = best["score"] if best else 0.0
    effective = threshold if threshold and threshold > 0 else SPEAKER_THRESHOLD
    margin = best_score - (second["score"] if second else 0.0)
    return {
        "ok": True,
        "person_id": best["person_id"] if best_score >= effective else None,
        "name": best["person_id"] if best_score >= effective else None,
        "display_name": best["display_name"] if best_score >= effective else None,
        "best": best["person_id"] if best else None,
        "best_display_name": best["display_name"] if best else None,
        "score": round(best_score, 4),
        "margin": round(margin, 4),
        "threshold": effective,
        "match": best_score >= effective,
        "candidates": [
            {
                "person_id": row["person_id"],
                "name": row["person_id"],
                "display_name": row["display_name"],
                "score": round(row["score"], 4),
            }
            for row in scored[:5]
        ],
        "duration_sec": round(duration, 2),
    }


def _allowed_ids(raw: str):
    text = str(raw or "").strip()
    if not text:
        return set()
    if text.startswith("["):
        try:
            rows = json.loads(text)
            if isinstance(rows, list):
                return {str(row).strip() for row in rows if str(row).strip()}
        except ValueError:
            pass
    return {part.strip() for part in text.split(",") if part.strip()}


@app.post("/v1/speaker/diarize")
async def diarize_speaker(
    request: Request,
    num_speakers: int = -1,
    cluster_threshold: float = 0.7,
    enroll: bool = False,
    allowed_person_ids: str = "",
    match_person_ids: str = "",
    self_person_ids: str = "",
    pending_enroll: bool = False,
    min_cluster_seconds: float = 0.0,
    source_id: str = "",
):
    """Diarize one meeting recording and optionally propose voiceprint samples.

    Matching can be scoped with ``match_person_ids`` (meetings pass the
    confirmed attendees + the user themself), so a voice is never attributed to
    somebody outside the room. ``enroll=true`` still writes a sample
    immediately for direct API callers; the meeting pipeline instead uses
    ``pending_enroll=true``, which stores the centroid as a proposal until the
    user confirms it. Unknown clusters are returned as candidates only and are
    never guessed into someone's biometric record.
    """
    if num_speakers == 0:
        num_speakers = -1
    num_speakers = max(-1, min(int(num_speakers), 20))
    threshold = float(cluster_threshold or 0.7)
    if threshold <= 0:
        threshold = 0.7
    min_seconds = float(min_cluster_seconds or MIN_DIARIZE_CLUSTER_SECONDS)
    allowed = _allowed_ids(allowed_person_ids)
    match_scope = _allowed_ids(match_person_ids)
    self_ids = _allowed_ids(self_person_ids)

    tmp_in = tempfile.NamedTemporaryFile(suffix=".upload", delete=False)
    try:
        async for chunk in request.stream():
            tmp_in.write(chunk)
        tmp_in.close()
        if os.path.getsize(tmp_in.name) == 0:
            raise HTTPException(status_code=400, detail="empty request body")
        # Diarization can run for minutes; keep the event loop free.
        return await asyncio.to_thread(
            _diarize_file,
            tmp_in.name,
            num_speakers,
            threshold,
            enroll,
            allowed,
            match_scope,
            self_ids,
            pending_enroll,
            min_seconds,
            source_id,
        )
    finally:
        try:
            os.unlink(tmp_in.name)
        except OSError:
            pass


def _diarize_file(
    tmp_name,
    num_speakers,
    threshold,
    enroll,
    allowed,
    match_scope,
    self_ids,
    pending_enroll,
    min_seconds,
    source_id,
):
    """Blocking diarization body; runs in a worker thread."""
    pcm_path = None
    try:
        pcm_path = _to_pcm_f32(tmp_name, max_seconds=MAX_DIARIZE_SECONDS)
        samples = _read_pcm_samples(pcm_path, max_seconds=MAX_DIARIZE_SECONDS)
    finally:
        if pcm_path:
            try:
                os.unlink(pcm_path)
            except OSError:
                pass

    if not len(samples):
        raise HTTPException(status_code=422, detail="no audio decoded")
    audio_seconds = len(samples) / SAMPLE_RATE
    if audio_seconds < MIN_SPEAKER_SECONDS:
        raise HTTPException(
            status_code=422,
            detail=f"audio too short ({audio_seconds:.1f}s)",
        )

    diarizer = _get_diarizer(num_speakers, threshold)
    extractor = _get_speaker()
    with _diarizer_lock:
        result = diarizer.process(samples)
        rows = result.sort_by_start_time()

    cluster_vectors = {}
    cluster_seconds = {}
    segments = []
    for row in rows:
        start = max(0.0, float(row.start))
        end = min(audio_seconds, float(row.end))
        if end - start < 0.2:
            continue
        speaker = int(row.speaker)
        segment = {
            "cluster": speaker,
            "start": round(start, 2),
            "end": round(end, 2),
            "duration": round(end - start, 2),
            "text": str(getattr(row, "text", "") or ""),
        }
        segments.append(segment)
        if end - start < MIN_SPEAKER_SECONDS:
            continue
        part = samples[int(start * SAMPLE_RATE): int(end * SAMPLE_RATE)]
        try:
            vector = _embed_samples(extractor, part)
        except HTTPException:
            continue
        cluster_vectors.setdefault(speaker, []).append(vector)
        cluster_seconds[speaker] = cluster_seconds.get(speaker, 0.0) + (end - start)

    with _vp_lock:
        store = _load_store()

    clusters = []
    cluster_centroids = {}
    for speaker in sorted(cluster_vectors):
        vectors = cluster_vectors[speaker]
        if not vectors:
            continue
        centroid = _centroid(vectors)
        cluster_centroids[speaker] = centroid
        scored, best, second = _match_store(
            store, centroid, SPEAKER_THRESHOLD, match_scope or None
        )
        best_score = best["score"] if best else 0.0
        margin = best_score - (second["score"] if second else 0.0)
        duration = cluster_seconds.get(speaker, 0.0)
        matched = bool(best and best_score >= SPEAKER_THRESHOLD)
        enrolled = False
        enroll_reason = None
        if enroll and matched:
            if best["person_id"] not in allowed:
                enroll_reason = "not_confirmed_attendee"
            elif best_score < SPEAKER_ENROLL_THRESHOLD:
                enroll_reason = "score_below_enroll_threshold"
            elif margin < SPEAKER_ENROLL_MARGIN:
                enroll_reason = "ambiguous_match"
            elif duration < min_seconds:
                enroll_reason = "cluster_too_short"
            else:
                with _vp_lock:
                    current = _load_store()
                    _, rec = _find_record(current, best["person_id"])
                    if rec is None:
                        enroll_reason = "voiceprint_missing"
                    else:
                        already = any(
                            str(meta.get("source_id") or "") == str(source_id or "")
                            and str(meta.get("source") or "") == "meeting"
                            for meta in rec.get("samples_meta") or []
                        )
                        if source_id and already:
                            enroll_reason = "already_learned"
                        elif len(rec.get("embeddings") or []) >= MAX_ENROLL_SAMPLES:
                            enroll_reason = "max_samples"
                        else:
                            _append_embedding(
                                rec,
                                centroid,
                                source="meeting",
                                duration_sec=duration,
                                source_id=source_id or None,
                            )
                            rec["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
                            _save_store(current)
                            enrolled = True
        clusters.append(
            {
                "cluster": speaker,
                "start": round(min(s["start"] for s in segments if s["cluster"] == speaker), 2),
                "end": round(max(s["end"] for s in segments if s["cluster"] == speaker), 2),
                "duration": round(duration, 2),
                "person_id": best["person_id"] if matched else None,
                "display_name": best["display_name"] if matched else None,
                "score": round(best_score, 4),
                "margin": round(margin, 4),
                "matched": matched,
                "enrolled": enrolled,
                "enroll_reason": enroll_reason,
                "candidates": [
                    {
                        "person_id": row["person_id"],
                        "display_name": row["display_name"],
                        "score": round(row["score"], 4),
                    }
                    for row in scored[:5]
                ],
            }
        )

    pending_rows = []
    if pending_enroll:
        # One proposal per person per meeting: pick the strongest cluster, not
        # merely the first one diarization happened to emit.
        proposals = {}
        for cluster in clusters:
            person_id = cluster.get("person_id")
            if not cluster.get("matched") or not person_id:
                continue
            if person_id not in allowed:
                continue
            if cluster["score"] < SPEAKER_ENROLL_THRESHOLD:
                continue
            if cluster["margin"] < SPEAKER_ENROLL_MARGIN:
                continue
            if cluster["duration"] < min_seconds:
                continue
            current = proposals.get(person_id)
            if current is None or (
                cluster["score"],
                cluster["duration"],
            ) > (current["score"], current["duration"]):
                proposals[person_id] = cluster

        # Elimination fallback: exactly one attendee has no detected voice and
        # exactly one clearly-unknown voice remains, while the user themself was
        # heard. That is the only case where the attendee list can attribute a
        # voice without a voiceprint match; it is still a low-confidence
        # proposal that requires confirmation, and two or more unknowns stay
        # blank instead of being paired at random.
        if self_ids:
            matched_ids = {
                cluster["person_id"]
                for cluster in clusters
                if cluster.get("matched") and cluster.get("person_id")
            }
            targets = [
                person_id
                for person_id in allowed
                if person_id not in self_ids and person_id not in matched_ids
            ]
            self_heard = any(
                cluster.get("matched") and cluster.get("person_id") in self_ids
                for cluster in clusters
            )
            unknown = [
                cluster
                for cluster in clusters
                if not cluster.get("matched")
                and cluster["duration"] >= min_seconds
                and cluster["score"] < SPEAKER_THRESHOLD - 0.12
            ]
            # Auto clustering splits one person into several fragments, so
            # "one unknown voice" means one *group* of similar centroids, not
            # one cluster. Otherwise a single attendee could never be matched
            # by elimination.
            unknown_groups = []
            for cluster in unknown:
                vector = cluster_centroids[cluster["cluster"]]
                for group in unknown_groups:
                    if _cosine(vector, group["centroid"]) >= 0.45:
                        group["clusters"].append(cluster)
                        group["centroid"] = _centroid(
                            [
                                cluster_centroids[item["cluster"]]
                                for item in group["clusters"]
                            ]
                        )
                        break
                else:
                    unknown_groups.append(
                        {"clusters": [cluster], "centroid": vector}
                    )
            if (
                self_heard
                and len(targets) == 1
                and len(unknown_groups) == 1
            ):
                target = targets[0]
                best = max(
                    unknown_groups[0]["clusters"],
                    key=lambda cluster: (cluster["score"], cluster["duration"]),
                )
                if target not in proposals:
                    best["reason"] = "elimination"
                    proposals[target] = best

        if proposals:
            with _vp_lock:
                pending = _load_pending()
                _prune_pending(pending)
                for person_id, cluster in proposals.items():
                    candidate_id = (
                        f"{source_id}:{person_id}"
                        if source_id
                        else f"adhoc:{uuid.uuid4().hex}"
                    )
                    existing = pending["entries"].get(candidate_id)
                    if existing and (
                        float(existing.get("score") or 0),
                        float(existing.get("duration_sec") or 0),
                    ) >= (cluster["score"], cluster["duration"]):
                        # Another file of this meeting already proposed a
                        # stronger sample for the same person.
                        pending_rows.append(existing)
                        continue
                    reason = cluster.get("reason") or "match"
                    entry = {
                        "candidate_id": candidate_id,
                        "source_id": source_id or None,
                        "person_id": person_id,
                        "display_name": cluster.get("display_name") or person_id,
                        "score": cluster["score"],
                        "margin": cluster["margin"],
                        "duration_sec": cluster["duration"],
                        "file": None,
                        "cluster": cluster["cluster"],
                        "start": cluster["start"],
                        "end": cluster["end"],
                        "reason": reason,
                        "confidence": (
                            "low" if reason == "elimination" else "high"
                        ),
                        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                        "created_ts": time.time(),
                        "embedding": cluster_centroids[cluster["cluster"]],
                    }
                    pending["entries"][candidate_id] = entry
                    pending_rows.append(entry)
                _save_pending(pending)

            by_person = {row["person_id"]: row for row in pending_rows}
            for person_id, cluster in proposals.items():
                row = by_person.get(person_id)
                if row:
                    cluster["pending_candidate_id"] = row["candidate_id"]
                    cluster["pending_enroll"] = True

    return {
        "ok": True,
        "audio_seconds": round(audio_seconds, 2),
        "num_speakers": len(clusters),
        "clusters": clusters,
        "segments": segments,
        "threshold": SPEAKER_THRESHOLD,
        "enroll_threshold": SPEAKER_ENROLL_THRESHOLD,
        "allowed_person_ids": sorted(allowed),
        "match_person_ids": sorted(match_scope),
        "pending_enrollments": [_pending_public(row) for row in pending_rows],
        "source_id": source_id or None,
    }


@app.get("/v1/speaker/pending")
def list_pending(source_id: str = ""):
    """List unconfirmed meeting samples (metadata only, never vectors)."""
    with _vp_lock:
        pending = _load_pending()
        if _prune_pending(pending):
            _save_pending(pending)
        rows = list(pending["entries"].values())
    if source_id:
        rows = [
            row
            for row in rows
            if str(row.get("source_id") or "") == str(source_id)
        ]
    rows = [_pending_public(row) for row in rows]
    rows.sort(key=lambda row: row.get("created_at") or "", reverse=True)
    return {"pending": rows, "ttl_days": PENDING_TTL_DAYS}


@app.post("/v1/speaker/pending/confirm")
async def confirm_pending(
    candidate_id: str = Form(...),
    display_name: str = Form(""),
):
    """Promote one proposed meeting cluster into the person's voiceprint.

    This is the only path that turns a meeting match into a biometric sample.
    The person must already exist in the people library; the endpoint never
    invents a new person.
    """
    with _vp_lock:
        pending = _load_pending()
        _prune_pending(pending)
        entry = pending["entries"].get(candidate_id)
        if entry is None:
            raise HTTPException(
                status_code=404, detail=f"unknown pending candidate: {candidate_id}"
            )
        person_id = _person_key(entry.get("person_id"))
        display = (
            str(display_name or entry.get("display_name") or person_id).strip()[:80]
            or person_id
        )
        store = _load_store()
        rec = store["speakers"].get(person_id)
        created = False
        now = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        if rec is None:
            rec = {
                "person_id": person_id,
                "display_name": display,
                "created_at": now,
                "embeddings": [],
                "samples_meta": [],
            }
            store["speakers"][person_id] = rec
            created = True
        if len(rec.get("embeddings") or []) >= MAX_ENROLL_SAMPLES:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"{display} already has {MAX_ENROLL_SAMPLES} samples; "
                    "delete one before confirming another"
                ),
            )
        _append_embedding(
            rec,
            entry.get("embedding") or [],
            source="meeting-confirmed",
            duration_sec=entry.get("duration_sec"),
            source_id=entry.get("source_id"),
        )
        rec["person_id"] = person_id
        rec.setdefault("display_name", display)
        rec["updated_at"] = now
        _save_store(store)
        del pending["entries"][candidate_id]
        _save_pending(pending)
        samples = len(rec.get("embeddings") or [])
        resolved_display = rec.get("display_name") or display

    return {
        "ok": True,
        "person_id": person_id,
        "display_name": resolved_display,
        "created": created,
        "samples": samples,
        "duration_sec": entry.get("duration_sec"),
        "source_id": entry.get("source_id"),
    }


@app.post("/v1/speaker/pending/reject")
async def reject_pending(candidate_id: str = Form(...)):
    """Drop a proposed sample; nothing is written to the voiceprint store."""
    with _vp_lock:
        pending = _load_pending()
        entry = pending["entries"].pop(candidate_id, None)
        if entry is None:
            raise HTTPException(
                status_code=404, detail=f"unknown pending candidate: {candidate_id}"
            )
        _save_pending(pending)
    return {
        "ok": True,
        "candidate_id": candidate_id,
        "person_id": entry.get("person_id"),
        "rejected": True,
    }


@app.get("/v1/models")
def openai_models():
    """OpenAI-compatible model list, for Magpie's provider discovery."""
    return {
        "object": "list",
        "data": [
            {
                "id": "sensevoice-small",
                "object": "model",
                "owned_by": "workdash-local",
                "created": 0,
            }
        ],
    }


@app.post("/v1/audio/transcriptions")
async def openai_transcriptions(
    file: UploadFile = File(...),
    model: str = Form("sensevoice-small"),
    language: str = Form(""),
    response_format: str = Form("json"),
):
    """OpenAI transcription endpoint so Magpie can route ASR to this sidecar."""
    data = await file.read()
    try:
        text = await asyncio.to_thread(_transcribe_bytes, data)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"{type(exc).__name__}: {exc}") from exc
    if str(response_format or "").lower() == "text":
        return PlainTextResponse(text)
    return JSONResponse(
        {
            "text": text,
            "model": model or "sensevoice-small",
            "language": language or None,
        }
    )


@app.post("/asr")
async def asr(request: Request, segments: int = 0):
    started = time.time()
    recognize_segments = bool(segments)

    tmp_in = tempfile.NamedTemporaryFile(suffix=".upload", delete=False)
    try:
        async for chunk in request.stream():
            tmp_in.write(chunk)
        tmp_in.close()
        if os.path.getsize(tmp_in.name) == 0:
            raise HTTPException(status_code=400, detail="empty request body")
        # ffmpeg + onnxruntime are blocking; keep the event loop free so
        # /health and the console stay responsive while a long job runs.
        try:
            decoded = await asyncio.to_thread(
                _transcribe_file, tmp_in.name, recognize_segments
            )
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(
                status_code=500, detail=f"{type(exc).__name__}: {exc}"
            ) from exc
    finally:
        try:
            os.unlink(tmp_in.name)
        except OSError:
            pass

    if recognize_segments:
        text, segments_rows = decoded
    else:
        text, segments_rows = decoded, []

    if not text:
        raise HTTPException(status_code=422, detail="no speech recognized in audio")

    payload = {
        "text": text,
        "elapsed_sec": round(time.time() - started, 1),
    }
    if recognize_segments:
        payload["segments"] = segments_rows
    return JSONResponse(payload)


def _settings_payload():
    return {
        "settings": dict(_settings),
        "defaults": dict(DEFAULT_SETTINGS),
        "bounds": {
            key: {"type": kind.__name__, "min": low, "max": high}
            for key, (kind, low, high) in SETTINGS_BOUNDS.items()
        },
        "loaded": _state["recognizer"] is not None,
        "speaker_loaded": _state["speaker"] is not None,
        "diarizer_loaded": _state["diarizer"] is not None,
        "vad_model_present": os.path.exists(VAD_MODEL_FILE),
        "speaker_model_present": os.path.exists(SPEAKER_MODEL_FILE),
        "segmentation_model_present": os.path.exists(SEGMENTATION_MODEL_FILE),
        "settings_file": SETTINGS_FILE,
    }


@app.get("/v1/settings")
def get_settings():
    return _settings_payload()


@app.patch("/v1/settings")
async def patch_settings(request: Request):
    """Update runtime settings from the console; persisted to SETTINGS_FILE."""
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="body must be JSON") from None
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body must be a JSON object")

    updates = {}
    for key, value in body.items():
        if key not in SETTINGS_BOUNDS:
            raise HTTPException(status_code=400, detail=f"unknown setting: {key}")
        try:
            updates[key] = _validated_setting(key, value)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
    if not updates:
        raise HTTPException(status_code=400, detail="no settings in body")

    reload_needed = (
        "num_threads" in updates
        and updates["num_threads"] != _settings["num_threads"]
        and _state["recognizer"] is not None
    )
    _settings.update(updates)
    _save_settings_file(_settings)
    if reload_needed:
        # onnxruntime fixes the thread count when the session is created.
        with _state["lock"]:
            if _state["recognizer"] is not None:
                _unload()
            if _state["speaker"] is not None:
                _unload_speaker()
        with _diarizer_lock:
            if _state["diarizer"] is not None:
                _unload_diarizer()

    payload = _settings_payload()
    payload["ok"] = True
    payload["reload_needed"] = reload_needed
    return payload


@app.post("/v1/settings/reload")
def reload_models():
    with _state["lock"]:
        if _state["recognizer"] is not None:
            _unload()
        if _state["speaker"] is not None:
            _unload_speaker()
    with _diarizer_lock:
        if _state["diarizer"] is not None:
            _unload_diarizer()
    return {"ok": True, "loaded": False}


@app.get("/health")
def health():
    return {
        "loaded": _state["recognizer"] is not None,
        "loads": _state["loads"],
        "unloads": _state["unloads"],
        "loaded_at": _state["loaded_at"],
        "last_used": _state["last_used"],
        "idle_unload_seconds": _settings["idle_unload_seconds"],
        "model_present": os.path.exists(MODEL_FILE),
        "vad_enabled": _settings["vad_enabled"],
        "vad_model_present": os.path.exists(VAD_MODEL_FILE),
        "vad_max_speech_seconds": _settings["vad_max_speech"],
        "asr_threads": _settings["num_threads"],
        "speaker_loaded": _state["speaker"] is not None,
        "speaker_loads": _state["speaker_loads"],
        "speaker_unloads": _state["speaker_unloads"],
        "speaker_loaded_at": _state["speaker_loaded_at"],
        "speaker_model_present": os.path.exists(SPEAKER_MODEL_FILE),
        "segmentation_model_present": os.path.exists(SEGMENTATION_MODEL_FILE),
        "diarizer_loaded": _state["diarizer"] is not None,
        "diarizer_loads": _state["diarizer_loads"],
        "diarizer_unloads": _state["diarizer_unloads"],
        "voiceprint_file": VOICEPRINT_FILE,
        "voiceprint_file_present": os.path.exists(VOICEPRINT_FILE),
        "speaker_threshold": SPEAKER_THRESHOLD,
        "speaker_enroll_threshold": SPEAKER_ENROLL_THRESHOLD,
    }
