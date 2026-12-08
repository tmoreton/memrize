"""Connect a local Codex or Claude Code installation to a memrize.ai workspace."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
import webbrowser

ORIGIN = "MEMERIZ_ORIGIN"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verified_profile(credential):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "search_memory", "arguments": {"query": "memrize setup verification", "limit": 1}}}).encode()
    req = Request(ORIGIN + "/mcp/device", data=body, headers={
        "Authorization": "Bearer " + credential, "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    })
    try:
        with build_opener(NoRedirect()).open(req, timeout=15) as response:
            payload = response.read().decode()
            if response.headers.get_content_type() == "text/event-stream":
                payload = next((s[5:].strip() for s in payload.splitlines() if s.startswith("data:")), "{}")
            result = json.loads(payload).get("result", {})
            return result.get("structuredContent", {}).get("profile", {}).get("id")
    except HTTPError as error:
        if error.code in (401, 403):
            return False
        raise RuntimeError("memrize.ai returned HTTP %s. Run setup again." % error.code) from None


@contextlib.contextmanager
def codex_server(executable, cwd):
    proc = subprocess.Popen([executable, "app-server"], cwd=cwd, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    serial = 0

    def call(method, params):
        nonlocal serial
        serial += 1
        proc.stdin.write(json.dumps({"id": serial, "method": method, "params": params}) + "\n")
        proc.stdin.flush()
        for line in proc.stdout:
            answer = json.loads(line)
            if answer.get("id") == serial and "method" not in answer:
                if "error" in answer:
                    raise RuntimeError("Codex could not " + method + ". Check your config permissions and retry in Terminal.")
                return answer["result"]
        raise RuntimeError("Codex closed before it could save or verify the connection.")
    try:
        call("initialize", {"clientInfo": {"name": "memeriz", "version": "1"}, "capabilities": {"experimentalApi": True}})
        proc.stdin.write('{"method":"initialized"}\n')
        proc.stdin.flush()
        yield call
    finally:
        proc.kill()
        proc.wait()


def cli(exe, args, cwd):
    env = dict(os.environ, DISABLE_TELEMETRY="1", DISABLE_ERROR_REPORTING="1")
    return subprocess.run([exe] + args, cwd=cwd, env=env, capture_output=True, text=True, timeout=50)


def claude_user_entry(name):
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR")
    path = (Path(config_dir) if config_dir else Path.home()) / ".claude.json"
    if not path.exists():
        return None
    return json.loads(path.read_text()).get("mcpServers", {}).get(name)


def connect(agent, owner, connection, cwd):
    exe = shutil.which(agent)
    if not exe:
        raise RuntimeError("Install the " + agent + " CLI on this computer and run the command again.")
    name = "memory-" + connection.replace("-", "")[:16]
    url = ORIGIN + "/mcp/device"
    config_paths = {"codex": Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex"),
                    "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home())}
    try:
        config_paths[agent].mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=config_paths[agent]):
            pass
    except OSError:
        raise RuntimeError("Your chat cannot write the agent settings. Paste the same setup command directly into Terminal.") from None
    if agent == "codex":
        with codex_server(exe, cwd) as rpc:
            current = rpc("config/read", {})["config"].get("mcp_servers", {}).get(name)
        headers = (current or {}).get("http_headers") or {}
    else:
        current = claude_user_entry(name)
        headers = (current or {}).get("headers") or {}
    if current and current.get("url") not in (ORIGIN + "/mcp", url):
        raise RuntimeError("An unrelated server already uses this name. Its settings were preserved.")
    prefix = "mzd_" + owner + "." + connection + "."
    existing = headers.get("Authorization", "").removeprefix("Bearer ")
    credential = existing
    profile = verified_profile(existing) if existing.startswith(prefix) else None
    if not profile:
        secret = secrets.token_urlsafe(32)
        credential = prefix + secret
        digest = hashlib.sha256(secret.encode()).hexdigest()
        deadline = int(time.time() + 300)
        link = "%s/connect#pair=%s.%s.%s.%s.%d" % (ORIGIN, agent, owner, connection, digest, deadline)
        fingerprint = digest[:8].upper()
        print("Approve " + fingerprint[:4] + "-" + fingerprint[4:] + " in memrize.ai. If your browser doesn’t open, visit:\n" + link, flush=True)
        webbrowser.open(link)
        while time.time() < deadline:
            profile = verified_profile(credential)
            if profile:
                break
            time.sleep(3)
        else:
            raise RuntimeError("Approval expired. Run the same command to try again.")
        header = {"Authorization": "Bearer " + credential}
        if agent == "codex":
            with codex_server(exe, cwd) as rpc:
                # Read again after browser approval so unrelated changes made meanwhile survive.
                current = rpc("config/read", {})["config"].get("mcp_servers", {}).get(name) or {}
                if current and current.get("url") not in (ORIGIN + "/mcp", url):
                    raise RuntimeError("This entry changed during setup. Run the command again.")
                settings = {k: v for k, v in current.items() if v is not None and k not in (
                    "oauth", "oauth_resource", "scopes", "bearer_token_env_var", "http_headers", "env_http_headers", "http_headers_helper")}
                settings.update(url=url, http_headers=header)
                rpc("config/batchWrite", {"edits": [{"keyPath": "mcp_servers." + name,
                    "mergeStrategy": "replace", "value": settings}]})
        else:
            if claude_user_entry(name) != current:
                raise RuntimeError("The Claude entry changed during setup. Run the command again.")
            replacement = {"type": "http", "url": url, "headers": header}
            if current and cli(exe, ["mcp", "remove", name, "--scope", "user"], cwd).returncode:
                raise RuntimeError("Claude could not update its existing user entry.")
            if cli(exe, ["mcp", "add-json", name, json.dumps(replacement), "--scope", "user"], cwd).returncode:
                if current:
                    cli(exe, ["mcp", "add-json", name, json.dumps(current), "--scope", "user"], cwd)
                raise RuntimeError("Claude could not save the connection. Run the command from your terminal.")
    if agent == "codex":
        with codex_server(exe, cwd) as rpc:
            results = rpc("mcpServerStatus/list", {"serverName": name})
            if not any(s.get("name") == name and any("search_memory" in k for k in s.get("tools", {})) for s in results["data"]):
                raise RuntimeError("Settings saved. Restart Codex and check its memrize.ai tools.")
    else:
        result = cli(exe, ["mcp", "get", name], cwd)
        if result.returncode or "Connected" not in result.stdout:
            raise RuntimeError("Settings saved. Restart Claude Code and check its memrize.ai tools.")
    devices = Path.home() / ".memrize" / "devices"
    devices.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=devices, delete=False, mode="w") as f:
        json.dump({"url": url, "token": credential, "profile": profile, "client": agent}, f)
    os.replace(f.name, devices / (connection + ".json"))
    print("Connected. Verified search_memory. Open a new agent chat to use memrize.ai.")


if __name__ == "__main__":
    uuid = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
    if len(sys.argv) != 3 or sys.argv[1] not in ("codex", "claude") or not re.fullmatch(uuid + r"\." + uuid, sys.argv[2]):
        sys.exit("Copy your connection command from memrize.ai → Agent connections → Set up.")
    try:
        if hasattr(signal, "SIGALRM"):
            def timed_out(signum, frame):
                raise RuntimeError("Setup timed out. Run the same command again.")
            signal.signal(signal.SIGALRM, timed_out)
            signal.alarm(420)
        with tempfile.TemporaryDirectory() as work:
            connect(sys.argv[1], *sys.argv[2].split("."), work)
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
