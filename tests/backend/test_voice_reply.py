import asyncio
import json
import sqlite3
from collections import deque
from contextlib import asynccontextmanager
from types import SimpleNamespace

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


def test_voice_tool_waits_for_playback_and_steer_gets_its_own_reply(monkeypatch, pytestconfig):
    monkeypatch.syspath_prepend(str(pytestconfig.rootpath / "scripts"))
    from session_control import SessionControl, VoiceReply

    def item(kind, thread="thread", **fields):
        return {"method": "item/completed", "params": {
            "threadId": thread, "turnId": "turn", "item": {"type": kind, **fields},
        }}

    def tool(request):
        return {"id": request, "method": "item/tool/call", "params": {
            "threadId": "thread", "turnId": "turn", "tool": "agenthop_list_sessions", "arguments": {},
        }}

    async def scenario():
        control = SessionControl()
        requests = {request: VoiceReply() for request in ("old", "new")}
        control.voice_replies.update({("thread", request): reply for request, reply in requests.items()})
        tool_started = asyncio.Event()
        finish_tool = asyncio.Event()
        responses = []

        async def call(*args, **kwargs):
            tool_started.set()
            await finish_tool.wait()
            return {"total": 2}

        async def send(value):
            responses.append(json.loads(value))

        monkeypatch.setattr(control, "call", call)
        items = [item("userMessage", clientId="old"),
                 item("agentMessage", thread="other", phase="commentary", text="Wrong thread."),
                 tool("too-early"),
                 item("agentMessage", phase="commentary", text="I’ll check the build sessions."),
                 tool("after-opening"),
                 item("userMessage", clientId="new"),
                 item("agentMessage", phase="final_answer", text="I hear you. The mascot is missing."),
                 {"method": "turn/completed", "params": {
                     "threadId": "thread", "turn": {"id": "turn", "status": "interrupted"},
                 }}]
        client = SimpleNamespace(notifications=deque(items), socket=SimpleNamespace(send=send))
        task = asyncio.create_task(control.follow(client, "thread", "turn", voice_requests=requests))
        assert await control.voice_reply("thread", "old") == {
            "text": "I’ll check the build sessions.", "opening": True,
        }
        assert responses[0]["id"] == "too-early"
        assert responses[0]["result"]["success"] is False
        control.voice_playback("thread", "new")
        await asyncio.sleep(0)
        assert not tool_started.is_set()
        control.voice_playback("thread", "old")
        await tool_started.wait()
        assert not requests["old"].final.done()
        finish_tool.set()
        await task
        assert responses[1]["result"]["success"] is True
        assert await control.voice_reply("thread", "old", final=True) is None
        assert await control.voice_reply("thread", "new") == "I hear you. The mascot is missing."

    asyncio.run(asyncio.wait_for(scenario(), 2))


def test_voice_work_queue_keeps_voice_mode_after_reopen(monkeypatch, pytestconfig, tmp_path):
    monkeypatch.syspath_prepend(str(pytestconfig.rootpath / "scripts"))
    from session_control import SessionControl, engine

    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    with sqlite3.connect(tmp_path / "agenthop-controller-queue.sqlite") as db:
        db.execute("""CREATE TABLE message (
            thread TEXT, request TEXT, text TEXT, finished_at INTEGER, UNIQUE (thread, request)
        )""")
        db.execute("INSERT INTO message (thread, request, text) VALUES ('chat', 'old', 'Existing text')")
    assert SessionControl.enqueue("nora", "Correction: Thursday.", "new", voice=True) == {"queued": "new"}
    reopened = SessionControl()
    launched = []

    def launch(thread, text, request_id, *, queued, submission):
        launched.append((thread, text, request_id, queued, submission.voice))

    monkeypatch.setattr(reopened, "launch", launch)
    reopened.recover()
    assert sorted(launched) == [
        ("chat", "Existing text", "old", True, False),
        ("nora", "Correction: Thursday.", "new", True, True),
    ]
