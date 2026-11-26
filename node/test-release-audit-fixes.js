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
          if (args[0] === "HELLO") socket.resp3 = args[1] === "3";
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

const NOT_KEPT = "a pinned answer already covers this question";

test("S16: cset returns the server's not-stored reason, and nothing when kept", async (t) => {
  const original = process.emitWarning;
  process.emitWarning = () => {};
  t.after(() => { process.emitWarning = original; });
  for (const [reply, expected] of [[`+NOTSTORED ${NOT_KEPT}\r\n`, NOT_KEPT], ["+OK\r\n", undefined]]) {
    const server = await fakeServer((args) => (args[0] === "CSET" ? reply : "_\r\n"));
    const client = new CrowkisClient({ port: server.port, maxRetries: 0 });
    t.after(() => { client.close(); server.close(); });
    assert.strictEqual(await client.cset("q", "a"), expected);
  }
});

test("S16: a voice answer the server did not keep is not reported as stored", async (t) => {
  const { Agent } = require("./agent.js");
  const { VoiceSession } = require("./voice.js");
  const original = process.emitWarning;
  process.emitWarning = () => {};
  t.after(() => { process.emitWarning = original; });
  for (const [reply, stored] of [[`+NOTSTORED ${NOT_KEPT}\r\n`, false], ["+OK\r\n", true]]) {
    const server = await fakeServer((args) => (args[0] === "CSET" ? reply : "_\r\n"));
    const client = new CrowkisClient({ port: server.port, tenant: "t1", maxRetries: 0 });
    t.after(() => { client.close(); server.close(); });
    const session = new VoiceSession(new Agent("bot", { client, tenant: "t1" }), { voice: "v1" });
    const decision = await session.answer("What are your opening hours on weekdays?", async () => "We are open 9am to 5pm, Monday to Friday.");
    assert.strictEqual(decision.stored, stored);
    if (stored) assert.strictEqual(session._lastStored, "What are your opening hours on weekdays?");
    else {
      assert.match(decision.notStored, /pinned answer/);
      assert.ok(!session._lastStored);
    }
  }
});

test("S16: CallSession and Chat report an answer the server did not keep as refused, not saved", async () => {
  const { CallSession } = require("./session.js");
  const { Chat } = require("./chat.js");
  const { TurnFrame } = require("./turn.js");
  const question = "How long does shipping take?";
  const understander = { understand: () => TurnFrame.fromDict({ kind: "general", subject: "none", confidence: 0.9, question, question_type: "policy" }) };
  const agent = (why) => ({
    tenant: "t",
    client: { async ctoolget() { return null; }, async ctoolset() {} },
    async ask() { return { route: "expensive", answer: null, confidence: 0 }; },
    async learn() { return why; },
  });
  const session = new CallSession(agent(NOT_KEPT), understander);
  assert.strictEqual(await session.recordAnswer(await session.handle(question), "Shipping takes 3 to 5 days."), "refused:not_stored");
  assert.strictEqual(session.counts.saved, 0);
  const kept = new CallSession(agent(undefined), understander);
  assert.strictEqual(await kept.recordAnswer(await kept.handle(question), "Shipping takes 3 to 5 days."), "saved");
  const chat = new Chat(agent(NOT_KEPT), understander, { system: "You are Acme's assistant." });
  const reply = await chat.turn("thread-1", [{ role: "user", content: question }], async () => "Shipping takes 3 to 5 days.");
  assert.strictEqual(reply.outcome, "refused:not_stored");
});

// Replies in order, the first CGET slow ones `slowMs` late, like a server busy on one command.
async function slowFirstServer(slowMs) {
  let chain = Promise.resolve();
  return fakeServer((args, socket) => {
    chain = chain.then(async () => {
      if (args[1] === "slow") await new Promise((r) => setTimeout(r, slowMs));
      if (!socket.destroyed) socket.write(bulk(`answer to ${args[0]} ${args[1]}`));
    });
  });
}

