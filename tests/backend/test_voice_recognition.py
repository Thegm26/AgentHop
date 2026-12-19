from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.mark.parametrize("speech", [True, False])
def test_parakeet_decodes_only_speech(monkeypatch, tmp_path, speech):
    np = pytest.importorskip("numpy")
    vad = pytest.importorskip("faster_whisper.vad")
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    import voice_transcription

    calls = []

    class Stream:
        result = SimpleNamespace(text=" Thursday at three. ")

        def accept_waveform(self, sample_rate, samples):
            assert sample_rate == 16000
            np.testing.assert_array_equal(samples, np.array([-.5, .5], dtype=np.float32))
            calls.append("accept")

    def create_recognizer(directory):
        assert directory == tmp_path
        return SimpleNamespace(
            create_stream=Stream,
            decode_stream=lambda stream: calls.append("decode"),
        )

    monkeypatch.setenv("AGENTHOP_ASR_MODEL_DIR", str(tmp_path))
    monkeypatch.setattr(voice_transcription, "parakeet_model", create_recognizer)
    monkeypatch.setattr(
        voice_transcription.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(stdout=b"\x00\xc0\x00\x40"),
    )
    monkeypatch.setattr(vad, "get_speech_timestamps", lambda samples: [{"start": 0, "end": 2}] if speech else [])

    assert voice_transcription.transcribe(b"audio", "wav") == ("Thursday at three." if speech else "")
    assert calls == (["accept", "decode"] if speech else [])
