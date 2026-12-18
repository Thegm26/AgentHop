"""Find persisted fork dependencies for AgentHop's delete confirmation."""

import json
from collections import defaultdict
from pathlib import Path

import codex_chat as engine
from agenthop.session_index import indexed_threads


def dependent_forks(thread_id):
    dependencies = defaultdict(list)
    titles = {}
    seen = set()
    for _, record in indexed_threads(engine.SHARED, engine.PROFILES):
        key, rollout = record["id"], record["rollout_path"]
        if not isinstance(key, str) or not engine.THREAD_ID.fullmatch(key) or not rollout:
            continue
        path = engine.saved_rollout({"id": key, "rollouts": [Path(rollout)]})
        if path is None or path in seen:
            continue
        seen.add(path)
        try:
            with path.open("rb") as file:
                meta = json.loads(file.readline(256 * 1024))
        except FileNotFoundError:
            continue
        except (ValueError, UnicodeError) as error:
            raise engine.ChatError("Some saved chat metadata could not be read. Deletion paused.", 503) from error
        if not isinstance(meta, dict) or meta.get("type") != "session_meta":
            continue
        payload = meta.get("payload")
        if not isinstance(payload, dict) or payload.get("id") != key:
            continue
        source = payload.get("source")
        agent = source.get("subagent") if isinstance(source, dict) else None
        spawn = agent.get("thread_spawn") if isinstance(agent, dict) else None
        parent = spawn.get("parent_thread_id") if isinstance(spawn, dict) else None
        fork = payload.get("forked_from_id")
        titles[key] = (record["name"] or record["title"] or record["preview"] or "Untitled chat")[:180]
        # Codex deletes spawned children with their parent. Traverse them
        # to locate any separate chats that forked from their history.
        if isinstance(parent, str):
            dependencies[parent].append((key, False))
        if isinstance(fork, str) and fork != parent:
            dependencies[fork].append((key, not parent))

    ordered = []
    visited = {thread_id}

    def visit(key):
        for child, separate in sorted(set(dependencies[key])):
            if child in visited:
                continue
            visited.add(child)
            visit(child)
            if separate:
                ordered.append({"id": child, "title": titles[child]})

    visit(thread_id)
    return ordered
