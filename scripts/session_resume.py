"""Resume a saved shared Codex thread under AgentHop's selected profile."""

import asyncio
import os
import shlex
from pathlib import Path
from subprocess import SubprocessError, run

import codex_chat as engine


RESUMING = asyncio.Lock()
TMUX = ("/usr/bin/tmux", "-L", "agenthop-resume")


class ForkAvailable(engine.ChatError):
    pass


async def continue_fork(adapter, owner, thread_id, account, home, cwd, request_id):
    receipt_key = f"fork:{thread_id}:{account}"
    receipt = await asyncio.to_thread(engine.submission_receipt, receipt_key, request_id, action="begin")
    if receipt:
        await asyncio.to_thread(engine.archive_chat, thread_id)
        return receipt
    result = None
    try:
        if await asyncio.to_thread(engine.is_chat_archived, thread_id):
            raise engine.ChatError("This chat is already archived. Refresh Masterview.")
        async with engine.connect(owner.path) as (client, source_home):
            if source_home != owner.home:
                raise engine.ChatError("The source account changed. Refresh the board.")
            current = (await client.request("thread/read", threadId=thread_id))["thread"]
            if current["status"]["type"] not in {"idle", "systemError"}:
                raise engine.ChatError("Wait for the original chat’s turn to finish before continuing a copy.")
        target = await engine.chat.profile_daemon(home)
        async with engine.connect(target.path) as (client, target_home):
            selected = await asyncio.to_thread(adapter.account, account)
            if target_home != home or not selected.active or not selected.authenticated:
                raise engine.ChatError("The selected account changed. Refresh the board.")
            fork = (await client.request("thread/fork", threadId=thread_id, cwd=str(cwd),
                                         excludeTurns=True, deferGoalContinuation=True))["thread"]
            result = {"account": account, "session": fork["id"], "status": "forked"}
            await asyncio.to_thread(engine.submission_receipt, receipt_key, request_id, action="confirmed", receipt=result)
            engine.chat.refreshed = -60
            await client.request("turn/start", threadId=fork["id"], clientUserMessageId=request_id,
                                 input=[{"type": "text", "text": "Continue", "text_elements": []}])
    except (engine.ChatError, engine.RpcError) as error:
        if not result:
            await asyncio.to_thread(engine.submission_receipt, receipt_key, request_id, action="rejected")
            if isinstance(error, engine.ChatError):
                raise
            raise engine.ChatError("Codex rejected the copy. Open the original chat for details.", 503) from error
    except engine.IO_ERRORS as error:
        if not result:
            raise engine.ChatError("Codex did not confirm the copy. Check the board before trying again.", 503) from error
    else:
        result["status"] = "forked_started"
        await asyncio.to_thread(engine.submission_receipt, receipt_key, request_id, action="confirmed", receipt=result)
    await asyncio.to_thread(engine.archive_chat, thread_id)
    return result


def launch(thread_id, cwd, environment):
    wrapper = engine.HOME / ".local/bin/codex-auto"
    if not os.access(wrapper, os.X_OK):
        raise engine.ChatError("codex-auto is unavailable.", 503)
    command = shlex.join([
        "/usr/bin/env", *(f"{name}={value}" for name, value in environment.items()),
        str(wrapper), "resume", thread_id, "continue",
    ])
    try:
        run(["/usr/bin/systemd-run", "--user", "--scope", "--quiet", *TMUX,
             "new-session", "-d", "-s", f"codex-{thread_id}", "-c", cwd, command],
            check=True, capture_output=True, timeout=5)
    except (OSError, SubprocessError) as error:
        raise engine.ChatError("Could not start the resume terminal. Check whether it is already open.", 503) from error


async def resume_selected(adapter, thread_id, account, *, fork_request=None):
    if not isinstance(thread_id, str) or not engine.THREAD_ID.fullmatch(thread_id):
        raise engine.ChatError("Invalid session ID.", 400)
    if not isinstance(account, str) or not engine.PROFILE.fullmatch(account):
        raise engine.ChatError("Select a Codex account in AgentHop first.", 400)
    if fork_request is not None and (not isinstance(fork_request, str) or not engine.THREAD_ID.fullmatch(fork_request)):
        raise engine.ChatError("Invalid copy request ID.", 400)
    async with RESUMING, engine.chat.submission:
        try:
            profile = await asyncio.to_thread(adapter.account, account)
            environment = await asyncio.to_thread(adapter.launch_environment, account)
        except (ValueError, LookupError) as error:
            raise engine.ChatError("That Codex account is unavailable.") from error
        if not profile.active or not profile.authenticated:
            raise engine.ChatError("The selected account changed or needs login. Refresh the board.")
        daemons, saved = await asyncio.gather(engine.chat.discover(force=True),
                                               asyncio.to_thread(engine.saved_threads, thread_id))
        row = saved.get(thread_id)
        if not row or not row["shared"] or row["archived"]:
            raise engine.ChatError("Codex needs a saved, unarchived session in the shared history to resume it.")
        cwd = Path(row["cwd"] or ".")
        if not cwd.is_absolute() or not cwd.is_dir():
            raise engine.ChatError("The session’s working directory is unavailable.")
        if cwd.resolve().is_relative_to((engine.RUNTIME / "mail-desk-codex").resolve()):
            raise engine.ChatError("This conversation must be resumed by its Mail Desk worker.")
        owners = [server for server in daemons if thread_id in server.threads]
        if len(owners) == 1:
            owner = owners[0]
            if owner.path == (engine.RUNTIME / "mail-desk-codex/control.sock").resolve():
                raise engine.ChatError("This conversation is managed by Mail Desk.")
            if owner.home == Path(environment["CODEX_HOME"]):
                return {"account": account, "session": thread_id, "status": "connected"}
            if fork_request:
                return await continue_fork(adapter, owner, thread_id, account, Path(environment["CODEX_HOME"]), cwd, fork_request)
            owner_name = engine.profile_name(owner.home)
            raise ForkAvailable(
                f"This chat is open on {owner_name}. Resuming on {account} requires a copy."
            )
        if len(owners) > 1:
            raise engine.ChatError("Multiple Codex servers report this chat as open. Its owner could not be verified.")
        if await asyncio.to_thread(engine.writer_locked, thread_id):
            raise engine.ChatError("A local Codex process is holding this chat, but its account could not be verified.")
        if fork_request:
            raise engine.ChatError("The original chat is now available. Resume it again to keep the same chat.")
        selected = await asyncio.to_thread(adapter.account, account)
        if not selected.active or not selected.authenticated:
            raise engine.ChatError("The selected account changed. Refresh the board.")
        await asyncio.to_thread(launch, thread_id, str(cwd), environment)
        engine.chat.refreshed = -60
    return {"account": account, "session": thread_id, "status": "launched"}
