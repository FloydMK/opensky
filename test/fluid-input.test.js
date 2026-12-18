const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const { Speech } = require("../app/speech");
const { Hotkey } = require("../app/hotkey");
const { FluidInput, acceptsFluid } = require("../app/fluid-input");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const block = (level = 1200, count = 320) =>
  new Int16Array(count).fill(level).buffer;

function inputFixture(mode = "pending", options = {}) {
  const events = [];
  const jobs = [];
  const speech = new Speech(
    () => events.push("listening"),
    (audio, pending) => events.push({ audio, pending }),
    undefined,
    16000,
  );
  speech.useLocalTranscription(() => assert.fail("no Whisper request"));
  const engine = {
    start: options.start || (() => Promise.resolve()),
    decode(pcm, signal) {
      const job = { ...Promise.withResolvers(), signal, pcm };
      jobs.push(job);
      return job.promise;
    },
  };
  const input = new FluidInput({
    id: 1,
    mode,
    engine,
    makeStream: options.makeStream,
    display: (phase, text) => events.push([phase, text]),
    conversation: () => {
      events.push("connected");
      return { rate: 16000, speech, audio: (bytes) => speech.push(bytes) };
    },
    failed: (message) => events.push({ failed: message }),
    final: (text) => events.push({ final: text }),
  });
  const feed = (count, level) => {
    for (let i = 0; i < count; i++) input.push(block(level));
  };
  return { jobs, events, input, feed, speech };
}

test("Fluid only replaces local speech on an explicitly bundled Windows profile", () => {
  const base = {
    platform: "win32",
    arch: "x64",
    bundled: true,
    provider: "chatgpt",
    language: "auto",
  };
  for (const language of ["cs", "en", "auto"])
    assert.equal(acceptsFluid({ ...base, language }), true);
  for (const deny of [
    { bundled: false },
    { custom: true },
    { direct: true },
    { provider: "minicpm" },
    { platform: "darwin" },
    { arch: "arm64" },
    { language: "ja" },
  ])
    assert.equal(acceptsFluid({ ...base, ...deny }), false);
});

test("press starts immediately, tap and hold separate once and a held key cannot repeat", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let down = true,
    press;
  const events = [];
  const hotkey = new Hotkey(
    {
      register: (_, fn) => {
        press = fn;
        return true;
      },
      unregister() {},
    },
    (tracked) => {
      events.push(tracked ? "down" : "tap");
      return {
        hold: () => events.push("hold"),
        up: (held) => events.push(held ? "end" : "tap"),
        limit: () => events.push("limit"),
      };
    },
    { platform: "win32", held: () => down, now: Date.now },
  );
  await hotkey.start("Control+Space");
  press();
  press();
  t.mock.timers.tick(180);
  down = false;
  t.mock.timers.tick(20);
  assert.deepEqual(events, ["down", "tap"]);
  press();
  down = true;
  press();
  t.mock.timers.tick(320);
  press();
  assert.deepEqual(events.slice(-3), ["tap", "down", "hold"]);
  t.mock.timers.tick(31000);
  press();
  assert.equal(events.filter((x) => x === "limit").length, 1);
  down = false;
  t.mock.timers.tick(20);
  assert.equal(events.at(-1), "end");
  assert.equal(hotkey.releaseTimer, null);
  down = true;
  press();
  down = false;
  t.mock.timers.tick(500);
  assert.deepEqual(events.slice(-2), ["down", "tap"]);
});

test("a held phrase spans long pauses, a preview is inert and release uses every sample once", async () => {
  const { input, feed, events, jobs } = inputFixture();
  input.begin();
  feed(12);
  await tick();
  input.hold();
  feed(24);
  assert.equal(jobs.length, 1);
  jobs[0].resolve("Delete file");
  await tick();
  assert.deepEqual(events.at(-1), ["preview", "Delete file"]);
  feed(80, 0);
  feed(60);
  assert.equal(jobs.length, 2);
  input.release();
  input.release();
  assert.ok(jobs[1].signal.aborted);
  feed(1);
  await tick();
  input.push(block(800, 40), true);
  input.push(block(), true);
  assert.equal(jobs[2].pcm.length, 177 * 640 + 80);
  jobs[1].resolve("Stale command");
  jobs[2].resolve("Do not delete the file.");
  await tick();
  assert.deepEqual(events.slice(-2), [
    ["seal", undefined],
    { final: "Do not delete the file." },
  ]);
  assert.ok(!events.includes("connected"));
});