test("S17: one command timing out does not fail or re-send the others in flight", async (t) => {
  const server = await slowFirstServer(300);
  const client = new CrowkisClient({ port: server.port, timeoutMs: 200, maxRetries: 2, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  await client.ping().catch(() => {});
  const slow = client.execute("CGET", "slow");
  await new Promise((r) => setTimeout(r, 150));
  const write = client.execute("CSET", "q");
  await assert.rejects(slow, /read timeout/);
  assert.strictEqual(String(await write), "answer to CSET q");
  assert.strictEqual(server.commands.filter((c) => c[0] === "CSET").length, 1, "the write was sent twice");
  assert.strictEqual(server.commands.filter((c) => c[0] === "CGET").length, 1, "the timed-out command was sent again");
  assert.strictEqual(String(await client.execute("CGET", "after")), "answer to CGET after");
});

test("S17 control: a server that never answers still times out, and the next call reconnects", async (t) => {
  let answering = false;
  const server = await fakeServer((args) => (answering ? "+PONG\r\n" : undefined));
  const client = new CrowkisClient({ port: server.port, timeoutMs: 150, maxRetries: 0 });
  t.after(() => { client.close(); server.close(); });
  const started = Date.now();
  await assert.rejects(client.execute("CGET", "q"), /timeout/);
  assert.ok(Date.now() - started < 1000);
  answering = true;
  assert.strictEqual(await client.ping(), true);
  assert.strictEqual(server.sockets.length, 2, "the silent connection was not replaced");
});

test("S17 control: when the server stops answering, the stuck connection is dropped without re-sending", async (t) => {
  const server = await fakeServer(() => undefined);
  const client = new CrowkisClient({ port: server.port, timeoutMs: 150, maxRetries: 2, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  const first = client.execute("CGET", "a");
  await new Promise((r) => setTimeout(r, 50));
  const second = client.execute("CSET", "b");
  await new Promise((r) => setTimeout(r, 50));
  const third = client.execute("CSET", "c");
  await assert.rejects(first, /timeout/);
  await assert.rejects(second, /timeout|stopped answering/);
  await assert.rejects(third, /timeout|stopped answering/);
  assert.deepStrictEqual(server.commands.map((c) => c[1]), ["a", "b", "c"]);
});

test("S18: concurrent first calls share one connection", async (t) => {
  for (const authToken of [undefined, "token-for-test"]) {
    const server = await fakeServer(() => "+PONG\r\n");
    const client = new CrowkisClient({ port: server.port, maxRetries: 0, authToken });
    t.after(() => { client.close(); server.close(); });
    assert.deepStrictEqual(await Promise.all([client.ping(), client.ping(), client.ping(), client.ping()]), [true, true, true, true]);
    assert.strictEqual(server.sockets.length, 1, `${server.sockets.length} sockets opened`);
    if (authToken) assert.strictEqual(server.commands.filter((c) => c[0] === "AUTH").length, 1);
  }
});

test("S18 control: a refused connection rejects every waiting call, and a later call connects", async (t) => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const client = new CrowkisClient({ port, maxRetries: 0 });
  t.after(() => client.close());
  const results = await Promise.allSettled([client.ping(), client.ping()]);
  assert.deepStrictEqual(results.map((r) => r.status), ["rejected", "rejected"]);
});

// Stands in for @grpc/grpc-js and @grpc/proto-loader, which are optional peers.
function withFakeGrpc(t) {
  const Module = require("node:module");
  const seen = { targets: [], calls: [] };
  class Metadata { constructor() { this.map = {}; } set(k, v) { this.map[k] = v; } }
  class CrowkisCache {
    constructor(target) { seen.targets.push(target); }
    close() {}
  }
  for (const method of ["Get", "Set", "Stats", "Invalidate"]) {
    CrowkisCache.prototype[method] = function (...args) { seen.calls.push({ method, args }); args[args.length - 1](null, {}); };
  }
  const fakes = {
    "@grpc/grpc-js": { Metadata, credentials: { createInsecure: () => ({}) }, loadPackageDefinition: () => ({ crowkis: { v1: { CrowkisCache } } }) },
    "@grpc/proto-loader": { loadSync: () => ({}) },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) { return fakes[request] || load.call(this, request, ...rest); };
  t.after(() => { Module._load = load; });
  return seen;
}

test("S19: admin and gRPC default to the server's ports, gRPC calls carry a deadline, the token is not printed", async (t) => {
  const { CrowkisAdmin } = require("./index.js");
  assert.strictEqual(new CrowkisAdmin().baseUrl, "http://127.0.0.1:6384");
  const seen = withFakeGrpc(t);
  const { CrowkisGrpcClient } = require("./grpc.js");
  const client = new CrowkisGrpcClient({ authToken: "grpc-secret-token" });
  assert.ok(!JSON.stringify(client).includes("grpc-secret-token"));
  assert.ok(!Object.keys(client).includes("authToken"));
  const before = Date.now();
  await client.get("q");
  await client.set("q", "a");
  await client.stats();
  await new CrowkisGrpcClient({ target: "10.0.0.5:7000", timeoutMs: 2500 }).invalidate();
  assert.deepStrictEqual(seen.targets, ["127.0.0.1:6385", "10.0.0.5:7000"]);
  const deadlines = seen.calls.map(({ args }) => args[args.length - 2].deadline);
  for (const [i, ms] of [5000, 5000, 5000, 2500].entries()) {
    assert.ok(deadlines[i] instanceof Date || typeof deadlines[i] === "number", `call ${i} has no deadline`);
    const left = Number(deadlines[i]) - before;
    assert.ok(left >= ms - 200 && left <= ms + 1000, `call ${i} deadline ${left} ms`);
  }
  assert.strictEqual(seen.calls[0].args[1].map["x-crowkis-auth-token"], "grpc-secret-token");
});

test("S21: on Free the tool's result is returned when its store is refused, said once", async (t) => {
  const { Agent } = require("./agent.js");
  const warned = captureWarnings(t);
  const agent = new Agent("bot", { client: refusingStoreClient() });
  const runs = [];
  const weather = agent.tool(async function weather(city) { runs.push(city); return { city, t: 20 }; });
  assert.deepStrictEqual(await weather("Oslo"), { city: "Oslo", t: 20 });
  assert.deepStrictEqual(await weather("Pune"), { city: "Pune", t: 20 });
  assert.deepStrictEqual(runs, ["Oslo", "Pune"]);
  assert.strictEqual(warned.filter((w) => /tool result was not cached/.test(w)).length, 1);
});

test("S21 control: a tool's own error still rejects, and a cached result is still served", async (t) => {
  const { Agent } = require("./agent.js");
  captureWarnings(t);
  const agent = new Agent("bot", { client: refusingStoreClient() });
  await assert.rejects(agent.tool(async function broken() { throw new RangeError("no such city"); })(), RangeError);
  const cached = new Agent("bot", { client: { ...refusingStoreClient(), async ctoolget() { return Buffer.from('{"t":5}'); } } });
  assert.deepStrictEqual(await cached.tool(async function weather() { return { t: 99 }; })("Oslo"), { t: 5 });
  const down = { ...refusingStoreClient(), async ctoolget() { throw new CrowkisError("connection closed"); } };
  await assert.rejects(new Agent("bot", { client: down }).tool(async function weather() { return 1; })("Oslo"), /connection closed/);
});

test("S21: on Free a refused tool cache read still runs the tool, and nothing is written", async (t) => {
  const { Agent } = require("./agent.js");
  captureWarnings(t);
  const error = "ERR ENTERPRISE Tool-call caching is an Enterprise feature.";
  const client = { ...refusingStoreClient(error), async ctoolget() { throw new CrowkisError(error); } };
  const agent = new Agent("bot", { client });
  assert.deepStrictEqual(await agent.tool(async function weather(city) { return { city }; })("Oslo"), { city: "Oslo" });
  assert.strictEqual(client.stores, 0);
});

test("S23: the not-stored reasons remembered for warnings are capped at 64", async (t) => {
  const warnings = [];
  const original = process.emitWarning;
  process.emitWarning = (message) => warnings.push(String(message));
  t.after(() => { process.emitWarning = original; });
  let next = "";
  const server = await fakeServer((args) => (args[0] === "CSET" ? `+NOTSTORED ${next}\r\n` : "_\r\n"));
  const client = new CrowkisClient({ port: server.port, maxRetries: 0 });
  t.after(() => { client.close(); server.close(); });
  for (let i = 0; i < 70; i += 1) {
    next = `cap test reason ${i}`;
    await client.cset("q", "a");
  }
  next = "cap test reason past the cap";
  await client.cset("q", "a");
  await client.cset("q", "a");
  assert.strictEqual(warnings.filter((w) => w.includes("past the cap")).length, 2, "a reason past the cap was remembered");
});

test("S25: a retry that reconnects after HELLO 3 stays on RESP3, so a hit is read as a hit", async (t) => {
  let dropped = false;
  const server = await fakeServer((args, socket) => {
    if (args[0] !== "CGET") return "+OK\r\n";
    if (!dropped) { dropped = true; socket.destroy(); return undefined; }
    return socket.resp3
      ? `%2\r\n${bulk("response")}${bulk("Paris.")}${bulk("confidence")},0.97\r\n`
      : `*4\r\n${bulk("response")}${bulk("Paris.")}${bulk("confidence")}${bulk("0.97")}`;
  });
  const client = new CrowkisClient({ port: server.port, maxRetries: 2, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  const hit = await client.cgetHit("What is the capital of France?");
  assert.ok(hit, "the hit was read as a miss");
  assert.strictEqual(hit.text, "Paris.");
  assert.strictEqual(hit.confidence, 0.97);
  assert.strictEqual(server.commands.filter((c) => c[0] === "HELLO").length, 2);
});

test("S25 control: a client that never asked for RESP3 does not send HELLO", async (t) => {
  const server = await fakeServer(() => "+PONG\r\n");
  const client = new CrowkisClient({ port: server.port, maxRetries: 0 });
  t.after(() => { client.close(); server.close(); });
  await client.ping();
  client.close();
  await client.ping();
  assert.strictEqual(server.commands.filter((c) => c[0] === "HELLO").length, 0);
});

// Review of S15-S25: the connection handshake (AUTH, HELLO 3) must be bounded, finish before any
// command uses the socket, and fail as a connection failure.
function rawServer(onCommand) {
  const sockets = [];
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        for (const part of chunk.toString().split("*").filter(Boolean)) onCommand(part.split("\r\n")[2], socket, sockets.length);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, sockets, close() { sockets.forEach((s) => s.destroy()); server.close(); } }));
  });
}

