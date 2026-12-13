import importlib
import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

OLD_THREAD = "01911111-1234-7123-8123-123456789abc"
SHARED_THREAD = "01911111-1234-7123-8123-123456789def"


@pytest.fixture
def dashboard(monkeypatch):
    scripts = Path(__file__).resolve().parents[2] / "scripts"
    monkeypatch.syspath_prepend(str(scripts))
    monkeypatch.setenv("AGENTHOP_TAILNET_ORIGIN", "https://laptop.example.test")
    monkeypatch.setenv("AGENTHOP_TAILNET_OWNER", "owner@example.test")
    dashboard = importlib.import_module("tailnet_dashboard")
    def paired(headers, *, terminal_access=False):
        return (b"cookie", b"paired=1") in headers or (
            not terminal_access and (b"cookie", b"legacy=1") in headers
        )

    monkeypatch.setattr(dashboard, "paired_login", paired)
    return dashboard


def test_terminal_inventory_requires_both_logins(monkeypatch, dashboard):
    rows = [{"pid": 24, "tty": "/dev/pts/2", "cwd": "/home/me",
             "pane": "codex:0.0", "attach": "tmux attach-session -t %2"}]
    monkeypatch.setattr(dashboard, "live_terminals", lambda: rows)
    client = TestClient(dashboard.app)
    owner = {"Tailscale-User-Login": "owner@example.test"}
    paired = {"Cookie": "paired=1"}

    assert client.get("/api/terminals", headers=paired).status_code == 403
    assert client.get("/api/terminals", headers=owner).status_code == 401
    response = client.get("/api/terminals", headers={**owner, **paired})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"terminals": rows}
    headers = {**owner, **paired, "Origin": "https://laptop.example.test"}
    assert client.post("/api/terminals", headers=headers).status_code == 404


def test_terminal_thread_discovery_follows_codex_service_child(tmp_path, dashboard):
    from session_overview import last_requested_thread, terminal_threads

    for pid, command, children in [("100", "codex", "101 102"), ("101", "codex", ""), ("102", "bash", "")]:
        process = tmp_path / pid
        task = process / "task" / pid
        task.mkdir(parents=True)
        (task / "children").write_text(children)
        (process / "comm").write_text(command + "\n")
        (process / "fd").mkdir()
    (tmp_path / "101/fd/7").symlink_to(tmp_path / "thread-writer-locks" / f"{OLD_THREAD}.lock")
    (tmp_path / "102/fd/8").symlink_to(tmp_path / f"rollout-any-{SHARED_THREAD}.jsonl")
    assert terminal_threads(tmp_path / "100") == [OLD_THREAD]
    (tmp_path / "100/cmdline").write_bytes(f"codex\0resume\0{SHARED_THREAD}\0continue\0".encode())
    assert last_requested_thread(tmp_path / "100") == SHARED_THREAD


def test_terminal_socket_requires_owner_origin_and_pairing(monkeypatch, dashboard):
    async def test_bridge(socket, check_login):
        assert await check_login()
        await socket.accept()
        await socket.send_bytes(b"terminal bridge")
        await socket.close()

    monkeypatch.setattr(dashboard, "bridge", test_bridge)
    client = TestClient(dashboard.app)
    headers = {"Tailscale-User-Login": "owner@example.test", "Cookie": "paired=1",
               "Origin": "https://laptop.example.test"}
    for rejected_header in headers:
        invalid = {**headers, rejected_header: "denied"}
        with pytest.raises(WebSocketDisconnect) as denied:
            with client.websocket_connect("/codex/socket", headers=invalid):
                pytest.fail("Unauthorized socket opened")
        assert denied.value.code == 1008

    legacy = {**headers, "Cookie": "legacy=1"}
    assert client.get("/codex/session", headers=legacy).status_code == 401
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/codex/socket", headers=legacy):
            pytest.fail("Legacy cookie opened terminal")

    with client.websocket_connect("/codex/socket", headers=headers) as socket:
        assert socket.receive_bytes() == b"terminal bridge"


