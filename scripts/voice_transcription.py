"""Transcribe bounded browser recordings on the AgentHop host."""

import asyncio
import logging
import os
import re
import subprocess
import wave
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile

from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import JSONResponse

MAX_BYTES = 4 * 1024 * 1024
FORMATS = {"audio/webm": "matroska", "audio/ogg": "ogg", "audio/mp4": "mov", "audio/wav": "wav"}
logger = logging.getLogger(__name__)
busy = False


@lru_cache(maxsize=1)
def model():
    from faster_whisper import WhisperModel

    model_name = os.environ.get("AGENTHOP_VOICE_MODEL") or "base"
    return WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)


@lru_cache(maxsize=1)
def parakeet_model(directory):
    from sherpa_onnx import OfflineRecognizer

    files = {
        "encoder": directory / "encoder.int8.onnx",
        "decoder": directory / "decoder.int8.onnx",
        "joiner": directory / "joiner.int8.onnx",
        "tokens": directory / "tokens.txt",
    }
    for path in files.values():
        if not path.is_file():
            raise FileNotFoundError(f"Missing Parakeet model file: {path}")
    return OfflineRecognizer.from_transducer(
        **{name: str(path) for name, path in files.items()},
        model_type="nemo_transducer",
        num_threads=4,
        sample_rate=16000,
        feature_dim=80,
        provider="cpu",
    )


def transcribe(audio, container):
    import numpy as np

    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "pipe",
         "-f", container, "-i", "pipe:0", "-map", "0:a:0", "-t", "91",
         "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
        input=audio, capture_output=True, check=True, timeout=15,
    ).stdout
    if not pcm:
        return ""
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    directory = os.environ.get("AGENTHOP_ASR_MODEL_DIR")
    if directory:
        from faster_whisper.vad import get_speech_timestamps

        if not get_speech_timestamps(samples):
            return ""
        recognizer = parakeet_model(Path(directory))
        stream = recognizer.create_stream()
        stream.accept_waveform(16000, samples)
        recognizer.decode_stream(stream)
        return stream.result.text.strip()

    segments, _ = model().transcribe(
        samples,
        language=os.environ.get("AGENTHOP_VOICE_LANGUAGE") or None,
        beam_size=1 if container == "wav" else 3,
        vad_filter=True,
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


@lru_cache(maxsize=1)
def speech_model(directory):
    import onnxruntime
    from kokoro_onnx import Kokoro

    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = 4
    session = onnxruntime.InferenceSession(
        str(directory / "kokoro-v1.0.int8.onnx"), sess_options=options, providers=["CPUExecutionProvider"],
    )
    return Kokoro.from_session(session, str(directory / "voices-v1.0.bin"))


def speech_text(text):
    """Keep written reply details in the call chat and speak the prose."""
    text = re.sub(
        r"(?ms)^ {0,3}(`{3,}|~{3,})[^\n]*\n.*?(?:^ {0,3}\1[`~]*[ \t]*$|\Z)",
        "The code is in the call chat.",
        text,
    )
    text = re.sub(r"\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)", r"\1", text)
    text = re.sub(r"<https?://[^\s<>]+>", "the link in the call chat", text)
    text = re.sub(r"https?://[^\s<>]*[^\s<>.!?,;:)]", "the link in the call chat", text)
    text = re.sub(
        r"`+([^`\n]+)`+|\*\*([^*\n]+)\*\*|__([^_\n]+)__",
        lambda match: match[1] or match[2] or match[3],
        text,
    )
    lines = []
    for line in text.splitlines():
        line = line.strip()
        item = re.match(r"^(?:#{1,6}|[-+*]|>)[ \t]+(.+)$", line)
        if item:
            line = item[1]
            if line[-1] not in ".!?:;":
                line += "."
        lines.append(line)
    return "\n".join(lines).strip() or "The reply is in the call chat."


def synthesize(text):
    text = speech_text(text)
    model_directory = os.environ.get("AGENTHOP_TTS_MODEL_DIR")
    if model_directory:
        import numpy as np

        try:
            samples, sample_rate = speech_model(Path(model_directory)).create(text, voice="af_heart", lang="en-us")
        except Exception as exc:
            logger.exception("AgentHop neural speech synthesis failed")
            raise RuntimeError("Could not synthesize AgentHop speech") from exc
        pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
        buffer = BytesIO()
        with wave.open(buffer, "wb") as audio:
            audio.setparams((1, 2, sample_rate, len(pcm), "NONE", "not compressed"))
            audio.writeframes(pcm.tobytes())
        return buffer.getvalue()

    with NamedTemporaryFile(mode="w", encoding="utf-8") as script, NamedTemporaryFile() as output:
        script.write(text)
        script.flush()
        subprocess.run(
            ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
             "-i", f"flite=textfile={script.name}:voice=slt", "-t", "45",
             "-f", "wav", output.name],
            capture_output=True, check=True, timeout=10,
        )
        return output.read()


async def recording_response(request):
    global busy

    def error(message, status):
        return JSONResponse({"detail": message}, status_code=status)

    container = FORMATS.get(request.headers.get("content-type", "").split(";", 1)[0].strip().lower())
    if not container:
        return error("This recording format is unsupported.", 415)
    if busy:
        return error("Another recording is being transcribed. Try again in a moment.", 429)
    busy = True
    try:
        audio = bytearray()
        async with asyncio.timeout(30):
            async for chunk in request.stream():
                if len(audio) + len(chunk) > MAX_BYTES:
                    return error("Recording is too large. Try a shorter one.", 413)
                audio.extend(chunk)
        if not audio:
            return error("No audio was recorded. Try again.", 400)
        transcript = await run_in_threadpool(transcribe, audio, container)
        return JSONResponse({"text": transcript})
    except ClientDisconnect:
        return error("Recording upload was cancelled.", 400)
    except TimeoutError:
        return error("Recording upload timed out. Try again.", 408)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return error("Could not read the recording. Try again.", 422)
    except Exception:
        logger.exception("AgentHop voice transcription failed")
        return error("Voice transcription is unavailable on the AgentHop host.", 503)
    finally:
        busy = False
