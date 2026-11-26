"use strict";
// Release audit of 26 Nov 2026 (S13 onward): each finding fails before its fix.
const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const { CrowkisClient, CrowkisError } = require("./index.js");

function bulk(text) {
  return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
}

function push(...items) {
  return `>${items.length}\r\n${items.map(bulk).join("")}`;
}

// Parses each RESP command, records it, and writes `reply(args, socket)` when it is a string.
function fakeServer(reply) {
  const commands = [];
  const sockets = [];
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sockets.push(socket);
      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        for (;;) {
          const lines = buffer.split("\r\n");
          const count = Number(lines[0].slice(1));
          if (!Number.isFinite(count) || lines.length < 1 + count * 2 + 1) return;
          const args = [];
          for (let i = 0; i < count; i += 1) args.push(lines[2 + i * 2]);
          buffer = lines.slice(1 + count * 2).join("\r\n");
          commands.push(args);
          const out = args[0] === "HELLO" ? "%0\r\n" : args[0] === "AUTH" ? "+OK\r\n" : reply(args, socket);
          if (typeof out === "string") socket.write(out);
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({
      port: server.address().port,
      commands,
      sockets,
      close() {
        for (const socket of sockets) socket.destroy();
        server.close();
      },
    }));
  });
}

test("S13: multi-reply commands are refused before anything is sent", async (t) => {
  const server = await fakeServer((args) => bulk(`answer to ${args[1]}`));
  const client = new CrowkisClient({ port: server.port, maxRetries: 0 });
  t.after(() => { client.close(); server.close(); });
  for (const name of ["CROWKIS.STREAM", "subscribe", "PSubscribe", "SSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE"]) {
    await assert.rejects(client.execute(name, "q"), (error) => error instanceof CrowkisError && /stream\(\)/.test(error.message));
  }
  assert.deepStrictEqual(server.commands, []);
});

test("S13: a push reply drops the connection, so the next call reads its own answer", async (t) => {
  const server = await fakeServer((args) => (args[0] === "UNKNOWNSTREAM"
    ? push("chunk", "secret of tenant one") + push("done", "")
    : bulk(`answer to ${args[1]}`)));
  const client = new CrowkisClient({ port: server.port, maxRetries: 3, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  await assert.rejects(client.execute("UNKNOWNSTREAM", "q"), /push/);
  assert.strictEqual(String(await client.execute("CGET", "q2")), "answer to q2");
  assert.strictEqual(String(await client.execute("CGET", "q3")), "answer to q3");
  assert.strictEqual(server.commands.filter((c) => c[0] === "UNKNOWNSTREAM").length, 1, "a push reply was retried");
});

test("S13 control: ordinary commands share one connection", async (t) => {
  const server = await fakeServer((args) => bulk(`answer to ${args[1]}`));
  const client = new CrowkisClient({ port: server.port, maxRetries: 0 });
  t.after(() => { client.close(); server.close(); });
  const replies = [];
  for (const q of ["a", "b", "c"]) replies.push(String(await client.execute("CGET", q)));
  assert.deepStrictEqual(replies, ["answer to a", "answer to b", "answer to c"]);
  assert.strictEqual(server.sockets.length, 1);
});

function refusingStoreClient(error = "ERR ENTERPRISE Tool-call caching is an Enterprise feature.") {
  return {
    stores: 0,
    async caudioget() { throw new CrowkisError("ERR ENTERPRISE Voice is an add-on to Crowkis Enterprise."); },
    async ctoolget() { return null; },
    async ctoolset() { this.stores += 1; throw new CrowkisError(error); },
  };
}

function captureWarnings(t) {
  const warned = [];
  const original = console.warn;
  console.warn = (...args) => warned.push(args.join(" "));
  t.after(() => { console.warn = original; });
  return warned;
}

test("S14: speak returns the audio when the store is refused, and says so once", async (t) => {
  const { Agent } = require("./agent.js");
  const warned = captureWarnings(t);
  const client = refusingStoreClient();
  const agent = new Agent("bot", { client });
  assert.strictEqual(String(await agent.speak("We open at nine.", async () => Buffer.from("audio-1"), { voice: "aria" })), "audio-1");
  assert.strictEqual(String(await agent.speak("We close at five.", async () => Buffer.from("audio-2"), { voice: "aria" })), "audio-2");
  assert.strictEqual(client.stores, 2);
  assert.strictEqual(warned.filter((w) => /not cached/.test(w)).length, 1);
});

test("S14: a filler turn is answered when the store fails", async (t) => {
  const { Agent } = require("./agent.js");
  const { VoiceSession } = require("./voice.js");
  captureWarnings(t);
  const agent = new Agent("bot", { client: refusingStoreClient("ERR connection reset") });
  const session = new VoiceSession(agent, { voice: "v1", synthesise: async (text) => Buffer.from(`AUDIO:${text}`), fillers: { hello: "Hi, how can I help?" } });
  const decision = await session.decide("hello");
  assert.strictEqual(decision.action, "filler");
  assert.strictEqual(String(decision.audio), "AUDIO:Hi, how can I help?");
});

test("S14 control: a working store still caches the clip, and a read error still rejects", async () => {
  const { Agent } = require("./agent.js");
  const working = { ...refusingStoreClient(), async ctoolset() { this.stores += 1; } };
  await new Agent("bot", { client: working }).speak("We open at nine.", async () => Buffer.from("audio"), { voice: "aria" });
  assert.strictEqual(working.stores, 1);
  const readFails = { ...refusingStoreClient(), async ctoolget() { throw new CrowkisError("ERR boom"); } };
  await assert.rejects(new Agent("bot", { client: readFails }).speak("We open.", async () => Buffer.from("a"), { voice: "aria" }), /boom/);
});

test("S15: after the server closes an idle connection, the next call reconnects at once", async (t) => {
  const server = await fakeServer((args, socket) => { socket.end("+PONG\r\n"); });
  const client = new CrowkisClient({ port: server.port, maxRetries: 2, timeoutMs: 5000 });
  t.after(() => { client.close(); server.close(); });
  assert.strictEqual(await client.ping(), true);
  await new Promise((r) => setTimeout(r, 100));
  const started = Date.now();
  assert.strictEqual(await client.ping(), true);
  assert.ok(Date.now() - started < 1000, `the second call took ${Date.now() - started} ms`);
  assert.strictEqual(server.commands.filter((c) => c[0] === "PING").length, 2, "the second PING went to a closed socket");
});

test("S15 control: an open connection is reused", async (t) => {
  const server = await fakeServer(() => "+PONG\r\n");
  const client = new CrowkisClient({ port: server.port, maxRetries: 0 });
  t.after(() => { client.close(); server.close(); });
  await client.ping();
  await new Promise((r) => setTimeout(r, 50));
  await client.ping();
  assert.strictEqual(server.sockets.length, 1);
});