test("tap replays initial audio through the provider's original local voice control path", async () => {
  const { input, feed, events, jobs, speech } = inputFixture();
  input.begin();
  feed(10);
  assert.ok(!events.includes("connected"));
  input.tap();
  input.tap();
  await tick();
  feed(28);
  assert.equal(events.filter((e) => e === "connected").length, 1);
  assert.equal(jobs.length, 1);
  jobs[0].resolve("Preview");
  await tick();
  feed(45, 0);
  assert.equal(jobs.length, 2);
  assert.ok(!speech.active);
  const { audio, pending } = events.at(-1);
  assert.match(audio, /^data:audio\/wav/);
  jobs[1].resolve("What time is it?");
  assert.equal(
    await speech.transcript(audio, new AbortController().signal, pending),
    "What time is it",
  );
  assert.ok(!events.some((e) => e.final));
});

test("a long recording only rolls the preview, never the final", async () => {
  const { input, feed, jobs, events } = inputFixture("hold");
  input.begin();
  await tick();
  feed(450);
  jobs[0].resolve("First");
  await tick();
  feed(2);
  assert.equal(jobs[1].pcm.length, 400 * 640);
  jobs[1].resolve("End");
  await tick();
  assert.deepEqual(events.at(-1), ["preview", "… End"]);
  input.release();
  input.push(block(0, 0), true);
  assert.equal(jobs[2].pcm.length, 452 * 640);
  input.close();
  jobs[2].resolve("Cancelled");
  await tick();
  assert.ok(!events.some((e) => e.final));
});

test("malformed blocks, unexpected tails, empty holds and overflow never submit a fragment", async () => {
  for (const invalid of [
    (i) => i.push(block(1, 2)),
    (i) => i.push({ byteLength: 640 }),
    (i) => i.push(block(1, 321), true),
    (i) => i.push(block(1, 5), true),
    (i) => {
      i.release();
      i.push(new ArrayBuffer(3), true);
    },
    (i) => {
      i.release();
      for (let n = 0; n < 9; n++) i.push(block());
    },
    (i) => {
      for (let n = 0; n <= 1500; n++) i.push(block());
    },
    (i) => {
      i.release();
      i.push(block(0, 0), true);
    },
  ]) {
    const { input, jobs, events } = inputFixture("hold");
    input.begin();
    invalid(input);
    await tick();
    assert.equal(jobs.length, 0);
    assert.ok(events.at(-1).failed);
    assert.equal(input.parts.length, 0);
  }
});
test("no microphone after an expired gesture or failed model startup", async () => {
  const cold = inputFixture();
  cold.input.hold();
  cold.input.release();
  cold.input.begin();
  const fail = inputFixture("hold", {
    start: () => Promise.reject(Error("private")),
  });
  fail.input.begin();
  await tick();
  for (const { input, events } of [cold, fail]) {
    assert.ok(input.closed);
    assert.ok(events[0].failed);
    assert.doesNotMatch(events[0].failed, /private/);
  }
});
test("a missing processor response fails closed and cannot reopen the gesture", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { input, jobs, events, feed } = inputFixture("hold");
  input.begin();
  feed(6);
  input.release();
  t.mock.timers.tick(700);
  input.push(block(1, 1), true);
  assert.ok(input.closed);
  assert.ok(events.at(-1).failed);
  assert.equal(jobs.length, 0);
});
test("audio worklet flushes a partial last block once, then stops", () => {
  const sent = [];
  let Processor;
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../app/audio.js"), "utf8"),
    {
      AudioWorkletProcessor: class {
        port = { postMessage: (v) => sent.push(structuredClone(v)) };
      },
      sampleRate: 16000,
      registerProcessor: (_name, ctor) => {
        Processor = ctor;
      },
    },
  );
  const pcm = new Processor();
  pcm.process([[new Float32Array(343).fill(0.25)]]);
  pcm.port.onmessage({ data: "seal" });
  pcm.port.onmessage({ data: "seal" });
  assert.equal(pcm.process([[new Float32Array(120)]]), false);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].byteLength, 640);
  assert.equal(sent[1].tail.byteLength, 46);
  assert.equal(new Int16Array(sent[1].tail)[22], 8191);
});

function withSoniox() {
  const calls = [];
  let callbacks;
  const f = inputFixture("pending", {
    start() {
      calls.push("local");
      return Promise.resolve();
    },
    makeStream(events) {
      calls.push("open");
      callbacks = events;
      return {
        push(data) {
          calls.push(data);
        },
        finish() {
          calls.push("eof");
        },
        close() {
          calls.push("close");
        },
      };
    },
  });
  return { ...f, calls, callbacks: () => callbacks };
}
test("no connection on a silent tap, cancelled press or unvoiced hold", async () => {
  for (const kind of ["tap", "cancel", "silence"]) {
    const { input, feed, calls } = withSoniox();
    input.begin();
    feed(15, kind === "cancel" ? 1200 : 0);
    assert.deepEqual(calls, []);
    if (kind === "tap") input.tap();
    if (kind === "silence") {
      input.hold();
      feed(160, 0);
      input.release();
      input.push(block(0, 0), true);
    }
    input.close();
    assert.deepEqual(calls, []);
  }
});

