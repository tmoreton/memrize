"""Crew App Kit v1 backend. Only the supervisor's liveness probe is unsigned."""

from __future__ import annotations

import asyncio
import logging
import os
import unicodedata
from pathlib import Path

from aiohttp import ClientSession, DummyCookieJar, web
from kiro_crew.apps import proxy_auth
from kiro_crew.memory_provider import contract

from bindings import APP, PROVIDER, Binding, decode, load, private_dir, read_file, require, valid_project
from memrize import KINDS, SENSITIVE, Client, items

ROOT = Path(__file__).resolve().parent
VERSION = read_file(ROOT / "app.json", private=False)["version"]
CAPS = contract.Capabilities(
    api_version=1, provider_name="Memrize", provider_version=VERSION, egress="remote",
    read_only=True, ops=frozenset({"context", "search"}), kinds=frozenset(KINDS.values()),
    search_lexical=True, search_filters=frozenset({"kind"}), multi_store=True, principal_auth=False,
)
PREFIX = "/api/memory/v1/"
MAX_BODY = 64 * 1024
PROBE = contract.ProviderScope("conformance", None, "persistent", "conformance").to_wire()


def query_text(value: object) -> str:
    require(isinstance(value, str))
    if SENSITIVE.search(value):
        return ""
    # Memrize's limit is 200 JavaScript (UTF-16) units. Never split a surrogate pair.
    text = unicodedata.normalize("NFC", " ".join(value.split()))
    text = text.encode("utf-16-le")[:400].decode("utf-16-le", "ignore").strip()
    return text if any(c.isalnum() for c in text) else ""


def authorized_bindings(root: Path) -> dict[str, Binding]:
    """Recheck Crew's owner grant for this exact version and install on every read."""
    try:
        installed = read_file(root / "installed.json", private=False)
        require(installed["name"] == APP and installed["version"] == VERSION and installed["enabled"] is True)
        stamp = installed["installedAt"]
        require(isinstance(stamp, str) and stamp)
        consent = read_file(root.parents[1] / "memory_provider_consent.json")
        grants = [g for g in consent["grants"] if g.get("provider_id") == PROVIDER]
        require(len(grants) == 1 and grants[0]["egress"] is True
                and grants[0]["app_version"] == VERSION and grants[0]["installed_at"] == stamp)
        with private_dir(root) as folder:
            bindings = load(folder)
        require(bindings)
        return bindings
    except (OSError, KeyError, ValueError, TypeError, AttributeError, RecursionError):
        raise contract.ProviderRefused() from None


class Provider:
    def __init__(self, root: Path):
        self.root = root
        self.clients: dict[str, Client] = {}

    def resolve(self, scope: dict) -> Client:
        # session_id and principal are never profile selectors or user authorizations.
        if not (
            set(PROBE) <= scope.keys() <= set(PROBE) | {"purpose"}
            and scope.get("purpose", "live") == "live" and scope["memory_mode"] == "persistent"
            and isinstance(scope["store_id"], str) and isinstance(scope["member_id"], str)
            and isinstance(scope["session_id"], str) and scope["session_id"].strip()
            and scope["principal"] is None and valid_project(scope["project"])
        ):
            raise contract.ProviderRefused()
        try:
            bindings = authorized_bindings(self.root)
        except contract.ProviderRefused:
            self.clients.clear()
            raise
        for store in list(self.clients):
            if self.clients[store].binding != bindings.get(store):
                del self.clients[store]
        binding = bindings.get(scope["store_id"])
        if not binding or binding.member != scope["member_id"] or binding.crew_project != scope["project"]:
            raise contract.ProviderRefused()
        if binding.store not in self.clients:
            self.clients[binding.store] = Client(binding, self.session)
        return self.clients[binding.store]

    async def dispatch(self, op: str, request: dict) -> dict:
        if op == "connect":
            versions = request["crew"]["api_versions"]
            require(isinstance(versions, list) and any(type(v) is int and v == 1 for v in versions))
            return CAPS.to_wire()
        if op == "health":
            try:
                authorized_bindings(self.root)
            except contract.ProviderRefused:
                return {"ok": False, "detail": "Check private bindings and Crew egress consent."}
            return {"ok": True, "detail": "Local bindings and consent valid. Remote not probed."}
        if op in contract.WRITE_OPS:
            raise contract.ProviderReadOnly()
        if op not in CAPS.ops:
            raise contract.ProviderNotSupported()

        context = op == "context"
        fields = {"scope", "query", "budget_chars" if context else "limit"}
        require(request.keys() == fields or (not context and request.keys() == fields | {"kinds"}))
        scope = request["scope"]
        require(isinstance(scope, dict))
        # Crew runs conformance outside its normal egress gate. This reserved
        # store has no binding and never reaches the network.
        if scope == PROBE:
            return {"items": []}
        client = self.resolve(scope)
        budget = request.get("budget_chars", 16000)
        limit = request.get("limit", 3)
        kinds = request.get("kinds")
        require(type(budget) is int and type(limit) is int)
        require(kinds is None or (isinstance(kinds, list) and all(k in contract.KINDS for k in kinds)))
        query = query_text(request["query"])
        if not query or budget <= 0 or limit <= 0 or (kinds is not None and CAPS.kinds.isdisjoint(kinds)):
            return {"items": []}

        def recheck() -> None:
            # A token refresh can queue behind another call. Check again after
            # waiting, after the exchange and before exposing any results.
            if self.resolve(scope) is not client:
                raise contract.ProviderRefused()

        limit = min(limit, 3 if context else 20)
        async with asyncio.timeout(2.5 if context else 4.5):
            token = await client.access(recheck)
            recheck()
            data = await client.lookup(token, query, context, limit)
            recheck()
        return {"items": items(data, context=context, limit=limit, kinds=kinds, budget=budget)}

    async def lifetime(self, app: web.Application):
        async with ClientSession(cookie_jar=DummyCookieJar(), trust_env=False, auto_decompress=False) as session:
            self.session = session
            yield


