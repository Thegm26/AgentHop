import asyncio
import importlib
import os
import sqlite3
import subprocess
import time
from pathlib import Path

import pytest
from starlette.testclient import TestClient


@pytest.mark.skipif(not os.environ.get("AGENTHOP_TEST_CODEX"), reason="requires a local Codex app-server binary")
@pytest.mark.parametrize("history_mode", ["legacy", "paginated"])
@pytest.mark.parametrize("archive_kind", ["none", "codex", "agenthop"])
def test_delete_parent_preserves_real_forks_and_their_history(tmp_path, monkeypatch, history_mode, archive_kind):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    origin = "https://laptop.example.test"
    owner = "owner@example.test"
    monkeypatch.setenv("AGENTHOP_TAILNET_ORIGIN", origin)
    monkeypatch.setenv("AGENTHOP_TAILNET_OWNER", owner)
    monkeypatch.delenv("AGENTHOP_STANDALONE", raising=False)
    dashboard = importlib.import_module("tailnet_dashboard")
    engine = importlib.import_module("codex_chat")

    home = tmp_path / "codex"
    home.mkdir()
    (home / "config.toml").write_text(
        'model_provider = "fixture"\n'
        '[model_providers.fixture]\n'
        'name = "Fixture"\n'
        'base_url = "http://127.0.0.1:1/v1"\n'
        'request_max_retries = 0\n'
        'stream_max_retries = 0\n'
    )
    sockets = tmp_path / "sockets"
    sockets.mkdir()
    socket = sockets / "app"
    monkeypatch.setattr(engine, "SHARED", home)
    monkeypatch.setattr(engine, "PROFILES", tmp_path / "profiles")
    monkeypatch.setattr(engine, "DAEMONS", sockets)
    monkeypatch.setattr(engine, "RUNTIME", tmp_path)
    monkeypatch.setattr(engine, "active_home", lambda: home)
    monkeypatch.setattr(engine, "CHAT_ARCHIVE", tmp_path / "agenthop-archived")
    monkeypatch.setattr(engine, "CHAT_DELETED", tmp_path / "agenthop-deleted")
    monkeypatch.setattr(engine, "embedded_profiles", lambda: {})
    monkeypatch.setattr(engine, "writer_locked", lambda _: False)
    monkeypatch.setattr(engine, "owned_socket", lambda path: path == socket)
    monkeypatch.setattr(engine, "chat", engine.Chat())
    monkeypatch.setattr(dashboard, "chat", engine.chat)
    monkeypatch.setattr(dashboard, "control", type(dashboard.control)())

    def server():
        return subprocess.Popen(
            [os.environ["AGENTHOP_TEST_CODEX"], "app-server", "--listen", f"unix://{socket}"],
            env={**os.environ, "CODEX_HOME": str(home), "CODEX_SQLITE_HOME": str(home)},
            stdout=subprocess.DEVNULL,
        )

    def wait_for_server():
        for _ in range(100):
            found = asyncio.run(engine.probe(socket)) if socket.exists() else None
            if found:
                assert found.home == home
                return
            time.sleep(.05)
        pytest.fail("Isolated Codex server did not start")

    def stop_server(process):
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)

    async def create_forks():
        async with engine.connect(socket) as (codex, _):
            parent = (await codex.request("thread/start", cwd=str(tmp_path), historyMode=history_mode))["thread"]
            started = await codex.request("turn/start", threadId=parent["id"], input=[{
                "type": "text", "text": "Inherited message",
            }])
            rollout = Path(parent["path"])
            for _ in range(100):
                if rollout.is_file() and "Inherited message" in rollout.read_text():
                    break
                await asyncio.sleep(.05)
            else:
                pytest.fail("Fixture message was not saved")
            await codex.request("turn/interrupt", threadId=parent["id"], turnId=started["turn"]["id"])
            fork = (await codex.request("thread/fork", threadId=parent["id"]))["thread"]
            nested = (await codex.request("thread/fork", threadId=fork["id"]))["thread"]
            assert fork["forkedFromId"] == parent["id"]
            assert nested["forkedFromId"] == fork["id"]
            await codex.request("thread/archive", threadId=parent["id"])
            return parent["id"], fork["id"], nested["id"]

    async def reopen_forks(ids):
        async with engine.connect(socket) as (codex, _):
            for thread_id in ids:
                resumed = await codex.request("thread/resume", threadId=thread_id, excludeTurns=True)
                assert resumed["thread"]["id"] == thread_id

    proc = server()
    try:
        wait_for_server()
        parent, fork, nested = asyncio.run(create_forks())
        profile = engine.PROFILES / "account-other"
        profile.mkdir(parents=True)
        with sqlite3.connect(profile / "state_5.sqlite") as db:
            db.execute("CREATE TABLE threads (id TEXT, title TEXT)")
            db.execute("INSERT INTO threads VALUES (?, ?)", (parent, "Stale profile copy"))
        client = TestClient(dashboard.app)
        headers = {"Tailscale-User-Login": owner, "Origin": origin}
        base = "/chat/api/threads"
        assert client.get(f"{base}/{parent}", headers=headers).json()["archived"]
        response = client.post(f"{base}/{parent}/unarchive", headers=headers, json={})
        assert response.json() == {"archived": False, "archived_in_agenthop": False}
        assert not client.get(f"{base}/{parent}", headers=headers).json()["archived"]
        if archive_kind == "codex":
            async def archive_parent():
                async with engine.connect(socket) as (codex, _):
                    await codex.request("thread/archive", threadId=parent)

            asyncio.run(archive_parent())
        elif archive_kind == "agenthop":
            assert client.post(f"{base}/{parent}/archive", headers=headers, json={}).status_code == 200
        if archive_kind != "none":
            archived_parent = client.get(f"{base}/{parent}", headers=headers).json()
            assert archived_parent["archived" if archive_kind == "codex" else "archived_in_agenthop"]

        def verify_history():
            for thread_id in (fork, nested):
                detail = client.get(f"{base}/{thread_id}", headers=headers)
                assert detail.status_code == 200
                assert any(item.get("text") == "Inherited message" for item in detail.json()["items"]), detail.json()

        def verify_forks():
            assert client.get(f"{base}/{parent}", headers=headers).status_code == 404
            for path in (base, "/api/session-overview"):
                assert {row["id"] for row in client.get(path, headers=headers).json()["threads"]} == {fork, nested}
            verify_history()

        verify_history()
        assert client.post(f"{base}/{parent}/delete", headers=headers, json={"confirm": parent}).json() == {"ok": True}
        assert engine.is_chat_deleted(parent)
        verify_forks()
        stop_server(proc)
        socket.unlink(missing_ok=True)
        proc = server()
        wait_for_server()
        # A fresh dashboard and Codex process must resolve the forks from saved data.
        monkeypatch.setattr(engine, "chat", engine.Chat())
        monkeypatch.setattr(dashboard, "chat", engine.chat)
        verify_forks()
        asyncio.run(reopen_forks((fork, nested)))
        verify_history()
    finally:
        stop_server(proc)
