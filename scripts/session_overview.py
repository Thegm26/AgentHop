"""Read the session tree and running terminal inventory across AgentHop profiles."""

import asyncio
import json
import os
import re
from collections import Counter, defaultdict
from pathlib import Path
from subprocess import SubprocessError

import codex_chat as engine
from agenthop.session_index import indexed_threads, session_homes
from live_terminals import live_terminals


def thread_source(source):
    if isinstance(source, str):
        try:
            source = json.loads(source)
        except ValueError:
            return None, False
    if not isinstance(source, dict):
        return None, False
    agent = source.get("subAgent", source.get("subagent"))
    if not isinstance(agent, dict):
        return None, agent is not None
    spawn = agent.get("threadSpawn", agent.get("thread_spawn"))
    if not isinstance(spawn, dict):
        return None, True
    return spawn.get("parentThreadId", spawn.get("parent_thread_id")), True


def snippet(text):
    text = " ".join((text or "").split())
    return text if len(text) <= 180 else text[:179].rstrip() + "…"


async def live_previews(server, keys):
    previews = {}
    if not keys:
        return previews
    try:
        async with asyncio.timeout(1.5), engine.connect(server.path) as (client, _):
            for key in keys:
                try:
                    page = await client.request("thread/items/list", threadId=key, limit=20, sortDirection="desc")
                except engine.RpcError:
                    continue
                for entry in page["data"]:
                    kind = entry["item"].get("type")
                    if kind not in {"userMessage", "agentMessage"}:
                        continue
                    text = snippet(engine.display_item(entry)["text"])
                    if text and text != "[Attachment]":
                        previews[key] = ("You: " if kind == "userMessage" else "Codex: ") + text
                        break
    except (*engine.IO_ERRORS, engine.RpcError):
        pass
    return previews


def profile_accounts(homes):
    accounts = defaultdict(set)
    for home in homes:
        auth = home / "auth.json"
        if auth.is_symlink() or not auth.is_file():
            continue
        try:
            account = (json.loads(auth.read_bytes()).get("tokens") or {}).get("account_id")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(account, str) and account:
            accounts[account].add(engine.profile_name(home))
    return accounts


def saved_inventory(homes):
    accounts = profile_accounts(homes)
    rows = {}
    for home, record in indexed_threads(engine.SHARED, engine.PROFILES):
        key = record["id"]
        if not isinstance(key, str) or not engine.THREAD_ID.fullmatch(key):
            continue
        parent, is_agent = thread_source(record["source"])
        role = record["agent_role"]
        row = rows.setdefault(key, {
            "id": key, "parent": parent or record["attached_thread_parent_id"], "is_agent": is_agent,
            "title": (record["agent_nickname"] or record["name"] or record["title"] or record["preview"]
                      or role or "Untitled conversation")[:180],
            "preview": snippet(record["preview"]),
            "role": role, "cwd": record["cwd"], "model": record["model"],
            "updated": record["updated_at"], "archived": bool(record["archived"]), "can_archive": True, "state": None,
            "profiles": set(), "live_profiles": set(),
        })
        if home != engine.SHARED:
            row["profiles"].add(engine.profile_name(home))
        row["profiles"].update(accounts.get(record["creator_account_id"], ()))
        row["parent"] = row["parent"] or parent or record["attached_thread_parent_id"]
        row["is_agent"] |= is_agent
    return rows


def codex_processes(process):
    pending = [process]
    seen = set()
    while pending:
        child = pending.pop()
        if child in seen:
            continue
        seen.add(child)
        try:
            if (child / "comm").read_text().strip() != "codex":
                continue
        except OSError:
            continue
        for task in (child / "task").glob("*/children"):
            try:
                names = task.read_text().split()
            except OSError:
                continue
            pending.extend(child.parent / name for name in names if name.isdecimal())
        yield child


def terminal_threads(process):
    threads = set()
    for owner in codex_processes(process):
        try:
            descriptors = list((owner / "fd").iterdir())
        except OSError:
            continue
        for descriptor in descriptors:
            try:
                path = Path(os.readlink(descriptor))
            except OSError:
                continue
            match = re.fullmatch(r"rollout-.*?(" + engine.THREAD_ID.pattern + r")\.jsonl", path.name)
            if match:
                threads.add(match[1])
            if path.parent.name == "thread-writer-locks" and path.suffix == ".lock" and engine.THREAD_ID.fullmatch(path.stem):
                threads.add(path.stem)
    return sorted(threads)


def last_requested_thread(process):
    # A CLI argument identifies the requested history, not the current thread.
    try:
        args = os.fsdecode((process / "cmdline").read_bytes()).split("\0")
        candidate = args[args.index("resume") + 1]
    except (OSError, ValueError, IndexError):
        return None
    return candidate if engine.THREAD_ID.fullmatch(candidate) else None


