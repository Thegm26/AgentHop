"""Read and route AgentHop chat messages to existing local Codex threads."""

import asyncio
import fcntl
import json
import logging
import os
import re
import sqlite3
import stat
import time
from contextlib import asynccontextmanager, closing
from dataclasses import dataclass
from pathlib import Path

from websockets.asyncio.client import unix_connect
from websockets.exceptions import WebSocketException

from agenthop.session_index import CHAT_DELETED, THREAD_ID, indexed_threads, session_homes
from live_terminals import live_terminals
from prompt_refinement import SENSITIVE, generate_title, refinement

MASTERVIEW_MODEL = "gpt-6.2-sol"
MASTERVIEW_EFFORT = "medium"
TITLE_MESSAGE_COUNT = 6


HOME = Path.home()
SHARED = HOME / ".codex"
PROFILES = HOME / ".codex-profiles"
DAEMONS = Path(f"/tmp/codex-daemon-{os.getuid()}")
RUNTIME = Path(f"/run/user/{os.getuid()}")
CHAT_ARCHIVE = Path(os.environ.get("XDG_STATE_HOME") or HOME / ".local/state") / "agenthop/chat-archive"
PROFILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
IO_ERRORS = (OSError, EOFError, TimeoutError, WebSocketException, ValueError, KeyError)
LOGGER = logging.getLogger(__name__)


class ChatError(Exception):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


class PromptCancelled(ChatError):
    def __init__(self):
        super().__init__("Prompt cancelled.")


class PromptSubmission:
    def __init__(self, *, voice=False, nora_scope=None):
        self.result = None
        self.preparation = None
        self.cancelled = False
        self.dispatched = False
        self.voice = voice
        self.nora_scope = nora_scope

    def check(self):
        if self.cancelled:
            raise PromptCancelled()

    async def prepare(self, refine, *args):
        self.check()
        self.preparation = asyncio.create_task(refine(*args))
        try:
            return await self.preparation
        except asyncio.CancelledError:
            self.check()
            raise
        finally:
            self.preparation = None

    def dispatch(self):
        self.check()
        self.dispatched = True

    def cancel(self):
        if self.dispatched:
            return False
        if not self.cancelled:
            self.cancelled = True
            if self.preparation is not None:
                self.preparation.cancel()
        return True


class RpcError(Exception):
    def __init__(self, payload):
        self.code = payload.get("code")
        super().__init__(payload.get("message", "Codex rejected the request."))


class Client:
    def __init__(self, socket):
        self.socket = socket
        self.serial = 0
        self.notifications = None

    async def request(self, method, **params):
        self.serial += 1
        async with asyncio.timeout(8):
            await self.socket.send(json.dumps({"id": self.serial, "method": method, "params": params}))
            while True:
                response = json.loads(await self.socket.recv())
                if response.get("id") != self.serial or "method" in response:
                    if self.notifications is not None and "method" in response:
                        self.notifications.append(response)
                    continue
                if "error" in response:
                    raise RpcError(response["error"])
                return response["result"]


@asynccontextmanager
async def connect(path):
    async with unix_connect(str(path), uri="ws://localhost", open_timeout=1, close_timeout=.3,
                            max_size=32 * 1024 * 1024) as socket:
        client = Client(socket)
        init = await client.request("initialize", clientInfo={"name": "agenthop_chat", "version": "1"},
                                    capabilities={"experimentalApi": True})
        await socket.send('{"method":"initialized"}')
        yield client, Path(init["codexHome"])


@dataclass(frozen=True)
class Daemon:
    path: Path
    home: Path
    threads: frozenset[str]


async def probe(path):
    try:
        async with asyncio.timeout(2), connect(path) as (client, home):
            threads = set()
            cursor = None
            while True:
                page = await client.request("thread/loaded/list", limit=500, cursor=cursor)
                threads.update(page["data"])
                cursor = page.get("nextCursor")
                if cursor is None:
                    return Daemon(path, home, frozenset(threads))
    except (*IO_ERRORS, RpcError):
        return None


