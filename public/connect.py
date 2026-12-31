"""Connect an AI assistant to a memrize.ai workspace using native setup or a temporary shell session."""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import plistlib
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from uuid import uuid4
from agent_client import NoRedirect, atomic_write, call, read_json, rpc, save
from urllib.request import Request, build_opener
import webbrowser

ORIGIN = "MEMERIZ_ORIGIN"
CLIENTS = {"codex": "Codex", "claude": "Claude Code", "agent": "AI assistant"}
ACCESS = {"read": "Look up memories", "write": "Look up and save memories", "edit": "Look up, save and edit memories"}
HISTORY_MODULES = {}


class NativeUnavailable(RuntimeError):
    pass


def open_browser(link):
    try:
        if webbrowser.open(link):
            return
    except (OSError, webbrowser.Error):
        pass
    print("Open the link above in the browser you use for Memrize.", flush=True)


def lookup(conn):
    return call(conn, "search_memory", timeout=15, query="memrize setup verification", limit=1, includeAccess=True)


def paired_lookup(credential, url):
    try:
        return lookup({"url": url, "token": credential})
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
                    raise RuntimeError("Codex could not " + method + ". Check settings permissions and continue this request.")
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
    try:
        return subprocess.run([exe] + args, cwd=cwd, env=env, capture_output=True, text=True, timeout=50)
    except subprocess.TimeoutExpired:
        # The CLI arguments can include a private Authorization header.
        raise RuntimeError("The agent timed out. Continue the same request.") from None


def claude_user_entry(name):
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR")
    path = (Path(config_dir) if config_dir else Path.home()) / ".claude.json"
    if not path.exists():
        return None
    return json.loads(path.read_text()).get("mcpServers", {}).get(name)


def native_client(agent):
    exe = shutil.which(agent)
    if not exe:
        raise NativeUnavailable("The " + agent + " CLI is unavailable on this computer.")
    config_paths = {"codex": Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex"),
                    "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home())}
    try:
        config_paths[agent].mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=config_paths[agent]):
            pass
        devices = Path.home() / ".memrize" / "devices"
        devices.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=devices):
            pass
    except OSError:
        raise NativeUnavailable("This chat cannot write the agent settings.") from None
    return exe


def current_entry(agent, exe, name, cwd):
    if agent == "codex":
        with codex_server(exe, cwd) as rpc:
            current = rpc("config/read", {})["config"].get("mcp_servers", {}).get(name)
    else:
        current = claude_user_entry(name)
    return current


def connect(agent, owner, connection, cwd, browser):
    exe = native_client(agent)
    name = "memory-" + connection.replace("-", "")[:16]
    url = ORIGIN + "/mcp/device"
    current = current_entry(agent, exe, name, cwd)
    if current is not None and current.get("url") not in (ORIGIN + "/mcp", url):
        raise RuntimeError("An unrelated server already uses this name. Its settings were preserved.")
    headers = (current or {}).get("http_headers" if agent == "codex" else "headers") or {}
    prefix = "mzd_" + owner + "." + connection + "."
    existing = headers.get("Authorization", "").removeprefix("Bearer ")
    credential = existing
    result = paired_lookup(existing, url) if existing.startswith(prefix) else None
    if not result:
        secret = secrets.token_urlsafe(32)
        credential = prefix + secret
        digest = hashlib.sha256(secret.encode()).hexdigest()
        deadline = int(time.time() + 300)
        link = "%s/connect#pair=%s.%s.%s.%s.%d" % (ORIGIN, agent, owner, connection, digest, deadline)
        fingerprint = digest[:8].upper()
        print(scope(agent, False) + ". Match " + fingerprint[:4] + "-" + fingerprint[4:] + " in your usual browser.\n" + link, flush=True)
        if browser:
            open_browser(link)
        while time.time() < deadline:
            result = paired_lookup(credential, url)
            if result:
                break
            time.sleep(3)
        else:
            raise RuntimeError("Approval expired. Run the same command to try again.")
    install_native(agent, exe, name, url, credential, current, cwd)
    devices = Path.home() / ".memrize" / "devices"
    save(devices / (connection + ".json"), {"url": url, "token": credential, "profile": result["profile"]["id"], "client": agent})
    report_access(result, agent, name)


