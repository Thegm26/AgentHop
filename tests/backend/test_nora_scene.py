import importlib
import json
import subprocess
from pathlib import Path

import pytest
from starlette.testclient import TestClient


@pytest.fixture
def studio(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    return importlib.import_module("nora_scene")


def test_scene_commit_keeps_unrelated_staged_changes(studio, tmp_path):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=tmp_path, text=True).strip()

    git("init", "-q")
    git("config", "user.name", "Thegm26")
    git("config", "user.email", "georgios.michalakis26@gmail.com")
    (tmp_path / "docs").mkdir()
    git("commit", "--allow-empty", "-m", "Initial")
    (tmp_path / "unrelated.txt").write_text("keep staged", encoding="utf-8")
    git("add", "unrelated.txt")
    scene = studio.validate({"version": 1, "shapes": [
        {"type": "heart", "x": 240, "y": 160, "w": 120, "h": 100, "color": "#FFC0AA"},
    ]})
    result = studio.commit(tmp_path, scene)
    assert git("rev-parse", "HEAD") == result["commit"]
    assert git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD") == result["path"]
    assert git("diff", "--cached", "--name-only") == "unrelated.txt"
    assert json.loads((tmp_path / result["path"]).read_text(encoding="utf-8")) == scene


@pytest.mark.parametrize("changes", [{"x": True}, {"angle": float("nan")}, {"color": "url(example)"}, {"type": "image"}])
def test_scene_validation_rejects_invalid_shapes(studio, changes):
    shape = {"type": "circle", "x": 1, "y": 2, "w": 20, "h": 20, "color": "#ABCDEF"}
    with pytest.raises(ValueError):
        studio.validate({"version": 1, "shapes": [shape | changes]})


def test_scene_route_checks_owner_origin_and_pairing(studio, monkeypatch):
    monkeypatch.setenv("AGENTHOP_TAILNET_ORIGIN", "https://laptop.example.test")
    monkeypatch.setenv("AGENTHOP_TAILNET_OWNER", "owner@example.test")
    dashboard = importlib.import_module("tailnet_dashboard")
    monkeypatch.setattr(dashboard, "ORIGIN", "https://laptop.example.test")
    monkeypatch.setattr(dashboard, "OWNER", "owner@example.test")
    monkeypatch.setattr(dashboard, "STANDALONE", False)
    monkeypatch.setattr(dashboard, "paired_login", lambda headers, *, terminal_access: terminal_access and (b"cookie", b"pair=1") in headers)
    monkeypatch.setattr(studio, "commit", lambda root, scene: {"commit": "abc", "path": "docs/nora-scenes/test.json"})
    client = TestClient(dashboard.app)
    route = "/nora/api/scene"
    owner = {"Tailscale-User-Login": "owner@example.test"}
    headers = {**owner, "Origin": "https://laptop.example.test"}
    assert client.post(route, headers=owner, json={}).status_code == 403
    assert client.post(route, headers=headers, json={}).status_code == 401
    headers["Cookie"] = "pair=1"
    assert client.post(route, headers=headers, json={}).status_code == 400
    shape = {"type": "star", "x": 50, "y": 50, "w": 20, "h": 20, "color": "#123456"}
    response = client.post(route, headers=headers, json={"version": 1, "shapes": [shape]})
    assert response.status_code == 201
    assert response.json()["commit"] == "abc"
