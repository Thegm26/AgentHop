"""Read Codex thread indexes without migrating account state."""

import logging
import os
import re
import sqlite3
from contextlib import closing
from pathlib import Path

PROFILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
THREAD_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CHAT_DELETED = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "agenthop/chat-deleted"
log = logging.getLogger(__name__)


def deleted_chat_ids(directory: Path):
    try:
        return {entry.name for entry in directory.iterdir() if THREAD_ID.fullmatch(entry.name) and entry.is_file()}
    except FileNotFoundError:
        return set()


def purged_chat_ids(directory: Path):
    # Empty markers hide chats whose history Codex still needs for forks.
    purged = set()
    for thread_id in deleted_chat_ids(directory):
        try:
            if (directory / thread_id).stat().st_size:
                purged.add(thread_id)
        except FileNotFoundError:
            continue
    return purged


def session_homes(shared: Path, profiles: Path):
    # Removing a login does not remove its shared history.
    if not shared.is_symlink():
        yield shared
    if profiles.is_dir() and not profiles.is_symlink():
        yield from sorted(
            path for path in profiles.iterdir()
            if PROFILE_NAME.fullmatch(path.name) and not path.is_symlink() and path.is_dir()
        )


def indexed_threads(shared: Path, profiles: Path, *, thread_id=None, top_level=False):
    fields = ("id", "name", "title", "preview", "cwd", "created_at", "created_at_ms", "updated_at",
              "archived", "model", "reasoning_effort", "rollout_path", "source",
              "attached_thread_parent_id", "agent_nickname", "agent_role", "creator_account_id")
    failure = None
    readable = False
    for home in session_homes(shared, profiles):
        database = home / "state_5.sqlite"
        if database.is_symlink() or not database.is_file():
            continue
        try:
            with closing(sqlite3.connect(database.absolute().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
                db.row_factory = sqlite3.Row
                columns = {row["name"] for row in db.execute("PRAGMA table_info(threads)")}
                if "id" not in columns:
                    continue
                select = ", ".join(field if field in columns else f"NULL AS {field}" for field in fields)
                filters, args = [], []
                if thread_id is not None:
                    filters.append("id = ?")
                    args.append(thread_id)
                if top_level and "attached_thread_parent_id" in columns:
                    filters.append("attached_thread_parent_id IS NULL")
                if top_level and "source" in columns:
                    filters.append("(CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') END) IS NULL")
                where = " WHERE " + " AND ".join(filters) if filters else ""
                rows = db.execute(f"SELECT {select} FROM threads{where}", args).fetchall()
        except sqlite3.Error:
            failure = sqlite3.OperationalError("Could not read the Codex session indexes")
            log.warning("Could not read Codex session index for %s", home.name, exc_info=True)
            continue
        readable = True
        for row in rows:
            yield home, dict(row)
    if failure and not readable:
        raise failure