def install_native(agent, exe, name, url, credential, current, cwd):
    headers = (current or {}).get("http_headers" if agent == "codex" else "headers") or {}
    if (current or {}).get("url") != url or headers.get("Authorization") != "Bearer " + credential:
        header = {"Authorization": "Bearer " + credential}
        if agent == "codex":
            with codex_server(exe, cwd) as rpc:
                # Read again after browser approval so unrelated changes made meanwhile survive.
                latest = rpc("config/read", {})["config"].get("mcp_servers", {}).get(name)
                if latest != current:
                    raise RuntimeError("This entry changed during setup. Run the command again.")
                settings = {k: v for k, v in (current or {}).items() if v is not None and k not in (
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
                raise RuntimeError("Claude Code could not save the connection. Check settings permissions and continue this request.")
    if agent == "codex":
        with codex_server(exe, cwd) as rpc:
            results = rpc("mcpServerStatus/list", {"serverName": name})
            if not any(s.get("name") == name and any("search_memory" in k for k in s.get("tools", {})) for s in results["data"]):
                raise RuntimeError("Settings saved. Restart Codex and check its memrize.ai tools.")
            installed = rpc("config/read", {})["config"].get("mcp_servers", {}).get(name)
    else:
        result = cli(exe, ["mcp", "get", name], cwd)
        if result.returncode or "Connected" not in result.stdout:
            raise RuntimeError("Settings saved. Restart Claude Code and check its memrize.ai tools.")
        installed = claude_user_entry(name)
    headers = (installed or {}).get("http_headers" if agent == "codex" else "headers") or {}
    if not installed or installed.get("url") != url or headers.get("Authorization") != "Bearer " + credential:
        raise RuntimeError("The agent settings changed. Check the connection and retry this request.")
    return installed


def validate_request(profile, account):
    if profile and (len(profile) > 40 or not profile.isprintable()):
        raise RuntimeError("Choose a profile name of up to 40 printable characters.")
    if account and (len(account) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", account)):
        raise RuntimeError("Choose a valid workspace email address.")


def approval_url(state, options, session):
    proof = state["proof"]
    local = urlsplit(ORIGIN).scheme == "http"
    fingerprint = hashlib.sha256((("mem_" if local else "") + proof).encode()).hexdigest()
    request = dict(options, id=state["id"], hash=fingerprint, deadline=state["deadline"], session=session)
    if not session and "projects" in state:
        request["projects"] = state["projects"]
    link = ORIGIN + "/connect#agent=" + quote(json.dumps(request, separators=(",", ":"), ensure_ascii=False), safe="")
    print(scope(options["client"], session) + (" · 1 hour" if session else " · 30 days") + " · " + ACCESS[options["access"]])
    print("Open in your usual browser and match code " + fingerprint[:8].upper() + "\n" + link, flush=True)
    return link


def claim(state, account):
    status = {"id": state["id"], "proof": state["proof"]}
    if account:
        status["account"] = account
    req = Request(ORIGIN + "/api/agent-setup/status", data=json.dumps(status).encode(), headers={"Content-Type": "application/json"})
    try:
        with build_opener(NoRedirect()).open(req, timeout=10) as response:
            owner = json.load(response).get("owner")
    except HTTPError as error:
        if error.code == 404:
            raise RuntimeError("This workspace requires a setup command from Agent connections.") from None
        raise
    if not owner:
        return None
    state["owner"] = owner
    return "mem_" + state["proof"] if urlsplit(ORIGIN).scheme == "http" else "mz_" + owner + "." + state["id"] + "." + state["proof"]


def new_request():
    return {"id": str(uuid4()), "proof": secrets.token_urlsafe(32), "deadline": int(time.time() * 1000) + 15 * 60_000}


def connect_options(agent, profile, access, account):
    options = {"client": agent, "access": access}
    if profile:
        options["profile"] = profile
    if account:
        options["account"] = account
    return options


def setup_command(devices, options, resume):
    # Continue with the exact installer the agent checked, even after its download is removed.
    source = Path(__file__).read_bytes()
    helper = devices / ("connect-" + hashlib.sha256(source).hexdigest()[:16] + ".py")
    atomic_write(helper, source)
    args = ["python3", "-I", str(helper), options["client"], "--access", options["access"]]
    for key in ("profile", "account"):
        if key in options:
            args.extend(["--" + key, options[key]])
    return shlex.join(args + ["--resume", resume])


def history_helper(root):
    node = shutil.which("node")
    if not node or not HISTORY_MODULES:
        raise RuntimeError("Inbox sync needs Node.js 22.13 or later.")
    for name, source in HISTORY_MODULES.items():
        atomic_write(root / name, source.encode())
    save(root / "package.json", {"type": "module"})
    return [str(Path(node).absolute()), str(root / "scripts" / "native-sync.mjs")]


def prepare_history(state, cwd):
    # Only project metadata is needed for the picker. A per-request key
    # keeps local working directories out of setup links and server records.
    salt = secrets.token_hex(32)
    homes = {"CODEX_HOME": os.environ.get("CODEX_HOME") or str(Path.home() / ".codex"),
             "CLAUDE_CONFIG_DIR": os.environ.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")}
    try:
        command = history_helper(Path(cwd))
        preview = subprocess.run(command + ["--catalog"], input=salt, text=True, capture_output=True,
                                 env={**os.environ, **homes}, timeout=30)
        if preview.returncode == 0:
            state.update(salt=salt, projects=json.loads(preview.stdout), historyHomes=homes)
            return
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
        pass
    print("Inbox sync is unavailable. Check Node.js 22.13 or later. You can still approve memory access.")


def login_item(root):
    """One per-user sign-in item. Its only argument is a local launcher, never a credential."""
    label = "ai.memrize.capture." + root.name
    argv = [sys.executable, "-I", str(root.resolve() / "startup.py"), "--resume-capture"]
    if sys.platform == "darwin":
        path = Path.home() / "Library" / "LaunchAgents" / (label + ".plist")
        return path, plistlib.dumps(dict(Label=label, ProgramArguments=argv, RunAtLoad=True)), None
    if sys.platform == "linux" and Path("/run/systemd/system").is_dir():
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        if not config.is_absolute() or any(not arg.isprintable() for arg in argv):
            return None
        path = config / "systemd" / "user" / (label + ".service")
        command = " ".join(json.dumps(arg, ensure_ascii=False).replace("%", "%%").replace("$", "$$") for arg in argv)
        unit = "[Unit]\nDescription=Memrize capture\n[Service]\nExecStart=" + command + "\n[Install]\nWantedBy=default.target\n"
        return path, unit.encode(), path.parent / "default.target.wants" / path.name


def configure_login(root):
    item = login_item(root)
    if not item:
        return False
    path, data, link = item
    if path.is_symlink() or (path.exists() and path.read_bytes() != data):
        return False
    if link and os.path.lexists(link) and (not link.is_symlink() or link.readlink() != path):
        return False
    atomic_write(path, data)
    if link and not link.is_symlink():
        link.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        link.symlink_to(path)
    return True


def supervise(root, fd, mode):
    # The parent and child share the installation's lock. A second setup
    # cannot race a restart. Never retry a denial, a normal stop or logout.
    if not os.path.samestat(os.fstat(fd), (root / "watch.lock").stat()):
        raise ValueError("Wrong lock")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    startup = read_json(root / "startup.json", {})
    path = root / "connection.json"
    failures = 0
    while path.is_file() and read_json(path, {}).get("expiresAt", 0) > time.time() * 1000:
        started = time.monotonic()
        result = subprocess.run([startup["node"], str(root / "scripts/native-sync.mjs"), mode, str(path)],
                                cwd=root, env=dict(os.environ, **startup["homes"]), pass_fds=(fd,),
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode in (0, 3, -signal.SIGINT, -signal.SIGTERM, -signal.SIGHUP):
            return result.returncode
        if time.monotonic() - started >= 600:
            failures = 0
        if failures == 3:
            return 1
        time.sleep((2, 10, 60)[failures])
        failures += 1
    return 0


def resume_capture():
    root = Path(__file__).resolve().parent
    if root.parent != (Path.home() / ".memrize" / "history-sync").resolve() or not re.fullmatch(r"[a-f0-9-]{36}", root.name):
        return
    with (root / "watch.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        path = root / "connection.json"
        config = read_json(path, {})
        if config.get("loginInstalled") and config.get("expiresAt", 0) > time.time() * 1000:
            if supervise(root, lock.fileno(), "--login") not in (0, 3):
                return
        # Remove only our own unchanged registration after expiry or revocation.
        item = login_item(root)
        if item:
            entry, data, link = item
            if entry.is_file() and not entry.is_symlink() and entry.read_bytes() == data:
                if link and link.is_symlink() and link.readlink() == entry:
                    link.unlink()
                entry.unlink()


def start_history(state, result):
    if not result["access"].get("managedCapture"):
        return
    if "salt" not in state or "historyHomes" not in state or result["access"]["permission"] != "edit":
        raise RuntimeError("This request did not offer history capture. Check your approval.")
    root = Path.home() / ".memrize" / "history-sync" / state["id"]
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root / "watch.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Inbox sync is already running. Manage capture in Agent connections.")
            if result["access"].get("capture", {}).get("updateAvailable"):
                print("An older helper is still running. Run the repair command after restarting your computer.")
            return
        command = history_helper(root)
        save(root / "startup.json", dict(node=command[0], homes=state["historyHomes"]))
        atomic_write(root / "startup.py", Path(__file__).read_bytes())
        login = False
        if result["access"].get("capture", {}).get("resumeAtLogin"):
            with contextlib.suppress(OSError, ValueError):
                login = configure_login(root)
            print("Capture will resume at sign-in." if login else "Sign-in startup unavailable. Resume capture after restarting.")
        path = root / "connection.json"
        save(path, dict(url=ORIGIN + "/mcp", token=state["token"], salt=state["salt"],
                        id=state["id"], profileId=result["profile"]["id"], loginInstalled=login, expiresAt=result["access"]["expiresAt"]))
        # Inheriting the lock prevents duplicate watchers on continuation
        # retries. Never put credentials or session contents in argv or logs.
        process = subprocess.Popen([sys.executable, "-I", str(root / "startup.py"), "--watch-capture", str(lock.fileno())],
                                   cwd=root, start_new_session=True,
                                   env={**os.environ, **state["historyHomes"]},
                                   pass_fds=(lock.fileno(),), stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(0.3)
        if process.poll() is not None:
            raise RuntimeError("Inbox sync could not start. Check access and rerun this continuation.")
    print("Started the Inbox sync helper. Check activity or pause capture in Agent connections.")


def repair_capture(agent, server):
    if agent not in ("codex", "claude") or not re.fullmatch("memory-[a-f0-9]{16}", server):
        raise RuntimeError("Choose the existing native MCP server name.")
    devices = Path.home() / ".memrize" / "devices"
    found = []
    for path in devices.glob("request-*.json"):
        request = path.stem[8:]
        if re.fullmatch("[a-f0-9-]{36}", request) and "memory-" + request.replace("-", "")[:16] == server:
            state = read_json(path, {})
            if (state.get("id") == request and state.get("workspace") == ORIGIN and state.get("installed")
                    and state.get("options", {}).get("client") == agent and not state.get("replacedBy")):
                found.append(state)
    if len(found) != 1:
        raise RuntimeError("No unique installation matched. Check this agent's connection.")
    state = found[0]
    access = verified_access(state, state["options"])
    if not access["access"].get("managedCapture"):
        raise RuntimeError("This connection does not have capture approval.")
    if access["access"].get("capture", {}).get("state") in ("paused", "files_off", "organizer_off"):
        raise RuntimeError("Capture is disabled for this connection.")
    start_history(state, access)


def setup_agent(options, cwd, args):
    begin, resume = args.begin, args.resume
    exe = native_client(options["client"])
    devices = Path.home() / ".memrize" / "devices"
    identity = [ORIGIN, options["client"], options.get("profile"), options["access"], options.get("account")]
    cache = devices / ("setup-" + hashlib.sha256(json.dumps(identity).encode()).hexdigest() + ".json")
    path = None
    legacy_request = None
    if resume:
        path = devices / ("request-" + resume + ".json")
    elif options.get("account"):
        # Older installations kept the complete grant in this account-specific file.
        previous = read_json(cache, {})
        previous_path = cache
        if "approvedRequest" in previous:
            previous_path = devices / ("request-" + previous["approvedRequest"] + ".json")
            previous = read_json(previous_path, {})
            if previous.get("workspace") != ORIGIN or previous.get("options") != options:
                previous = {}
        if previous.get("token") and not previous.get("replacedBy"):
            try:
                access = verified_access(previous, options)
            except HTTPError as error:
                if error.code not in (401, 403):
                    raise
            else:
                if access["access"]["permission"] == options["access"]:
                    activate_agent(options, exe, cwd, previous, access)
                    return
        elif previous_path == cache and not begin and previous.get("proof") and previous["deadline"] > time.time() * 1000:
            legacy_request = dict(previous, workspace=ORIGIN, options=options)
            path = devices / ("request-" + previous["id"] + ".json")
    if path is None:
        state = dict(new_request(), workspace=ORIGIN, options=options)
        if options["access"] == "edit":
            prepare_history(state, cwd)
        path = devices / ("request-" + state["id"] + ".json")
        save(path, state)
        command = setup_command(devices, options, state["id"])
        if begin:
            approval_url(state, options, False)
        print("Agent continuation for this request (add --wait to wait for approval)\n" + command, flush=True)
        if begin:
            return
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = read_json(path, {})
        if not state and legacy_request:
            state = legacy_request
            save(path, state)
        if state.get("workspace") != ORIGIN or state.get("options") != options:
            raise RuntimeError("This approval belongs to a different setup. Use its original continuation command or start setup again.")
        if state.get("replacedBy"):
            print("This request approved " + state["permission"] + " access.")
            raise RuntimeError("This connection was upgraded. Check the current connection in your agent.")
        if not state.get("token"):
            if not finish_approval(path, state, options, False, wait=not resume or args.wait, browser=not args.no_browser):
                if state["deadline"] > time.time() * 1000:
                    raise RuntimeError("Approve the matching browser request, then rerun this continuation command.")
                raise RuntimeError("Approval expired. Start setup again with --begin.")
        try:
            access = verified_access(state, options)
        except HTTPError as error:
            if error.code in (401, 403):
                raise RuntimeError("This connection expired or was revoked. Start setup again with --begin.") from None
            raise
        if args.test_preference:
            if not state.get("installed"):
                raise RuntimeError("Finish connecting before testing a preference.")
            return test_preference(state, access)
        with (devices / "install.lock").open("a") as install_lock:
            fcntl.flock(install_lock, fcntl.LOCK_EX)
            if read_json(path, {}).get("replacedBy"):
                raise RuntimeError("This connection was upgraded. Check the current connection in your agent.")
            name, installed = activate_agent(options, exe, cwd, state, access)
            if not state.get("installed"):
                state.update(installed=True, permission=access["access"]["permission"])
                save(path, state)
                if options.get("account"):
                    save(cache, {"approvedRequest": state["id"]})
                if state.get("owner"):
                    promote_agent(devices, state, access["profile"]["id"], name, installed, exe, cwd)


def activate_agent(options, exe, cwd, state, access):
    name = "memory-" + state["id"].replace("-", "")[:16]
    url = ORIGIN + "/mcp"
    current = current_entry(options["client"], exe, name, cwd)
    headers = (current or {}).get("http_headers" if options["client"] == "codex" else "headers") or {}
    if current is not None and (current.get("url") != url or headers.get("Authorization") != "Bearer " + state["token"]):
        raise RuntimeError("An unrelated server already uses this name. Its settings were preserved.")
    installed = install_native(options["client"], exe, name, url, state["token"], current, cwd)
    start_history(state, access)
    report_access(access, options["client"], name)
    if options.get("account"):
        print("Connected account: " + options["account"])
    explain_permission(access["access"]["permission"], options, "--begin")
    return name, installed


def promote_agent(devices, state, profile, name, installed, exe, cwd):
    # Only retire an unchanged entry we installed for this exact account, profile and client,
    # after both the real search and the new native client's health check succeeded.
    agent = state["options"]["client"]
    identity = json.dumps([ORIGIN, state["owner"], profile, agent])
    index = devices / ("active-" + hashlib.sha256(identity.encode()).hexdigest() + ".json")
    previous = read_json(index, {})
    ranks = list(ACCESS)
    permission = state["permission"]
    if previous and ranks.index(previous["permission"]) > ranks.index(permission):
        return

    def fingerprint(entry):
        return entry and hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest()

    if previous and previous["permission"] != permission:
        old = previous["name"]
        if fingerprint(current_entry(agent, exe, old, cwd)) == previous["signature"]:
            args = ["mcp", "remove", old] + (["--scope", "user"] if agent == "claude" else [])
            if cli(exe, args, cwd).returncode == 0:
                path = devices / ("request-" + previous["id"] + ".json")
                prior = read_json(path, {})
                if prior:
                    save(path, dict(prior, replacedBy=name))
                print("Upgraded the local connection. The earlier grant can be revoked in Agent connections.")
            else:
                print("The earlier connection is still installed. Use " + name + " for the new access.")
        else:
            print("The earlier settings changed and were preserved.")
    save(index, {"id": state["id"], "name": name, "permission": permission, "signature": fingerprint(installed)})


def scope(client, session):
    return "This chat only" if session else CLIENTS[client] + " across chats on this computer"


def report_access(result, client, name=None):
    access = result["access"]
    permission = access["permission"]
    expiry = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(access["expiresAt"] / 1000))
    print("Connected. Verified search_memory in " + result["profile"]["name"] + " (" + permission + " access).")
    print(ORIGIN + " · " + scope(client, not name) + " · expires " + expiry)
    automatic = " · Managed capture" if access.get("managedCapture") else (" · Auto-save on" if access["autoSave"] else " · Auto-save off")
    print(ACCESS[permission] + automatic +
          (" · Files and conversations on" if access["files"] else " · Files and conversations off"))
    if name:
        print("MCP server: " + name + ". Open a fresh chat if this one cannot load its tools.")


def explain_permission(permission, options, flags):
    if permission != options["access"]:
        print("You approved " + permission + " access. To request " + options["access"] + " access, start setup again with " + flags + ".")


def finish_approval(path, state, options, session, wait, browser=True):
    opened = False
    while time.time() * 1000 < state["deadline"]:
        try:
            credential = claim(state, options.get("account"))
        except HTTPError as error:
            if error.code == 409:
                if not session:
                    path.unlink(missing_ok=True)
                raise RuntimeError("A different account approved this request. Start a new setup request.") from None
            raise
        if credential:
            state.pop("proof")
            state["token"] = credential
            save(path, state)
            return True
        if not opened:
            link = approval_url(state, options, session)
            if not wait:
                return False
            if browser:
                open_browser(link)
            opened = True
        time.sleep(3)
    return False


def verified_access(state, options):
    conn = {"token": state["token"], "url": ORIGIN + "/mcp"}
    result = lookup(conn)
    profile = result["profile"]["name"]
    if options.get("profile") and profile.lower() != options["profile"].lower():
        raise RuntimeError("The approved profile does not match the requested name. Check your account and run setup again.")
    available = {tool["name"] for tool in rpc(conn, "tools/list", timeout=10)["tools"]}
    permission = "edit" if "edit_memory" in available else "write" if "remember" in available else "read"
    if ("search_memory" not in available or result["access"]["permission"] != permission or
            result["access"]["autoSave"] != ("auto_save_memory" in available)):
        raise RuntimeError("The available tools changed during setup. Retry this request.")
    ranks = list(ACCESS)
    if ranks.index(permission) > ranks.index(options["access"]):
        raise RuntimeError("The approved permissions exceed the request. Review access and run setup again.")
    return result


def test_preference(state, result):
    access = result["access"]
    if access["permission"] == "read":
        print("Skipped. This connection can only look up memories.")
        return
    statement = sys.stdin.read(162).removesuffix("\n")
    if not statement.strip() or len(statement) > 160 or not statement.isprintable():
        print("Skipped. Supply one short preference on a single line.")
        return
    conn = {"token": state["token"], "url": ORIGIN + "/mcp"}
    request_id = str(uuid4())
    try:
        if access["autoSave"]:
            outcome = call(conn, "auto_save_memory", timeout=30, statement=statement, requestId=request_id)
        else:
            outcome = call(conn, "remember", timeout=30, body=statement, title="My preference",
                           kind="Preference", deduplicate=True, requestId=request_id)
    except (OSError, ValueError, RuntimeError):
        # Recover a lost acknowledgement without replaying a write.
        try:
            outcome = call(conn, "get_save_status", timeout=15, requestId=request_id)
        except (OSError, ValueError, RuntimeError):
            raise RuntimeError("Save unconfirmed. Check the workspace before retrying.") from None
    status = outcome.get("status")
    if status not in ("saved", "duplicate"):
        print({"skipped": "Skipped. No preference was saved.",
               "conflict": "Unchanged. A saved memory differs.",
               "pending": "Submitted to the Organizer for processing. Save not yet confirmed."}.get(status, "Save unconfirmed. Check the workspace before retrying."))
        return
    label = "Saved" if status == "saved" else "Already saved"
    memory_id = outcome.get("id") or outcome["memory"]["id"]
    try:
        memory = call(conn, "get_memory", id=memory_id, timeout=15)["memory"]
    except (OSError, ValueError, RuntimeError):
        raise RuntimeError(label + ". Recall could not be verified.") from None
    if memory["id"] != memory_id or memory["body"].strip() != statement.strip():
        print(label + ". Needs review. The recalled wording differs.")
    else:
        print(label + " and recalled in " + result["profile"]["name"] + ".")


def finish_session(path, state, args):
    options = state["options"]
    if not state.get("token") and not finish_approval(path, state, options, True, args.wait, not args.no_browser):
        raise RuntimeError("Finish approval first. If the link expired, start a new session.")
    result = verified_access(state, options)
    state["ready"] = True
    save(path, state)
    report_access(result, options["client"])
    explain_permission(result["access"]["permission"], options, "--session --begin")


def start_session(options, args):
    directory = Path(tempfile.mkdtemp(prefix="memrize-session-", dir="/tmp"))
    helper = directory / "connect.py"
    state = dict(new_request(), options=options)
    atomic_write(helper, Path(__file__).read_bytes())
    path = directory / "state.json"
    save(path, state)
    prefix = "python3 -I " + shlex.quote(str(helper))
    if args.begin:
        approval_url(state, options, True)
    print("Agent continuation for this session (add --wait to wait for approval)\n" + prefix + " finish", flush=True)
    if not args.begin:
        args.wait = True
        finish_session(path, state, args)
    print("List available MCP tools: " + prefix + " tools")
    print("Call one: " + prefix + " call TOOL_NAME (pass one JSON arguments object on stdin).")
    print("Close this session: " + prefix + " close")


def session_action(argv):
    parser = argparse.ArgumentParser(description="Use this one-hour memrize.ai session.")
    parser.add_argument("action", choices=("finish", "tools", "call", "close", "test-preference"))
    parser.add_argument("--wait", action="store_true")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("tool", nargs="?")
    args = parser.parse_args(argv)
    if (args.tool is not None) != (args.action == "call"):
        parser.error("Specify a tool name only with call.")
    helper = Path(__file__).resolve()
    directory = helper.parent
    if (directory.parent != Path("/tmp").resolve() or not directory.name.startswith("memrize-session-")
            or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077):
        raise RuntimeError("Use the private helper path printed by --session.")
    path = directory / "state.json"
    if args.action == "close":
        path.unlink(missing_ok=True)
        helper.unlink()
        directory.rmdir()
        print("Removed this session’s local helper and credentials. Its workspace grant expires one hour after approval.")
        return
    state = read_json(path, {})
    if not state.get("options"):
        raise RuntimeError("This session is unavailable. Start another with --session --begin.")
    if args.action == "finish":
        return finish_session(path, state, args)
    if not state.get("ready"):
        raise RuntimeError("Run the printed finish command after approval.")
    if args.action == "test-preference":
        return test_preference(state, verified_access(state, state["options"]))
    conn = {"url": ORIGIN + "/mcp", "token": state["token"]}
    # Recheck current server permissions for every call, including expiry and revocation.
    tools = rpc(conn, "tools/list", timeout=15)["tools"]
    if args.action == "tools":
        print(json.dumps(tools, ensure_ascii=False))
        return
    if args.tool not in {tool["name"] for tool in tools}:
        raise RuntimeError("This tool is unavailable with the session’s approved permissions.")
    limit = {"save_file": 4352, "upload_file_chunk": 4352, "save_conversation": 256}.get(args.tool, 32)
    data = sys.stdin.buffer.read(limit * 1024 + 1)
    if len(data) > limit * 1024:
        raise ValueError(f"Tool arguments exceed {limit} KiB.")
    arguments = json.loads(data)
    if not isinstance(arguments, dict):
        raise ValueError("Pass tool arguments as a JSON object.")
    value = rpc(conn, "tools/call", {"name": args.tool, "arguments": arguments}, timeout=30)
    if value.get("isError"):
        raise RuntimeError("The workspace declined the requested tool operation.")
    print(json.dumps(value.get("structuredContent", value.get("content", [])), ensure_ascii=False))


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == "--watch-capture":
        try:
            root = Path(__file__).resolve().parent
            if root.parent != (Path.home() / ".memrize" / "history-sync").resolve() or not re.fullmatch(r"[a-f0-9-]{36}", root.name):
                sys.exit(1)
            sys.exit(supervise(root, int(sys.argv[2]), "--watch"))
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            sys.exit(1)
    if sys.argv[1:] == ["--resume-capture"]:
        try:
            resume_capture()
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            sys.exit(1)
        sys.exit(0)
    if sys.argv[1:2] in (["finish"], ["tools"], ["call"], ["close"], ["test-preference"]):
        try:
            session_action(sys.argv[1:])
        except (ValueError, OSError, RuntimeError, KeyError) as error:
            sys.exit(str(error))
        sys.exit(0)
    parser = argparse.ArgumentParser(description="Connect this agent to one memrize.ai profile.")
    parser.add_argument("agent", choices=["codex", "claude", "agent"], help="Native client, or agent for a temporary shell session")
    parser.add_argument("connection", nargs="?", help="Existing dashboard connection reference")
    parser.add_argument("--profile", help="Shared profile name")
    parser.add_argument("--account", help="Expected workspace email address")
    parser.add_argument("--access", choices=["read", "write", "edit"])
    parser.add_argument("--begin", action="store_true", help="Print the approval URL and resume command, then exit")
    parser.add_argument("--resume", metavar="REQUEST_ID", help="Finish the specific native approval printed by --begin")
    parser.add_argument("--repair-capture", metavar="SERVER", help="Restart an existing approved helper without a new connection")
    parser.add_argument("--wait", action="store_true", help="Keep polling the same approval when resuming")
    parser.add_argument("--no-browser", action="store_true", help="Print the link without opening the system browser")
    parser.add_argument("--test-preference", action="store_true", help="Save and recall one user-supplied preference from stdin on an installed request")
    parser.add_argument("--session", action="store_true", help="Use a one-hour private helper without changing native settings")
    args = parser.parse_args()
    if args.repair_capture:
        if len(sys.argv) != 4:
            parser.error("Use the native client and --repair-capture SERVER alone.")
        try:
            repair_capture(args.agent, args.repair_capture)
        except (ValueError, OSError, RuntimeError, KeyError, subprocess.SubprocessError):
            sys.exit("Could not resume capture. Check the installed connection and its expiry.")
        sys.exit(0)
    if args.test_preference and not args.resume:
        parser.error("Use --test-preference with the installed request’s --resume command.")
    if args.agent == "agent" and not args.session:
        parser.error("Use agent --session --begin to connect this shell for one hour.")
    try:
        if hasattr(signal, "SIGALRM"):
            def timed_out(signum, frame):
                raise RuntimeError("Setup timed out. Run the same command again.")
            signal.signal(signal.SIGALRM, timed_out)
            signal.alarm(17 * 60)
        with tempfile.TemporaryDirectory() as work:
            uuid = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
            if args.resume and (not re.fullmatch(uuid, args.resume) or args.session or args.begin):
                parser.error("Use --resume with the native continuation command printed by --begin.")
            if args.connection:
                if not re.fullmatch(uuid + r"\." + uuid, args.connection) or args.profile or args.account or args.access or args.begin or args.session or args.resume:
                    parser.error("Use the existing connection reference alone or omit it for a new connection.")
                connect(args.agent, *args.connection.split("."), work, not args.no_browser)
            else:
                profile = args.profile.strip() if args.profile else None
                account = args.account.strip().lower() if args.account else None
                validate_request(profile, account)
                options = connect_options(args.agent, profile, args.access or ("write" if args.session else "edit"), account)
                if args.session:
                    start_session(options, args)
                else:
                    try:
                        setup_agent(options, work, args)
                    except NativeUnavailable as error:
                        if args.resume:
                            raise
                        print(str(error) + " Offering a one-hour session without changing settings.")
                        if not args.access:
                            options["access"] = "write"
                        start_session(options, args)
    except (ValueError, OSError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
