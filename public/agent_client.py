"""Private file writes and MCP requests shared by the downloadable installers."""
import json
import os
from pathlib import Path
import tempfile
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def read_json(path, default):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def atomic_write(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def save(path, data):
    atomic_write(path, (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode())


def rpc(conn, method, params=None, timeout=3):
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    request = Request(conn["url"], data=json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(), headers={
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer " + conn["token"]})
    with build_opener(NoRedirect()).open(request, timeout=timeout) as response:
        data = response.read(512 * 1024).decode()
        if response.headers.get_content_type() == "text/event-stream":
            data = next(line[5:].strip() for line in data.splitlines() if line.startswith("data:"))
    reply = json.loads(data)
    if "error" in reply:
        raise RuntimeError("Workspace request declined.")
    return reply["result"]


def call(conn, tool, timeout=3, **kwargs):
    result = rpc(conn, "tools/call", {"name": tool, "arguments": kwargs}, timeout)
    if result.get("isError"):
        raise RuntimeError("The workspace declined the operation. Check the connection and try again.")
    return result["structuredContent"] if "structuredContent" in result else json.loads(result["content"][0]["text"])


def probe_profile(conn):
    return call(conn, "search_memory", timeout=15, query="memrize setup verification", limit=1)["profile"]
