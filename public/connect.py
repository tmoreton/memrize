"""Connect an AI assistant to a memrize.ai workspace using native setup or a temporary shell session."""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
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
from agent_client import NoRedirect, atomic_write, call, probe_profile, read_json, rpc, save
from urllib.request import Request, build_opener
import webbrowser

ORIGIN = "MEMERIZ_ORIGIN"


def verified_profile(credential, url):
    try:
        return probe_profile({"url": url, "token": credential})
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


def native_client(agent):
    exe = shutil.which(agent)
    if not exe:
        raise RuntimeError("Install the " + agent + " CLI on this computer and run the command again.")
    config_paths = {"codex": Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex"),
                    "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home())}
    try:
        config_paths[agent].mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=config_paths[agent]):
            pass
    except OSError:
        raise RuntimeError("Your chat cannot write the agent settings. Paste the same setup command directly into Terminal.") from None
    return exe


def current_entry(agent, exe, name, cwd):
    if agent == "codex":
        with codex_server(exe, cwd) as rpc:
            current = rpc("config/read", {})["config"].get("mcp_servers", {}).get(name)
    else:
        current = claude_user_entry(name)
    return current


def connect(agent, owner, connection, cwd):
    exe = native_client(agent)
    name = "memory-" + connection.replace("-", "")[:16]
    url = ORIGIN + "/mcp/device"
    current = current_entry(agent, exe, name, cwd)
    if current and current.get("url") not in (ORIGIN + "/mcp", url):
        raise RuntimeError("An unrelated server already uses this name. Its settings were preserved.")
    headers = (current or {}).get("http_headers" if agent == "codex" else "headers") or {}
    prefix = "mzd_" + owner + "." + connection + "."
    existing = headers.get("Authorization", "").removeprefix("Bearer ")
    credential = existing
    profile = verified_profile(existing, url) if existing.startswith(prefix) else None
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
            profile = verified_profile(credential, url)
            if profile:
                break
            time.sleep(3)
        else:
            raise RuntimeError("Approval expired. Run the same command to try again.")
    install_native(agent, exe, name, url, credential, current, cwd)
    devices = Path.home() / ".memrize" / "devices"
    save(devices / (connection + ".json"), {"url": url, "token": credential, "profile": profile["id"], "client": agent})
    print("Connected. Verified search_memory. Open a new agent chat to use memrize.ai.")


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
    link = ORIGIN + "/connect#agent=" + quote(json.dumps(request, separators=(",", ":")), safe="")
    print("Open this link in your browser and match code " + fingerprint[:8].upper() + ":\n" + link, flush=True)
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


def setup_command(options, session=False, resume=None):
    args = [options["client"], "--access", options["access"]]
    for key in ("profile", "account"):
        if key in options:
            args.extend(["--" + key, options[key]])
    if session:
        args.extend(["--session", "--begin"])
    if resume:
        args.extend(["--resume", resume])
    return ("""(p=$(mktemp) && trap 'rm -f "$p"' EXIT && curl -fsS """ + shlex.quote(ORIGIN + "/connect.py") +
            ' -o "$p" && python3 -I "$p" ' + shlex.join(args) + ')')


def setup_agent(options, cwd, begin, resume=None):
    exe = native_client(options["client"])
    devices = Path.home() / ".memrize" / "devices"
    devices.mkdir(mode=0o700, parents=True, exist_ok=True)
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
        if previous.get("token"):
            try:
                access = verified_access(previous, options)
            except HTTPError as error:
                if error.code not in (401, 403):
                    raise
            else:
                if access[1] == options["access"]:
                    activate_agent(options, exe, cwd, previous, access)
                    return
        elif previous_path == cache and not begin and previous.get("proof") and previous["deadline"] > time.time() * 1000:
            legacy_request = dict(previous, workspace=ORIGIN, options=options)
            path = devices / ("request-" + previous["id"] + ".json")
    if path is None:
        state = dict(new_request(), workspace=ORIGIN, options=options)
        path = devices / ("request-" + state["id"] + ".json")
        save(path, state)
        if begin:
            approval_url(state, options, False)
        print("To finish this request after approval, run:\n" + setup_command(options, resume=state["id"]), flush=True)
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
        if not state.get("token"):
            if not finish_approval(path, state, options, False, wait=not resume):
                if state["deadline"] > time.time() * 1000:
                    raise RuntimeError("Approve the matching browser request, then rerun this continuation command.")
                raise RuntimeError("Approval expired. Start setup again with --begin.")
        try:
            access = verified_access(state, options)
        except HTTPError as error:
            if error.code in (401, 403):
                raise RuntimeError("This connection expired or was revoked. Start setup again with --begin.") from None
            raise
        activate_agent(options, exe, cwd, state, access)
        if options.get("account") and not state.get("installed"):
            save(cache, {"approvedRequest": state["id"]})
            state["installed"] = True
            save(path, state)


