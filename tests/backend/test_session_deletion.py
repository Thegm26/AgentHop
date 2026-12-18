import importlib
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from starlette.testclient import TestClient


THREAD_IDS = [f"01911111-1234-7123-8123-{number:012d}" for number in range(7)]


@pytest.fixture
def dashboard(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    monkeypatch.setenv("AGENTHOP_TAILNET_ORIGIN", "https://laptop.example.test")
    monkeypatch.setenv("AGENTHOP_TAILNET_OWNER", "owner@example.test")
    return importlib.import_module("tailnet_dashboard")


def test_forks_are_listed_deepest_first_including_forks_of_spawned_agents(dashboard, tmp_path, monkeypatch):
    deletion = importlib.import_module("session_deletion")
    root, fork, nested, agent, agent_fork, other, other_fork = THREAD_IDS
    records = []
    for key, ancestor, parent in [
        (root, None, None), (fork, root, None), (nested, fork, None),
        (agent, root, root), (agent_fork, agent, None),
        (other, None, None), (other_fork, other, None),
    ]:
        path = tmp_path / key
        payload = {"id": key, "forked_from_id": ancestor}
        if parent:
            payload["source"] = {"subagent": {"thread_spawn": {"parent_thread_id": parent}}}
        path.write_text(json.dumps({"type": "session_meta", "payload": payload}) + "\n")
        records.append((tmp_path, dict(id=key, rollout_path=str(path), name=key, title=None, preview=None)))
    monkeypatch.setattr(deletion, "indexed_threads", lambda *_: [*records, *records])
    monkeypatch.setattr(deletion.engine, "saved_rollout", lambda row: row["rollouts"][0])

    assert deletion.dependent_forks(root) == [
        {"id": key, "title": key} for key in (nested, fork, agent_fork)
    ]


def test_delete_preview_requires_owner_and_post_requires_exact_forks(dashboard, monkeypatch):
    control_module = importlib.import_module("session_control")
    root, fork, nested, *_ = THREAD_IDS
    plan = [{"id": nested, "title": "Nested fork"}, {"id": fork, "title": "Fork"}]
    monkeypatch.setattr(dashboard, "STANDALONE", True)
    monkeypatch.setattr(dashboard, "dependent_forks", lambda _: plan)
    monkeypatch.setattr(control_module, "dependent_forks", lambda _: plan)
    control = type(dashboard.control)()
    monkeypatch.setattr(dashboard, "control", control)
    if hasattr(control, "pending"):
        monkeypatch.setattr(control, "pending", lambda _: [])
    delete = AsyncMock()
    monkeypatch.setattr(dashboard.chat, "delete_threads", delete)
    client = TestClient(dashboard.app)
    path = f"/chat/api/threads/{root}/delete"
    owner = {"Tailscale-User-Login": "owner@example.test"}
    headers = {**owner, "Origin": "https://laptop.example.test"}

    assert client.get(path).status_code == 403
    assert client.get(path, headers=owner).json() == {"forks": plan}
    confirmed = {"confirm": root, "forks": [fork, nested]}
    assert client.post(path, headers=owner, json=confirmed).status_code == 403
    assert client.post(path, headers=headers, json={**confirmed, "forks": [fork]}).status_code == 409
    control.jobs[nested] = object()
    assert client.post(path, headers=headers, json=confirmed).status_code == 409
    control.jobs.clear()
    delete.assert_not_awaited()

    result = client.post(path, headers=headers, json=confirmed)
    assert result.json() == {"ok": True, "deleted": [nested, fork, root]}
    delete.assert_awaited_once_with([nested, fork, root])

    delete.side_effect = dashboard.PartialDeletion([nested], RuntimeError("The fork is busy."))
    result = client.post(path, headers=headers, json=confirmed)
    assert result.status_code == 409
    assert result.json()["deleted"] == [nested]
