"""Read-only Memrize service client. One token cache per immutable binding."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import time
from collections.abc import Callable

from aiohttp import ClientSession
from kiro_crew.memory_provider.contract import MemoryItem, ProviderRefused, ProviderUnavailable

from bindings import MCP, SECRET, TOKEN, Binding, decode, identifier, require

KINDS = {"Fact": "fact", "Preference": "preference", "Note": "note", "Workflow": "note"}
MAX_RESPONSE = 256 * 1024
# Crew screens the query first. Also skip common pasted credentials and unsafe controls.
SENSITIVE = re.compile(
    r"(?i)\b(?:mz[acd]?_|mem_|sk-|gh[pousr]_|github_pat_|AKIA)[\w.-]{12,}"
    r"|\bbearer\s+\S+|-----BEGIN [^-]*PRIVATE KEY|(?:password|api[_ -]?key|secret|token)\s*[:=]"
    r"|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00ad\u061c\u200b\u200e\u200f"
    r"\u202a-\u202e\u2060\u2066-\u2069\ud800-\udfff\ufeff\U000e0000-\U000e007f]"
)


async def post(session: ClientSession, url: str, auth: str, body: bytes) -> dict:
    require(url in (TOKEN, MCP))
    headers = {
        "Authorization": auth,
        "Content-Type": "application/json" if url == MCP else "application/x-www-form-urlencoded",
        "Accept": "application/json, text/event-stream" if url == MCP else "application/json",
        "Accept-Encoding": "identity",
    }
    async with session.post(url, data=body, headers=headers, allow_redirects=False) as response:
        if response.status in (401, 403):
            raise ProviderRefused()
        if response.status == 429:
            raise ProviderUnavailable(retry_after_secs=30)
        if response.status != 200 or response.content_type != "application/json":
            raise ProviderUnavailable()
        data = bytearray()
        async for part in response.content.iter_chunked(16384):
            if len(data) + len(part) > MAX_RESPONSE:
                raise ProviderUnavailable()
            data.extend(part)
        return decode(bytes(data))


def checked_text(value: object, limit: int) -> str:
    require(isinstance(value, str) and value.strip() and len(value) <= limit)
    return value


def items(data: dict, *, context: bool, limit: int, kinds: list | None, budget: int) -> list[dict]:
    rows = data["results"]
    require(isinstance(rows, list) and len(rows) <= limit)
    result, seen = [], set()
    for row in rows:
        key = row["id"]
        require(identifier(key) and key not in seen)
        seen.add(key)
        # Active search summaries omit status. Full context records always include it.
        status = row["status"] if context else row.get("status", "active")
        if status not in ("active", "pinned"):
            continue
        kind = KINDS[row["kind"]]
        if kinds is not None and kind not in kinds:
            continue
        title = checked_text(row["title"], 120)
        text = checked_text(row["body"] if context else row["preview"], 4000 if context else 320)
        if SENSITIVE.search(title) or SENSITIVE.search(text):
            continue
        cost = len(title) + len(text) + 5  # Crew renders "- title: text\n".
        if cost > budget:
            continue  # No partial instructions, facts or qualifications.
        budget -= cost
        result.append(MemoryItem(id=key, kind=kind, title=title, text=text, source="Memrize").to_wire())
    return result


class Client:
    def __init__(self, binding: Binding, session: ClientSession):
        self.binding = binding
        self.session = session
        self._lock = asyncio.Lock()
        self._token = ""
        self._expires = 0.0
        self._resume = 0.0

    async def _post(self, url: str, auth: str, body: bytes) -> dict:
        if time.monotonic() < self._resume:
            raise ProviderUnavailable()
        try:
            return await post(self.session, url, auth, body)
        except ProviderUnavailable as exc:
            if exc.retry_after_secs:
                self._resume = time.monotonic() + exc.retry_after_secs
            raise

    async def access(self, recheck: Callable[[], None]) -> str:
        async with self._lock:
            now = time.monotonic()
            if now < self._expires:
                return self._token
            recheck()
            service = self.binding
            client_id, secret = service.credential.rsplit(".", 1)
            basic = base64.b64encode(f"{client_id}:{secret}".encode()).decode()
            data = await self._post(TOKEN, "Basic " + basic, b"grant_type=client_credentials")
            grant = data["connection"]
            token = data["access_token"]
            ttl = data["expires_in"]
            prefix = "mza_" + client_id[4:] + "."
            if not (
                data["token_type"] == "Bearer" and isinstance(token, str)
                and token.startswith(prefix) and SECRET.fullmatch(token[len(prefix):])
                and grant["id"] == service.connection and grant["profileId"] == service.profile_id
                and data["scope"] == grant["permission"] == "read" and grant["autoSave"] is False
                and type(ttl) is int and 60 < ttl <= 3600
                and type(grant["expiresAt"]) is int and grant["expiresAt"] > time.time() * 1000
            ):
                raise ProviderRefused()
            self._token = token
            self._expires = now + min(ttl, grant["expiresAt"] / 1000 - time.time()) - 60
            return token

    async def lookup(self, token: str, query: str, context: bool, limit: int) -> dict:
        args = {"query": query, "limit": limit}
        if self.binding.project_id:
            args["projectId"] = self.binding.project_id
        if context:
            args["forPrompt"] = True
        else:
            args["includeAccess"] = True
        request = {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "get_context" if context else "search_memory", "arguments": args},
        }
        try:
            rpc = await self._post(MCP, "Bearer " + token, json.dumps(request).encode())
        except ProviderRefused:
            if token == self._token:
                self._expires = 0
            raise
        require(rpc["jsonrpc"] == "2.0" and type(rpc["id"]) is int and rpc["id"] == 1)
        require("error" not in rpc and rpc["result"].get("isError", False) is False)
        data = rpc["result"]["structuredContent"]
        if data["profile"]["id"] != self.binding.profile_id or data.get("clarifyProject"):
            raise ProviderRefused()
        if context:
            require(data.get("projectId") == self.binding.project_id)
        else:
            access = data["access"]
            require(access["permission"] == "read" and access["autoSave"] is False
                    and access["files"] is False and not access.get("managedCapture")
                    and type(access["expiresAt"]) is int and access["expiresAt"] > time.time() * 1000)
        return data
