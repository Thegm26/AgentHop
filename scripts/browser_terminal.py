"""Attach an authorized WebSocket to the laptop's dedicated Codex tmux session."""

import asyncio
import errno
import fcntl
import json
import os
import pty
import struct
import sys
import termios
from pathlib import Path

from starlette.websockets import WebSocketDisconnect


def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


async def ready(fd, *, writing=False):
    loop = asyncio.get_running_loop()
    future = loop.create_future()
    add = loop.add_writer if writing else loop.add_reader
    remove = loop.remove_writer if writing else loop.remove_reader
    add(fd, lambda: None if future.done() else future.set_result(None))
    try:
        await future
    finally:
        remove(fd)


async def send_output(socket, fd):
    while True:
        await ready(fd)
        try:
            data = os.read(fd, 16384)
        except BlockingIOError:
            continue
        except OSError as error:
            if error.errno == errno.EIO:
                return 1000
            raise
        if not data:
            return 1000
        await socket.send_bytes(data)


async def receive_input(socket, fd):
    while True:
        frame = await socket.receive()
        if frame["type"] == "websocket.disconnect":
            return None
        if frame.get("bytes") is not None:
            data = memoryview(frame["bytes"])
            if len(data) > 65536:
                return 1009
            while data:
                try:
                    data = data[os.write(fd, data):]
                except BlockingIOError:
                    await ready(fd, writing=True)
            continue
        message = frame.get("text") or ""
        if len(message) > 128:
            return 1008
        try:
            cols, rows = json.loads(message)
        except (ValueError, TypeError):
            return 1008
        if type(cols) is not int or type(rows) is not int:
            return 1008
        resize(fd, max(10, min(cols, 400)), max(4, min(rows, 160)))


async def monitor_login(check_login):
    while True:
        await asyncio.sleep(5)
        if not await check_login():
            return 1008


async def bridge(socket, check_login):
    master, slave = pty.openpty()
    process = None
    tasks = []
    close_code = 1011
    try:
        await socket.accept()
        resize(slave, 80, 24)
        os.set_blocking(master, False)
        environment = {**os.environ, "TERM": "xterm-256color"}
        environment.pop("TMUX", None)
        process = await asyncio.create_subprocess_exec(
            sys.executable, str(Path(__file__).resolve()),
            stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
            env=environment,
        )
        os.close(slave)
        slave = None
        tasks = [asyncio.create_task(operation) for operation in (
            send_output(socket, master), receive_input(socket, master), monitor_login(check_login),
        )]
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        codes = [task.result() for task in done]
        close_code = None if None in codes else max(codes)
    except WebSocketDisconnect:
        close_code = None
    except OSError:
        pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        os.close(master)
        if slave is not None:
            os.close(slave)
        if process and process.returncode is None:
            try:
                process.terminate()
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(process.wait(), 2)
            except TimeoutError:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                await process.wait()
        if close_code is not None:
            await socket.close(code=close_code)


if __name__ == "__main__":
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    os.execv("/usr/bin/tmux", [
        "tmux", "new-session", "-A", "-s", "codex-remote", "-c", str(Path.home()),
        'exec /usr/bin/zsh -ic "command codex-auto"',
    ])
