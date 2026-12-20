import asyncio
from collections import deque
from contextlib import asynccontextmanager
import importlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient


SCOPE = "01911111-1234-7123-8123-123456789abc"
OTHER_SCOPE = "01911111-1234-7123-8123-123456789def"
REQUEST = "01922222-1234-7123-8123-123456789abc"


@pytest.fixture
def nora(monkeypatch, tmp_path):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    module = importlib.import_module("nora_work")
    monkeypatch.setattr(module.engine, "CHAT_ARCHIVE", tmp_path / "archive")
    monkeypatch.setattr(module.engine, "RUNTIME", tmp_path)
    return module


@pytest.mark.parametrize("route", ["browser", "closed-browser", "controller"])
def test_tracks_quick_completion_from_each_launch_path(nora, monkeypatch, tmp_path, route):
    from session_control import SessionControl

    status = "completed"
    thread_id = "worker"
    turn_id = "tracked-turn"
    requests = []
    job = None
    dispatched = asyncio.Event()
    release_receipt = asyncio.Event()

    async def daemon(_):
        return SimpleNamespace(path="worker.socket", home=tmp_path)

    async def read_after_turn(*_):
        return {}

    @asynccontextmanager
    async def connect(_):
        client = SimpleNamespace(notifications=deque())

        async def rpc(method, **params):
            nonlocal job
            requests.append((method, params))
            if method == "thread/start":
                return {"thread": {"id": thread_id}}
            assert method == "turn/start"
            job = asyncio.current_task()
            if route == "closed-browser":
                dispatched.set()
                await release_receipt.wait()
            client.notifications.extend([
                {"method": "item/completed", "params": {"threadId": thread_id, "turnId": "unrelated",
                    "item": {"type": "agentMessage", "phase": "final_answer", "text": "Unrelated."}}},
                {"method": "item/completed", "params": {"threadId": thread_id, "turnId": turn_id,
                    "item": {"type": "agentMessage", "phase": "final_answer",
                             "text": "I updated the guide. [Details](https://example.test/guide)"}}},
                {"method": "turn/completed", "params": {"threadId": thread_id,
                    "turn": {"id": turn_id, "status": status}}},
            ])
            return {"turn": {"id": turn_id}}

        client.request = rpc
        yield client, tmp_path

    monkeypatch.setattr(nora.engine.chat, "profile_daemon", daemon)
    monkeypatch.setattr(nora.engine.chat, "read_rpc", read_after_turn)
    monkeypatch.setattr(nora.engine, "connect", connect)

    async def check():
        control = SessionControl()
        if route != "controller":
            submit = asyncio.create_task(control.submit(None, "Update the guide", REQUEST, voice=True,
                                                       worker=True, nora_scope=SCOPE))
            if route == "closed-browser":
                await asyncio.wait_for(dispatched.wait(), 1)
                submit.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await submit
                assert not job.done()
                release_receipt.set()
                receipt = await control.submissions[None, REQUEST].result
            else:
                receipt = await submit
        else:
            responses = []

            async def send(value):
                responses.append(json.loads(value))

            events = deque([
                {"id": 1, "method": "item/tool/call", "params": {"threadId": "controller", "turnId": "voice",
                    "tool": "agenthop_create_session", "arguments": {"cwd": str(tmp_path), "message": "Update the guide"}}},
                {"method": "turn/completed", "params": {"threadId": "controller",
                    "turn": {"id": "voice", "status": "completed"}}},
            ])
            client = SimpleNamespace(notifications=events, socket=SimpleNamespace(send=send))
            await control.follow(client, "controller", "voice", nora_scope=SCOPE)
            result = responses[0]["result"]
            assert result["success"]
            receipt = json.loads(result["contentItems"][0]["text"])
            assert requests[0][1]["cwd"] == str(tmp_path)
        assert receipt["id"] == thread_id and receipt["turn"] == turn_id
        assert "dynamicTools" not in requests[0][1]
        assert requests[1][1]["input"][0]["text"] == "Update the guide"
        assert requests[1][1]["additionalContext"]["agenthop-nora-work"]["value"] == nora.WORKER_CONTEXT
        await job
        reports = await nora.reports(SCOPE)
        assert [(report["thread"], report["status"], report["text"]) for report in reports] == [
            (thread_id, "completed", "I updated the guide.")]
        assert await nora.reports(OTHER_SCOPE) == []
        nora.acknowledge(OTHER_SCOPE, reports[0]["id"])
        assert await nora.reports(SCOPE) == reports
        nora.acknowledge(SCOPE, reports[0]["id"])
        assert await nora.reports(SCOPE) == []

    asyncio.run(check())


def test_queued_controller_voice_retains_reporting_scope(nora, monkeypatch):
    from session_control import SessionControl

    restarted = SessionControl()
    restarted.enqueue("controller", "A later task", REQUEST, first=True, nora_scope=SCOPE)
    launched = []
    monkeypatch.setattr(restarted, "launch", lambda *args, **kwargs: launched.append((args, kwargs)))
    restarted.advance("controller")
    args, options = launched[0]
    assert args == ("controller", "A later task", REQUEST)
    assert options["queued"]
    assert options["submission"].voice and options["submission"].nora_scope == SCOPE
    restarted.finish_queued("controller", REQUEST)
    assert restarted.pending("controller") == []