def terminal_inventory(homes):
    terminals = []
    for terminal in live_terminals():
        process = Path("/proc") / str(terminal["pid"])
        try:
            variables = (process / "environ").read_bytes().split(b"\0")
            home = next((Path(os.fsdecode(value[11:])) for value in variables if value.startswith(b"CODEX_HOME=")),
                        engine.SHARED)
        except OSError:
            continue
        if home not in homes:
            continue
        threads = terminal_threads(process)
        terminals.append({**terminal, "profile": engine.profile_name(home), "threads": threads,
                          "last_requested_thread": None if threads else last_requested_thread(process)})
    return terminals


def runtime_state(thread):
    status = thread.get("status", {})
    if status.get("type") == "systemError":
        return "error"
    if status.get("type") != "active":
        return "open"
    if set(status.get("activeFlags") or ()) & {"waitingOnApproval", "waitingOnUserInput"}:
        return "waiting"
    return "running"


async def overview():
    homes = set(session_homes(engine.SHARED, engine.PROFILES))
    daemons, rows, terminals, archived = await asyncio.gather(
        engine.chat.discover(), asyncio.to_thread(saved_inventory, homes), asyncio.to_thread(terminal_inventory, homes),
        asyncio.to_thread(engine.archived_chat_ids),
    )
    daemons = [server for server in daemons if server.home in homes]
    metadata = await asyncio.gather(*(engine.loaded_metadata(server, include_agent_errors=True) for server in daemons))
    rank = {None: 0, "open": 1, "error": 2, "running": 3, "waiting": 4}
    for server, details in zip(daemons, metadata):
        for key in server.threads:
            if not engine.THREAD_ID.fullmatch(key):
                continue
            thread = details.get(key, {})
            parent, is_agent = thread_source(thread.get("source"))
            parent = thread.get("parentThreadId") or parent
            is_agent = is_agent or bool(parent)
            row = rows.setdefault(key, {
                "id": key, "parent": parent, "is_agent": is_agent,
                "title": thread.get("agentNickname") or thread.get("name") or thread.get("preview") or "Untitled conversation",
                "preview": snippet(thread.get("preview")),
                "role": thread.get("agentRole"), "cwd": thread.get("cwd"), "model": thread.get("model"),
                "updated": thread.get("updatedAt"), "archived": False, "state": None,
                "profiles": set(), "live_profiles": set(),
            })
            row["parent"] = row["parent"] or parent
            if thread.get("forkedFromId"):
                row["forked_from"] = thread["forkedFromId"]
            if thread.get("ephemeral") is True:
                row["ephemeral"] = True
                if runtime_state(thread) == "error" and not thread.get("name") and not thread.get("preview"):
                    row["empty_failed_chat"] = True
            row["is_agent"] |= is_agent
            if thread.get("name") and not row["is_agent"]:
                row["title"] = thread["name"]
            row["preview"] = row["preview"] or snippet(thread.get("preview"))
            row["model"] = thread.get("model") or row["model"]
            row["live_profiles"].add(engine.profile_name(server.home))
            row["state"] = max((row["state"], runtime_state(thread)), key=rank.get)
            if thread.get("usage_limit_exceeded"):
                row["usage_limit_exceeded"] = True
    for key in await asyncio.to_thread(engine.deleted_chat_ids):
        rows.pop(key, None)
    for terminal in terminals:
        terminal["threads"] = [key for key in terminal["threads"] if key in rows and not rows[key]["archived"]]
        for key in terminal["threads"]:
            rows[key]["live_profiles"].add(terminal["profile"])
            rows[key]["state"] = rows[key]["state"] or "open"
    for row in rows.values():
        row["archived_in_agenthop"] = row["id"] in archived
        row["profiles"] = sorted(row["profiles"])
        row["live_profiles"] = sorted(row["live_profiles"])
    terminal_counts = Counter(terminal["profile"] for terminal in terminals)
    ordered = sorted(rows.values(), key=lambda row: (row["updated"] or 0, row["id"]), reverse=True)
    live_roots = [row["id"] for row in ordered if row["state"] and not row["is_agent"] and not row["parent"]][:12]
    previews = await asyncio.gather(*(live_previews(server, [key for key in live_roots if key in server.threads])
                                     for server in daemons))
    for batch in previews:
        for key, text in batch.items():
            rows[key]["preview"] = text
    unlinked = []
    for terminal in terminals:
        if terminal["threads"]:
            # Agent-only matches also belong to existing conversations.
            continue
        requested = terminal.get("last_requested_thread")
        hint = rows.get(requested)
        if requested and not terminal["threads"] and (hint is None or hint["archived"]):
            # A terminal can outlive the conversation named on its command line.
            continue
        hint_id = None
        if hint and not hint["archived"] and not hint["parent"] and not hint["is_agent"]:
            hint_id = hint["id"]
        unlinked.append({"pid": terminal["pid"], "tty": terminal.get("tty"), "profile": terminal["profile"],
                         "last_requested_thread": hint_id})
    return {
        "threads": ordered,
        "terminal_counts": [{"profile": profile, "count": count} for profile, count in sorted(terminal_counts.items())],
        "unlinked_terminals": unlinked,
    }