def test_embedded_chat_requires_owner_and_same_origin(dashboard):
    client = TestClient(dashboard.app)
    owner = {"Tailscale-User-Login": "owner@example.test"}
    assert client.get("/chat?view=embedded").status_code == 403
    embedded = client.get("/chat?view=embedded", headers=owner)
    standalone = client.get("/chat?view=session", headers=owner)
    assert embedded.status_code == standalone.status_code == 200
    assert "frame-ancestors 'self'" in embedded.headers["content-security-policy"]
    assert "frame-ancestors 'none'" in standalone.headers["content-security-policy"]


def test_standalone_resume_uses_tailnet_owner_and_origin(monkeypatch, dashboard):
    monkeypatch.setattr(dashboard, "STANDALONE", True)
    monkeypatch.setattr(dashboard, "codex_adapter", lambda: None)
    launched = []

    async def resume(adapter, thread_id, account):
        launched.append((thread_id, account))
        return {"status": "launched"}

    monkeypatch.setattr(dashboard, "resume_selected", resume)
    client = TestClient(dashboard.app)
    owner = {"Tailscale-User-Login": "owner@example.test", "Origin": "https://laptop.example.test"}
    path = "/api/session-resume"
    data = {"session": OLD_THREAD, "account": "account-b"}
    assert client.post(path, headers={"Origin": owner["Origin"]}, json=data).status_code == 403
    assert client.post(path, headers={**owner, "Origin": "https://wrong.example"}, json=data).status_code == 403
    assert client.post(path, headers=owner, json=data).status_code == 202
    assert launched == [(OLD_THREAD, "account-b")]
    assert client.get("/codex", headers=owner).status_code == 404
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/codex/socket", headers={**owner, "Cookie": "paired=1"}):
            pytest.fail("Standalone mode opened the browser terminal")


def test_delete_requires_owner_origin_confirmation_and_idle_thread(monkeypatch, dashboard):
    from contextlib import asynccontextmanager

    import codex_chat as engine

    actions = []
    status = {"type": "active"}

    async def route(thread_id, writing=False):
        assert thread_id == OLD_THREAD and writing
        return SimpleNamespace(path="test-socket"), None, "live"

    async def rpc(method, **params):
        assert params == {"threadId": OLD_THREAD}
        if method == "thread/read":
            return {"thread": {"status": status}}
        actions.append(method)
        return {}

    @asynccontextmanager
    async def connect(path):
        yield SimpleNamespace(request=rpc), None

    monkeypatch.setattr(dashboard.chat, "route", route)
    monkeypatch.setattr(engine, "connect", connect)
    client = TestClient(dashboard.app)
    path = f"/chat/api/threads/{OLD_THREAD}/delete"
    owner = {"Tailscale-User-Login": "owner@example.test", "Origin": "https://laptop.example.test"}
    assert client.post(path, json={"confirm": OLD_THREAD}).status_code == 403
    assert client.post(path, headers={**owner, "Origin": "https://wrong.example"}, json={"confirm": OLD_THREAD}).status_code == 403
    assert client.post(path, headers=owner, json={"confirm": SHARED_THREAD}).status_code == 400
    assert client.post(path, headers=owner, json={"confirm": OLD_THREAD}).status_code == 409
    assert actions == []
    status["type"] = "idle"
    assert client.post(path, headers=owner, json={"confirm": OLD_THREAD}).json() == {"ok": True}
    assert actions == ["thread/delete"]


