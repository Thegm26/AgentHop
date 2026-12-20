"""Serve the AgentHop dashboard through an identity-checked Tailscale proxy."""

import asyncio
import os
import json
import re
import sqlite3
import sys
import time
from pathlib import Path
from subprocess import SubprocessError
from urllib.request import ProxyHandler, Request as LocalRequest, build_opener

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.websockets import WebSocket

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from agenthop.api import app as dashboard
from agenthop.desktop import account_enabled, expected_unblock_at, sorted_accounts
from agenthop.service import recommend_account
from browser_terminal import bridge
import nora_scene
from codex_chat import ChatError, IO_ERRORS, RpcError, THREAD_ID, archive_chat, chat, is_chat_archived
from desktop_controls import desktop_controls
from live_terminals import live_terminals
import nora_work
from phone_terminal import resume, revision, terminal
from session_control import control
from session_overview import overview
from session_resume import ForkAvailable, resume_selected
from system_resources import system_resources
from voice_transcription import recording_response, synthesize


ORIGIN = os.environ["AGENTHOP_TAILNET_ORIGIN"].rstrip("/")
OWNER = os.environ["AGENTHOP_TAILNET_OWNER"].casefold()
STANDALONE = os.environ.get("AGENTHOP_STANDALONE") == "1"
ACCOUNT_COMMAND = re.compile(r"/api/providers/codex/accounts/[A-Za-z0-9._-]+/(?:activate|command)")
PHONE = ROOT / "scripts" / "agenthop_phone"
LOCAL_HTTP = build_opener(ProxyHandler({}))
PHONE_FILES = {
    "/": "index.html", "/settings": "settings.html", "/phone.css": "phone.css",
    "/phone.js": "phone.js", "/sessions.js": "sessions.js",
    "/call.mjs": "call.mjs", "/call-mic.mjs": "call-mic.mjs",
    "/nora.css": "nora.css", "/nora-studio.mjs": "nora-studio.mjs",
    "/nora-loader.mjs": "nora-loader.mjs", "/nora-render.mjs": "art/nora-render.bundle.mjs",
    "/nora.glb": "art/nora.glb", "/nora-poster.png": "art/nora-poster.png",
}
TERMINAL_FILES = {
    "/codex": "codex.html",
    "/codex/terminal.css": "terminal.css",
    "/codex/terminal.mjs": "terminal.mjs",
    "/codex/xterm.css": "node_modules/@xterm/xterm/css/xterm.css",
    "/codex/xterm.mjs": "node_modules/@xterm/xterm/lib/xterm.mjs",
    "/codex/addon-fit.mjs": "node_modules/@xterm/addon-fit/lib/addon-fit.mjs",
}
CHAT_FILES = {"/chat": "chat.html", "/chat/chat.css": "chat.css", "/chat/chat.mjs": "chat.mjs"}
CHAT_ROUTE = re.compile(r"/chat/api/threads(?:/([0-9a-f-]{36})(?:/(send|stop|run-queue|delete|archive|unarchive|voice-reply))?|/(stop))?")
USAGE_LOCK = asyncio.Lock()
usage_refreshed = -300.0


def codex_adapter():
    return dashboard.state.account_service.provider("codex")


async def account_overview(*, refresh=False):
    global usage_refreshed
    async with USAGE_LOCK:
        now = time.monotonic()
        stale = now - usage_refreshed >= 120 or (refresh and now - usage_refreshed >= 10)
        rows = await run_in_threadpool(codex_adapter().accounts, refresh=stale)
        if stale:
            usage_refreshed = time.monotonic()
    accounts = []
    suggested = recommend_account(rows)
    state = {"accounts": [row.model_dump(by_alias=True) for row in rows],
             "recommendation": suggested.model_dump() if suggested else None}
    for row in sorted_accounts(state):
        usage = row["usage"] or {}
        accounts.append({"id": row["id"], "active": row["active"], "authenticated": row["authenticated"],
                         "duplicate": row["duplicate"], "selectable": account_enabled(row),
                         "recommended": bool(suggested and row["id"] == suggested.account),
                         "status": usage.get("status", "unknown"), "unblock_at": expected_unblock_at(row),
                         "five_hour_used": usage.get("fiveHourUsed"), "weekly_used": usage.get("weeklyUsed"),
                         "five_hour_reset": usage.get("fiveHourResetsAt"), "weekly_reset": usage.get("weeklyResetsAt")})
    return {"accounts": accounts}


