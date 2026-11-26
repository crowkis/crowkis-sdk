"""Release audit of 26 Nov 2026 (S13 onward): each finding fails before its fix."""

import pathlib
import socket
import threading
import unittest

REPO = pathlib.Path(__file__).resolve().parents[2]
IN_REPO = (REPO / "node" / "package.json").exists()

from crowkis import CrowkisClient
from crowkis.client import CrowkisError


class FakeServer:
    """Answers each RESP command with `reply(args)` (raw bytes) and records the commands."""

    def __init__(self, reply):
        self.reply = reply
        self.commands = []
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen()
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn):
        reader = conn.makefile("rb")
        try:
            while True:
                line = reader.readline()
                if not line:
                    return
                count = int(line[1:])
                args = []
                for _ in range(count):
                    size = int(reader.readline()[1:])
                    args.append(reader.read(size + 2)[:-2].decode())
                self.commands.append(args)
                if args[0] in ("HELLO", "AUTH"):
                    conn.sendall(b"%0\r\n" if args[0] == "HELLO" else b"+OK\r\n")
                    continue
                data = self.reply(args)
                if data:
                    conn.sendall(data)
        except OSError:
            return
        finally:
            conn.close()

    def close(self):
        self.sock.close()


def bulk(text):
    data = text.encode()
    return b"$%d\r\n%s\r\n" % (len(data), data)


def push(*items):
    return b">%d\r\n" % len(items) + b"".join(bulk(item) for item in items)


class S13MultiReplyCommands(unittest.TestCase):
    """A command answered with several frames must never leave one for a later caller."""

    def setUp(self):
        def reply(args):
            if args[0] == "UNKNOWNSTREAM":
                return push("chunk", "secret of tenant one") + push("done", "")
            return bulk("answer to " + args[1])

        self.server = FakeServer(reply)
        self.client = CrowkisClient(port=self.server.port, pool_size=1, max_retries=0)

    def tearDown(self):
        self.client.close()
        self.server.close()

    def test_known_multi_reply_commands_are_refused_before_sending(self):
        for name in ("CROWKIS.STREAM", "subscribe", "PSubscribe", "SSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE"):
            with self.assertRaisesRegex(CrowkisError, "stream"):
                self.client.execute(name, "q")
            with self.assertRaisesRegex(CrowkisError, "stream"):
                self.client.pipeline(["CGET", "a"], [name, "q"])
        self.assertEqual([c for c in self.server.commands if c[0] not in ("HELLO", "AUTH")], [])

    def test_refused_even_with_fail_soft(self):
        client = CrowkisClient(port=self.server.port, fail_soft=True)
        with self.assertRaisesRegex(CrowkisError, "stream"):
            client.execute("CROWKIS.STREAM", "q")
        client.close()

    def test_a_push_reply_drops_the_connection_so_the_next_call_reads_its_own_answer(self):
        with self.assertRaisesRegex(CrowkisError, "push"):
            self.client.execute("UNKNOWNSTREAM", "q")
        self.assertEqual(self.client.execute("CGET", "q2"), b"answer to q2")
        self.assertEqual(self.client.execute("CGET", "q3"), b"answer to q3")

    def test_a_push_reply_is_not_retried(self):
        client = CrowkisClient(port=self.server.port, max_retries=3, backoff_base=0)
        with self.assertRaises(CrowkisError):
            client.execute("UNKNOWNSTREAM", "q")
        self.assertEqual(sum(1 for c in self.server.commands if c[0] == "UNKNOWNSTREAM"), 1)
        client.close()

    def test_ordinary_commands_share_one_connection(self):
        self.assertEqual(self.client.execute("CGET", "a"), b"answer to a")
        self.assertEqual(self.client.pipeline(["CGET", "b"], ["CGET", "c"]), [b"answer to b", b"answer to c"])
        self.assertEqual(sum(1 for c in self.server.commands if c[0] == "HELLO"), 1)


