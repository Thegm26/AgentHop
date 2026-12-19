"""Durable delivery of results from the Codex turns launched by a Nora call."""

import asyncio
from contextlib import closing, contextmanager
import re
import sqlite3

import codex_chat as engine


WORKER_CONTEXT = (
    "Nora will read a short update aloud. Start your final answer with one plain sentence "
    "saying what you achieved or what blocked you. Put links and technical details later."
)
TERMINAL = {"completed", "failed", "interrupted"}
NEEDS_INPUT = {"waitingOnApproval": "Codex needs approval to continue.",
               "waitingOnUserInput": "Codex needs your input to continue."}


@contextmanager
def database():
    state = engine.CHAT_ARCHIVE.parent / "nora"
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(state / "work.sqlite")) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS work (
                scope TEXT NOT NULL, request TEXT NOT NULL, thread TEXT NOT NULL,
                label TEXT NOT NULL, turn TEXT, settled INTEGER,
                PRIMARY KEY (scope, request)
            );
            CREATE TABLE IF NOT EXISTS report (
                id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, request TEXT NOT NULL,
                status TEXT NOT NULL, text TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
                UNIQUE (scope, request, status)
            );
        """)
        yield db


def plain_line(text, limit):
    text = re.sub(r"```.*?(?:```|$)", "", text[:12000], flags=re.S)
    text = re.sub(r"!?\[([^\]]+)\]\([^\n]*?\)", r"\1", text)
    text = re.sub(r"(?:[a-z][a-z0-9+.-]*://|www\.)\S+|\[[^\]]+\]:\s*\S+", "", text, flags=re.I)
    text = re.sub(r"\b(?:[\w-]+\.)+[a-z]{2,}(?:/\S*)?|(?<!\w)(?:[~.]?/|[A-Za-z]:\\|[\w.-]+/)\S+",
                  "", text, flags=re.I)
    text = re.sub(r"\b[\da-f]{7,40}\b", "", text, flags=re.I)
    for line in text.splitlines():
        if line.lstrip().startswith("#"):
            continue
        line = re.sub(r"^\s*(?:[-*>]+|\d+\.)\s*", "", line)
        line = " ".join(line.translate(str.maketrans("", "", "`*_<>")).split())
        if not any(char.isalpha() for char in line):
            continue
        sentence = re.split(r"(?<=[.!?])\s+", line, maxsplit=1)[0].strip(" -:;")
        return sentence if len(sentence) <= limit else ""
    return ""


def register(scope, request, thread, task):
    label = plain_line(task, 12000) or "Codex task"
    if len(label) > 100:
        label = label[:100].rsplit(" ", 1)[0] + "…"
    with database() as db:
        db.execute("INSERT OR IGNORE INTO work (scope, request, thread, label) VALUES (?, ?, ?, ?)",
                   (scope, request, thread, label))


def reject(scope, request):
    with database() as db:
        db.execute("DELETE FROM work WHERE scope=? AND request=? AND turn IS NULL", (scope, request))


def observe(scope, request, turn_id, status, final=""):
    with database() as db:
        if status in TERMINAL:
            updated = db.execute("""UPDATE work SET turn=?, settled=unixepoch()
                WHERE scope=? AND request=? AND settled IS NULL""", (turn_id, scope, request))
            if not updated.rowcount:
                return
            db.execute("DELETE FROM report WHERE scope=? AND request=? AND delivered=0", (scope, request))
            text = {
                "completed": plain_line(final, 165) or "Codex finished. The session has the details.",
                "failed": "Codex ran into an error. The session has the details.",
                "interrupted": "The Codex task was stopped.",
            }[status]
        else:
            updated = db.execute("UPDATE work SET turn=? WHERE scope=? AND request=? AND settled IS NULL",
                                 (turn_id, scope, request))
            if not updated.rowcount:
                return
            if status not in NEEDS_INPUT:
                db.execute("DELETE FROM report WHERE scope=? AND request=? AND delivered=0", (scope, request))
                return
            text = NEEDS_INPUT[status]
        db.execute("INSERT OR IGNORE INTO report (scope, request, status, text) VALUES (?, ?, ?, ?)",
                   (scope, request, status, text))


def final_text(items):
    for phase in ("final_answer", None):
        for item in reversed(items):
            if item.get("type") == "agentMessage" and item.get("phase") == phase and (item.get("text") or "").strip():
                return item["text"]
    return ""


async def inspect_work(thread, request, turn_id):
    server, _, _ = await engine.chat.route(thread)
    async with engine.connect(server.path) as (client, _):
        cursor = None
        while True:
            page = await client.request("thread/turns/list", threadId=thread, cursor=cursor, limit=8,
                                        sortDirection="desc", itemsView="full", deferImages=True)
            for turn in page["data"]:
                items = turn.get("items") or []
                if turn_id:
                    matches = turn["id"] == turn_id
                else:
                    matches = any(item.get("type") == "userMessage" and item.get("clientId") == request
                                  for item in items)
                if not matches:
                    continue
                status = turn["status"]
                if status == "inProgress" and turn is page["data"][0] and cursor is None:
                    thread_info = await client.request("thread/read", threadId=thread)
                    flags = thread_info["thread"]["status"].get("activeFlags") or []
                    status = next((flag for flag in NEEDS_INPUT if flag in flags), status)
                final = final_text(items) if status == "completed" else ""
                return turn.get("completedAt") or 0, request, turn["id"], status, final
            cursor = page.get("nextCursor")
            if not cursor:
                return None


def pending(scope):
    with database() as db:
        return db.execute("""SELECT thread, request, turn FROM work
            WHERE scope=? AND settled IS NULL ORDER BY rowid""", (scope,)).fetchall()


def unread(scope):
    with database() as db:
        rows = db.execute("""SELECT report.id, work.thread, work.label, report.text, report.status
            FROM report JOIN work USING (scope, request) WHERE report.scope=? AND delivered=0
            ORDER BY report.id LIMIT 30""", (scope,)).fetchall()
    return [{"id": id_, "thread": thread, "label": label, "text": text, "status": status}
            for id_, thread, label, text, status in rows]


def acknowledge(scope, id_):
    with database() as db:
        db.execute("UPDATE report SET delivered=1 WHERE scope=? AND id=?", (scope, id_))


async def reports(scope):
    async def refresh(thread, request, turn_id):
        try:
            result = await asyncio.wait_for(inspect_work(thread, request, turn_id), 4)
        except (engine.ChatError, engine.RpcError, *engine.IO_ERRORS):
            # A missing thread or disconnected server does not establish a turn outcome.
            return
        return result

    recovered = await asyncio.gather(*(refresh(*entry) for entry in await asyncio.to_thread(pending, scope)))
    # Preserve the recorded order when several turns finished while nobody was listening.
    for _, request, turn, status, final in sorted(filter(None, recovered), key=lambda result: result[0]):
        await asyncio.to_thread(observe, scope, request, turn, status, final)
    return await asyncio.to_thread(unread, scope)