def test_board_account_usage_exposes_limits_without_account_email(monkeypatch, dashboard):
    from agenthop.models import AccountModel, UsageModel

    account = AccountModel(provider="codex", id="account-a", active=True, authenticated=True,
                           email="private@example.test", usage=UsageModel(status="blocked", fiveHourUsed=100, weeklyUsed=60))
    monkeypatch.setattr(dashboard, "codex_adapter", lambda: SimpleNamespace(accounts=lambda **_: [account]))
    monkeypatch.setattr(dashboard, "usage_refreshed", 0.0)
    client = TestClient(dashboard.app)
    path = "/api/session-accounts"
    assert client.get(path).status_code == 403
    result = client.get(path, headers={"Tailscale-User-Login": "owner@example.test"})
    assert result.status_code == 200
    assert result.json()["accounts"][0]["five_hour_used"] == 100
    assert "private@example.test" not in result.text
    assert result.headers["cache-control"] == "no-store"


def test_board_account_usage_follows_tray_order(monkeypatch, dashboard):
    from agenthop.models import AccountModel, UsageModel

    def account(name, status, *, weekly=0, reset=None, authenticated=True):
        return AccountModel(provider="codex", id=name, active=False, authenticated=authenticated,
                            usage=UsageModel(status=status, weeklyUsed=weekly, fiveHourResetsAt=reset,
                                             fiveHourUsed=100 if status == "blocked" else 0))

    accounts = [account("error", "error"), account("later", "blocked", reset=1_900_000_000),
                account("ready", "ready", weekly=30), account("unknown-reset", "blocked"),
                account("sooner", "blocked", reset=1_800_000_000), account("suggested", "ready", weekly=5),
                account("signed-out", "unknown", authenticated=False)]
    monkeypatch.setattr(dashboard, "codex_adapter", lambda: SimpleNamespace(accounts=lambda **_: accounts))
    result = TestClient(dashboard.app).get("/api/session-accounts", headers={"Tailscale-User-Login": "owner@example.test"})
    assert result.status_code == 200
    rows = result.json()["accounts"]
    assert [row["id"] for row in rows] == ["suggested", "ready", "sooner", "later", "unknown-reset", "error", "signed-out"]
    assert [row["id"] for row in rows if row["selectable"]] == ["suggested", "ready"]
    assert [row["id"] for row in rows if row["recommended"]] == ["suggested"]
    assert rows[2]["unblock_at"] == 1_800_000_000_000


def test_standalone_account_selection_validates_and_only_sets_active_profile(monkeypatch, dashboard):
    from agenthop.models import AccountModel, UsageModel

    monkeypatch.setattr(dashboard, "STANDALONE", True)
    changed = []

    def account(name):
        return AccountModel(provider="codex", id=name, active=False, authenticated=name != "signed-out",
                            duplicate=name == "duplicate", usage=UsageModel(status="blocked") if name == "blocked" else None)

    monkeypatch.setattr(dashboard, "codex_adapter", lambda: SimpleNamespace(account=account, activate=changed.append))
    client = TestClient(dashboard.app)
    url = "/api/session-accounts/select"
    owner = {"Tailscale-User-Login": "owner@example.test", "Origin": "https://laptop.example.test"}
    data = {"account": "account-b"}
    assert client.post(url, json=data).status_code == 403
    assert client.post(url, headers={**owner, "Origin": "https://wrong.example"}, json=data).status_code == 403
    assert client.post(url, headers=owner, json={"account": "../other"}).status_code == 400
    for unavailable in ("signed-out", "duplicate", "blocked"):
        assert client.post(url, headers=owner, json={"account": unavailable}).status_code == 409
    assert changed == []
    assert client.post(url, headers=owner, json=data).json() == data
    assert changed == ["account-b"]