class S13AsyncMultiReplyCommands(unittest.IsolatedAsyncioTestCase):
    async def test_async_client_refuses_and_drops_push_replies(self):
        from crowkis import AsyncCrowkisClient

        def reply(args):
            if args[0] == "UNKNOWNSTREAM":
                return push("chunk", "secret") + push("done", "")
            return bulk("answer to " + args[1])

        server = FakeServer(reply)
        client = AsyncCrowkisClient(port=server.port, pool_size=1, max_retries=0)
        try:
            with self.assertRaisesRegex(CrowkisError, "stream"):
                await client.execute_async("CROWKIS.STREAM", "q")
            with self.assertRaisesRegex(CrowkisError, "stream"):
                await client.pipeline_async(["SUBSCRIBE", "news"])
            with self.assertRaisesRegex(CrowkisError, "push"):
                await client.execute_async("UNKNOWNSTREAM", "q")
            self.assertEqual(await client.execute_async("CGET", "q2"), b"answer to q2")
        finally:
            await client.aclose()
            server.close()



class RefusingStoreClient:
    """No Voice add-on, and every tool-cache write fails."""

    def __init__(self, error="ERR ENTERPRISE Tool-call caching is an Enterprise feature."):
        self.error = error
        self.stores = 0

    def caudioget(self, *args, tenant=None):
        raise CrowkisError("ERR ENTERPRISE Voice is an add-on to Crowkis Enterprise.")

    def ctoolget(self, tool, args_str, *, tenant=None):
        return None

    def ctoolset(self, tool, args_str, result, *, ex=None, tenant=None):
        self.stores += 1
        raise CrowkisError(self.error)


class S14FailedAudioStore(unittest.TestCase):
    """A refused or failed audio store never ends the turn: the audio is returned, logged once."""

    def test_speak_returns_the_audio_when_the_store_is_refused_and_logs_once(self):
        from crowkis.agent import Agent

        client = RefusingStoreClient()
        agent = Agent("bot", client=client)
        with self.assertLogs("crowkis", "WARNING") as logs:
            self.assertEqual(agent.speak("We open at nine.", lambda t: b"audio-1", voice="aria"), b"audio-1")
            self.assertEqual(agent.speak("We close at five.", lambda t: b"audio-2", voice="aria"), b"audio-2")
        self.assertEqual(client.stores, 2)
        self.assertEqual(len([r for r in logs.records if "not cached" in r.getMessage()]), 1)

    def test_a_filler_turn_is_answered_when_the_store_fails(self):
        from crowkis.agent import Agent
        from crowkis.voice import VoiceSession

        agent = Agent("bot", client=RefusingStoreClient("ERR connection reset"))
        session = VoiceSession(agent, voice="v1", synthesise=lambda t: b"AUDIO:" + t.encode(), fillers={"hello": "Hi, how can I help?"})
        decision = session.decide("hello")
        self.assertEqual(decision.action, "filler")
        self.assertEqual(decision.audio, b"AUDIO:Hi, how can I help?")

    def test_a_working_store_still_caches_the_clip(self):
        from crowkis.agent import Agent

        class Working(RefusingStoreClient):
            def ctoolset(self, tool, args_str, result, *, ex=None, tenant=None):
                self.stores += 1

        client = Working()
        Agent("bot", client=client).speak("We open at nine.", lambda t: b"audio", voice="aria")
        self.assertEqual(client.stores, 1)

    def test_a_read_error_is_still_raised_without_fail_soft(self):
        from crowkis.agent import Agent

        class ReadFails(RefusingStoreClient):
            def ctoolget(self, tool, args_str, *, tenant=None):
                raise CrowkisError("ERR boom")

        with self.assertRaisesRegex(CrowkisError, "boom"):
            Agent("bot", client=ReadFails()).speak("We open at nine.", lambda t: b"audio", voice="aria")



NOT_KEPT = "a pinned answer already covers this question"


def answering_cset(cset_reply):
    def reply(args):
        if args[0] == "CSET":
            return cset_reply
        return b"_\r\n"

    return reply


