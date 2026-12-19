"""Commit a validated workshop snapshot in the AgentHop checkout."""

import json
import re
import subprocess
from pathlib import Path
from uuid import uuid4

PRIMITIVES = (
    "rectangle", "rounded rectangle", "circle", "ellipse", "triangle", "line",
    "diamond", "pentagon", "hexagon", "star", "heart",
)
IDENTITY = "Thegm26 <georgios.michalakis26@gmail.com>"
BOUNDS = {"x": (0, 480), "y": (0, 320), "w": (1, 480), "h": (1, 320), "angle": (-360, 360)}


def validate(data):
    shapes = data.get("shapes")
    if type(data.get("version")) is not int or data["version"] != 1 or not isinstance(shapes, list) or not 1 <= len(shapes) <= 48:
        raise ValueError("A scene must contain between 1 and 48 shapes.")
    normalized = []
    for shape in shapes:
        if not isinstance(shape, dict) or shape.get("type") not in PRIMITIVES:
            raise ValueError("The scene contains an unknown shape.")
        color = shape.get("color")
        if not isinstance(color, str) or not re.fullmatch(r"#[a-fA-F0-9]{6}", color):
            raise ValueError("A shape has an invalid color.")
        geometry = {}
        for key, (low, high) in BOUNDS.items():
            value = shape.get(key, 0 if key == "angle" else None)
            if type(value) not in (int, float) or not low <= value <= high:
                raise ValueError(f"A shape has an invalid {key} value.")
            geometry[key] = value
        normalized.append({"type": shape["type"], **geometry, "color": color.lower()})
    return {"version": 1, "shapes": normalized}


def commit(root: Path, scene: dict):
    def git(*args):
        return subprocess.run(
            ["git", *args], cwd=root, check=True, capture_output=True, text=True, timeout=15,
        ).stdout.strip()

    try:
        configured = f"{git('config', 'user.name')} <{git('config', 'user.email')}>"
        identities = [git("var", key).rsplit(" ", 2)[0] for key in ("GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT")]
        if configured != IDENTITY or identities != [IDENTITY, IDENTITY]:
            raise RuntimeError("The AgentHop checkout must use the configured AgentHop Git identity.")
        if any((root / git("rev-parse", "--git-path", marker)).exists()
               for marker in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply")):
            raise RuntimeError("Finish the Git operation in AgentHop before committing the scene.")
        directory = root / "docs" / "nora-scenes"
        if directory.resolve() != directory:
            raise RuntimeError("The AgentHop scene folder must be inside the checkout.")
        directory.mkdir(exist_ok=True)
        destination = directory / f"{uuid4()}.json"
        path = str(destination.relative_to(root))
        with destination.open("x", encoding="utf-8") as file:
            file.write(json.dumps(scene, indent=2, allow_nan=False) + "\n")
        try:
            git("add", "--intent-to-add", "--", path)
            git("commit", "--only", "-m", "Save Nora workshop scene", "--", path)
        except (OSError, subprocess.SubprocessError) as error:
            try:
                git("reset", "--", path)
            except (OSError, subprocess.SubprocessError):
                raise RuntimeError(f"Scene saved at {path}. Check Git status before retrying.") from error
            raise RuntimeError(f"Scene saved at {path}. Git could not commit it.") from error
        return {"commit": git("log", "-1", "--format=%H", "--", path), "path": path}
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError("AgentHop could not save and commit the scene. Check the checkout and try again.") from error
