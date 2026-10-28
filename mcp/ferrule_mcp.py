#!/usr/bin/env python3
"""Expose ferrule's live terminal sessions to Claude Code over MCP.

ferrule's backend holds the sessions and serves a 0600 Unix control socket
(line-delimited JSON). This stdio MCP server — the one Claude Code launches —
is a thin client over that socket, so Claude Code can list the open sessions,
read their recent output, and type into them.

Register it with Claude Code:

    claude mcp add ferrule -- python3 /Volumes/PandorasBox/code/tools/ferrule/mcp/ferrule_mcp.py

ferrule must be running (it creates the socket on launch). Authorized use only:
this drives live device sessions.
"""
import json
import os
import re
import socket

from mcp.server.fastmcp import FastMCP

server = FastMCP("ferrule")

_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]")


def _sock_path() -> str:
    env = os.environ.get("FERRULE_SOCK")
    if env:
        return env
    # Tauri app_config_dir on macOS; override with FERRULE_SOCK elsewhere.
    return os.path.expanduser(
        "~/Library/Application Support/dev.sp1r4.ferrule/control.sock"
    )


def _request(obj: dict, timeout: float = 10.0) -> dict:
    path = _sock_path()
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(path)
    except OSError as e:
        return {"ok": False, "error": "ferrule not reachable at %s (%s). Is ferrule running?" % (path, e)}
    try:
        s.sendall((json.dumps(obj) + "\n").encode("utf-8"))
        buf = b""
        while b"\n" not in buf:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
        line = buf.split(b"\n", 1)[0]
        return json.loads(line.decode("utf-8", "replace"))
    except (OSError, ValueError) as e:
        return {"ok": False, "error": "control socket error: %s" % e}
    finally:
        s.close()


@server.tool(description="List ferrule's open terminal sessions (id + label).")
def list_sessions() -> dict:
    return _request({"op": "sessions"})


@server.tool(
    description="Read a session's recent output (the last ~64 KB). Set raw=true "
    "to keep ANSI escape codes; default strips them to plain text."
)
def read_session(session_id: str, raw: bool = False) -> dict:
    resp = _request({"op": "read", "id": session_id})
    if resp.get("ok") and not raw:
        resp["output"] = _ANSI.sub("", resp.get("output", ""))
    return resp


@server.tool(
    description="Type text into a session. By default a carriage return is "
    "appended so it runs as a command; set enter=false for a partial line or "
    "to send control keys as-is."
)
def send_keys(session_id: str, text: str, enter: bool = True) -> dict:
    data = text + ("\r" if enter else "")
    return _request({"op": "send", "id": session_id, "data": data})


if __name__ == "__main__":
    server.run()