class S16NotStoredIsNotSaved(unittest.TestCase):
    """+NOTSTORED <reason> is accepted but not kept: it must never read as saved."""

    def run_server(self, cset_reply):
        server = FakeServer(answering_cset(cset_reply))
        self.addCleanup(server.close)
        client = CrowkisClient(port=server.port, tenant="t1", max_retries=0)
        self.addCleanup(client.close)
        return client

    def test_cset_returns_the_reason_and_none_when_kept(self):
        self.assertEqual(self.run_server(b"+NOTSTORED " + NOT_KEPT.encode() + b"\r\n").cset("q", "a"), NOT_KEPT)
        self.assertIsNone(self.run_server(b"+OK\r\n").cset("q", "a"))

    def test_a_voice_answer_the_server_did_not_keep_is_not_saved(self):
        from crowkis.agent import Agent
        from crowkis.voice import VoiceSession

        for reply, stored in ((b"+NOTSTORED " + NOT_KEPT.encode() + b"\r\n", False), (b"+OK\r\n", True)):
            client = self.run_server(reply)
            session = VoiceSession(Agent("bot", client=client, tenant="t1"), voice="v1")
            decision = session.answer("What are your opening hours on weekdays?", lambda m: "We are open 9am to 5pm, Monday to Friday.")
            self.assertEqual(decision.stored, stored)
            if stored:
                self.assertEqual(session._last_stored, "What are your opening hours on weekdays?")
            else:
                self.assertIn(NOT_KEPT, decision.not_stored)
                self.assertIsNone(session._last_stored)

    def test_call_session_and_chat_report_it_as_refused_not_saved(self):
        from crowkis.chat import Chat
        from crowkis.session import CallSession
        from crowkis.turn import TurnFrame

        question = "How long does shipping take?"
        frame = {"kind": "general", "subject": "none", "confidence": 0.9, "question": question, "question_type": "policy"}

        class Understand:
            def understand(self, turn, state):
                return TurnFrame.from_dict(frame)

        class NotKept:
            def __init__(self, why):
                self.why = why

            def ask(self, key, **kw):
                return {"route": "expensive", "answer": None, "confidence": 0.0}

            def learn(self, key, answer, ttl=None, template=False, segment=None):
                return self.why

        session = CallSession(NotKept(NOT_KEPT), Understand())
        self.assertEqual(session.record_answer(session.handle(question), "Shipping takes 3 to 5 days."), "refused:not_stored")
        self.assertEqual(session.counts["saved"], 0)
        kept = CallSession(NotKept(None), Understand())
        self.assertEqual(kept.record_answer(kept.handle(question), "Shipping takes 3 to 5 days."), "saved")

        chat = Chat(NotKept(NOT_KEPT), Understand(), system="You are Acme's assistant.")
        reply = chat.turn("thread-1", [{"role": "user", "content": question}], answer=lambda m: "Shipping takes 3 to 5 days.")
        self.assertEqual(reply.outcome, "refused:not_stored")



class FakeGrpc:
    """Stands in for the grpcio package: records the channel target and each call's arguments."""

    def __init__(self):
        self.targets, self.calls = [], []

    def insecure_channel(self, target):
        self.targets.append(target)
        fake = self

        class Channel:
            def unary_unary(self, path, **_):
                return lambda request, **kw: fake.calls.append((path, kw))

            def unary_stream(self, path, **_):
                return lambda request, **kw: fake.calls.append((path, kw))

            def close(self):
                pass

        return Channel()


class S19ServerDefaults(unittest.TestCase):
    """The dashboard is the RESP port + 1 (6384) and gRPC is + 2 (6385), as the server starts them."""

    def test_admin_defaults_to_the_dashboard_port(self):
        from crowkis import CrowkisAdmin

        admin = CrowkisAdmin()
        self.assertEqual((admin.host, admin.port), ("127.0.0.1", 6384))
        self.assertEqual(CrowkisAdmin("http://10.0.0.5:9000").port, 9000)

    def test_grpc_stub_defaults_to_the_grpc_port_and_every_call_has_a_deadline(self):
        import sys

        from crowkis.grpc_stub import CrowkisGrpcStub

        fake = FakeGrpc()
        saved = sys.modules.get("grpc")
        sys.modules["grpc"] = fake
        try:
            stub = CrowkisGrpcStub(auth_token="tok")
            stub.get("q")
            stub.set("q", "a")
            stub.stats()
            stub.invalidate("t")
            CrowkisGrpcStub("10.0.0.5:7000", timeout=2.5).get("q")
        finally:
            if saved is None:
                sys.modules.pop("grpc", None)
            else:
                sys.modules["grpc"] = saved
        self.assertEqual(fake.targets, ["127.0.0.1:6385", "10.0.0.5:7000"])
        self.assertEqual([kw.get("timeout") for _, kw in fake.calls], [5.0, 5.0, 5.0, 5.0, 2.5])
        self.assertEqual(fake.calls[0][1]["metadata"], (("x-crowkis-auth-token", "tok"),))

    @unittest.skipUnless(IN_REPO, "needs the whole repository")
    def test_readmes_name_the_dashboard_port(self):
        import pathlib

        root = pathlib.Path(__file__).resolve().parents[2]
        for readme in (root / "python" / "README.md", root / "node" / "README.md"):
            text = readme.read_text()
            self.assertNotIn("127.0.0.1:6380", text, readme)
            self.assertNotIn("127.0.0.1:6381", text, readme)



