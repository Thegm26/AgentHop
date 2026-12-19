import pytest


@pytest.mark.parametrize(
    ("written", "spoken"),
    [
        ("Move the meeting to Thursday at 3:15 p.m.", "Move the meeting to Thursday at 3:15 p.m."),
        ("See [the call notes](https://example.test/notes_(Nora)).", "See the call notes."),
        ("Open <https://example.test>. Then try again.", "Open the link in the call chat. Then try again."),
        ("Open https://example.test/notes.", "Open the link in the call chat."),
        ("I checked `__init__` in the module.", "I checked __init__ in the module."),
        ("## Results\n- **Call passed**\n- Open Masterview", "Results.\nCall passed.\nOpen Masterview."),
        ("Here’s the command:\n```sh\nprintf test\n```\nDone.", "Here’s the command:\nThe code is in the call chat.\nDone."),
        ("```sh\nprintf test", "The code is in the call chat."),
    ],
)
def test_speech_text(monkeypatch, pytestconfig, written, spoken):
    monkeypatch.syspath_prepend(str(pytestconfig.rootpath / "scripts"))
    from voice_transcription import speech_text

    assert speech_text(written) == spoken