def test_board_resume_requires_terminal_unlock_and_shared_unowned_session(tmp_path, monkeypatch, dashboard):
    import session_resume as handoff

    account = SimpleNamespace(active=True, authenticated=True)
    environment = {"CODEX_HOME": str(tmp_path / "account-b"), "CODEX_SQLITE_HOME": str(tmp_path / ".codex")}
    adapter = SimpleNamespace(account=lambda _: account, launch_environment=lambda _: environment)
    row = {"shared": True, "archived": False, "cwd": str(tmp_path)}
    servers = []
    launched = []

    async def discover(*, force=False):
        return servers

    monkeypatch.setattr(dashboard, "codex_adapter", lambda: adapter)
    monkeypatch.setattr(handoff.engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(handoff.engine.chat, "discover", discover)
    monkeypatch.setattr(handoff.engine, "saved_threads", lambda thread_id: {OLD_THREAD: row})
    monkeypatch.setattr(handoff.engine, "writer_locked", lambda _: False)
    monkeypatch.setattr(handoff, "launch", lambda *args: launched.append(args))
    client = TestClient(dashboard.app)
    path = "/api/session-resume"
    owner = {"Tailscale-User-Login": "owner@example.test", "Origin": "https://laptop.example.test"}
    paired = {**owner, "Cookie": "paired=1"}
    payload = {"session": OLD_THREAD, "account": "account-b"}
    assert client.post(path, headers={"Origin": owner["Origin"], "Cookie": "paired=1"}, json=payload).status_code == 403
    assert client.post(path, headers={**paired, "Origin": "https://wrong.example"}, json=payload).status_code == 403
    assert client.post(path, headers={**owner, "Cookie": "legacy=1"}, json=payload).status_code == 401
    assert client.post(path, headers=owner, json=payload).status_code == 401
    assert client.post(path, headers=paired, json={**payload, "session": "invalid"}).status_code == 400
    account.active = False
    assert client.post(path, headers=paired, json=payload).status_code == 409
    account.active = True
    servers.append(SimpleNamespace(threads={OLD_THREAD}, home=tmp_path / "account-a", path=tmp_path / "a.sock"))
    locked = client.post(path, headers=paired, json=payload)
    assert locked.status_code == 409 and "open on account-a" in locked.text
    servers[0].home = tmp_path / "account-b"
    connected = client.post(path, headers=paired, json=payload)
    assert connected.status_code == 200 and connected.json()["status"] == "connected"
    assert launched == []
    servers.clear()
    private = tmp_path / "mail-desk-codex" / "workspace"
    private.mkdir(parents=True)
    row["cwd"] = str(private)
    assert client.post(path, headers=paired, json=payload).status_code == 409
    assert launched == []
    row["cwd"] = str(tmp_path)
    accepted = client.post(path, headers=paired, json=payload)
    assert accepted.status_code == 202
    assert accepted.json() == {"session": OLD_THREAD, "account": "account-b", "status": "launched"}
    assert launched == [(OLD_THREAD, str(tmp_path), environment)]


def test_session_overview_merges_profiles_and_nested_agents(tmp_path, monkeypatch, dashboard):
    import session_overview as overview

    agent_id = "01911111-1234-7123-8123-123456789aaa"
    nested_id = "01911111-1234-7123-8123-123456789bbb"
    shared = tmp_path / ".codex"
    profiles = tmp_path / ".codex-profiles"
    account_a = profiles / "account-a"
    account_b = profiles / "account-b"
    for home in (shared, account_a, account_b):
        home.mkdir(parents=True)
    (account_a / "auth.json").write_text(json.dumps({"tokens": {"account_id": "account-id-a"}}))
    with sqlite3.connect(shared / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id TEXT, title TEXT, source TEXT, creator_account_id TEXT)")
        source = json.dumps({"subagent": {"thread_spawn": {"parent_thread_id": OLD_THREAD}}})
        db.executemany("INSERT INTO threads VALUES (?, ?, ?, ?)", [
            (OLD_THREAD, "Parent", "cli", "account-id-a"),
            (agent_id, "Worker", source, "account-id-a"),
        ])

    async def discover():
        return [overview.engine.Daemon(tmp_path / "allowed.sock", account_b, frozenset({OLD_THREAD, agent_id, nested_id})),
                overview.engine.Daemon(tmp_path / "other.sock", tmp_path / "outside", frozenset({SHARED_THREAD}))]

    async def metadata(server):
        return {OLD_THREAD: {"status": {"type": "idle"}},
                agent_id: {"status": {"type": "active"}},
                nested_id: {"parentThreadId": agent_id, "agentNickname": "Nested",
                            "status": {"type": "active", "activeFlags": ["waitingOnUserInput"]}}}

    async def previews(server, keys):
        assert keys == [OLD_THREAD]
        return {OLD_THREAD: "Codex: Recent update"}

    terminal = {"profile": "account-a", "pid": 24, "threads": [], "attach": "private-terminal-command",
                "last_requested_thread": OLD_THREAD}
    stale_terminal = {"profile": "account-a", "pid": 25, "threads": [], "last_requested_thread": SHARED_THREAD}
    monkeypatch.setattr(overview.engine, "SHARED", shared)
    monkeypatch.setattr(overview.engine, "PROFILES", profiles)
    monkeypatch.setattr(overview.engine.chat, "discover", discover)
    monkeypatch.setattr(overview.engine, "loaded_metadata", metadata)
    monkeypatch.setattr(overview, "live_previews", previews)
    monkeypatch.setattr(overview, "terminal_inventory", lambda homes: [terminal, stale_terminal])
    client = TestClient(dashboard.app)
    path = "/api/session-overview"
    owner = {"Tailscale-User-Login": "owner@example.test"}
    assert client.get(path).status_code == 403
    assert client.get(path, headers={"Tailscale-User-Login": "other@example.test", "Cookie": "paired=1"}).status_code == 403
    assert client.post(path, headers={**owner, "Cookie": "paired=1", "Origin": "https://laptop.example.test"}).status_code == 404
    response = client.get(path, headers=owner)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    inventory = response.json()
    assert inventory["terminal_counts"] == [{"profile": "account-a", "count": 2}]
    assert inventory["unlinked_terminals"] == [{"pid": 24, "tty": None, "profile": "account-a", "last_requested_thread": OLD_THREAD}]
    rows = {row["id"]: row for row in inventory["threads"]}
    assert set(rows) == {OLD_THREAD, agent_id, nested_id}
    assert rows[OLD_THREAD]["profiles"] == ["account-a"]
    assert rows[OLD_THREAD]["live_profiles"] == ["account-b"]
    assert rows[OLD_THREAD]["preview"] == "Codex: Recent update"
    assert (rows[agent_id]["parent"], rows[agent_id]["state"]) == (OLD_THREAD, "running")
    assert (rows[nested_id]["parent"], rows[nested_id]["state"]) == (agent_id, "waiting")
    assert "account-id-a" not in response.text
    assert "private-terminal-command" not in response.text


def test_chat_send_requires_only_owner_and_origin(monkeypatch, dashboard):
    thread_id = "01911111-1234-7123-8123-123456789abc"
    message_id = "01911111-1234-7123-8123-123456789def"
    sent = []

    async def send(target, text, request_id):
        sent.append((target, text, request_id))
        return {"queued": "test-receipt"}

    monkeypatch.setattr(dashboard.chat, "send", send)
    client = TestClient(dashboard.app)
    path = f"/chat/api/threads/{thread_id}/send"
    headers = {"Tailscale-User-Login": "owner@example.test",
               "Origin": "https://laptop.example.test"}
    payload = {"text": "Run the tests", "requestId": message_id}
    assert client.post(path, headers={**headers, "Origin": "https://wrong.example"}, json=payload).status_code == 403
    assert client.post(path, headers={**headers, "Tailscale-User-Login": "other@example.test"}, json=payload).status_code == 403
    assert client.post(path, headers={"Origin": "https://laptop.example.test"}, json=payload).status_code == 403
    assert client.post(path, headers=headers, json={**payload, "text": ""}).status_code == 400
    assert sent == []
    response = client.post(path, headers=headers, json=payload)
    assert response.status_code == 200 and response.json() == {"queued": "test-receipt"}
    assert sent == [(thread_id, "Run the tests", message_id)]


def test_chat_submission_receipt_blocks_uncertain_retries(tmp_path, monkeypatch, dashboard):
    engine = importlib.import_module("codex_chat")
    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    receipt = {"queued": "sample"}
    assert engine.submission_receipt("thread", "request", action="begin") is None
    with pytest.raises(dashboard.ChatError, match="did not confirm delivery"):
        engine.submission_receipt("thread", "request", action="begin")
    engine.submission_receipt("thread", "request", action="confirmed", receipt=receipt)
    assert engine.submission_receipt("thread", "request", action="begin") == receipt


def test_chat_reads_previous_profile_after_switch(tmp_path, monkeypatch, dashboard):
    engine = importlib.import_module("codex_chat")
    shared = tmp_path / ".codex"
    previous = tmp_path / "profiles" / "previous"
    current = previous.parent / "current"
    previous.mkdir(parents=True)
    current.mkdir()
    shared.mkdir()
    marker = previous.parent / ".active"
    marker.write_text("current\n")
    rollout = previous / "sessions/2026/01/02" / f"rollout-2026-01-02T03-04-05-{OLD_THREAD}.jsonl"
    archived = previous / "archived_sessions" / rollout.name
    archived.parent.mkdir()
    archived.write_text("\n".join(json.dumps({
        "type": "response_item", "payload": {"type": "message", "role": "user",
                                            "content": [{"type": "input_text", "text": f"Message {i}"}]},
    }) for i in range(65)) + "\n")
    for home, entries in [(shared, [(SHARED_THREAD, "Shared", 10, "", None, 2_500, 0)]),
                          (previous, [(OLD_THREAD, "Previous conversation", 15, str(rollout), 2, None, 1),
                                      (SHARED_THREAD, "Stale title", 1, "", 1, None, 0)])]:
        with sqlite3.connect(home / "state_5.sqlite") as db:
            db.execute("""CREATE TABLE threads (id TEXT, title TEXT, updated_at INTEGER,
                        rollout_path TEXT, created_at INTEGER, created_at_ms INTEGER, archived INTEGER)""")
            db.executemany("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)", entries)
    monkeypatch.setattr(engine, "SHARED", shared)
    monkeypatch.setattr(engine, "PROFILES", previous.parent)
    async def no_daemons(*, force=False):
        return []
    monkeypatch.setattr(engine.chat, "discover", no_daemons)
    monkeypatch.setattr(engine, "embedded_profiles", lambda: {OLD_THREAD: {(previous, previous)}})
    authority = {"Tailscale-User-Login": "owner@example.test"}
    client = TestClient(dashboard.app)
    base = "/chat/api/threads"
    assert client.get(base).status_code == 403
    first = client.get(base, headers=authority).json()["threads"]
    assert [(row["id"], row["title"], row["live"]) for row in first] == [
        (SHARED_THREAD, "Shared", False), (OLD_THREAD, "Previous conversation", True)]
    assert first[1]["profiles"] == ["previous"]
    assert "rollouts" not in first[1]
    reply = client.get(f"{base}/{OLD_THREAD}", headers=authority)
    assert reply.status_code == 200
    page = reply.json()
    assert page["read_only"]
    assert page["archived"]
    assert [item["text"] for item in page["items"]] == [f"Message {i}" for i in range(5, 65)]
    older = client.get(f"{base}/{OLD_THREAD}", params={"cursor": page["next"]}, headers=authority).json()
    assert [item["text"] for item in older["items"]] == [f"Message {i}" for i in range(5)]
    assert older["next"] is None
    marker.write_text("previous\n")
    assert client.get(base, headers=authority).json()["threads"] == first

    # A bad shared index must not hide a healthy previous profile.
    (shared / "state_5.sqlite").write_bytes(b"invalid sqlite")
    assert client.get(base, headers=authority).json()["threads"][0]["id"] == OLD_THREAD

    # A symlink with the expected name must not show a different history.
    different = archived.with_name(archived.name.replace(OLD_THREAD, SHARED_THREAD))
    archived.rename(different)
    archived.symlink_to(different)
    assert client.get(f"{base}/{OLD_THREAD}", headers=authority).status_code == 404


def test_session_tool_lists_saved_by_default(monkeypatch, dashboard):
    import asyncio

    async def roster():
        return [{"id": OLD_THREAD, "title": "Yesterday", "live": False, "profiles": ["previous"]},
                {"id": SHARED_THREAD, "title": "Today", "live": True, "profiles": ["current"]}]

    monkeypatch.setattr(dashboard.chat, "roster", roster)
    name = "agenthop_list_sessions"
    assert asyncio.run(dashboard.control.call(None, name, {}))["total"] == 2
    assert asyncio.run(dashboard.control.call(None, name, {"open_only": True}))["total"] == 1
    match = asyncio.run(dashboard.control.call(None, name, {"query": "previous"}))
    assert [row["id"] for row in match["sessions"]] == [OLD_THREAD]


def test_roster_distinguishes_running_waiting_and_open(monkeypatch, dashboard):
    engine = importlib.import_module("codex_chat")
    waiting_id = "01911111-1234-7123-8123-123456789aaa"
    statuses = {
        OLD_THREAD: {"type": "active"},
        SHARED_THREAD: {"type": "idle"},
        waiting_id: {"type": "active", "activeFlags": ["waitingOnApproval"]},
    }

    async def discover():
        return [engine.Daemon(Path("/fake.sock"), engine.SHARED, frozenset(statuses))]

    async def metadata(server):
        return {key: {"status": statuses[key], "createdAt": index + 1}
                for index, key in enumerate(server.threads)}

    monkeypatch.setattr(dashboard.chat, "discover", discover)
    monkeypatch.setattr(engine, "loaded_metadata", metadata)
    monkeypatch.setattr(engine, "saved_threads", dict)
    monkeypatch.setattr(engine, "embedded_profiles", dict)
    response = TestClient(dashboard.app).get(
        "/chat/api/threads", headers={"Tailscale-User-Login": "owner@example.test"})
    assert response.status_code == 200
    assert {row["id"]: (row["live"], row["activity"]) for row in response.json()["threads"]} == {
        OLD_THREAD: (True, "running"), SHARED_THREAD: (True, None), waiting_id: (True, "waiting"),
    }


def test_new_chat_can_be_created_with_tailscale_identity_alone(monkeypatch, dashboard):
    result = {"id": "01911111-1234-7123-8123-123456789abc"}

    async def start(message, request_id):
        assert message == "List sessions"
        return result

    monkeypatch.setattr(dashboard.control, "start", start)
    client = TestClient(dashboard.app)
    path = "/chat/api/threads"
    owner = {"Tailscale-User-Login": "owner@example.test"}
    origin = {"Origin": "https://laptop.example.test"}
    assert client.post(path, headers=owner, json={}).status_code == 403
    assert client.post(path, headers=origin, json={}).status_code == 403
    payload = {"text": "List sessions", "requestId": result["id"]}
    response = client.post(path, headers={**owner, **origin}, json=payload)
    assert response.status_code == 200 and response.json() == result


def test_chat_draft_model_requires_tailscale_owner(monkeypatch, dashboard):
    result = {"model": "gpt-test", "reasoning_effort": "medium"}

    async def draft_model():
        return result

    monkeypatch.setattr(dashboard.chat, "draft_model", draft_model)
    client = TestClient(dashboard.app)
    path = "/chat/api/model"
    assert client.get(path).status_code == 403
    response = client.get(path, headers={"Tailscale-User-Login": "owner@example.test"})
    assert response.status_code == 200 and response.json() == result
