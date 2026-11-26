"""Release audit of 26 Nov 2026 (S13 onward): each finding fails before its fix."""

import socket
import threading
import unittest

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


if __name__ == "__main__":
    unittest.main()