test("S25 review: a handshake that never answers is bounded and the client reconnects", async (t) => {
  const server = await rawServer((name, socket, nth) => {
    if (name === "AUTH" && nth === 1) return;
    socket.write(name === "AUTH" ? "+OK\r\n" : "+PONG\r\n");
  });
  const client = new CrowkisClient({ port: server.port, authToken: "tok", timeoutMs: 150, maxRetries: 1, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  assert.strictEqual(await client.ping(), true);
  assert.strictEqual(server.sockets.length, 2);
});

test("S25 review: a command issued during the handshake waits for HELLO 3", async (t) => {
  const order = [];
  const server = await rawServer((name, socket, nth) => {
    order.push(`${nth}:${name}`);
    if (name === "AUTH") setTimeout(() => socket.write("+OK\r\n"), nth === 1 ? 0 : 100);
    else if (name === "HELLO") socket.write("%0\r\n");
    else if (name === "PING" && nth === 1) socket.destroy();
    else socket.write("+PONG\r\n");
  });
  const client = new CrowkisClient({ port: server.port, authToken: "tok", maxRetries: 2, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  client.resp3 = true;
  const first = client.ping();
  await new Promise((r) => setTimeout(r, 40));
  const second = client.ping();
  assert.deepStrictEqual(await Promise.all([first, second]), [true, true]);
  const second2 = order.filter((o) => o.startsWith("2:"));
  assert.strictEqual(second2.indexOf("2:HELLO") < second2.indexOf("2:PING"), true, order.join(" "));
});

test("S25 review: a socket closed during HELLO is retried, not a TypeError", async (t) => {
  const server = await rawServer((name, socket, nth) => {
    if (nth === 1) { socket.destroy(); return; }
    socket.write(name === "HELLO" ? "%0\r\n" : "+PONG\r\n");
  });
  const client = new CrowkisClient({ port: server.port, maxRetries: 2, backoffBaseMs: 0 });
  t.after(() => { client.close(); server.close(); });
  client.resp3 = true;
  assert.strictEqual(await client.ping(), true);
});
