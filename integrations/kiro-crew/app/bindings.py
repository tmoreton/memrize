"""Owner CLI and strict reader for Crew's masked data/private directory."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import secrets
import stat
import sys
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Iterator

APP = "memrize"
PROVIDER = "app:memrize/recall"
MCP = "https://memrize.ai/mcp"
TOKEN = "https://memrize.ai/oauth/token"
FILE = "bindings.json"
MAX_BINDINGS = 64
SLUG = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
SECRET = re.compile(r"[\w-]{43}", re.ASCII)


def require(ok: object) -> None:
    if not ok:
        raise ValueError("Invalid configuration or data")


def _unique(pairs: list) -> dict:
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def decode(raw: bytes) -> dict:
    """Never allow a second JSON key to change a scope, credential or endpoint."""
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    require(isinstance(value, dict))
    return value


def read_file(path: Path | str, *, folder: int | None = None, private: bool = True) -> dict:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid())
        require(not info.st_mode & (0o077 if private else 0o022))
        require(info.st_size <= 64 * 1024)
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(info.st_size + 1)
        require(len(raw) == info.st_size)
        return decode(raw)
    finally:
        os.close(fd)


@contextmanager
def directory(name: Path | str, parent: int | None = None) -> Iterator[int]:
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077)
        yield fd
    finally:
        os.close(fd)


@contextmanager
def private_dir(root: Path, *, create: bool = False) -> Iterator[int]:
    with directory(root / "data") as data:
        if create:
            try:
                os.mkdir("private", 0o700, dir_fd=data)
            except FileExistsError:
                pass
        with directory("private", data) as folder:
            yield folder


def identifier(value: object) -> bool:
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def valid_project(value: object) -> bool:
    return value is None or (
        isinstance(value, str) and 0 < len(value) <= 512 and value.isprintable()
        and value.strip() == value and value != "*"
    )


@dataclass(frozen=True)
class Binding:
    store: str
    member: str
    profile_id: str
    crew_project: str | None
    project_id: str | None
    credential: str = field(repr=False)

    def __post_init__(self) -> None:
        for slug in (self.store, self.member):
            require(isinstance(slug, str) and SLUG.fullmatch(slug))
            require(slug not in ("default", "conformance"))
        require(identifier(self.profile_id) and valid_project(self.crew_project))
        require(self.project_id is None or identifier(self.project_id))
        require(isinstance(self.credential, str))
        owner, connection, secret = self.credential.split(".")
        require(owner.startswith("mzc_") and identifier(owner[4:]))
        require(identifier(connection) and SECRET.fullmatch(secret))

    @property
    def connection(self) -> str:
        return self.credential.split(".")[1]


def validate(rows: list[Binding]) -> dict[str, Binding]:
    require(len(rows) <= MAX_BINDINGS)
    # A store, member, profile or grant can belong to exactly one binding.
    for field_name in ("store", "member", "profile_id", "connection"):
        require(len({getattr(row, field_name) for row in rows}) == len(rows))
    return {row.store: row for row in rows}


def load(folder: int) -> dict[str, Binding]:
    doc = read_file(FILE, folder=folder)
    require(set(doc) == {"bindings"} and isinstance(doc["bindings"], list))
    return validate([Binding(**row) for row in doc["bindings"]])


def _save(folder: int, rows: list[Binding]) -> None:
    validate(rows)
    data = json.dumps({"bindings": [asdict(row) for row in rows]}, ensure_ascii=False).encode()
    require(len(data) <= 64 * 1024)
    name = secrets.token_hex(16) + ".tmp"
    fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=folder)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, FILE, src_dir_fd=folder, dst_dir_fd=folder)
    except BaseException:
        os.unlink(name, dir_fd=folder)
        raise


def add_pair(root: Path, binding: Binding) -> None:
    """Owner pairing uses the same private file, lock and uniqueness checks as the CLI."""
    with private_dir(root, create=True) as folder:
        fcntl.flock(folder, fcntl.LOCK_EX)
        try:
            rows = load(folder)
        except FileNotFoundError:
            rows = {}
        _save(folder, [*rows.values(), binding])


def configure(root: Path, args: argparse.Namespace) -> int:
    # Never put credentials in a source directory. Run the installed copy.
    installed = read_file(root / "installed.json", private=False)
    require(root.name == APP and root.parent.name == "apps" and installed.get("name") == APP)
    with private_dir(root, create=args.action == "add") as folder:
        fcntl.flock(folder, fcntl.LOCK_EX)
        try:
            rows = load(folder)
        except FileNotFoundError:
            if args.action != "add":
                raise
            rows = {}
        if args.action == "check":
            require(rows)
            return len(rows)
        if args.action == "remove":
            require(args.store in rows)
            del rows[args.store]
            updated = list(rows.values())
        else:
            file = read_file(args.connection)
            require(set(file) == {"url", "tokenEndpoint", "credential"})
            require(file["url"] == MCP and file["tokenEndpoint"] == TOKEN)
            row = Binding(args.store, args.member, args.profile_id, args.crew_project,
                          args.project_id, file["credential"])
            updated = [*rows.values(), row]
        _save(folder, updated)
        return len(updated)


def main() -> int:
    parser = argparse.ArgumentParser(description="Manage private Memrize bindings offline.")
    actions = parser.add_subparsers(dest="action", required=True)
    add = actions.add_parser("add", help="Import one read-only background service connection")
    for name in ("store", "member", "profile-id", "connection"):
        add.add_argument("--" + name, required=True)
    add.add_argument("--crew-project", help="Exact Crew project, otherwise only projectless calls")
    add.add_argument("--project-id", help="Restrict MCP lookups to this Memrize project UUID")
    actions.add_parser("check", help="Validate all bindings without network access")
    actions.add_parser("remove", help="Remove one local binding").add_argument("--store", required=True)
    try:
        count = configure(Path(__file__).resolve().parent, parser.parse_args())
    except (OSError, ValueError, TypeError, RecursionError):
        print("Binding refused. Check the install, private permissions, file format and unique IDs.",
              file=sys.stderr)
        return 1
    print(f"Valid local bindings: {count}. No remote access checked.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
