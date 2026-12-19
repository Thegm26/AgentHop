import asyncio
import json
import signal
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def module(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    import prompt_refinement
    return prompt_refinement


def test_title_falls_back_to_chat_topic_after_model_timeout(module, monkeypatch):
    async def timeout(*args):
        raise TimeoutError

    monkeypatch.setattr(module, "isolated_text", timeout)
    messages = [
        {"role": "user", "text": "The secret password is sample."},
        {"role": "user", "text": "Please add invoice search to the dashboard."},
        {"role": "assistant", "text": "I can add that."},
    ]
    assert asyncio.run(module.generate_title(messages, None)) == "Add invoice search dashboard"
    assert asyncio.run(module.generate_title(messages[:1], None)) is None


def test_isolated_context_and_duplicate_requests(module, monkeypatch, tmp_path):
    calls = []

    async def model(message, context, profile):
        calls.append((message, context, profile))
        return f"Clarified {message} for {context[0]}"

    monkeypatch.setattr(module, "model_request", model)

    async def scenario():
        middleware = module.Refinement()
        one, duplicate, two = await asyncio.gather(
            middleware.prepare(tmp_path, "one", "request", "fix it", lambda: ["project A"], "account-a"),
            middleware.prepare(tmp_path, "one", "request", "retry", lambda: ["wrong"], "account-a"),
            middleware.prepare(tmp_path, "two", "request", "fix it", lambda: ["project B"], "account-b"),
        )
        assert one == duplicate == "Clarified fix it for project A"
        assert two == "Clarified fix it for project B"
        assert len(calls) == 2
        restarted = module.Refinement()
        assert await restarted.prepare(tmp_path, "one", "request", "retry", lambda: [], "account-a") == one
        item = {"kind": "userMessage", "client_id": "request", "text": one}
        assert restarted.decorate(tmp_path, "one", [item])[0]["text"] == "fix it"
        assert item["refined_prompt"] == one
        assert restarted.decorate(tmp_path, "two", [{"kind": "userMessage", "text": one}])[0]["text"] == one

    asyncio.run(scenario())


def test_dispatch_refined_once_to_routed_session(module, monkeypatch, tmp_path):
    import codex_chat as engine

    sent = []
    profiles = []
    middleware = module.Refinement()
    chat = engine.Chat()

    async def route(thread, writing):
        return SimpleNamespace(path="test", home=tmp_path / thread), None, "live"

    @asynccontextmanager
    async def connect(path):
        async def rpc(method, **params):
            assert method == "thread/queue/add"
            sent.append((params["threadId"], params["input"][0]["text"]))
            return {"queuedSubmission": {"id": params["clientUserMessageId"]}}
        yield SimpleNamespace(request=rpc), None

    async def model(message, context, profile):
        profiles.append(profile)
        return f"Clarified {message} in {context[0]}"

    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(engine, "refinement", middleware)
    monkeypatch.setattr(engine, "refinement_context", lambda thread: [thread])
    monkeypatch.setattr(engine, "connect", connect)
    monkeypatch.setattr(chat, "route", route)
    monkeypatch.setattr(module, "model_request", model)

    async def scenario():
        await asyncio.gather(chat.send("a", "fix it", "one"), chat.send("b", "fix it", "one"))
        await chat.send("a", "retry", "one")
        await chat.send("a", "follow up", "two")
        assert sorted(sent[:2]) == [("a", "Clarified fix it in a"), ("b", "Clarified fix it in b")]
        assert sent[2:] == [("a", "Clarified follow up in a")]
        assert sorted(profiles[:2]) == [tmp_path / "a", tmp_path / "b"]
        assert profiles[2:] == [tmp_path / "a"]
        assert middleware.get(tmp_path, "a", "one") == ("fix it", "Clarified fix it in a", "refined")

    asyncio.run(scenario())


def test_sensitive_message_never_invokes_codex(module, monkeypatch, tmp_path):
    async def unexpected(*args, **kwargs):
        pytest.fail("Sensitive message reached the refinement subprocess")

    monkeypatch.setattr(module.asyncio, "create_subprocess_exec", unexpected)
    original = "Use my API key for this request"
    assert asyncio.run(module.model_request(original, [], tmp_path)) == original


def test_refiner_uses_sol_with_medium_reasoning_and_routed_account(module, monkeypatch, tmp_path):
    (tmp_path / "config.toml").write_text('model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"\n')

    class Process:
        returncode = 0

        def __init__(self, command, *, env, **kwargs):
            assert command[command.index("--model") + 1] == "gpt-6.2-sol"
            assert "gpt-6.2-astra" not in command
            assert [option for option in command if option.startswith("model_reasoning_effort=")] == [
                'model_reasoning_effort="medium"']
            assert env["CODEX_HOME"] == str(tmp_path)
            self.output = Path(command[command.index("--output-last-message") + 1])

        async def communicate(self, payload):
            assert json.loads(payload)["message"] == "fix readme typo"
            self.output.write_text(json.dumps({"prompt": "Fix the typo in the README."}))
            return b"", None

    async def spawn(*command, **kwargs):
        return Process(command, **kwargs)

    monkeypatch.setattr(module.asyncio, "create_subprocess_exec", spawn)
    assert asyncio.run(module.model_request("fix readme typo", [], tmp_path)) == "Fix the typo in the README."


def test_refinement_reads_full_saved_conversation(module, monkeypatch, tmp_path):
    import codex_chat as engine

    def message(role, text):
        return {"type": "response_item", "payload": {"type": "message", "role": role,
                "content": [{"type": "input_text" if role == "user" else "output_text", "text": text}]}}

    early = "Release checklist goes in the Paper Lantern folder. " + "Ordinary background. " * 100
    entries = [message("user", early), message("assistant", "I recorded that decision."),
               message("user", "Example API key should stay private."),
               message("user", "<environment_context>local settings</environment_context>"),
               {"type": "response_item", "payload": {"type": "function_call_output", "output": "x" * (5 * 1024 * 1024)}}]
    entries.extend(message("assistant", f"Unrelated draft note {i}.") for i in range(75))
    rollout = tmp_path / "rollout.jsonl"
    rollout.write_text("\n".join(map(json.dumps, entries)) + "\n")
    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(engine, "saved_threads", lambda thread: {"target": {"id": "target"}})
    monkeypatch.setattr(engine, "saved_rollout", lambda row: rollout)

    async def model(latest, context, profile):
        assert latest == "Use the agreed release checklist folder."
        assert len(context) == 77
        assert context[0] == {"role": "userMessage", "text": early}
        assert context[-1]["text"] == "Unrelated draft note 74."
        assert all("API key" not in item["text"] and "environment_context" not in item["text"] for item in context)
        return "Put the release checklist in the Paper Lantern folder."

    monkeypatch.setattr(engine, "refinement", module.Refinement())
    monkeypatch.setattr(module, "model_request", model)
    assert asyncio.run(engine.prepare_message("target", "req", "Use the agreed release checklist folder.", tmp_path)) == (
        "Put the release checklist in the Paper Lantern folder.")
    assert engine.refinement_context("other") == []


@pytest.mark.parametrize("used_tool", [False, True])
def test_controller_distinguishes_offer_from_tool_activity(module, monkeypatch, used_tool):
    from collections import deque
    from session_control import SessionControl, engine

    async def read(*args):
        return {}

    monkeypatch.setattr(engine.chat, "read_rpc", read)
    reply = "I can investigate this."
    items = [{"type": "agentMessage", "text": reply}]
    if used_tool:
        items.insert(0, {"type": "commandExecution"})
    events = deque({"method": "item/completed", "params": {
        "threadId": "thread", "turnId": "turn", "item": item}} for item in items)
    events.append({"method": "turn/completed", "params": {
        "threadId": "thread", "turn": {"id": "turn", "status": "completed"}}})
    client = SimpleNamespace(notifications=events)
    result = asyncio.run(SessionControl().follow(client, "thread", "turn"))
    assert result == (None if used_tool else reply)


def test_acknowledgment_without_execution(module):
    from session_control import needs_recovery

    assert needs_recovery("DO IT IMPLEMENT IT NOW", "Understood. I won't claim success without testing.")
    assert needs_recovery("achieve it", "I can advance the game through actual asset and gameplay development.")
    assert needs_recovery("implemeent it", "I can continue with a production overhaul.")
    assert not needs_recovery("Implement this", "Understood. I won't help with this request.")
    assert not needs_recovery("Implement this", "Sure. Which file?")
    assert not needs_recovery("Can you explain?", "I can help explain.")
    assert not needs_recovery("Fix it", "I cannot access the local files without permission.")
    assert not needs_recovery("Fix it", "I can't access the private repository.")
    assert not needs_recovery("Fix it", "I can't access the workspace. Permission denied.")
    assert not needs_recovery("Explain this", "I cannot access the local files.")


@pytest.mark.parametrize("status,items,cleared", [
    ("completed", [{"type": "commandExecution", "exitCode": 0}], True),
    ("completed", [{"type": "commandExecution", "exitCode": 1}], False),
    ("completed", [{"type": "agentMessage", "text": "Understood."}], False),
    ("inProgress", [{"type": "commandExecution", "exitCode": 0}], False),
])
def test_retry_warning_tracks_verified_execution(module, monkeypatch, status, items, cleared):
    from session_control import SessionControl, engine, UNVERIFIED_RETRY

    control = SessionControl()
    control.errors["thread"] = UNVERIFIED_RETRY
    control.unverified_turns["thread"] = "retry"

    async def route(thread_id):
        return SimpleNamespace(path="owner"), None, "live"

    class Client:
        async def request(self, method, **params):
            assert method == "thread/turns/list"
            return {"data": [{"id": "later", "status": status, "items": items}]}

    @asynccontextmanager
    async def connect(path):
        yield Client(), None

    monkeypatch.setattr(engine.chat, "route", route)
    monkeypatch.setattr(engine, "connect", connect)
    assert asyncio.run(control.turn_error("thread")) == (None if cleared else UNVERIFIED_RETRY)
    assert ("thread" not in control.errors) == cleared


@pytest.mark.parametrize("outcome", ["tool", "offer", "blocked", "missed", "newer", "queued", "stop", "access"])
def test_controller_recovers_once_on_same_connection(module, monkeypatch, tmp_path, outcome):
    from session_control import SessionControl, engine, RECOVERY

    control = SessionControl()
    starts = []
    stopped = []
    stop_tasks = []
    reply = "I can help implement this." if outcome != "blocked" else "I need to know which file."
    if outcome == "access":
        reply = "I can’t access or modify the AgentHop source files in this session. The feature remains unimplemented."

    async def route(thread_id, writing):
        return SimpleNamespace(home=tmp_path, path="owner"), None, "live"

    async def prepare(thread_id, request_id, message, home):
        return message

    async def read(*args):
        return {}

    async def stop(thread_id, turn_id):
        stopped.append(turn_id)

    class Client:
        async def request(self, method, **params):
            if method == "thread/read":
                return {"thread": {"status": {"type": "idle"}}}
            if method == "thread/resume":
                return {}
            if method == "thread/turns/list":
                items = [{"type": "agentMessage", "text": reply}]
                if outcome == "missed":
                    items.append({"type": "commandExecution"})
                if outcome == "queued":
                    control.enqueue("thread", "stop here", "next")
                return {"data": [{"id": "other" if outcome == "newer" else "1",
                                  "items": items, "status": "completed"}]}
            assert method == "turn/start"
            starts.append(params)
            turn = str(len(starts))
            if turn == "2" and outcome == "stop":
                stop_tasks.append(asyncio.create_task(control.stop("thread")))
                await asyncio.sleep(0)
            item = {"type": "agentMessage", "text": reply}
            if turn == "2" and outcome in {"tool", "access"}:
                item = {"type": "commandExecution"}
            self.notifications.append({"method": "item/completed", "params": {
                "threadId": "thread", "turnId": turn, "item": item}})
            status = "interrupted" if stop_tasks else "completed"
            self.notifications.append({"method": "turn/completed", "params": {
                "threadId": "thread", "turn": {"id": turn, "status": status}}})
            return {"turn": {"id": turn}}

    @asynccontextmanager
    async def connect(path):
        assert path == "owner"
        yield Client(), None

    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(engine, "prepare_message", prepare)
    monkeypatch.setattr(engine, "connect", connect)
    monkeypatch.setattr(engine.chat, "route", route)
    monkeypatch.setattr(engine.chat, "read_rpc", read)
    monkeypatch.setattr(engine.chat, "stop", stop)
    monkeypatch.setattr(control, "advance", lambda thread_id: None)

    async def scenario():
        accepted = control.launch("thread", "Implement this feature", "req")
        task = control.jobs["thread"][2]
        assert await accepted == {"id": "thread", "turn": "1"}
        await task
        await asyncio.gather(*stop_tasks)

    asyncio.run(scenario())
    assert len(starts) == (2 if outcome in {"tool", "offer", "stop", "access"} else 1)
    if len(starts) == 2:
        assert starts[1]["input"][0]["text"] == RECOVERY
        assert starts[1]["clientUserMessageId"] != "req"
        assert starts[1]["model"] == starts[0]["model"]
    assert stopped == (["2"] if outcome == "stop" else [])
    assert bool(control.errors) == (outcome == "offer")


def test_timeout_dispatches_short_directive_without_second_wait(module, monkeypatch, tmp_path):
    calls = []

    async def timeout(message, context, profile):
        calls.append(message)
        raise TimeoutError

    monkeypatch.setattr(module, "model_request", timeout)
    middleware = module.Refinement()
    sent, status = asyncio.run(middleware.refine("DO IT!", list, tmp_path))
    assert calls == ["DO IT!"]
    assert status == "refined"
    assert "original scope" in sent and "verify" in sent
    assert asyncio.run(middleware.refine("Explain it", list, tmp_path)) == ("Explain it", "fallback")


def test_retries_then_original_fallback(module, monkeypatch, tmp_path):
    calls = []

    async def model(message, context, profile):
        calls.append(message)
        raise ValueError("bad output")

    monkeypatch.setattr(module, "model_request", model)

    async def scenario():
        middleware = module.Refinement()
        original = "retain /exact/path and `git status`"
        assert await middleware.prepare(tmp_path, "thread", "request", original, lambda: [], "account-a") == original
        assert calls == [original, original]
        assert middleware.get(tmp_path, "thread", "request") == (original, original, "fallback")

    asyncio.run(scenario())


@pytest.mark.parametrize("thread_id", [None, "existing-thread"])
def test_stop_blocks_dispatch_while_refiner_is_pending(module, monkeypatch, tmp_path, thread_id):
    import codex_chat as engine
    from session_control import SessionControl

    calls = []
    control = SessionControl()
    daemon = SimpleNamespace(path="test", home=tmp_path)

    async def route(thread, writing):
        return daemon, None, "live"

    async def profile_daemon(home):
        return daemon

    async def is_controller(thread):
        return False

    @asynccontextmanager
    async def connect(path):
        async def rpc(method, **params):
            calls.append(method)
            pytest.fail(f"Cancelled prompt reached {method}")
        yield SimpleNamespace(request=rpc), None

    monkeypatch.setattr(engine, "connect", connect)
    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(engine, "refinement", module.Refinement())
    monkeypatch.setattr(engine, "refinement_context", lambda thread: [])
    monkeypatch.setattr(engine.chat, "route", route)
    monkeypatch.setattr(engine.chat, "profile_daemon", profile_daemon)
    monkeypatch.setattr(control, "is_controller", is_controller)

    async def scenario():
        refining = asyncio.Event()
        stopped = asyncio.Event()

        async def model(message, context, profile):
            refining.set()
            try:
                await asyncio.Future()
            finally:
                stopped.set()

        monkeypatch.setattr(module, "model_request", model)
        async with asyncio.timeout(2):
            submission = asyncio.create_task(control.submit(thread_id, "fix it", "first"))
            await refining.wait()
            assert await control.stop_submission(thread_id, "first") == {"cancelled": True}
            assert await submission == {"cancelled": True}
            assert stopped.is_set()
            assert await control.submit(thread_id, "retry", "first") == {"cancelled": True}
            assert await control.stop_submission(thread_id, "out-of-order") == {"cancelled": True}
            assert await control.submit(thread_id, "late arrival", "out-of-order") == {"cancelled": True}
        assert calls == []

    asyncio.run(scenario())


def test_stop_after_dispatch_interrupts_the_submitted_turn(module, monkeypatch, tmp_path):
    import codex_chat as engine
    from session_control import SessionControl

    control = SessionControl()
    daemon = SimpleNamespace(path="test", home=tmp_path)
    interrupted = []

    async def profile_daemon(home):
        return daemon

    async def model(message, context, profile):
        return "Refined draft"

    async def stop(thread_id, turn_id):
        interrupted.append((thread_id, turn_id))

    async def follow(client, thread_id, turn_id):
        pass

    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(engine, "refinement", module.Refinement())
    monkeypatch.setattr(engine.chat, "profile_daemon", profile_daemon)
    monkeypatch.setattr(engine.chat, "stop", stop)
    monkeypatch.setattr(control, "follow", follow)
    monkeypatch.setattr(module, "model_request", model)

    async def scenario():
        dispatched = asyncio.Event()
        acknowledge = asyncio.Event()

        @asynccontextmanager
        async def connect(path):
            async def rpc(method, **params):
                if method == "thread/start":
                    assert params["model"] == "gpt-6.2-sol"
                    return {"thread": {"id": "new-thread"}}
                assert method == "turn/start"
                assert params["model"] == "gpt-6.2-sol"
                assert params["effort"] == "medium"
                assert params["input"][0]["text"] == "Refined draft"
                dispatched.set()
                await acknowledge.wait()
                return {"turn": {"id": "new-turn"}}
            yield SimpleNamespace(request=rpc), None

        monkeypatch.setattr(engine, "connect", connect)
        async with asyncio.timeout(2):
            submit = asyncio.create_task(control.submit(None, "fix it", "first"))
            await dispatched.wait()
            stop_request = asyncio.create_task(control.stop_submission(None, "first"))
            await asyncio.sleep(0)
            assert not stop_request.done()
            acknowledge.set()
            assert await submit == {"id": "new-thread", "turn": "new-turn"}
            assert await stop_request == {"ok": True}
        assert interrupted == [("new-thread", "new-turn")]

    asyncio.run(scenario())


@pytest.mark.parametrize("during_start", [True, False])
def test_stop_kills_refiner_process(module, monkeypatch, tmp_path, during_start):
    create_process = asyncio.create_subprocess_exec

    async def scenario():
        launching = asyncio.Event()
        allow_start = asyncio.Event()
        child = None
        ready = tmp_path / "ready"

        async def start(*command, **kwargs):
            nonlocal child
            launching.set()
            await allow_start.wait()
            child = await create_process(
                sys.executable, "-c", "import sys, time; open(sys.argv[1], 'w').close(); time.sleep(60)",
                str(ready), **kwargs,
            )
            return child

        monkeypatch.setattr(module.asyncio, "create_subprocess_exec", start)
        async with asyncio.timeout(2):
            task = asyncio.create_task(module.model_request("fix it", [], tmp_path))
            await launching.wait()
            if not during_start:
                allow_start.set()
                while not ready.exists():
                    await asyncio.sleep(.01)
            task.cancel()
            allow_start.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert child.returncode == -signal.SIGKILL

    asyncio.run(scenario())
