"""Run only against a temporary Crew installation and a synthetic Memrize workspace."""

from __future__ import annotations

import asyncio
import json
import math
import os
import subprocess
import sys
import tempfile
import time
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

KIT = Path(__file__).resolve().parents[1]
APP_ID = "app:memrize/recall"
BENCHMARK = "--benchmark" in sys.argv


def local_only(event, args):
    if event == "socket.connect":
        destination = args[1]
        if isinstance(destination, tuple) and destination[0] != "127.0.0.1":
            raise RuntimeError("Test tried to leave loopback")
    if event == "socket.getaddrinfo" and args[0] not in ("127.0.0.1", b"127.0.0.1"):
        raise RuntimeError("Unexpected DNS request")


def bind(*args):
    return subprocess.run(
        [sys.executable, "-BI", str(root / "bindings.py"), *args],
        capture_output=True, text=True, timeout=10,
    )


def add(group):
    return bind("add", "--store", group["member"] + "-store", "--member", group["member"],
                "--profile-id", group["profile"], "--connection", group["file"])


def grant():
    consent.grant_egress(APP_ID, provider.app_version, provider.installed_at)


def scope(group):
    return contract.ProviderScope(group["member"] + "-store", group["member"], "persistent", "fixture")


def setUpModule():
    global root, provider, groups, port, secret, config, original, server, bindings, memrize
    if kiro_crew.__version__ != "0.17.1":
        raise RuntimeError("Run with Crew v0.17.1")
    root = manager.app_dir("memrize")
    if root != home / "apps" / "memrize":
        raise RuntimeError("Wrong Crew home")
    (home / "config.json").write_text(json.dumps({
        "agent": {"apps_trusted": ["memrize"], "apps_trusted_local": ["memrize"]},
    }))
    installed = manager.install_app(KIT / "app")
    if not installed.ok:
        raise RuntimeError(installed.error)
    enabled = manager.enable_app("memrize")
    if not enabled.ok:
        raise RuntimeError(enabled.error)
    provider = app_client.provider_for_id(APP_ID)
    secret = app_client._app_secret("memrize")
    sys.path.insert(0, str(root))
    import bindings, memrize, server

    node = subprocess.Popen(
        ["node", str(KIT / "tests/fixture.mjs"), str(home)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    )

    def close():
        node.stdin.close()
        try:
            node.wait(timeout=5)
        except subprocess.TimeoutExpired:
            node.terminate()
            node.wait(timeout=5)
        node.stdout.close()

    unittest.addModuleCleanup(close)
    info = json.loads(node.stdout.readline())
    groups, port = info["groups"], info["port"]
    for group in groups:
        if add(group).returncode:
            raise RuntimeError("Synthetic binding failed")
    config = root / "data/private/bindings.json"
    original = config.read_bytes()
    grant()


class Supervised(unittest.TestCase):
    def test_installed_backend(self):
        # Exercise Crew's real sandbox, interpreter, generated proxy secret,
        # automatic port, watchdog and client. Only run the local probes here.
        from kiro_crew.apps import backend

        minimal = backend.minimal_env
        self.addCleanup(backend.stop_app_backend, "memrize")
        with patch.object(backend, "minimal_env", side_effect=lambda **kw: {
            **minimal(**kw), "PYTHONDONTWRITEBYTECODE": "1",
        }):
            self.assertIsNotNone(backend.start_app_backend("memrize"))
        deadline = time.monotonic() + 12
        while not backend.get_app_backend_port("memrize") and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertTrue(backend.get_app_backend_port("memrize"))
        report = asyncio.run(conformance.run(provider, write=True))
        self.assertTrue(report["passed"], report["checks"])


class Integration(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.scope = scope(groups[0])
        self.query = groups[0]["prompts"][0]["query"]
        self.calls = []
        self.fixture_port = port
        self.backend = TestServer(server.application(root, secret), host="127.0.0.1")
        await self.backend.start_server()
        self.addAsyncCleanup(self.backend.close)
        self.enterContext(patch.object(app_client, "_backend_port", return_value=self.backend.port))
        # Replace the socket destination in the test process only, after the
        # provider has chosen its fixed HTTPS endpoint. Keep the actual HTTP
        # request, OAuth exchange, grant checks, MCP serialization and ranking.
        real_post = ClientSession.post

        def loopback(session, url, **kwargs):
            if url not in (bindings.MCP, bindings.TOKEN) or kwargs["allow_redirects"] is not False:
                raise AssertionError("Unexpected destination or redirect policy")
            path = url.removeprefix("https://memrize.ai")
            headers = kwargs["headers"]
            headers.update({"Host": "fixture.example.test", "x-forwarded-proto": "https"})
            self.calls.append(path if path == "/oauth/token" else json.loads(kwargs["data"])["params"])
            return real_post(session, f"http://127.0.0.1:{self.fixture_port}{path}", **kwargs)

        self.enterContext(patch.object(ClientSession, "post", loopback))
        self.addCleanup(grant)
        self.addCleanup(config.write_bytes, original)
        self.addCleanup(config.chmod, 0o600)

    async def send(self, op, body=b"{}", headers=None):
        target = server.PREFIX + op
        if headers is None:
            headers = app_client._signed_headers(secret, "POST", target, body)
        async with ClientSession() as session:
            async with session.request("POST", self.backend.make_url(target), data=body, headers=headers) as res:
                return res.status, await res.json()

    async def test_owner_pairing(self):
        import hashlib
        import uuid
        from kiro_crew.apps import proxy_auth

        async def pair(data, kind="owner-session", owner="operator"):
            raw = json.dumps(data).encode()
            target = server.PAIR
            headers = app_client._signed_headers(secret, "POST", target, raw)
            if kind:
                headers[proxy_auth.PROXY_PRINCIPAL_HEADER] = proxy_auth.sign_proxy_principal_claim(
                    kind=kind, owner_id=owner, method="POST", target=target, body=raw, secret=secret)
            async with ClientSession() as session:
                async with session.request("POST", self.backend.make_url(target), data=raw, headers=headers) as response:
                    return response.status, await response.json()

        choose = {"action": "choices"}
        self.assertEqual((await pair(choose, None))[0], 403)
        self.assertEqual((await pair(choose, "agent-tool", ""))[0], 403)
        self.assertEqual((await pair(choose))[1]["result"], {"state": "manual"})
        path = home / "config.json"
        saved_config = path.read_bytes()
        self.addCleanup(path.write_bytes, saved_config)
        roster = json.loads(saved_config)
        roster["agents"] = {
            "bot": {"member_id": "cedar", "memory_store": "cedar-private", "extra": "never included"},
            "alone": {"member_id": "birch", "memory_store": "built-in"},
            "someone": {"member_id": "other", "memory_store": "mismatch"},
        }
        roster["memory_stores"] = {
            "cedar-private": {"memory_version": 2, "owner_member_id": "cedar", "owner_member": "bot"},
            "built-in": {"memory_version": 2, "owner_member_id": "birch", "provider_mode": "builtin"},
            "mismatch": {"memory_version": 2, "owner_member_id": "different"},
        }
        path.write_text(json.dumps(roster))
        match = {"member": "cedar", "store": "cedar-private"}
        self.assertEqual((await pair(choose))[1]["result"], {"state": "choices", "pairs": [match]})
        create = dict(match, action="start", detected=True)
        self.assertEqual((await pair(dict(create, member="other")))[1]["result"]["state"], "changed")
        stale = (await pair(create))[1]["result"]["id"]
        roster["agents"]["duplicate"] = {"member_id": "spare", "memory_store": match["store"]}
        path.write_text(json.dumps(roster))
        self.assertEqual((await pair(choose))[1]["result"]["pairs"], [])
        with patch.object(server, "approval") as claim:
            self.assertEqual((await pair({"action": "finish", "id": stale}))[1]["result"]["state"], "changed")
            claim.assert_not_called()
        path.write_bytes(saved_config)
        self.assertEqual((await pair(create))[1]["result"]["state"], "changed")
        del roster["agents"]["duplicate"]
        path.write_text(json.dumps(roster))
        self.assertEqual((await pair(create, None))[0], 403)
        self.assertEqual((await pair(create, "agent-tool", ""))[0], 403)
        self.assertEqual((await pair(create, "app-token", ""))[0], 403)
        self.assertEqual((await pair(dict(create, store="default")))[0], 400)
        status, result = await pair(create)
        self.assertEqual(status, 200)
        ready = result["result"]
        request_id, digest, expires = ready["url"].split("#crew=")[1].split(".")
        self.assertEqual(ready["id"], request_id)
        self.assertEqual(ready["code"], (digest[:4] + "-" + digest[4:8]).upper())
        self.assertGreater(int(expires), time.time() * 1000)
        finish = {"action": "finish", "id": request_id}
        self.assertEqual((await pair(finish, owner="other"))[1]["result"]["state"], "expired")
        with patch.object(server, "approval", return_value=None):
            self.assertEqual((await pair(finish))[1]["result"]["state"], "waiting")
        answer = {"profileId": str(uuid.uuid4()), "owner": str(uuid.uuid4())}
        with patch.object(server, "approval", return_value=answer) as claim:
            self.assertEqual((await pair(finish))[1], {"ok": True, "result": {"state": "linked"}})
            proof = claim.call_args.args[2]
            self.assertEqual(hashlib.sha256(proof.encode()).hexdigest(), digest)
            self.assertNotIn(proof, json.dumps(ready))
        self.assertEqual((await pair(finish))[1]["result"]["state"], "expired")
        self.assertEqual((await pair(create))[1]["result"]["state"], "duplicate")
        self.assertEqual((await pair(choose))[1]["result"]["pairs"], [])
        with bindings.private_dir(root) as folder:
            saved = bindings.load(folder)["cedar-private"]
        self.assertEqual(saved.profile_id, answer["profileId"])
        self.assertEqual(saved.connection, request_id)
        self.assertIsNone(saved.crew_project)
        self.assertEqual(saved.member, "cedar")

    async def test_crew_contract(self):
        manifest = manager.get_app_manifest("memrize")
        self.assertEqual(manifest.validate(app_root=root), [])
        self.assertEqual(credential_masks.declared_masks()["memrize"], ("private/",))
        self.assertTrue(routes_proxy._is_memory_provider_route("memrize", "memory/v1/context"))
        caps = await asyncio.to_thread(provider.connect, "augment")
        self.assertTrue(caps.read_only and caps.multi_store and not caps.principal_auth)
        self.assertEqual(caps.egress, "remote")
        self.assertEqual(caps.ops, {"context", "search"})
        self.assertEqual(caps.ingest, "none")
        self.assertFalse(caps.bench.scratch)
        self.assertEqual(caps.mode_gaps("augment"), [])
        self.assertTrue(caps.mode_gaps("replace"))
        report = await conformance.run(provider, write=True)
        self.assertTrue(report["passed"], report["checks"])
        self.assertEqual(len(report["checks"]), 5)
        for op in contract.WRITE_OPS:
            _, answer = await self.send(op)
            self.assertEqual(answer["error"]["code"], "read_only")
        for op in ("get", "list", "changes", "revisions", "settle", "anything"):
            _, answer = await self.send(op)
            self.assertEqual(answer["error"]["code"], "not_supported")
        _, answer = await self.send("connect", b'{"crew":{"api_versions":[true,2]}}')
        self.assertFalse(answer["ok"])
        self.assertFalse(self.calls)

    async def test_crew_augment_and_recall(self):
        from kiro_crew.memory_provider import chokepoints, recall

        execution = SimpleNamespace(memory_mode="persistent", member_id=self.scope.member_id)
        route = resolver.MemoryRoute("augment", APP_ID, provider, display_name="Memrize")
        blocks = SimpleNamespace(parts=["Crew memory"])
        await asyncio.to_thread(
            chokepoints.augment_session_part, blocks, route, memory_store=self.scope.store_id,
            session_key=self.scope.session_id, execution_context=execution, project=None,
            query_text=self.query, caps=SimpleNamespace(max_context=8000),
        )
        key = groups[0]["prompts"][0]["id"]
        self.assertEqual(blocks.parts[0], "Crew memory")
        self.assertIn("Memrize (read-only)", blocks.parts[1])
        self.assertIn(groups[0]["notes"][key], blocks.parts[1])
        with patch.object(recall, "_execution", return_value=execution):
            result = await recall.augment_result(
                {"retrieval": {"facts": [{"id": "builtin"}]}}, route, self.scope.store_id,
                self.query, self.scope.session_id, None,
            )
        facts = result["retrieval"]["facts"]
        self.assertEqual(facts[0]["id"], "builtin")
        self.assertEqual(facts[1]["id"], APP_ID + ":" + key)
        self.assertEqual(facts[1]["snippet"], groups[0]["notes"][key])

    async def test_signature_replay_tampering_and_limits(self):
        async with ClientSession() as session:
            async with session.get(self.backend.make_url("/health")) as res:
                self.assertEqual(await res.json(), {"ok": True})
        target = server.PREFIX + "health"
        headers = app_client._signed_headers(secret, "POST", target, b"{}")
        v1 = {"Content-Type": "application/json", "X-KiroCrew-Proxy": headers["X-KiroCrew-Proxy"]}
        with patch("time.time", return_value=time.time() - 120):
            stale = app_client._signed_headers(secret, "POST", target, b"{}")
        for invalid in ({"Content-Type": "application/json"}, v1, stale,
                        app_client._signed_headers("wrong", "POST", target, b"{}"),
                        app_client._signed_headers(secret, "PUT", target, b"{}")):
            self.assertEqual((await self.send("health", headers=invalid))[0], 401)
        self.assertEqual((await self.send("health", b"{ }", headers))[0], 401)
        self.assertEqual((await self.send("context", headers=headers))[0], 401)
        self.assertEqual((await self.send("health", headers=headers))[0], 200)
        self.assertEqual((await self.send("health", headers=headers))[0], 401)
        self.assertEqual((await self.send("health", b" " * (server.MAX_BODY + 1)))[0], 400)
        self.assertFalse((await self.send("health", b'{"x":1,"x":2}'))[1]["ok"])
        self.assertFalse(self.calls)

    async def test_scope_and_egress_gate(self):
        consent.revoke_egress(APP_ID)
        selection = {"mode": "augment", "id": APP_ID}
        _, code, _ = await asyncio.to_thread(_switch_refusal, selection)
        self.assertEqual(code, "egress_consent_required")
        _, code, writes = await asyncio.to_thread(_switch_refusal, {**selection, "egress_consent": True})
        self.assertEqual(code, "")
        self.assertTrue(writes["grant_egress"])
        _, code, _ = await asyncio.to_thread(_switch_refusal, {**selection, "mode": "replace"})
        self.assertEqual(code, "replace_unsupported")
        self.assertFalse((await provider.health()).ok)
        self.assertEqual(resolver.availability_refusal(provider, self.scope.store_id), resolver.CONSENT_REFUSAL)
        with self.assertRaises(contract.ProviderRefused):
            await provider.search(self.scope, self.query, 5, None)
        for version, stamp in (("2.0.0", provider.installed_at), (provider.app_version, "another-install")):
            consent.grant_egress(APP_ID, version, stamp)
            with self.assertRaises(contract.ProviderRefused):
                await provider.context(self.scope, self.query, 1000)
        grant()
        with patch.object(resolver, "_shared_crew_on", return_value=True):
            self.assertTrue(resolver.availability_refusal(provider, self.scope.store_id))
        for changed in (
            {"store_id": "default", "member_id": None}, {"member_id": None}, {"store_id": ""},
            {"store_id": "other"}, {"member_id": groups[1]["member"]}, {"session_id": ""},
            {"project": "/unknown"}, {"principal": "owner"}, {"memory_mode": "incognito"},
            {"purpose": "bench"}, {"store_id": "conformance"},
        ):
            with self.subTest(field=changed), self.assertRaises(contract.ProviderRefused):
                await provider.context(replace(self.scope, **changed), self.query, 1000)
        with self.assertRaises(contract.ProviderRefused):
            await provider.search(contract.bench_scope("test", "one"), self.query, 5, None)
        for extra in ({"url": "https://example.test"}, {"profileId": groups[1]["profile"]},
                      {"transcript": []}, {"as_of": 1}):
            body = {"scope": self.scope.to_wire(), "query": self.query, "budget_chars": 500, **extra}
            self.assertFalse((await self.send("context", json.dumps(body).encode()))[1]["ok"])
        self.assertFalse(self.calls)

    async def test_config_and_private_files(self):
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(config.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual((await asyncio.to_thread(bind, "check")).returncode, 0)
        self.assertNotEqual((await asyncio.to_thread(add, groups[0])).returncode, 0)
        doc = json.loads(original)
        for key in ("store", "member", "profile_id", "credential"):
            rows = [doc["bindings"][0], {**doc["bindings"][1], key: doc["bindings"][0][key]}]
            config.write_text(json.dumps({"bindings": rows}))
            with self.assertRaises(contract.ProviderRefused):
                await provider.context(self.scope, self.query, 1000)
        config.write_bytes(original)
        config.chmod(0o644)
        self.assertFalse((await provider.health()).ok)
        config.chmod(0o600)
        file = home / "other.json"
        file.hardlink_to(config)
        self.assertFalse((await provider.health()).ok)
        file.unlink()
        config.rename(file)
        config.symlink_to(file)
        self.assertFalse((await provider.health()).ok)
        config.unlink()
        file.rename(config)
        result = await asyncio.to_thread(bind, "remove", "--store", self.scope.store_id)
        self.assertEqual(result.returncode, 0)
        with self.assertRaises(contract.ProviderRefused):
            await provider.context(self.scope, self.query, 1000)
        source = json.loads(Path(groups[0]["file"]).read_text())
        for bad in ({"url": "http://127.0.0.1/mcp"}, {"tokenEndpoint": "https://example.test/oauth/token"},
                    {"token": "invalid"}, {"url": bindings.MCP + "?anything"}):
            file.write_text(json.dumps({**source, **bad}))
            file.chmod(0o600)
            result = await asyncio.to_thread(add, {**groups[0], "file": str(file)})
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(source["credential"] in result.stdout + result.stderr)
        self.assertFalse(self.calls)

    async def test_concurrent_bound_reads_and_revocation(self):
        work, other = groups
        results = await asyncio.gather(*[
            provider.search(scope(group), self.query, 1, None) for group in (work, other, other, work)
        ])
        for answers, group in zip(results, (work, other, other, work)):
            self.assertEqual([i.id for i in answers], [group["prompts"][0]["id"]])
        self.assertEqual(self.calls.count("/oauth/token"), 2)
        self.assertTrue(await provider.context(self.scope, self.query, 1000))
        self.assertEqual(self.calls[-1], {"name": "get_context", "arguments": {
            "query": self.query, "limit": 3, "forPrompt": True,
        }})
        consent.revoke_egress(APP_ID)
        count = len(self.calls)
        with self.assertRaises(contract.ProviderRefused):
            await provider.context(self.scope, self.query, 1000)
        self.assertEqual(len(self.calls), count)

    async def test_pinned_project_and_midflight_change(self):
        project = groups[0]["prompts"][0]["id"]
        doc = json.loads(original)
        doc["bindings"][0].update(crew_project="/private/project", project_id=project)
        config.write_text(json.dumps(doc))
        with self.assertRaises(contract.ProviderRefused):
            await provider.context(self.scope, self.query, 1000)
        self.assertFalse(self.calls)
        mapped = replace(self.scope, project="/private/project")
        hits = await provider.context(mapped, self.query, 1000)
        self.assertEqual([item.id for item in hits], [project])
        self.assertEqual(self.calls[-1]["arguments"], {
            "projectId": project, "query": self.query, "limit": 3, "forPrompt": True,
        })
        outside = groups[0]["prompts"][1]["query"]
        self.assertEqual(await provider.search(mapped, outside, 5, None), [])
        self.assertEqual(self.calls[-1]["arguments"]["projectId"], project)
        original_post = memrize.post

        async def change_binding(*args):
            response = await original_post(*args)
            config.write_bytes(original)
            return response

        with patch.object(memrize, "post", change_binding), self.assertRaises(contract.ProviderRefused):
            await provider.context(mapped, self.query, 1000)

    async def test_budget_kinds_and_input_minimization(self):
        for q in ("", "???", "Bearer synthetic", "api_key=synthetic", "mz_" + "a" * 60):
            self.assertEqual(await provider.context(self.scope, q, 1000), [])
        self.assertEqual(await provider.search(self.scope, self.query, 1, frozenset({"rule"})), [])
        self.assertEqual(await provider.context(self.scope, self.query, 0), [])
        self.assertFalse(self.calls)
        self.assertEqual(await provider.context(self.scope, self.query, 12), [])
        self.assertEqual(await provider.search(self.scope, self.query, 5, frozenset({"note"})), [])
        await provider.search(self.scope, "A" * 199 + "🌤 extra", 100, None)
        self.assertEqual(self.calls[-1], {"name": "search_memory", "arguments": {
            "query": "A" * 199, "limit": 20, "includeAccess": True,
        }})
        self.assertEqual(self.calls.count("/oauth/token"), 1)

    async def test_grant_and_response_validation(self):
        original_post = memrize.post
        overrides = {}

        async def change_grant(session, url, auth, body):
            data = await original_post(session, url, auth, body)
            data["connection"].update(overrides)
            return data

        with patch.object(memrize, "post", change_grant):
            for overrides in ({"id": "unknown"}, {"permission": "edit"}, {"profileId": groups[1]["profile"]},
                              {"autoSave": True}, {"expiresAt": 0}):
                with self.assertRaises(contract.ProviderRefused):
                    await provider.context(self.scope, self.query, 1000)
        self.assertEqual(self.calls, ["/oauth/token"] * 5)

        async def wrong_profile(session, url, auth, body):
            data = await original_post(session, url, auth, body)
            if url == bindings.MCP:
                data["result"]["structuredContent"]["profile"]["id"] = groups[1]["profile"]
            return data

        with patch.object(memrize, "post", wrong_profile):
            for call in (provider.context(self.scope, self.query, 1000),
                         provider.search(self.scope, self.query, 5, None)):
                with self.assertRaises(contract.ProviderRefused):
                    await call
        for failure in (TimeoutError("private error"), contract.ProviderRefused("private error")):
            with patch.object(memrize, "post", side_effect=failure):
                with self.assertRaises(contract.ProviderError) as caught:
                    await provider.context(self.scope, self.query, 1000)
                self.assertNotIn("private", str(caught.exception))

    async def test_upstream_errors_and_redirects(self):
        from aiohttp import web

        paths = []

        async def upstream(request):
            paths.append(request.path)
            if request.path == "/oauth/token":
                return web.Response(status=302, headers={"Location": "/elsewhere"})
            return web.Response(status=500)

        app = web.Application()
        app.router.add_route("*", "/{path:.*}", upstream)
        fixture = TestServer(app, host="127.0.0.1")
        await fixture.start_server()
        self.addAsyncCleanup(fixture.close)
        self.fixture_port = fixture.port
        with self.assertRaises(contract.ProviderUnavailable):
            await provider.context(self.scope, self.query, 1000)
        self.assertEqual(paths, ["/oauth/token"])

        self.fixture_port = port
        with patch.object(memrize, "MAX_RESPONSE", 64):
            with self.assertRaises(contract.ProviderUnavailable):
                await provider.search(self.scope, self.query, 5, None)
        self.assertEqual(self.calls, ["/oauth/token", "/oauth/token"])

    async def test_expiry_denial_and_rate_limits(self):
        clock = SimpleNamespace(now=0, time=time.time)
        clock.monotonic = lambda: clock.now
        self.enterContext(patch.object(memrize, "time", clock))

        async def read(group=groups[0]):
            return await provider.context(scope(group), self.query, 1000)

        self.assertTrue(await read())
        clock.now += 3540
        self.assertTrue(await read())
        self.assertEqual(self.calls.count("/oauth/token"), 2)
        with patch.object(memrize, "post", side_effect=contract.ProviderRefused()):
            with self.assertRaises(contract.ProviderRefused):
                await read()
        self.assertTrue(await read())
        self.assertEqual(self.calls.count("/oauth/token"), 3)
        with patch.object(memrize, "post", side_effect=contract.ProviderUnavailable(retry_after_secs=30)):
            with self.assertRaises(contract.ProviderUnavailable):
                await read()
        count = len(self.calls)
        with self.assertRaises(contract.ProviderUnavailable):
            await read()
        self.assertEqual(len(self.calls), count)
        self.assertTrue(await read(groups[1]))
        clock.now += 30
        self.assertTrue(await read())

    async def test_consent_withdrawn_during_token_exchange(self):
        original_post = memrize.post

        async def revoke(*args):
            response = await original_post(*args)
            consent.revoke_egress(APP_ID)
            return response

        with patch.object(memrize, "post", revoke):
            with self.assertRaises(contract.ProviderRefused):
                await provider.context(self.scope, self.query, 1000)
        self.assertEqual(self.calls, ["/oauth/token"])

    async def test_filter_and_mapping(self):
        note = {"id": groups[0]["prompts"][0]["id"], "title": "A", "body": "B", "kind": "Workflow"}
        for status in ("superseded", "conflicting", "archived", "unknown", "active", "pinned"):
            result = memrize.items({"results": [{**note, "status": status}]}, context=True,
                                   limit=3, kinds=None, budget=100)
            self.assertEqual(len(result), int(status in ("active", "pinned")))
            if result:
                self.assertEqual(contract.item_from_wire(result[0]).kind, "note")

    async def test_memory_benchmark(self):
        # Reuse Memrize's public synthetic questions. No Crew scratch writes,
        # model answers or grading. Measure the actual signed HTTP round trip.
        asyncio.get_running_loop().set_debug(False)
        cases = [(group, prompt) for group in groups for prompt in group["prompts"]]
        self.assertEqual(len(groups), 2)
        self.assertEqual(len(cases), 32)
        rounds = 10 if BENCHMARK else 1
        for op in ("context", "search"):
            latencies, sizes = [], []
            top = isolated = found = 0
            for iteration in range(0 if BENCHMARK else 1, rounds + 1):
                for group, case in cases:
                    started = time.perf_counter()
                    if op == "context":
                        hits = await provider.context(scope(group), case["query"], 2000)
                    else:
                        hits = await provider.search(scope(group), case["query"], 5, None)
                    elapsed = (time.perf_counter() - started) * 1000
                    if not iteration:
                        continue
                    latencies.append(elapsed)
                    sizes.append(sum(len(item.title) + len(item.text) + 5 for item in hits))
                    top += bool(hits and hits[0].id == case["id"])
                    found += any(item.id == case["id"] for item in hits)
                    isolated += all(group["notes"].get(item.id) == item.text for item in hits)
                    self.assertLessEqual(len(hits), 3 if op == "context" else 5)

            def percentiles(samples):
                ordered = sorted(samples)
                return [round(ordered[math.ceil(p * len(samples)) - 1], 2) for p in (0.50, 0.95)]

            if BENCHMARK:
                print(json.dumps({"op": op, "samples": len(latencies), "top1": top, "found": found,
                                  "isolated": isolated, "ms_p50_p95": percentiles(latencies),
                                  "chars_p50_p95": percentiles(sizes)}))
            self.assertEqual(isolated, len(latencies))
            self.assertEqual(top, len(latencies))
            if op == "context":
                self.assertLessEqual(max(sizes), 2000)


if __name__ == "__main__":
    # Set the test home before importing any Crew module. No gateway, user
    # configuration, external credential, network service or model is needed.
    sys.addaudithook(local_only)
    data_dir = KIT.parents[1] / ".data"
    data_dir.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=data_dir) as sandbox:
        home = Path(sandbox) / "crew"
        home.mkdir(mode=0o700)
        path = os.environ["PATH"]
        os.environ.clear()
        os.environ.update(PATH=path, HOME=sandbox, KIROCREW_HOME=str(home), TMPDIR=sandbox,
                          PYTHONDONTWRITEBYTECODE="1", NODE_NO_WARNINGS="1")
        import kiro_crew
        from aiohttp import ClientSession
        from aiohttp.test_utils import TestServer
        from kiro_crew.apps import credential_masks, manager, routes_proxy
        from kiro_crew.dashboard.handlers.memory_provider import _switch_refusal
        from kiro_crew.memory_provider import app_client, conformance, consent, contract, resolver
        if BENCHMARK:
            sys.argv.remove("--benchmark")
        unittest.main()