async def loaded_metadata(server, *, include_agent_errors=False):
    rows = {}
    if not server.threads:
        return rows
    try:
        async with asyncio.timeout(2), connect(server.path) as (client, _):
            for thread_id in server.threads:
                if not THREAD_ID.fullmatch(thread_id):
                    continue
                try:
                    rows[thread_id] = (await client.request("thread/read", threadId=thread_id))["thread"]
                except RpcError:
                    continue
            if include_agent_errors:
                for thread_id, thread in rows.items():
                    source = thread.get("source")
                    if not isinstance(source, dict) or "subAgent" not in source:
                        continue
                    if thread.get("status", {}).get("type") != "systemError":
                        continue
                    try:
                        page = await client.request("thread/turns/list", threadId=thread_id, limit=1,
                                                    sortDirection="desc", itemsView="notLoaded")
                    except RpcError:
                        continue
                    latest = next(iter(page["data"]), {})
                    if (latest.get("error") or {}).get("codexErrorInfo") == "usageLimitExceeded":
                        thread["usage_limit_exceeded"] = True
    except (*IO_ERRORS, RpcError):
        pass
    return rows


def owned_socket(path):
    try:
        info = path.lstat()
        return stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid()
    except OSError:
        return False


def active_home():
    marker = PROFILES / ".active"
    name = marker.read_text().strip() if marker.is_file() else "default"
    home = SHARED if name == "default" else PROFILES / name
    if not PROFILE.fullmatch(name) or home.is_symlink() or not home.is_dir():
        raise ChatError("Select an available Codex profile in AgentHop.", 503)
    return home


def profile_name(home):
    return "default" if home == SHARED else home.name


def embedded_profiles():
    """Map threads opened by embedded CLI clients to their own message queues."""
    result = {}
    for terminal in live_terminals():
        process = Path("/proc") / str(terminal["pid"])
        try:
            env = (process / "environ").read_bytes().split(b"\0")
            home = next((Path(os.fsdecode(value[11:])) for value in env if value.startswith(b"CODEX_HOME=")), SHARED)
            sqlite_home = next((Path(os.fsdecode(value[18:])) for value in env if value.startswith(b"CODEX_SQLITE_HOME=")), home)
            if sqlite_home not in {SHARED, home} or (home != SHARED and home.parent != PROFILES):
                continue
            descriptors = list((process / "fd").iterdir())
        except OSError:
            continue
        for descriptor in descriptors:
            try:
                filename = Path(os.readlink(descriptor)).name
            except OSError:
                continue
            match = re.fullmatch(r"rollout-.*?(" + THREAD_ID.pattern + r")\.jsonl", filename)
            if match:
                result.setdefault(match[1], set()).add((home, sqlite_home))
    return result


def saved_threads(thread_id=None):
    rows = {}
    deleted = deleted_chat_ids()
    for home, record in indexed_threads(SHARED, PROFILES, thread_id=thread_id, top_level=True):
        key = record["id"]
        if not isinstance(key, str) or not THREAD_ID.fullmatch(key) or key in deleted:
            continue
        if key not in rows:
            rows[key] = {"id": key, "title": (record["name"] or record["title"] or record["preview"]
                                            or "Untitled conversation")[:180],
                         "cwd": record["cwd"], "updated": record["updated_at"], "archived": bool(record["archived"]),
                         "created_at_ms": None,
                         "model": record["model"], "reasoning_effort": record["reasoning_effort"],
                         "shared": home == SHARED, "rollouts": [], "profiles": []}
        row = rows[key]
        if not row["created_at_ms"]:
            row["created_at_ms"] = record["created_at_ms"] or (record["created_at"] or 0) * 1000
        if home != SHARED:
            row["profiles"].append(home.name)
        if isinstance(record["rollout_path"], str) and record["rollout_path"]:
            row["rollouts"].append(Path(record["rollout_path"]))
    return rows


def archived_chat_ids():
    return chat_marker_ids(CHAT_ARCHIVE)


def deleted_chat_ids():
    return chat_marker_ids(CHAT_DELETED)


def chat_marker_ids(directory):
    try:
        return {entry.name for entry in directory.iterdir() if THREAD_ID.fullmatch(entry.name)}
    except FileNotFoundError:
        return set()


def is_chat_archived(thread_id):
    return (CHAT_ARCHIVE / thread_id).is_file()


def is_chat_deleted(thread_id):
    return (CHAT_DELETED / thread_id).is_file()


def record_chat_deletion(thread_id, *, purged):
    CHAT_DELETED.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(
        CHAT_DELETED / thread_id, "w", opener=lambda path, flags: os.open(path, flags, 0o600)
    ) as marker:
        if purged:
            marker.write("purged\n")