test("Soniox only receives buffered audio after the hold, including the last partial block once", () => {
  const { input, feed, calls, events, callbacks, jobs } = withSoniox();
  input.begin();
  feed(15);
  assert.deepEqual(calls, []);
  input.hold();
  input.hold();
  feed(3);
  assert.equal(calls.length, 19);
  assert.equal(calls[0], "open");
  callbacks().ready();
  callbacks().preview("Zapiš the deadline");
  callbacks().final("Not finished");
  assert.deepEqual(events.at(-1), ["preview", "Zapiš the deadline"]);
  input.release();
  input.release();
  callbacks().preview("late");
  assert.deepEqual(events.at(-1), ["seal", undefined]);
  input.push(block(1300));
  input.push(block(1500, 32), true);
  input.push(block(1500, 32), true);
  assert.equal(calls.at(-1), "eof");
  assert.equal(calls.at(-2).length, 64);
  assert.equal(calls.at(-3).readInt16LE(0), 1300);
  assert.equal(calls.filter(Buffer.isBuffer).length, 20);
  assert.equal(jobs.length, 0);
  callbacks().final("Zapiš the deadline a dál nic.");
  input.close();
  callbacks().final("late");
  callbacks().failed("late");
  assert.deepEqual(events.at(-1), { final: "Zapiš the deadline a dál nic." });
});
test("starting after the hold and network failure cannot leak a draft or trigger local replay", () => {
  const { input, feed, calls, callbacks, events, jobs } = withSoniox();
  input.hold();
  input.begin();
  assert.deepEqual(calls, []);
  feed(6);
  assert.equal(calls.length, 7);
  callbacks().failed("no connection");
  input.release();
  input.push(block(0, 0), true);
  assert.equal(calls.at(-1), "close");
  assert.deepEqual(events.at(-1), { failed: "no connection" });
  assert.equal(jobs.length, 0);
});
test("a voice tap streams one utterance at a time, obeys pauses and only submits confirmed text", async () => {
  const { input, feed, calls, callbacks, events, jobs, speech } = withSoniox();
  input.begin();
  feed(8);
  assert.deepEqual(calls, []);
  input.tap();
  assert.equal(calls[0], "open");
  assert.equal(calls.filter(Buffer.isBuffer).length, 8);
  callbacks().preview("Zítra meeting");
  feed(32, 0);
  feed(6);
  feed(44, 0);
  assert.ok(!calls.includes("eof"));
  feed(1, 0);
  assert.equal(calls.at(-1), "eof");
  assert.equal(events.filter((x) => x.audio).length, 0);
  callbacks().final("Zítra meeting nebude.");
  const first = events.find((x) => x.audio);
  assert.equal(Buffer.from(first.audio.split(",")[1], "base64").length, 44);
  assert.equal(
    await speech.transcript(
      first.audio,
      first.pending.controller.signal,
      first.pending,
    ),
    "Zítra meeting nebude",
  );
  assert.equal(jobs.length, 0);
  feed(60, 0);
  assert.equal(calls.filter((x) => x === "open").length, 1);
  feed(6);
  feed(45, 0);
  assert.equal(calls.filter((x) => x === "open").length, 2);
  callbacks().final("Thanks.");
  assert.equal(events.filter((x) => x.audio).length, 2);
  input.close();
});
test("a review, interruption or stop invalidates an unconfirmed voice turn", () => {
  for (const why of ["review", "interrupt", "stop"]) {
    const { input, feed, calls, callbacks, events } = withSoniox();
    input.begin();
    input.tap();
    feed(6);
    feed(45, 0);
    const previous = callbacks();
    if (why === "review") input.pause();
    if (why === "interrupt") feed(6);
    if (why === "stop") input.close();
    assert.ok(calls.includes("close"));
    previous.final("Open the document");
    previous.failed("stale");
    assert.equal(events.filter((x) => x.audio || x.failed).length, 0);
    input.close();
  }
});
test("streaming voice limits reject a truncated turn and stop silent sessions", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = withSoniox();
  a.input.begin();
  a.input.tap();
  a.feed(1501);
  assert.ok(a.events.at(-1).failed);
  assert.ok(!a.calls.includes("eof"));
  const b = withSoniox();
  b.input.begin();
  b.input.tap();
  t.mock.timers.tick(90000);
  assert.ok(b.events.at(-1).failed);
  assert.deepEqual(b.calls, []);
});