def error(code: str, status: int = 200) -> web.Response:
    # No exception strings, queries, response text, names or IDs in diagnostics.
    return web.json_response({"ok": False, "error": {"code": code, "message": f"Memrize: {code}"}},
                             status=status, headers={"Cache-Control": "no-store"})


def application(root: Path, secret: str) -> web.Application:
    require(secret)
    replay = proxy_auth.ProxyPrincipalReplayCache()
    provider = Provider(root)

    async def handle(request: web.Request) -> web.Response:
        op = request.match_info["op"]
        target = proxy_auth.raw_request_target(request)
        if (target != PREFIX + op or request.content_type != "application/json"
                or request.content_length is None or request.content_length > MAX_BODY
                or "Content-Encoding" in request.headers):
            return error("invalid", 400)
        try:
            async with asyncio.timeout(2):
                body = await request.read()
            headers = request.headers
            v2 = headers.getall(proxy_auth.PROXY_V2_HEADER, [])
            nonce = headers.getall(proxy_auth.PROXY_NONCE_HEADER, [])
            if len(v2) != 1 or len(nonce) != 1 or not proxy_auth.verify_proxy_request_v2(
                v2[0], nonce[0], method=request.method, target=target, body=body,
                secret=secret, replay_cache=replay,
            ):
                return error("refused", 401)
            result = await provider.dispatch(op, decode(body))
            return web.json_response({"ok": True, "result": result}, headers={"Cache-Control": "no-store"})
        except contract.ProviderError as exc:
            return error(exc.code)
        except (KeyError, TypeError, AttributeError, ValueError, RecursionError):
            return error("invalid", 400)
        except Exception:
            return error("unavailable", 503)

    async def health(request: web.Request) -> web.Response:
        return web.json_response({"ok": True})

    app = web.Application(client_max_size=MAX_BODY, handler_args={"auto_decompress": False})
    app.cleanup_ctx.append(provider.lifetime)
    app.router.add_get("/health", health, allow_head=False)
    app.router.add_post(PREFIX + "{op:[a-z_]+}", handle)
    return app


if __name__ == "__main__":
    # No request logs, including aiohttp's malformed-message dumps.
    logging.disable(logging.CRITICAL)
    require(os.environ["KIROCREW_APP_NAME"] == APP)
    require(Path(os.environ["KIROCREW_HOME"]).resolve() / "apps" / APP == ROOT)
    port = int(os.environ["PORT"])
    require(0 < port <= 65535)
    web.run_app(application(ROOT, os.environ.pop("KIROCREW_PROXY_SECRET")), host="127.0.0.1",
                port=port, access_log=None, print=None, handler_cancellation=True)
