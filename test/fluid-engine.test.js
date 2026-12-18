const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { FluidEngine } = require("../app/fluid-engine");
const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture(opts = {}) {
  const workers = [];
  const engine = new FluidEngine("fixture", {
    ...opts,
    open: async () => {
      const child = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdout = new EventEmitter();
      child.packets = [];
      child.stdin.write = (packet) => child.packets.push(packet);
      child.say = (s) => child.stdout.emit("data", Buffer.from(s));
      child.send = (data) => child.say(JSON.stringify(data) + "\n");
      child.kill = () => {
        child.killed = true;
      };
      workers.push(child);
      return child;
    },
  });
  return { workers, engine };
}
test("a stale preview cannot displace the final result or a later session", async () => {
  const { engine, workers } = fixture();
  const controller = new AbortController();
  const p = engine.decode(Buffer.alloc(640), controller.signal);
  await tick();
  const [child] = workers;
  child.send({ ready: true });
  assert.equal(child.packets.length, 1);
  assert.equal(child.packets[0].readUInt32LE(4), 640);
  controller.abort();
  await assert.rejects(p, { name: "AbortError" });
  assert.equal(child.packets.length, 2);
  assert.equal(child.packets[1].length, 8);
  assert.equal(child.packets[1].readUInt32LE(0), 1);
  assert.equal(child.packets[1].readUInt32LE(4), 0);
  const final = engine.decode(Buffer.alloc(800), new AbortController().signal);
  await assert.rejects(
    engine.decode(Buffer.alloc(2), new AbortController().signal),
  );
  child.send({ id: 1, text: "Never show" });
  assert.equal(child.packets.length, 3);
  assert.equal(child.packets[2].readUInt32LE(0), 2);
  assert.equal(child.packets[2].readUInt32LE(4), 800);
  child.say('{"id":2,"text":"Žádné');
  child.say('   změny"}\n');
  assert.equal(await final, "Žádné změny");
  engine.close();
  assert.ok(child.killed);
  const next = engine.start();
  await tick();
  child.emit("exit", 0);
  workers[1].send({ ready: true });
  await next;
  engine.close();
});
test("cancelling a waiting job cannot interrupt its active predecessor", async () => {
  const { engine, workers } = fixture();
  const running = engine.decode(
    Buffer.alloc(640),
    new AbortController().signal,
  );
  await tick();
  const [child] = workers;
  child.send({ ready: true });
  const controller = new AbortController();
  const pending = engine.decode(Buffer.alloc(640), controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(child.packets.length, 1);
  child.send({ id: 1, text: "One" });
  assert.equal(await running, "One");
  engine.close();
});
test("a broken stop pipe retires the worker and rejects the queued recording", async () => {
  const { engine, workers } = fixture();
  const c = new AbortController();
  const running = engine.decode(Buffer.alloc(640), c.signal);
  await tick();
  const [child] = workers;
  child.send({ ready: true });
  const next = engine.decode(Buffer.alloc(800), new AbortController().signal);
  child.stdin.write = () => {
    throw Error("broken pipe");
  };
  c.abort();
  await assert.rejects(running);
  await assert.rejects(next);
  assert.ok(child.killed);
  assert.equal(engine.session, null);
});
test("cancellation during verified model loading drops the queued clip", async () => {
  const { engine, workers } = fixture();
  const a = new AbortController();
  const p = engine.decode(Buffer.alloc(10), a.signal);
  a.abort();
  await assert.rejects(p, { name: "AbortError" });
  const replacement = engine.decode(
    Buffer.alloc(14),
    new AbortController().signal,
  );
  await tick();
  const [child] = workers;
  child.send({ ready: true });
  assert.equal(child.packets.length, 1);
  assert.equal(child.packets[0].readUInt32LE(4), 14);
  child.send({ id: 2, text: "" });
  assert.equal(await replacement, "");
  engine.close();
});
test("invalid inputs do not start a worker", async () => {
  const { engine, workers } = fixture();
  for (const pcm of [
    null,
    {},
    Buffer.alloc(0),
    Buffer.alloc(9),
    Buffer.alloc(960002),
  ])
    await assert.rejects(engine.decode(pcm, new AbortController().signal));
  assert.equal(workers.length, 0);
});
test("unexpected data, a bad id or an incomplete process must not supply a transcript", async () => {
  for (const bad of [
    (child) => child.say("no\n"),
    (child) => child.send({ id: 5, text: "test" }),
    (child) => child.send({ id: 1, text: "a\u202eb" }),
    (child) => child.send({ id: 1, text: "a".repeat(4097) }),
    (child) => child.say("a".repeat(32769)),
    (child) => child.send({ id: 1, text: true }),
    (child) => child.say('{"id":1,"text":"OK"}\n{}\n'),
    (child) => child.emit("exit", 1),
    (child) => child.stdin.emit("error", Error("private")),
    (child) => child.emit("error", Error("private")),
  ]) {
    const { engine, workers } = fixture();
    const pending = engine.decode(
      Buffer.alloc(640),
      new AbortController().signal,
    );
    await tick();
    const [child] = workers;
    child.send({ ready: true });
    bad(child);
    await assert.rejects(pending, /Fluid Speech Pro/);
    assert.ok(child.killed);
  }
});
test("startup, inference and idle timeouts all release the local process", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const phase of ["startup", "deadline", "idle"]) {
    const { workers, engine } = fixture({ [phase]: 10 });
    const p =
      phase === "deadline"
        ? engine.decode(Buffer.alloc(2), new AbortController().signal)
        : engine.start();
    await tick();
    const [child] = workers;
    if (phase !== "startup") child.send({ ready: true });
    t.mock.timers.tick(12);
    if (phase !== "idle") await assert.rejects(p);
    else await p;
    assert.ok(child.killed);
    assert.equal(engine.session, null);
  }
});