class S20AdminHttps(unittest.TestCase):
    """An https:// base URL is spoken over TLS; the port defaults from the scheme."""

    def connections(self):
        from unittest import mock

        import crowkis.client as module

        made = []

        def fake(kind):
            class Conn:
                def __init__(self, host, port, timeout=None):
                    made.append((kind, host, port))

                def request(self, *a, **kw):
                    pass

                def getresponse(self):
                    class R:
                        status = 200

                        def read(self):
                            return b'{"status": "ok"}'

                        def getheader(self, name):
                            return "application/json"

                    return R()

                def close(self):
                    pass

            return Conn

        self.addCleanup(mock.patch.stopall)
        mock.patch.object(module, "HTTPConnection", fake("http")).start()
        mock.patch.object(module, "HTTPSConnection", fake("https"), create=True).start()
        return made

    def test_https_uses_tls_and_port_443(self):
        from crowkis import CrowkisAdmin

        made = self.connections()
        CrowkisAdmin("https://crowkis.internal", token="t").health()
        CrowkisAdmin("https://crowkis.internal:8443").health()
        self.assertEqual(made, [("https", "crowkis.internal", 443), ("https", "crowkis.internal", 8443)])

    def test_http_stays_plain(self):
        from crowkis import CrowkisAdmin

        made = self.connections()
        CrowkisAdmin().health()
        CrowkisAdmin("http://crowkis.internal").health()
        self.assertEqual(made, [("http", "127.0.0.1", 6384), ("http", "crowkis.internal", 80)])



class S21ToolStoreRefused(unittest.TestCase):
    """On Free, CTOOLSET answers ERR ENTERPRISE: the tool's result is still returned."""

    def test_the_tool_result_is_returned_and_the_refusal_logged_once(self):
        from crowkis.agent import Agent

        client = RefusingStoreClient()
        agent = Agent("bot", client=client)
        runs = []

        @agent.tool
        def weather(city):
            runs.append(city)
            return {"city": city, "t": 20}

        with self.assertLogs("crowkis", "WARNING") as logs:
            self.assertEqual(weather("Oslo"), {"city": "Oslo", "t": 20})
            self.assertEqual(weather("Pune"), {"city": "Pune", "t": 20})
        self.assertEqual(runs, ["Oslo", "Pune"])
        self.assertEqual(len([r for r in logs.records if "tool result was not cached" in r.getMessage()]), 1)

    def test_a_tool_error_is_still_the_callers_error(self):
        from crowkis.agent import Agent

        agent = Agent("bot", client=RefusingStoreClient())

        @agent.tool
        def broken():
            raise KeyError("no such city")

        with self.assertRaises(KeyError):
            broken()

    def test_on_free_a_refused_tool_cache_read_still_runs_the_tool(self):
        from crowkis.agent import Agent

        class Free(RefusingStoreClient):
            def ctoolget(self, tool, args_str, *, tenant=None):
                raise CrowkisError(self.error)

        client = Free()
        agent = Agent("bot", client=client)
        with self.assertLogs("crowkis", "WARNING"):
            self.assertEqual(agent.tool(lambda city: {"city": city}, name="weather")("Oslo"), {"city": "Oslo"})
        self.assertEqual(client.stores, 0, "a refused cache is not written to")

    def test_any_other_read_error_is_still_raised(self):
        from crowkis.agent import Agent

        class Down(RefusingStoreClient):
            def ctoolget(self, tool, args_str, *, tenant=None):
                raise CrowkisError("connection to 127.0.0.1:6383 failed after 3 attempt(s)")

        with self.assertRaisesRegex(CrowkisError, "failed after"):
            Agent("bot", client=Down()).tool(lambda city: city, name="weather")("Oslo")

    def test_a_cached_tool_result_is_still_served(self):
        from crowkis.agent import Agent

        class Cached(RefusingStoreClient):
            def ctoolget(self, tool, args_str, *, tenant=None):
                return b'{"city": "Oslo", "t": 5}'

        agent = Agent("bot", client=Cached())
        self.assertEqual(agent.tool(lambda city: {"t": 99}, name="weather")("Oslo"), {"city": "Oslo", "t": 5})