def archive_chat(thread_id):
    if not THREAD_ID.fullmatch(thread_id) or thread_id not in saved_threads(thread_id):
        raise ChatError("No saved conversation found to archive.", 404)
    CHAT_ARCHIVE.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Keep visibility separate from Codex's history, index, and running sessions.
    (CHAT_ARCHIVE / thread_id).touch(mode=0o600, exist_ok=True)


def creation_order(row):
    thread_id = row["id"]
    created = row["created_at_ms"]
    if not created and thread_id[14] == "7":
        # UUIDv7 embeds the creation time for older indexes without timestamps.
        created = int(thread_id[:13].replace("-", ""), 16)
    return created or 0, thread_id


def saved_rollout(row):
    """Resolve a known rollout inside its Codex session directories."""
    homes = list(session_homes(SHARED, PROFILES))
    for path in row["rollouts"]:
        filename = re.fullmatch(r"rollout-(\d{4})-(\d{2})-(\d{2})T\d{2}-\d{2}-\d{2}-"
                                + re.escape(row["id"]) + r"\.jsonl", path.name)
        if not filename:
            continue
        roots = [(home / "archived_sessions", ()) for home in homes]
        roots += [(home / "sessions", filename.groups()) for home in homes]
        for directory, suffix in roots:
            boundary = directory.resolve()
            if boundary not in (directory, SHARED / directory.name):
                continue
            for candidate in (path, boundary.joinpath(*suffix, path.name)):
                resolved = candidate.resolve()
                if resolved.name == path.name and resolved.is_relative_to(boundary) and resolved.is_file():
                    return resolved
    return None


def rollout_message(line):
    try:
        entry = json.loads(line)
        payload = entry["payload"]
        if entry["type"] != "response_item" or payload["type"] != "message":
            return None
        role = payload.get("role")
        if role not in {"user", "assistant"}:
            return None
        message = "\n".join(part["text"] for part in payload["content"]
                            if part.get("type") in {"input_text", "output_text"} and part.get("text"))
    except (ValueError, KeyError, TypeError, AttributeError):
        return None
    return {"kind": "userMessage" if role == "user" else "agentMessage", "text": message}


def read_rollout(path, cursor):
    """Return one bounded page of persisted user and assistant messages."""
    page_bytes = 4 * 1024 * 1024
    items = []
    with path.open("rb") as file:
        size = file.seek(0, os.SEEK_END)
        if cursor is not None and not re.fullmatch(r"rollout:[0-9]{1,18}", cursor):
            raise ChatError("Invalid history cursor.", 400)
        end = min(int(cursor[8:]), size) if cursor else size
        start = max(0, end - page_bytes)
        file.seek(start)
        data = file.read(end - start)
        lines = data.splitlines(keepends=True)
        if start and lines:
            start += len(lines[0])
            lines = lines[1:]
        offset = end
        for line in reversed(lines):
            offset -= len(line)
            item = rollout_message(line)
            if item is None:
                continue
            item.update(id=f"rollout:{offset}", text=item["text"][:64000] or "[Attachment]")
            items.append(item)
            if len(items) == 60:
                return list(reversed(items)), f"rollout:{offset}" if offset else None
        next_offset = start if start < end else max(0, end - page_bytes)
        return list(reversed(items)), f"rollout:{next_offset}" if next_offset else None


def writer_locked(thread_id):
    path = SHARED / "thread-writer-locks" / f"{thread_id}.lock"
    try:
        with path.open("rb") as file:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except FileNotFoundError:
        return False
    return False


