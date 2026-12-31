"""Crew App Kit v1 backend. Only the supervisor's liveness probe is unsigned."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import secrets
import time
import uuid
import os
import unicodedata
from collections import Counter
from pathlib import Path

from aiohttp import ClientSession, DummyCookieJar, web
from kiro_crew.apps import proxy_auth
from kiro_crew.memory_provider import contract

from bindings import APP, PROVIDER, SLUG, Binding, add_pair, decode, load, private_dir, read_file, require, valid_project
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


PAIR = "/api/pair"
STATUS = "https://memrize.ai/api/crew-setup/status"


async def approval(session: ClientSession, request_id: str, proof: str) -> dict | None:
    body = json.dumps({"id": request_id, "proof": proof}).encode()
    async with asyncio.timeout(8):
        async with session.post(STATUS, data=body, allow_redirects=False,
                                headers={"Content-Type": "application/json", "Accept-Encoding": "identity"}) as res:
            if res.status == 202:
                return None
            require(res.status == 200 and res.content_type == "application/json")
            payload = bytearray()
            async for chunk in res.content.iter_chunked(2048):
                require(len(payload) + len(chunk) <= 2048)
                payload.extend(chunk)
            result = decode(bytes(payload))
            require(set(result) == {"owner", "profileId"})
            return result


def private_pairs(root: Path) -> set[tuple[str, str]] | None:
    """Read the local roster only for signed owner setup. Never load or rewrite Crew settings."""
    try:
        config = read_file(root.parents[1] / "config.json", private=False)
    except (OSError, ValueError, RecursionError):
        return None
    agents, stores = config.get("agents"), config.get("memory_stores")
    if not isinstance(agents, dict) or not isinstance(stores, dict):
        return None

    def ids(rows, key):
        return Counter(row[key] for row in rows if isinstance(row, dict) and isinstance(row.get(key), str))

    members = ids(agents.values(), "member_id")
    if not members:
        return None  # Host omits immutable IDs. Do not guess from agent names.
    usage = ids(agents.values(), "memory_store")
    owners = ids(stores.values(), "owner_member_id")
    pairs = set()
    for alias, agent in agents.items():
        if not isinstance(agent, dict):
            continue
        member, store = agent.get("member_id"), agent.get("memory_store")
        if not all(isinstance(v, str) and SLUG.fullmatch(v) and v not in ("default", "conformance", "shared")
                   for v in (member, store)):
            continue
        if members[member] != 1 or usage[store] != 1 or owners[member] != 1 or store == config.get("default_memory_store"):
            continue
        record = stores.get(store)
        if (isinstance(record, dict) and record.get("memory_version") == 2 and not record.get("former_owner")
                and record.get("owner_member_id") == member and record.get("owner_member", "") in ("", alias)
                and record.get("provider_mode", "inherit") == "inherit"):
            pairs.add((member, store))
    return pairs


class Pairing:
    """Only one outstanding owner request. The browser receives no service credential."""

    def __init__(self, root: Path):
        self.root = root
        self.pending = None
        self.lock = asyncio.Lock()

    async def handle(self, owner: str, data: dict, session: ClientSession) -> dict:
        async with self.lock:
            installed = read_file(self.root / "installed.json", private=False)
            require(installed["name"] == APP and installed["enabled"] is True and installed["version"] == VERSION)
            if self.pending and self.pending["deadline"] <= time.time() * 1000:
                self.pending = None
            if data == {"action": "choices"} or data.get("action") == "start":
                pairs = private_pairs(self.root)
                with private_dir(self.root, create=True) as folder:
                    try:
                        rows = load(folder)
                    except FileNotFoundError:
                        rows = {}
                used = {row.member for row in rows.values()}
                if data["action"] == "choices":
                    if pairs is None:
                        return {"state": "manual"}
                    return {"state": "choices", "pairs": [{"member": m, "store": s} for m, s in sorted(pairs)
                                                          if s not in rows and m not in used]}
                detected = data.get("detected", False)
                require(isinstance(detected, bool) and set(data) - {"detected"} == {"action", "store", "member"})
                request_id = str(uuid.uuid4())
                proof = secrets.token_urlsafe(32)
                digest = hashlib.sha256(proof.encode()).hexdigest()
                deadline = int(time.time() * 1000) + 900000
                store, member = data["store"], data["member"]
                # Validate slugs and refuse duplicate local scopes before requesting a grant.
                Binding(store, member, request_id, None, None, f"mzc_{request_id}.{request_id}.{proof}")
                if store in rows or member in used:
                    return {"state": "duplicate"}
                if (detected or pairs is not None) and (member, store) not in (pairs or set()):
                    return {"state": "changed"}
                self.pending = dict(owner=owner, id=request_id, proof=proof, store=store, member=member,
                                    detected=pairs is not None, deadline=deadline)
                return {"state": "ready", "id": request_id, "code": (digest[:4] + "-" + digest[4:8]).upper(),
                        "url": f"https://memrize.ai/connect#crew={request_id}.{digest}.{deadline}"}
            require(set(data) == {"action", "id"} and data["action"] == "finish")
            req = self.pending
            if not req or req["id"] != data["id"] or owner != req["owner"]:
                return {"state": "expired"}
            def still_owned():
                pairs = private_pairs(self.root)
                return pairs is None and not req["detected"] or (req["member"], req["store"]) in (pairs or set())

            if not still_owned():
                self.pending = None
                return {"state": "changed"}
            result = await approval(session, req["id"], req["proof"])
            if result is None:
                return {"state": "waiting"}
            require(req["deadline"] > time.time() * 1000 and still_owned())
            credential = "mzc_" + result["owner"] + "." + req["id"] + "." + req["proof"]
            binding = Binding(req["store"], req["member"], result["profileId"], None, None, credential)
            await asyncio.to_thread(add_pair, self.root, binding)
            self.pending = None
            return {"state": "linked"}


def application(root: Path, secret: str) -> web.Application:
    require(secret)
    replay = proxy_auth.ProxyPrincipalReplayCache()
    provider = Provider(root)
    pairing = Pairing(root)
    principals = proxy_auth.ProxyPrincipalReplayCache()

    async def handle(request: web.Request) -> web.Response:
        op = request.match_info.get("op")
        endpoint = PREFIX + op if op else PAIR
        target = proxy_auth.raw_request_target(request)
        if (target != endpoint or request.content_type != "application/json"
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
            if op is None:
                claims = headers.getall(proxy_auth.PROXY_PRINCIPAL_HEADER, [])
                principal = proxy_auth.verify_proxy_principal_claim(
                    claims[0], method=request.method, target=target, body=body,
                    secret=secret, replay_cache=principals,
                ) if len(claims) == 1 else None
                if not principal or principal.kind != proxy_auth.PRINCIPAL_OWNER_SESSION:
                    return error("refused", 403)
                result = await pairing.handle(principal.owner_id, decode(body), provider.session)
            else:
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
    app.router.add_post(PAIR, handle)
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