def select_account(name):
    adapter = codex_adapter()
    try:
        account = adapter.account(name)
    except (ValueError, LookupError) as error:
        raise ChatError("That Codex account is unavailable.", 409) from error
    if not account_enabled(account.model_dump(by_alias=True)):
        raise ChatError("Choose an available Codex account.", 409)
    adapter.activate(name)


def paired_login(headers, *, terminal_access=False):
    if STANDALONE:
        return False
    cookies = [value.decode("latin-1") for key, value in headers if key == b"cookie"]
    if len(cookies) != 1:
        return False
    try:
        request = LocalRequest("http://127.0.0.1:8791/api/status", headers={"Cookie": cookies[0]})
        with LOCAL_HTTP.open(request, timeout=3) as response:
            flag = "terminal_signed_in" if terminal_access else "signed_in"
            return json.load(response).get(flag) is True
    except (OSError, ValueError):
        return False


async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        async def receive_lifespan():
            event = await receive()
            if event["type"] == "lifespan.startup":
                control.recover()
            elif event["type"] == "lifespan.shutdown":
                await control.shutdown()
            return event

        await dashboard(scope, receive_lifespan, send)
        return
    headers = scope["headers"]
    identities = [value.decode("latin-1").casefold() for key, value in headers if key == b"tailscale-user-login"]
    origins = [value.decode("latin-1") for key, value in headers if key == b"origin"]
    if scope["type"] == "websocket":
        socket = WebSocket(scope, receive, send)

        async def check_login():
            return await run_in_threadpool(paired_login, headers, terminal_access=True)

        if not STANDALONE and scope["path"] == "/codex/socket" and identities == [OWNER] and origins == [ORIGIN] and await check_login():
            await bridge(socket, check_login)
        else:
            await socket.close(code=1008)
        return
    method, path = scope["method"], scope["path"]
    if identities != [OWNER]:
        response = JSONResponse({"detail": "Open AgentHop from your signed-in Tailscale device."}, status_code=403)
    elif method == "POST" and origins != [ORIGIN]:
        response = JSONResponse({"detail": "Open AgentHop at its private HTTPS address."}, status_code=403)
    elif STANDALONE and (path == "/settings" or path == "/codex" or path.startswith("/codex/")):
        response = JSONResponse({"detail": "This action is available on the laptop."}, status_code=404)
    elif method == "GET" and path in PHONE_FILES:
        response = FileResponse(PHONE / PHONE_FILES[path],
                                headers={"Cache-Control": "no-store", "Content-Security-Policy":
                                         "default-src 'self'; frame-ancestors 'self'; base-uri 'none'"})
    elif method == "GET" and path in TERMINAL_FILES:
        websocket_origin = ORIGIN.replace("https://", "wss://", 1)
        response = FileResponse(PHONE / TERMINAL_FILES[path], headers={
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
                                       f"connect-src 'self' {websocket_origin}; frame-ancestors 'none'; base-uri 'none'",
        })
    elif method == "GET" and path in CHAT_FILES:
        frame_ancestors = "'none'"
        if path == "/chat" and Request(scope).query_params.get("view") == "embedded":
            frame_ancestors = "'self'"
        response = FileResponse(PHONE / CHAT_FILES[path], headers={
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": f"default-src 'self'; img-src 'self' data:; frame-ancestors {frame_ancestors}; base-uri 'none'",
        })
    elif method == "POST" and path == "/nora/api/scene":
        try:
            if not STANDALONE and not await run_in_threadpool(paired_login, headers, terminal_access=True):
                raise ChatError("Unlock terminal access to commit from this device.", 401)
            data = nora_scene.validate(await chat_payload(Request(scope, receive)))
            result = await run_in_threadpool(nora_scene.commit, ROOT, data)
            response = JSONResponse(result, status_code=201, headers={"Cache-Control": "no-store"})
        except ChatError as error:
            response = JSONResponse({"detail": str(error)}, status_code=error.status)
        except ValueError as error:
            response = JSONResponse({"detail": str(error)}, status_code=400)
        except RuntimeError as error:
            response = JSONResponse({"detail": str(error)}, status_code=409)
    elif method == "POST" and path == "/chat/api/transcribe":
        response = await recording_response(Request(scope, receive))
    elif method == "POST" and path == "/chat/api/speak":
        try:
            data = await chat_payload(Request(scope, receive))
            line = data.get("text")
            if not isinstance(line, str) or not line.strip() or len(line) > 1600:
                raise ChatError("Enter up to 1,600 characters for speech.", 400)
            audio = await run_in_threadpool(synthesize, line)
            response = Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store"})
        except ChatError as error:
            response = JSONResponse({"detail": str(error)}, status_code=error.status)
        except (OSError, RuntimeError, SubprocessError):
            response = JSONResponse({"detail": "Voice playback is unavailable on the laptop."}, status_code=503)
    elif method == "GET" and path == "/chat/api/model":
        response = await chat_response(Request(scope, receive), None, "model")
    elif method in {"GET", "POST"} and path == "/chat/api/nora-work":
        response = await chat_response(Request(scope, receive), None, "nora-work")
    elif match := CHAT_ROUTE.fullmatch(path):
        thread_id, action, draft_action = match.groups()
        response = await chat_response(Request(scope, receive), thread_id, action or draft_action)
    elif method == "GET" and path == "/codex/session":
        allowed = await run_in_threadpool(paired_login, headers, terminal_access=True)
        response = JSONResponse({"ok": allowed}, status_code=200 if allowed else 401,
                                headers={"Cache-Control": "no-store"})
    elif method in {"GET", "POST"} and path == "/api/desktop-controls":
        if not STANDALONE and not await run_in_threadpool(paired_login, headers, terminal_access=True):
            response = JSONResponse({"detail": "Unlock terminal access to use desktop controls."}, status_code=401)
        else:
            try:
                action = None
                if method == "POST":
                    data = await chat_payload(Request(scope, receive))
                    action = data.get("action")
                    if action not in ("hide", "restore"):
                        raise ChatError("Choose to hide or restore the desktop.", 400)
                response = JSONResponse(await run_in_threadpool(desktop_controls, action),
                                        headers={"Cache-Control": "no-store"})
            except ChatError as error:
                response = JSONResponse({"detail": str(error)}, status_code=error.status)
            except ValueError as error:
                response = JSONResponse({"detail": str(error)}, status_code=409)
            except (OSError, SubprocessError):
                response = JSONResponse({"detail": "Desktop controls failed. Retry from Master View."}, status_code=503)
    elif method == "GET" and path == "/api/session-overview":
        try:
            response = JSONResponse(await overview(), headers={"Cache-Control": "no-store"})
        except (OSError, SubprocessError, sqlite3.Error):
            response = JSONResponse({"detail": "Could not read the laptop session inventory."}, status_code=503)
    elif (method, path) in {("GET", "/api/session-accounts"), ("POST", "/api/session-accounts/refresh")}:
        try:
            response = JSONResponse(await account_overview(refresh=method == "POST"), headers={"Cache-Control": "no-store"})
        except (OSError, RuntimeError, SubprocessError, ValueError):
            response = JSONResponse({"detail": "Could not read Codex account usage."}, status_code=503)
    elif STANDALONE and method == "POST" and path == "/api/session-accounts/select":
        try:
            data = await chat_payload(Request(scope, receive))
            account = data.get("account")
            if not isinstance(account, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", account):
                raise ChatError("Choose a valid Codex account.", 400)
            async with USAGE_LOCK:
                await run_in_threadpool(select_account, account)
            response = JSONResponse({"account": account}, headers={"Cache-Control": "no-store"})
        except ChatError as error:
            response = JSONResponse({"detail": str(error)}, status_code=error.status)
        except (OSError, RuntimeError, LookupError, ValueError):
            response = JSONResponse({"detail": "Could not select that Codex account."}, status_code=409)
    elif method == "POST" and path == "/api/session-resume":
        if not STANDALONE and not await run_in_threadpool(paired_login, headers, terminal_access=True):
            response = JSONResponse({"detail": "Unlock terminal access to resume a session."}, status_code=401)
        else:
            try:
                data = await chat_payload(Request(scope, receive))
                result = await resume_selected(codex_adapter(), data.get("session"), data.get("account"),
                                               fork_request=data.get("forkRequest"))
                response = JSONResponse(result, status_code=200 if result["status"] == "connected" else 202,
                                        headers={"Cache-Control": "no-store"})
            except ForkAvailable as error:
                response = JSONResponse({"detail": str(error), "canFork": True}, status_code=error.status)
            except ChatError as error:
                response = JSONResponse({"detail": str(error)}, status_code=error.status)
            except (OSError, sqlite3.Error):
                response = JSONResponse({"detail": "Could not verify the saved Codex session."}, status_code=503)
    elif method == "GET" and path == "/api/system-resources":
        try:
            response = JSONResponse(await run_in_threadpool(system_resources), headers={"Cache-Control": "no-store"})
        except (OSError, ValueError):
            response = JSONResponse({"detail": "Laptop resources unavailable."}, status_code=503)
    elif STANDALONE and path != "/api/health":
        response = JSONResponse({"detail": "This action is available on the laptop."}, status_code=404)
    elif path != "/api/health" and not await run_in_threadpool(paired_login, headers):
        response = JSONResponse({"detail": "Unlock Mail Desk in this browser, then reload AgentHop."}, status_code=401)
    elif method == "GET" and path == "/api/terminals":
        try:
            rows = await run_in_threadpool(live_terminals)
            response = JSONResponse({"terminals": rows}, headers={"Cache-Control": "no-store"})
        except (OSError, SubprocessError):
            response = JSONResponse({"detail": "Could not read the laptop terminal list."}, status_code=503)
    elif method == "GET" and path == "/api/terminal":
        current = await run_in_threadpool(terminal)
        response = JSONResponse({"session": current["session"], "revision": revision(current)} if current else {"session": None})
    elif method == "POST" and path == "/api/terminal/resume":
        try:
            data = await Request(scope, receive).json()
            if not isinstance(data, dict):
                raise ValueError("Invalid request.")
            await run_in_threadpool(resume, data.get("session"), data.get("account"), data.get("revision"))
            response = JSONResponse({"ok": True})
        except ValueError as error:
            response = JSONResponse({"detail": str(error)}, status_code=409)
        except (OSError, SubprocessError):
            response = JSONResponse({"detail": "Could not restart the terminal. Check the laptop before retrying."}, status_code=503)
    elif not (
        method in {"GET", "HEAD"} and (path in {"/dashboard", "/api/health", "/api/state"} or path.startswith("/assets/"))
        or method == "POST" and (path == "/api/refresh" or ACCOUNT_COMMAND.fullmatch(path))
    ):
        response = JSONResponse({"detail": "This action is available on the laptop."}, status_code=404)
    else:
        # The desktop app validates loopback Host and Origin. Translate only
        # after verifying the Tailnet identity, browser origin and action.
        local = [(key, value) for key, value in headers if key not in {b"host", b"origin"}]
        local.append((b"host", b"127.0.0.1"))
        if origins:
            local.append((b"origin", b"http://127.0.0.1"))
        await dashboard({**scope, "headers": local, "path": "/" if path == "/dashboard" else path}, receive, send)
        return
    await response(scope, receive, send)


async def chat_payload(request, *, allow_empty=False):
    payload = bytearray()
    async for chunk in request.stream():
        payload.extend(chunk)
        if len(payload) > 64000:
            raise ChatError("Message is too long.", 413)
    if allow_empty and not payload:
        return {}
    try:
        data = json.loads(payload)
    except (ValueError, UnicodeError) as error:
        raise ChatError("Invalid message.", 400) from error
    if not isinstance(data, dict):
        raise ChatError("Invalid message.", 400)
    return data


async def chat_response(request, thread_id, action):
    headers = {"Cache-Control": "no-store"}
    try:
        if action == "nora-work":
            scope = request.headers.get("x-agenthop-nora", "")
            if not THREAD_ID.fullmatch(scope):
                raise ChatError("Invalid Nora call ID.", 400)
            if request.method == "GET":
                result = {"reports": await nora_work.reports(scope)}
            else:
                data = await chat_payload(request)
                report = data.get("id")
                if type(report) is not int or not 0 < report < 2**63:
                    raise ChatError("Invalid Nora report ID.", 400)
                await run_in_threadpool(nora_work.acknowledge, scope, report)
                result = {"ok": True}
        elif request.method == "GET" and action == "model":
            result = await chat.draft_model()
        elif request.method == "GET" and not thread_id and not action:
            result = {"threads": await chat.roster()}
        elif request.method in {"GET", "POST"} and action == "voice-reply":
            request_id = request.query_params.get("requestId", "")
            if not THREAD_ID.fullmatch(request_id):
                raise ChatError("Invalid message ID.", 400)
            if request.method == "POST":
                control.voice_playback(thread_id, request_id)
                result = {"ok": True}
            else:
                reply = await control.voice_reply(thread_id, request_id,
                    final=request.query_params.get("phase") == "final",
                    queued=request.query_params.get("queued") == "true")
                result = reply if isinstance(reply, dict) else {"text": reply}
        elif request.method == "GET" and not action:
            cursor = request.query_params.get("cursor")
            if cursor and len(cursor) > 4000:
                raise ChatError("Invalid page cursor.", 400)
            result = await chat.read(thread_id, cursor)
            if not cursor:
                result["queue"].extend(control.pending(thread_id))
                result["refining"] = thread_id in control.refining
                result["archived_in_agenthop"] = await run_in_threadpool(is_chat_archived, thread_id)
            result["turn_error"] = await control.turn_error(thread_id)
        elif request.method == "POST" and (not (thread_id or action) or action == "send"):
            data = await chat_payload(request)
            message, request_id = data.get("text"), data.get("requestId")
            if not isinstance(message, str) or not message.strip() or len(message) > 16000:
                raise ChatError("Enter a message of up to 16,000 characters.", 400)
            if not isinstance(request_id, str) or not THREAD_ID.fullmatch(request_id):
                raise ChatError("Invalid message ID.", 400)
            if data.get("voice") is True:
                options = {"worker": True} if not thread_id and data.get("worker") is True else {}
                scope = request.headers.get("x-agenthop-nora")
                if scope is not None:
                    if not THREAD_ID.fullmatch(scope):
                        raise ChatError("Invalid Nora call ID.", 400)
                    options["nora_scope"] = scope
                result = await control.submit(thread_id, message, request_id, voice=True, **options)
            else:
                result = await control.submit(thread_id, message, request_id)
        elif request.method == "POST" and action == "stop":
            data = await chat_payload(request, allow_empty=True)
            request_id = data.get("requestId")
            if request_id is not None:
                if not isinstance(request_id, str) or not THREAD_ID.fullmatch(request_id):
                    raise ChatError("Invalid message ID.", 400)
                result = await control.stop_submission(thread_id, request_id)
            elif thread_id:
                result = await control.stop(thread_id)
            else:
                raise ChatError("A draft needs a message ID to stop.", 400)
        elif request.method == "POST" and action == "run-queue":
            if control.pending(thread_id):
                control.advance(thread_id)
            else:
                await chat.run_queue(thread_id)
            result = {"ok": True}
        elif request.method == "POST" and action == "archive":
            await run_in_threadpool(archive_chat, thread_id)
            result = {"archived_in_agenthop": True}
        elif request.method == "POST" and action == "unarchive":
            await chat.unarchive(thread_id)
            result = {"archived": False, "archived_in_agenthop": False}
        elif request.method == "POST" and action == "delete":
            data = await chat_payload(request)
            if data.get("confirm") != thread_id:
                raise ChatError("Confirm the exact chat before deleting it.", 400)
            if data.get("forks") not in (None, []):
                raise ChatError("Reload AgentHop to delete a single chat.", 400)
            await control.delete(thread_id)
            result = {"ok": True}
        else:
            raise ChatError("Chat action not found.", 404)
        return JSONResponse(result, headers=headers)
    except ChatError as error:
        return JSONResponse({"detail": str(error)}, status_code=error.status, headers=headers)
    except RpcError as error:
        return JSONResponse({"detail": f"Codex rejected the action. {str(error)[:350]}"}, status_code=409, headers=headers)
    except (*IO_ERRORS, sqlite3.Error):
        return JSONResponse({"detail": "The laptop’s Codex server could not be reached. Try again shortly."},
                            status_code=503, headers=headers)