def submission_receipt(thread_id, request_id, *, action, receipt=None):
    """Record uncertainty before dispatch so retries survive a service restart."""
    database = RUNTIME / "agenthop-chat-requests.sqlite"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS submission (
            thread TEXT, request TEXT, put_at INTEGER NOT NULL, receipt TEXT,
            PRIMARY KEY (thread, request)
        )""")
        key = (thread_id, request_id)
        if action in {"begin", "lookup"}:
            if action == "begin":
                conn.execute("DELETE FROM submission WHERE put_at < unixepoch() - 604800")
            row = conn.execute("SELECT receipt FROM submission WHERE thread=? AND request=?", key).fetchone()
            if row:
                if row[0] is None:
                    raise ChatError("Codex did not confirm delivery. Check the conversation before sending again.", 503)
                return json.loads(row[0])
            if action == "begin":
                conn.execute("INSERT INTO submission VALUES (?, ?, unixepoch(), NULL)", key)
        elif action == "confirmed":
            conn.execute("UPDATE submission SET receipt=? WHERE thread=? AND request=?", (json.dumps(receipt), *key))
        elif action == "rejected":
            conn.execute("DELETE FROM submission WHERE thread=? AND request=?", key)


def automatic_title_claim(thread_id, *, claim=False):
    state = CHAT_ARCHIVE.parent
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    database = state / "automatic-titles.sqlite"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("CREATE TABLE IF NOT EXISTS title_claim (thread TEXT PRIMARY KEY)")
        if claim:
            return conn.execute("INSERT OR IGNORE INTO title_claim VALUES (?)", (thread_id,)).rowcount == 1
        return conn.execute("SELECT 1 FROM title_claim WHERE thread=?", (thread_id,)).fetchone() is not None


def text_input(content):
    return "\n".join(item["text"] for item in content if item.get("type") == "text" and item.get("text"))


def refinement_context(thread_id):
    row = saved_threads(thread_id).get(thread_id)
    if not row:
        return []
    path = saved_rollout(row)
    if not path:
        return []
    # Read the saved conversation in chronological order independently of UI pagination.
    with path.open("rb") as file:
        items = [item for line in file if (item := rollout_message(line)) and item["text"]]
    items = decorate_history(thread_id, items)
    return [{"role": item["kind"], "text": item["text"]} for item in items
            if not item["text"].lstrip().startswith(("<environment_context>", "<turn_aborted>"))
            and not SENSITIVE.search(item["text"])]


async def prepare_message(thread_id, request_id, message, profile):
    try:
        return await refinement.prepare(RUNTIME, thread_id, request_id, message,
                                        lambda: refinement_context(thread_id), profile)
    except (OSError, sqlite3.Error):
        return message


def decorate_history(thread_id, items):
    try:
        return refinement.decorate(RUNTIME, thread_id, items)
    except (OSError, sqlite3.Error):
        return items


def display_item(entry):
    item = entry["item"]
    kind = item.get("type")
    result = {"id": item["id"], "kind": kind}
    if kind == "userMessage":
        result.update(text=text_input(item["content"]) or "[Attachment]", client_id=item.get("clientId"))
    elif kind in {"agentMessage", "plan"}:
        result["text"] = item.get("text", "")
        if kind == "agentMessage":
            result["phase"] = item.get("phase")
    elif kind == "commandExecution":
        result.update(text=item.get("command", ""), status=item.get("status"),
                      output=(item.get("aggregatedOutput") or "")[-12000:], exit_code=item.get("exitCode"))
    elif kind == "fileChange":
        result.update(text="\n".join(change["path"] for change in item.get("changes", []) if "path" in change),
                      status=item.get("status"))
    else:
        return None
    result["text"] = result["text"][:64000]
    return result


class Chat:
    def __init__(self):
        self.daemons = []
        self.refreshed = -60
        self.discovery = asyncio.Lock()
        self.submission = asyncio.Lock()
        self.message_locks = {}
        self.started = {}
        self.title_jobs = {}
        self.title_retry_at = {}
        self.titled = set()

    async def discover(self, force=False):
        async with self.discovery:
            if not force and time.monotonic() - self.refreshed < 4:
                return self.daemons
            paths = set(DAEMONS.iterdir()) if DAEMONS.is_dir() else set()
            self.daemons = [server for server in await asyncio.gather(*(probe(path) for path in paths if owned_socket(path)))
                            if server is not None and (server.home == SHARED or server.home.parent == PROFILES)]
            self.refreshed = time.monotonic()
            return self.daemons

    async def roster(self):
        daemons, rows, embedded, archived = await asyncio.gather(
            self.discover(), asyncio.to_thread(saved_threads), asyncio.to_thread(embedded_profiles),
            asyncio.to_thread(archived_chat_ids),
        )
        live_profiles = {}
        for server in daemons:
            for thread_id in server.threads:
                live_profiles.setdefault(thread_id, set()).add(server.home)
        for thread_id, owners in embedded.items():
            live_profiles.setdefault(thread_id, set()).update(home for home, _ in owners)
        running = set()
        waiting = set()
        for metadata in await asyncio.gather(*(loaded_metadata(server) for server in daemons)):
            for thread_id, thread in metadata.items():
                if thread_id not in rows:
                    if isinstance(thread.get("source"), dict) and "subAgent" in thread["source"]:
                        continue
                    # Empty sessions can be live before Codex creates an index row.
                    rows[thread_id] = {"id": thread_id, "title": thread.get("name") or thread.get("preview")
                                       or "Untitled conversation", "cwd": thread.get("cwd"),
                                       "updated": thread.get("updatedAt", 0), "archived": False, "profiles": [],
                                       "created_at_ms": (thread.get("createdAt") or 0) * 1000}
                elif thread.get("name"):
                    rows[thread_id]["title"] = thread["name"]
                status = thread.get("status", {})
                if status.get("type") == "active":
                    if set(status.get("activeFlags") or ()) & {"waitingOnApproval", "waitingOnUserInput"}:
                        waiting.add(thread_id)
                    else:
                        running.add(thread_id)
        deleted = await asyncio.to_thread(deleted_chat_ids)
        roster = []
        for row in rows.values():
            if row["id"] in deleted:
                continue
            homes = live_profiles.get(row["id"], set())
            profiles = sorted(set(row["profiles"]) | {profile_name(home) for home in homes})
            roster.append({key: value for key, value in row.items() if key not in {"shared", "rollouts", "profiles"}}
                          | {"live": bool(homes), "profiles": profiles, "can_archive": bool(row.get("rollouts")),
                             "archived_in_agenthop": row["id"] in archived,
                             "activity": "running" if row["id"] in running else
                                         "waiting" if row["id"] in waiting else None})
        return sorted(roster, key=creation_order, reverse=True)

    async def route(self, thread_id, writing=False):
        if not THREAD_ID.fullmatch(thread_id) or await asyncio.to_thread(is_chat_deleted, thread_id):
            raise ChatError("Conversation not found.", 404)
        daemons, saved = await asyncio.gather(self.discover(force=writing), asyncio.to_thread(saved_threads, thread_id))
        loaded = [server for server in daemons if thread_id in server.threads]
        if len(loaded) > 1:
            raise ChatError("More than one Codex server has this conversation open.")
        row = saved.get(thread_id)
        if not row and not loaded:
            raise ChatError("Conversation not found.", 404)
        mail_socket = (RUNTIME / "mail-desk-codex/control.sock").resolve()
        if loaded:
            if writing and loaded[0].path == mail_socket:
                raise ChatError("This conversation is managed by Mail Desk.")
            if not row:
                async with connect(loaded[0].path) as (client, _):
                    metadata = (await client.request("thread/read", threadId=thread_id))["thread"]
                if isinstance(metadata.get("source"), dict) and "subAgent" in metadata["source"]:
                    raise ChatError("Conversation not found.", 404)
            return loaded[0], row, "live"
        candidates = await asyncio.to_thread(embedded_profiles)
        owners = candidates.get(thread_id, set())
        locked = await asyncio.to_thread(writer_locked, thread_id)
        if len(owners) > 1 or (locked and not owners and writing):
            raise ChatError("This conversation is open in another Codex process. Its input queue could not be identified.")
        home, sqlite_home = next(iter(owners)) if owners else (None, SHARED)
        if sqlite_home != SHARED or (row and not row["shared"]):
            raise ChatError("Open this conversation in its original Codex profile to send messages.")
        home = home or active_home()
        return await self.profile_daemon(home, daemons, start=writing), row, "embedded" if owners else "saved"

    async def profile_daemon(self, home, daemons=None, *, start=True):
        if daemons is None:
            daemons = await self.discover()
        mail_socket = (RUNTIME / "mail-desk-codex/control.sock").resolve()
        matching = [server for server in daemons if server.home == home]
        # Mail Desk owns a separately configured read-only server. Use it only for threads it already hosts.
        matching = [server for server in matching if server.path != mail_socket]
        if not matching and start:
            if time.monotonic() - self.started.get(home, -60) > 15:
                self.started[home] = time.monotonic()
                process = await asyncio.create_subprocess_exec(
                    str(HOME / ".local/bin/codex"), "app-server", "daemon", "start",
                    env={**os.environ, "CODEX_HOME": str(home), "CODEX_SQLITE_HOME": str(SHARED)},
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                )
                try:
                    await asyncio.wait_for(process.wait(), 6)
                except TimeoutError:
                    process.kill()
                    await process.wait()
            matching = [server for server in await self.discover(force=True)
                        if server.home == home and server.path != mail_socket]
        if not matching:
            raise ChatError("The Codex server for this AgentHop profile is unavailable.", 503)
        return min(matching, key=lambda server: str(server.path))

    async def read(self, thread_id, cursor):
        if not THREAD_ID.fullmatch(thread_id):
            raise ChatError("Conversation not found.", 404)
        if cursor and cursor.startswith("rollout:"):
            return await self.read_local(thread_id, cursor)
        try:
            return await self.read_rpc(thread_id, cursor)
        except (ChatError, RpcError, *IO_ERRORS):
            if cursor:
                raise
            return await self.read_local(thread_id, None)

    async def read_local(self, thread_id, cursor):
        row = (await asyncio.to_thread(saved_threads, thread_id)).get(thread_id)
        if row is None:
            raise ChatError("Conversation not found.", 404)
        path = await asyncio.to_thread(saved_rollout, row)
        if path is None:
            raise ChatError("Codex has a record for this conversation, but its history file is missing.", 404)
        items, following = await asyncio.to_thread(read_rollout, path, cursor)
        return {"id": thread_id, "title": row["title"], "cwd": row["cwd"],
                "profile": ", ".join(row["profiles"]), "model": row["model"],
                "reasoning_effort": row["reasoning_effort"], "location": "saved", "managed": False,
                "read_only": True, "archived": row["archived"], "can_archive": True,
                "state": "unknown", "flags": [], "queue": [],
                "next": following, "items": decorate_history(thread_id, items)}

    @staticmethod
    def title_messages(entries):
        messages = []
        for entry in reversed(entries):
            item = entry["item"]
            if item.get("type") == "userMessage":
                messages.append({"role": "user", "text": text_input(item["content"])})
            elif item.get("type") == "agentMessage" and item.get("phase") in {None, "final_answer"}:
                messages.append({"role": "assistant", "text": item.get("text") or ""})
        return [message for message in messages if message["text"].strip()]

    def schedule_title(self, server, thread_id, page):
        if (thread_id in self.titled or thread_id in self.title_jobs
                or time.monotonic() < self.title_retry_at.get(thread_id, 0)):
            return
        messages = self.title_messages(page["data"])
        cursor = page.get("nextCursor")
        if cursor or len(messages) >= TITLE_MESSAGE_COUNT:
            self.title_jobs[thread_id] = asyncio.create_task(
                self.set_automatic_title(server, thread_id, messages[:TITLE_MESSAGE_COUNT], cursor))

    async def set_automatic_title(self, server, thread_id, messages, cursor=None):
        try:
            if await asyncio.to_thread(automatic_title_claim, thread_id):
                self.titled.add(thread_id)
                return
            if cursor:
                # The displayed page is newest-first. Retrieve older pages before naming.
                async with connect(server.path) as (client, _):
                    while cursor:
                        if cursor.startswith("turns:"):
                            page = await self.turn_page(client, thread_id, cursor.removeprefix("turns:"))
                        else:
                            page = await client.request("thread/items/list", threadId=thread_id, cursor=cursor,
                                                        limit=60, sortDirection="desc", deferOutput={"mcpToolCall": True})
                        messages = (self.title_messages(page["data"]) + messages)[:TITLE_MESSAGE_COUNT]
                        cursor = page.get("nextCursor")
            if len(messages) < TITLE_MESSAGE_COUNT or not any(message["role"] == "user" for message in messages):
                return
            context = [{**message, "text": message["text"][:1000]} for message in messages
                       if not SENSITIVE.search(message["text"])]
            if not context:
                return
            title = await generate_title(context, server.home)
            if not title:
                self.title_retry_at[thread_id] = time.monotonic() + 60
                return
            async with connect(server.path) as (client, _):
                thread = (await client.request("thread/read", threadId=thread_id))["thread"]
                if thread.get("name"):
                    self.titled.add(thread_id)
                else:
                    # Record the attempt before sending so a lost response cannot cause a second rename.
                    claimed = await asyncio.to_thread(automatic_title_claim, thread_id, claim=True)
                    self.titled.add(thread_id)
                    if claimed:
                        await client.request("thread/name/set", threadId=thread_id, name=title)
            self.title_retry_at.pop(thread_id, None)
        except (ChatError, RpcError, *IO_ERRORS, TypeError, AttributeError, sqlite3.Error) as error:
            LOGGER.warning("Automatic title failed for %s (%s)", thread_id, type(error).__name__)
            self.title_retry_at[thread_id] = time.monotonic() + 60
        finally:
            self.title_jobs.pop(thread_id, None)

    async def read_rpc(self, thread_id, cursor):
        server, saved, location = await self.route(thread_id)
        async with connect(server.path) as (client, _):
            thread = (await client.request("thread/read", threadId=thread_id))["thread"]
            if not cursor or not cursor.startswith("turns:"):
                try:
                    page = await client.request("thread/items/list", threadId=thread_id, cursor=cursor,
                                                limit=60, sortDirection="desc", deferOutput={"mcpToolCall": True})
                except RpcError as error:
                    if "not materialized yet" in str(error):
                        page = {"data": []}
                    elif "not supported" in str(error) or error.code == -32601:
                        page = await self.turn_page(client, thread_id, None)
                    else:
                        raise
            else:
                page = await self.turn_page(client, thread_id, cursor.removeprefix("turns:"))
            state = thread["status"]
            try:
                queue = await client.request("thread/queue/list", threadId=thread_id, limit=30)
            except RpcError:
                queue = {"data": []}
            managed = server.path == (RUNTIME / "mail-desk-codex/control.sock").resolve()
            if (not cursor and location == "live" and not managed and not (saved or {}).get("archived")
                    and not thread.get("name") and state["type"] == "idle"):
                self.schedule_title(server, thread_id, page)
            return {"id": thread_id, "title": thread.get("name") or thread.get("preview") or "Untitled conversation",
                    "cwd": thread.get("cwd"), "profile": profile_name(server.home) if location != "saved" else "",
                    "model": thread.get("model") or (saved or {}).get("model"),
                    "reasoning_effort": (thread.get("reasoningEffort") if thread.get("model")
                                         else (saved or {}).get("reasoning_effort")),
                    "location": location, "managed": managed, "archived": (saved or {}).get("archived"),
                    "can_archive": bool(saved),
                    "state": state["type"], "flags": state.get("activeFlags", []),
                    "next": page.get("nextCursor"),
                    "items": decorate_history(thread_id,
                                [item for entry in reversed(page["data"]) if (item := display_item(entry))]),
                    "queue": decorate_history(thread_id, [{"id": item["id"], "kind": "queued",
                                "text": text_input(item["input"])} for item in queue["data"]])}

    async def draft_model(self):
        return {"model": MASTERVIEW_MODEL, "reasoning_effort": MASTERVIEW_EFFORT}

    @staticmethod
    async def turn_page(client, thread_id, cursor):
        try:
            page = await client.request("thread/turns/list", threadId=thread_id, cursor=cursor, limit=8,
                                        sortDirection="desc", itemsView="full")
        except RpcError as error:
            if "ephemeral threads do not support" not in str(error):
                raise
            data = await client.request("thread/read", threadId=thread_id, includeTurns=True)
            page = {"data": list(reversed(data["thread"]["turns"][-8:]))}
        return {"data": [{"item": item} for turn in page["data"] for item in reversed(turn["items"])],
                "nextCursor": "turns:" + page["nextCursor"] if page.get("nextCursor") else None}

    async def send(self, thread_id, message, request_id, submission=None):
        # Preserve per-thread order while other conversations refine independently.
        lock = self.message_locks.setdefault(thread_id, asyncio.Lock())
        async with lock:
            server, row, location = await self.route(thread_id, writing=True)
            if row and row["archived"]:
                raise ChatError("Unarchive this conversation in Codex before sending a message.")
            if location == "saved" and row and str(row["cwd"]).startswith(str(RUNTIME / "mail-desk-codex") + "/"):
                raise ChatError("This conversation must be resumed by its Mail Desk worker.")
            args = (thread_id, request_id, message, server.home)
            prepared = await (submission.prepare(prepare_message, *args) if submission else prepare_message(*args))
            return await self.send_prepared(thread_id, prepared, request_id, submission)

    async def send_prepared(self, thread_id, prepared, request_id, submission=None):
        async with self.submission:
            server, row, location = await self.route(thread_id, writing=True)
            if row and row["archived"]:
                raise ChatError("Unarchive this conversation in Codex before sending a message.")
            if location == "saved" and row and str(row["cwd"]).startswith(str(RUNTIME / "mail-desk-codex") + "/"):
                raise ChatError("This conversation must be resumed by its Mail Desk worker.")
            async with connect(server.path) as (client, _):
                if location == "saved":
                    await client.request("thread/resume", threadId=thread_id, excludeTurns=True)
                existing = await asyncio.to_thread(submission_receipt, thread_id, request_id, action="begin")
                if existing:
                    if submission:
                        submission.dispatched = True
                    return existing
                try:
                    if submission:
                        submission.dispatch()
                    result = await client.request("thread/queue/add", threadId=thread_id, clientUserMessageId=request_id,
                                                  input=[{"type": "text", "text": prepared, "text_elements": []}])
                    receipt = {"queued": result["queuedSubmission"]["id"], "embedded": location == "embedded"}
                except (PromptCancelled, RpcError):
                    await asyncio.to_thread(submission_receipt, thread_id, request_id, action="rejected")
                    raise
                except IO_ERRORS as error:
                    raise ChatError("Codex did not confirm delivery. Check the conversation before sending again.", 503) from error
                await asyncio.to_thread(submission_receipt, thread_id, request_id, action="confirmed", receipt=receipt)
            self.refreshed = -60
            return receipt

    async def stop(self, thread_id, turn_id=None):
        server, _, location = await self.route(thread_id, writing=True)
        if location != "live":
            raise ChatError("Stop is available while the owning Codex server is reachable.")
        async with connect(server.path) as (client, _):
            if turn_id is None:
                page = await client.request("thread/turns/list", threadId=thread_id, limit=1, itemsView="notLoaded")
                turn = next((turn for turn in page["data"] if turn["status"] == "inProgress"), None)
                if not turn:
                    raise ChatError("There is no active turn to stop.")
                turn_id = turn["id"]
            await client.request("turn/interrupt", threadId=thread_id, turnId=turn_id)

    async def delete(self, thread_id):
        if not THREAD_ID.fullmatch(thread_id):
            raise ChatError("Conversation not found.", 404)
        async with self.submission:
            if await asyncio.to_thread(is_chat_deleted, thread_id):
                return
            server, row, location = await self.route(thread_id, writing=True)
            if location == "embedded":
                raise ChatError("Close this conversation in its original Codex client before deleting it.")
            if row and Path(row["cwd"] or "/").resolve().is_relative_to((RUNTIME / "mail-desk-codex").resolve()):
                raise ChatError("This conversation is managed by Mail Desk.")
            async with connect(server.path) as (client, _):
                thread = (await client.request("thread/read", threadId=thread_id))["thread"]
                if Path(thread.get("cwd") or "/").resolve().is_relative_to((RUNTIME / "mail-desk-codex").resolve()):
                    raise ChatError("This conversation is managed by Mail Desk.")
                if thread.get("parentThreadId") or isinstance(thread.get("source"), dict) and "subAgent" in thread["source"]:
                    raise ChatError("Spawned sessions cannot be deleted from AgentHop.")
                if thread["status"]["type"] == "active":
                    raise ChatError("Wait for this turn to finish or stop it before deleting the chat.")
                purged = True
                try:
                    await client.request("thread/delete", threadId=thread_id)
                except RpcError as error:
                    message = str(error)
                    locked = re.fullmatch(rf"thread ({THREAD_ID.pattern}) already has an active writer", message)
                    if locked and locked[1] == thread_id:
                        raise
                    if not locked and message != f"cannot delete thread {thread_id}: forked history still references it":
                        raise
                    # Codex retains the data while a dependent thread still uses it.
                    purged = False
                await asyncio.to_thread(record_chat_deletion, thread_id, purged=purged)
            self.refreshed = -60
            try:
                await asyncio.to_thread((CHAT_ARCHIVE / thread_id).unlink, missing_ok=True)
                await asyncio.to_thread(refinement.forget, RUNTIME, thread_id)
            except (OSError, sqlite3.Error):
                pass

    async def unarchive(self, thread_id):
        async with self.submission:
            row = (await asyncio.to_thread(saved_threads, thread_id)).get(thread_id)
            if row is None:
                raise ChatError("No saved conversation found to unarchive.", 404)
            if row["archived"]:
                server, _, _ = await self.route(thread_id, writing=True)
                async with connect(server.path) as (client, _):
                    await client.request("thread/unarchive", threadId=thread_id)
                self.refreshed = -60
            await asyncio.to_thread((CHAT_ARCHIVE / thread_id).unlink, missing_ok=True)

    async def run_queue(self, thread_id):
        async with self.submission:
            server, _, location = await self.route(thread_id, writing=True)
            if location != "live":
                raise ChatError("The conversation must be open on a reachable Codex server.")
            async with connect(server.path) as (client, _):
                await client.request("thread/queue/start", threadId=thread_id)


chat = Chat()