def activate_agent(options, exe, cwd, state, access):
    profile, permission = access
    name = "memory-" + state["id"].replace("-", "")[:16]
    url = ORIGIN + "/mcp"
    current = current_entry(options["client"], exe, name, cwd)
    if current and current.get("url") != url:
        raise RuntimeError("An unrelated server already uses this name. Its settings were preserved.")
    install_native(options["client"], exe, name, url, state["token"], current, cwd)
    print("Connected. Verified search_memory in " + profile + " (" + permission + " access).")
    if options.get("account"):
        print("Connected account: " + options["account"])
    explain_permission(permission, options, "--begin")
    print("MCP server: " + name + ". Use this exact server for this profile and account. Open a fresh chat if needed.")


def explain_permission(permission, options, flags):
    if permission != options["access"]:
        print("You approved " + permission + " access. To request " + options["access"] + " access, start setup again with " + flags + ".")


def finish_approval(path, state, options, session, wait):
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
            webbrowser.open(link)
            opened = True
        time.sleep(3)
    return False


def verified_access(state, options):
    conn = {"token": state["token"], "url": ORIGIN + "/mcp"}
    profile = probe_profile(conn)["name"]
    if options.get("profile") and profile.lower() != options["profile"].lower():
        raise RuntimeError("The approved profile does not match the requested name. Check your account and run setup again.")
    available = {tool["name"] for tool in rpc(conn, "tools/list", timeout=10)["tools"]}
    permission = "edit" if "edit_memory" in available else "write" if "remember" in available else "read"
    ranks = ["read", "write", "edit"]
    if ranks.index(permission) > ranks.index(options["access"]):
        raise RuntimeError("The approved permissions exceed the request. Review access and run setup again.")
    return profile, permission


def start_session(options, begin):
    directory = Path(tempfile.mkdtemp(prefix="memrize-session-", dir="/tmp"))
    helper = directory / "connect.py"
    state = dict(new_request(), options=options)
    atomic_write(helper, Path(__file__).read_bytes())
    path = directory / "state.json"
    save(path, state)
    prefix = "python3 -I " + shlex.quote(str(helper))
    if begin:
        approval_url(state, options, True)
    elif finish_approval(path, state, options, True, wait=True):
        profile, permission = verified_access(state, options)
        state["ready"] = True
        save(path, state)
        print("Connected. Verified search_memory in " + profile + " (" + permission + " access).")
        explain_permission(permission, options, "--session --begin")
    print("After approval, verify this session in the same chat:\n" + prefix + " finish")
    print("List available MCP tools: " + prefix + " tools")
    print("Call one: " + prefix + " call TOOL_NAME (pass one JSON arguments object on stdin).")
    print("Close this session: " + prefix + " close")


def session_action(argv):
    parser = argparse.ArgumentParser(description="Use this one-hour memrize.ai session.")
    parser.add_argument("action", choices=("finish", "tools", "call", "close"))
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
        if not state.get("token") and not finish_approval(path, state, state["options"], True, wait=False):
            raise RuntimeError("Finish approval first. If the link expired, start a new session.")
        profile, permission = verified_access(state, state["options"])
        state["ready"] = True
        save(path, state)
        print("Connected. Verified search_memory in " + profile + " (" + permission + " access). Use this session in the current chat.")
        explain_permission(permission, state["options"], "--session --begin")
        return
    if not state.get("ready"):
        raise RuntimeError("Run the printed finish command after approval.")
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
    if sys.argv[1:2] in (["finish"], ["tools"], ["call"], ["close"]):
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
    parser.add_argument("--access", choices=["read", "write", "edit"], default="read")
    parser.add_argument("--begin", action="store_true", help="Print the approval URL and resume command, then exit")
    parser.add_argument("--resume", metavar="REQUEST_ID", help="Finish the specific native approval printed by --begin")
    parser.add_argument("--session", action="store_true", help="Use a one-hour private helper without changing native settings")
    args = parser.parse_args()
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
                if not re.fullmatch(uuid + r"\." + uuid, args.connection) or args.profile or args.account or args.access != "read" or args.begin or args.session or args.resume:
                    parser.error("Use the existing connection reference alone or omit it for a new connection.")
                connect(args.agent, *args.connection.split("."), work)
            else:
                profile = args.profile.strip() if args.profile else None
                account = args.account.strip().lower() if args.account else None
                validate_request(profile, account)
                options = connect_options(args.agent, profile, args.access, account)
                if args.session:
                    start_session(options, args.begin)
                else:
                    try:
                        setup_agent(options, work, args.begin, args.resume)
                    except (PermissionError, RuntimeError) as error:
                        if isinstance(error, PermissionError) or "cannot write" in str(error) or str(error).startswith("Install the "):
                            raise RuntimeError("Native settings are unavailable here. Start a one-hour session in this chat:\n" +
                                               setup_command(options, session=True)) from None
                        raise
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