def test_recovers_exact_turn_after_a_disconnect_and_deduplicates_reports(nora, monkeypatch):
    nora.register(SCOPE, REQUEST, "worker", "Write the guide")
    nora.register(OTHER_SCOPE, REQUEST, "other-worker", "Other work")
    status = "inProgress"
    final_available = False
    flags = ["waitingOnApproval"]
    offline = False

    async def route(thread):
        assert thread == "worker"
        if offline:
            raise OSError("Disconnected")
        return SimpleNamespace(path="worker.socket"), None, "saved"

    @asynccontextmanager
    async def connect(_):
        async def rpc(method, **params):
            if method == "thread/read":
                return {"thread": {"status": {"activeFlags": flags}}}
            assert method == "thread/turns/list"
            items = [{"type": "userMessage", "clientId": REQUEST},
                     {"type": "agentMessage", "phase": "final_answer", "text": "I wrote the guide. https://test/secret"},
                     {"type": "agentMessage", "phase": "commentary", "text": "Wrong message."}]
            if status == "inProgress":
                return {"data": [{"id": "tracked", "status": status, "items": items[:1]}]}
            if not params["cursor"]:
                return {"data": [{"id": "later", "status": "completed", "items": []}], "nextCursor": "older"}
            return {"data": [{"id": "tracked", "status": status, "items": items if final_available else items[:1]}]}

        yield SimpleNamespace(request=rpc), None

    monkeypatch.setattr(nora.engine.chat, "route", route)
    monkeypatch.setattr(nora.engine, "connect", connect)

    async def check():
        nonlocal offline, status, final_available
        first = (await nora.reports(SCOPE))[0]
        assert first["status"] == "waitingOnApproval"
        assert await nora.reports(SCOPE) == [first]
        nora.acknowledge(SCOPE, first["id"])
        assert await nora.reports(SCOPE) == []
        offline = True
        assert await nora.reports(SCOPE) == []
        offline = False
        status = "completed"
        assert await nora.reports(SCOPE) == []
        assert nora.pending(SCOPE) == [("worker", REQUEST, "tracked")]
        final_available = True
        reports = await nora.reports(SCOPE)
        assert reports[0]["text"] == "I wrote the guide."
        nora.observe(SCOPE, REQUEST, "tracked", "completed", "Duplicate.")
        assert await nora.reports(SCOPE) == reports

    asyncio.run(check())


def test_terminal_reports_replace_stale_approval_and_keep_event_order(nora):
    nora.register(SCOPE, "first", "worker-a", "First task")
    nora.register(SCOPE, "second", "worker-b", "Second task")
    nora.observe(SCOPE, "second", "b", "waitingOnApproval")
    nora.observe(SCOPE, "second", "b", "failed", "Raw error https://example.test/private")
    nora.observe(SCOPE, "first", "a", "interrupted")
    reports = nora.unread(SCOPE)
    assert [report["status"] for report in reports] == ["failed", "interrupted"]
    assert "https" not in reports[0]["text"]
    assert nora.plain_line("## Result\nI fixed it. [Details](https://example.test)", 165) == "I fixed it."


@pytest.mark.parametrize(("final", "summary"), [
    ("Done. I removed the text box locally. [Details](https://example.test/guide)",
     "I removed the text box locally."),
    ("## Result\nCommit: f3f08b7\n[INFO] Build started.\nI reproduced the playback issue locally.",
     "I reproduced the playback issue locally."),
    ("I ran the tests. The build passed locally.", "The build passed locally."),
    ("I couldn’t verify playback because the browser blocked audio. More details in the session.",
     "I couldn’t verify playback because the browser blocked audio."),
    ("Done.\nCommit: f3f08b7\n```text\nRaw log\n```", "I couldn’t verify the result."),
])
def test_completion_reports_lead_with_the_verified_result(nora, final, summary):
    nora.register(SCOPE, REQUEST, "worker", "Fix the issue")
    nora.observe(SCOPE, REQUEST, "turn", "completed", final)
    assert nora.unread(SCOPE)[0]["text"] == summary


def test_report_endpoint_requires_owner_scope_and_origin(nora, monkeypatch):
    monkeypatch.setenv("AGENTHOP_TAILNET_ORIGIN", "https://laptop.example.test")
    monkeypatch.setenv("AGENTHOP_TAILNET_OWNER", "owner@example.test")
    dashboard = importlib.import_module("tailnet_dashboard")
    nora.register(SCOPE, REQUEST, "worker", "Fix the issue")
    nora.observe(SCOPE, REQUEST, "turn", "failed")
    client = TestClient(dashboard.app)
    path = "/chat/api/nora-work"
    owner = {"Tailscale-User-Login": "owner@example.test"}
    headers = {**owner, "X-AgentHop-Nora": SCOPE}

    assert client.get(path).status_code == 403
    assert client.get(path, headers=owner).status_code == 400
    assert client.get(path, headers={**owner, "X-AgentHop-Nora": OTHER_SCOPE}).json() == {"reports": []}
    report, = client.get(path, headers=headers).json()["reports"]
    assert client.post(path, headers=headers, json={"id": report["id"]}).status_code == 403
    headers["Origin"] = "https://laptop.example.test"
    assert client.post(path, headers=headers, json={"id": report["id"]}).json() == {"ok": True}
    assert client.get(path, headers=headers).json() == {"reports": []}