class S22AsyncClientAcrossEventLoops(unittest.TestCase):
    """One AsyncCrowkis used from a second event loop (asyncio.run twice) still works."""

    def test_a_second_event_loop_gets_its_own_connections(self):
        import asyncio

        from crowkis import AsyncCrowkisClient

        server = FakeServer(lambda args: bulk("answer to " + args[1]))
        self.addCleanup(server.close)
        client = AsyncCrowkisClient(port=server.port, max_retries=0)

        async def one(q):
            return await client.execute_async("CGET", q)

        self.assertEqual(asyncio.run(one("a")), b"answer to a")
        self.assertEqual(asyncio.run(one("b")), b"answer to b")
        self.assertEqual(asyncio.run(one("c")), b"answer to c")

    def test_one_loop_still_reuses_its_connection(self):
        import asyncio

        from crowkis import AsyncCrowkisClient

        server = FakeServer(lambda args: bulk("answer to " + args[1]))
        self.addCleanup(server.close)
        client = AsyncCrowkisClient(port=server.port, max_retries=0)

        async def many():
            replies = [await client.execute_async("CGET", q) for q in ("a", "b", "c")]
            await client.aclose()
            return replies

        self.assertEqual(asyncio.run(many()), [b"answer to a", b"answer to b", b"answer to c"])
        self.assertEqual(sum(1 for c in server.commands if c[0] == "HELLO"), 1)



class S23SmallFixes(unittest.TestCase):
    def test_flush_tenant_encodes_the_tenant_id(self):
        from unittest import mock

        import crowkis.client as module
        from crowkis import CrowkisAdmin

        paths = []

        class Conn:
            def __init__(self, *a, **kw):
                pass

            def request(self, method, path, **kw):
                paths.append(path)

            def getresponse(self):
                class R:
                    status = 200

                    def read(self):
                        return b"{}"

                    def getheader(self, name):
                        return "application/json"

                return R()

            def close(self):
                pass

        with mock.patch.object(module, "HTTPConnection", Conn):
            CrowkisAdmin(token="t").flush_tenant("acme/../other tenant?x=1")
            CrowkisAdmin(token="t").flush_tenant("acme")
        self.assertEqual(paths, ["/api/v1/tenants/acme%2F..%2Fother%20tenant%3Fx%3D1/flush", "/api/v1/tenants/acme/flush"])

    def test_async_cget_and_cset_send_template_like_the_sync_ones(self):
        import asyncio

        from crowkis import AsyncCrowkisClient

        client = AsyncCrowkisClient(tenant="t1")
        sent = []

        async def execute_async(*args):
            sent.append(list(args))
            return None

        client.execute_async = execute_async
        asyncio.run(client.cget_async("q", template=True, segment="en"))
        asyncio.run(client.cset_async("q", "a", template=True))
        asyncio.run(client.cget_async("q"))
        self.assertEqual(sent, [
            ["CGET", "q", "TENANT", "t1", "TEMPLATE", "SEGMENT", "en"],
            ["CSET", "q", "a", "TENANT", "t1", "TEMPLATE"],
            ["CGET", "q", "TENANT", "t1"],
        ])



