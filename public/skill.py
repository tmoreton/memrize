"""Install a pinned Memrize skill using an approved connection or an exported bundle."""
import argparse
import base64
import binascii
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

ORIGIN = "MEMERIZ_ORIGIN"


def load(path):
    return json.loads(Path(path).read_text())


def fingerprint(bundle):
    files = sorted(bundle["files"], key=lambda f: f["path"])
    encoded = json.dumps({"name": bundle["name"], "files": [
        {"path": f["path"], "data": f["data"]} for f in files]}, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def validate(bundle):
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", bundle["name"]) or len(bundle["name"]) > 64:
        raise ValueError("Invalid skill name.")
    files = bundle["files"]
    if not 1 <= len(files) <= 64 or sum(len(f["data"]) for f in files) > 262144:
        raise ValueError("Skill exceeds the file limit.")
    names = set()
    for f in files:
        path = f["path"]
        if len(path) > 220 or not re.fullmatch(r"(?:[\w-][\w. -]*/)*[\w-][\w. -]*", path, re.ASCII) or path.lower() in names:
            raise ValueError("Invalid or duplicate skill path.")
        names.add(path.lower())
        base64.b64decode(f["data"], validate=True)
    if not any(f["path"] == "SKILL.md" for f in files) or any(str(p) in names for n in names for p in Path(n).parents):
        raise ValueError("The skill needs SKILL.md and unique paths.")


def matches(directory, bundle):
    if not directory.is_dir():
        return False
    expected = {f["path"]: base64.b64decode(f["data"]) for f in bundle["files"]}
    folders = {p for name in expected for p in Path(name).parents}
    for path in directory.rglob("*"):
        relative = path.relative_to(directory)
        if path.is_symlink():
            return False
        if path.is_dir() and relative in folders:
            continue
        data = expected.pop(relative.as_posix(), None)
        if data is None or not path.is_file() or path.stat().st_size != len(data) or path.read_bytes() != data:
            return False
    return not expected


def install(root, bundle, pin):
    root = root.expanduser().resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    name = bundle["name"]
    dest = root / name
    # Keep old versions outside the discovery directory. Switch the visible link atomically.
    managed = root.parent / ("." + root.name + "-memrize") / name
    managed.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (managed / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if dest.is_symlink():
            previous = dest.resolve()
            if previous.parent != managed or not re.fullmatch("[a-f0-9]{64}", previous.name):
                raise ValueError("An unrelated skill link already exists at " + str(dest))
            # The manifest lives outside the installed skill. Edits, including added files, block updates.
            if not matches(previous, load(managed / (previous.name + ".json"))):
                raise ValueError("Local edits preserved at " + str(dest) + ". Move the edited folder aside before updating.")
        if os.path.lexists(dest):
            if matches(dest, bundle):
                return "Already installed " + str(dest)
            if not dest.is_symlink():
                raise ValueError("An existing skill was preserved at " + str(dest) + ". Move it aside before updating.")
        version = managed / pin
        with tempfile.TemporaryDirectory(dir=managed) as temp:
            staging = Path(temp)
            if not version.exists():
                files = staging / "files"
                for f in bundle["files"]:
                    path = files / f["path"]
                    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    path.write_bytes(base64.b64decode(f["data"]))
                files.rename(version)
            elif not matches(version, bundle):
                raise ValueError("Local edits preserved in " + str(version))
            manifest = staging / "manifest"
            manifest.write_text(json.dumps(bundle))
            os.replace(manifest, managed / (pin + ".json"))
            link = staging / "link"
            link.symlink_to(version, target_is_directory=True)
            os.replace(link, dest)
    return "Installed " + str(dest)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def connected(args):
    if args.connection:
        return load(args.connection)
    home = Path.home() / ".memrize"
    candidates = []
    if shutil.which("git"):
        git = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
        if git.returncode == 0:
            root = str(Path(git.stdout.strip()).resolve())
            binding = home / "projects" / (hashlib.sha256(root.encode()).hexdigest() + ".json")
            if binding.exists():
                candidates += [c for key, c in load(binding)["agents"].items() if args.target in (key, "all", "strands")]
    devices = home / "devices"
    if devices.is_dir():
        for path in devices.glob("*.json"):
            device = load(path)
            if args.target in (device.get("client"), "all", "strands"):
                candidates.append(device)
    return next((c for c in candidates if c.get("profile") == args.profile and
                 c.get("url", "").rsplit("/mcp", 1)[0] == ORIGIN), None)


def fetch_bundle(args):
    conn = connected(args)
    if not conn:
        raise ValueError("Connect this device to the selected profile or pass --connection with its private JSON file.")
    url = urlsplit(conn["url"])
    if not (url.scheme == "https" or (url.scheme == "http" and url.hostname == "127.0.0.1")) or url.username or url.password or url.fragment or url.query:
        raise ValueError("Invalid workspace URL.")
    origin = url.scheme + "://" + url.netloc
    if ORIGIN != "MEMERIZ_" + "ORIGIN" and origin != ORIGIN:
        raise ValueError("The connection belongs to another workspace.")
    def call(name, arguments):
        payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
        request = Request(conn["url"], data=json.dumps(payload).encode(), headers={
            "Authorization": "Bearer " + conn["token"], "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
        with build_opener(NoRedirect()).open(request, timeout=20) as response:
            data = response.read(500000).decode()
            if response.headers.get_content_type() == "text/event-stream":
                data = next(line[5:].strip() for line in data.splitlines() if line.startswith("data:"))
            result = json.loads(data).get("result", {})
            if result.get("isError") or not result.get("content"):
                raise ValueError("The connection could not read that skill or profile.")
            return json.loads(result["content"][0]["text"])
    if call("search_memory", {"query": "memrize setup verification", "limit": 1})["profile"]["id"] != args.profile:
        raise ValueError("Choose a connection for the selected profile.")
    bundle = call("get_skill", {"name": args.name, "version": args.version})
    if bundle["name"] != args.name or fingerprint(bundle) != args.version:
        raise ValueError("The downloaded skill does not match the requested version.")
    return bundle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    pull = sub.add_parser("pull")
    for key in ("name", "version", "profile"):
        pull.add_argument(key)
    pull.add_argument("--connection", metavar="FILE")
    offline = sub.add_parser("file")
    offline.add_argument("file")
    for cmd in (pull, offline):
        cmd.add_argument("target", choices=("all", "codex", "claude", "strands"), nargs="?", default="all")
        cmd.add_argument("directory", nargs="?", type=Path)
    args = parser.parse_args()
    if (args.target == "strands") != bool(args.directory):
        parser.error("Supply a skill discovery directory for the strands target.")
    bundle = fetch_bundle(args) if args.action == "pull" else load(args.file)
    validate(bundle)
    pin = fingerprint(bundle)
    roots = {"codex": Path.home() / ".agents/skills", "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "skills"}
    if args.target == "strands":
        selected = [args.directory]
    elif args.target == "all":
        selected = [p for name, p in roots.items() if shutil.which(name)]
    else:
        selected = [roots[args.target]]
    if not selected:
        raise ValueError("Choose codex, claude, or strands and its skills directory.")
    for root in selected:
        print(install(root, bundle, pin))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, StopIteration, binascii.Error) as error:
        sys.exit(str(error) or "Could not read the skill.")
