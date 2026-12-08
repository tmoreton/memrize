"""Attach one scoped connection to Stash, reused by project and file setup."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from agent_client import atomic_write, probe_profile, save
import time
from urllib.parse import urlsplit


def stash_mount(connection, project, clients, attach=True):
    binary = os.environ.get("MEMRIZE_STASH_BIN") or shutil.which("stash")
    if not binary:
        raise RuntimeError("Install Strands Stash 0.1.0 to use a native mount.")
    url, token = connection["url"], connection["token"]
    endpoint = urlsplit(url)
    if not (endpoint.scheme == "https" or (endpoint.scheme == "http" and endpoint.hostname == "127.0.0.1")) or endpoint.username or endpoint.password or endpoint.fragment or not token or any(c.isspace() for c in token):
        raise ValueError("Choose a private connection file downloaded from the workspace.")
    project = Path(project).resolve(strict=True)
    if not project.is_dir():
        raise ValueError("Choose an existing project directory.")
    # Keep mount names from the original CLI for previously installed file connections.
    parts = [str(project), url, token] + clients
    key = hashlib.sha256(json.dumps(parts, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()[:16]
    name = "memrize-" + key
    home = Path.home() / ".memrize" / "stash" / name
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    credential = home / "token"
    config = home / "stash.toml"
    lines = ["version = 1", "mount_point = " + json.dumps(str(home / "workspace"))]
    if clients:
        lines.append("harnesses = " + json.dumps(clients))
    lines += ["[sources.memrize]", 'kind = "mcp"', 'description = "Profile-scoped Memrize memories and skills"',
              "url = " + json.dumps(url), "auth = { bearer = { file = " + json.dumps(str(credential)) + " } }"]
    atomic_write(credential, token.encode())
    atomic_write(config, ("\n".join(lines) + "\n").encode())
    env = dict(os.environ, DO_NOT_TRACK="1", NO_COLOR="1")

    def run(*args):
        result = subprocess.run([binary, *args], capture_output=True, text=True, env=env, timeout=45)
        if result.returncode:
            raise RuntimeError("Stash could not complete " + args[0] + ". Check the local daemon and the connection.")
        return result.stdout

    run("create", name, "--config", str(config))
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        status = run("status", name)
        if "failed" in status.lower() and "ready" not in status:
            raise RuntimeError("Stash could not start the mount.")
        try:
            listing = run("tool", "list", name) if "ready" in status else ""
        except RuntimeError:
            listing = ""
        if "memrize/search_memory" in listing:
            break
        time.sleep(0.25)
    else:
        raise RuntimeError("The Stash mount could not discover this profile’s tools.")
    result = run("tool", "call", name, "memrize/search_memory", "--input", '{"query":"memrize setup verification","limit":1}')
    # A source can return an MCP tool error inside a successful CLI call.
    if "profile" not in result or '"results"' not in result:
        raise RuntimeError("Stash could not verify a profile search.")
    if attach:
        run("attach", name, str(project))
    if not clients:
        profile = probe_profile(connection)
        save(home / "connection.json", {"url": url, "profile": profile["id"]})
    return name


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: npm run stash:connect -- CONNECTION.json PROJECT_DIRECTORY")
    try:
        mount = stash_mount(json.loads(Path(sys.argv[1]).expanduser().read_text()), sys.argv[2], [])
        print("Verified search_memory. Stash attached " + mount + ".")
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