class S24TimedOutCommandsAreNotSentTwice(unittest.TestCase):
    """A read timeout after the command reached the server is not retried: it may have run."""

    def slow_server(self, delay):
        import time as _time

        def reply(args):
            if args[1] == "slow":
                _time.sleep(delay)
            return b"+OK\r\n"

        server = FakeServer(reply)
        self.addCleanup(server.close)
        return server

    def test_sync_write_is_sent_once(self):
        server = self.slow_server(0.4)
        client = CrowkisClient(port=server.port, timeout=0.15, max_retries=2, backoff_base=0)
        self.addCleanup(client.close)
        with self.assertRaises(CrowkisError):
            client.execute("CVOICESTAT", "slow")
        self.assertEqual(sum(1 for c in server.commands if c[0] == "CVOICESTAT"), 1)
        self.assertEqual(client.execute("CVOICESTAT", "fast"), "OK")

    def test_async_write_is_sent_once(self):
        import asyncio

        from crowkis import AsyncCrowkisClient

        server = self.slow_server(0.4)
        client = AsyncCrowkisClient(port=server.port, timeout=0.15, max_retries=2, backoff_base=0)

        async def run():
            with self.assertRaises(CrowkisError):
                await client.execute_async("CVOICESTAT", "slow")
            reply = await client.execute_async("CVOICESTAT", "fast")
            await client.aclose()
            return reply

        self.assertEqual(asyncio.run(run()), "OK")
        self.assertEqual(sum(1 for c in server.commands if c[0] == "CVOICESTAT" and c[1] == "slow"), 1)

    def test_a_connection_the_server_closed_is_still_retried(self):
        closes = []

        def reply(args):
            if not closes:
                closes.append(1)
                return b""
            return b"+PONG\r\n"

        server = FakeServer(reply)
        self.addCleanup(server.close)
        client = CrowkisClient(port=server.port, max_retries=2, backoff_base=0)
        self.addCleanup(client.close)
        client.connect()
        conn = client._pool[0]
        conn.sock.shutdown(socket.SHUT_RD)
        self.assertTrue(client.ping())



class S26BoundedLookupPools(unittest.TestCase):
    """A hung cache or model must not grow the process-wide lookup queues without bound."""

    def test_a_hung_cache_leaves_a_bounded_queue(self):
        from crowkis import voice
        from crowkis.agent import Agent
        from crowkis.voice import VoiceSession

        gate = threading.Event()
        self.addCleanup(gate.set)

        class Hung:
            def cget_hit(self, query, **kwargs):
                gate.wait(30)
                return None

            def __getattr__(self, name):
                return lambda *a, **kw: None

        session = VoiceSession(Agent("bot", client=Hung()), voice="v1", latency_budget_ms=1)
        pool = getattr(voice._LOOKUPS, "_pool", voice._LOOKUPS)
        for _ in range(1500):
            self.assertEqual(session.decide("What are your opening hours on weekdays?").action, "infer")
        waiting = pool._work_queue.qsize()
        gate.set()
        pool.submit(lambda: None).result(timeout=30)  # the queue drains before the next test
        self.assertLessEqual(waiting, 1024, f"{waiting} lookups queued behind a hung cache")

    def test_lookups_still_run_and_answer_within_the_budget(self):
        from crowkis import voice

        self.assertEqual(voice._LOOKUPS.submit(lambda: 42).result(timeout=5), 42)
        from crowkis import session

        self.assertEqual(session._UNDERSTAND.submit(lambda a, b: a + b, 1, 2).result(timeout=5), 3)



class ReleaseHelpMarksEnterprise(unittest.TestCase):
    """help() says which commands a Free server refuses with ERR ENTERPRISE (checked on a 0.5.2 Free build)."""

    def test_enterprise_only_lines_are_marked_and_free_ones_are_not(self):
        from crowkis import _help

        lines = {call: desc for _, items in _help._GROUPS for call, desc in items}
        for call in lines:
            enterprise = any(name in call for name in ("cpin", "cguard", "cbudget_", "ckeylimit_"))
            self.assertEqual("(Enterprise)" in lines[call], enterprise, call)
        self.assertIn("Enterprise", _help.render())



@unittest.skipUnless(IN_REPO, "needs the whole repository")
class ReleasePackaging(unittest.TestCase):
    def test_version_is_exposed_and_matches_the_node_package(self):
        import json
        import pathlib

        import crowkis

        root = pathlib.Path(__file__).resolve().parents[2]
        self.assertEqual(crowkis.__version__, json.loads((root / "node" / "package.json").read_text())["version"])

    def test_both_packages_ship_the_licence(self):
        import json
        import pathlib

        root = pathlib.Path(__file__).resolve().parents[2]
        licence = (root / "LICENSE").read_text()
        self.assertEqual((root / "python" / "LICENSE").read_text(), licence)
        self.assertEqual((root / "node" / "LICENSE").read_text(), licence)
        self.assertIn("LICENSE", json.loads((root / "node" / "package.json").read_text())["files"])


if __name__ == "__main__":
    unittest.main()
