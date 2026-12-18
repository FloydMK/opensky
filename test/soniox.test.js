const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  SonioxStream,
  sonioxProfile,
  changeSoniox,
  sonioxKey,
} = require("../app/soniox");
const { setOption } = require("../app/options");
const { takeProviderEnvironment } = require("../app/providers");
const key = "test-credential-" + "0".repeat(26);
const storage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value) =>
    Buffer.from([...value].reverse().join("")),
  decryptStringAsync: async (value) => ({
    result: [...value.toString()].reverse().join(""),
  }),
};
const saved = (region = "eu") =>
  changeSoniox(
    { secret: "unchanged", voiceSecret: "separate" },
    "save",
    region,
    key,
    storage,
  );
const turn = () => new Promise((resolve) => setImmediate(resolve));

test("Soniox keys are separate, encrypted, region-bound and require a second gesture to enable", async () => {
  const p = await saved();
  assert.equal(p.secret, "unchanged");
  assert.equal(p.voiceSecret, "separate");
  assert.equal(JSON.stringify(p).includes(key), false);
  assert.deepEqual(sonioxProfile(p, true), {
    saved: true,
    region: "eu",
    enabled: false,
    available: true,
  });
  assert.equal(await sonioxKey(p, storage), key);
  await assert.rejects(sonioxKey({ ...p, sonioxRegion: "us" }, storage));
  await assert.rejects(changeSoniox(p, "enable", "us", undefined, storage));
  const on = await changeSoniox(p, "enable", "eu", undefined, storage);
  assert.equal(sonioxProfile(on, true).enabled, true);
  assert.equal(sonioxProfile(on, false).enabled, false);
  assert.equal(
    sonioxProfile(await changeSoniox(on, "save", "eu", key, storage), true)
      .enabled,
    false,
  );
  const off = await changeSoniox(on, "disable", "eu", undefined, storage);
  assert.equal(sonioxProfile(off, true).enabled, false);
  assert.equal(await sonioxKey(off, storage), key);
  assert.deepEqual(await changeSoniox(on, "remove", "eu", undefined, storage), {
    secret: "unchanged",
    voiceSecret: "separate",
  });
  for (const name of ["sonioxVoice", "sonioxRegion", "sonioxSecret"])
    assert.throws(() => setOption({}, name, true));
  const env = { SONIOX_API_KEY: key, Soniox_Api_Key: key };
  assert.doesNotMatch(
    JSON.stringify(takeProviderEnvironment(env)),
    /test-credential/,
  );
  assert.deepEqual(env, {});
});
test("reject unsafe storage, malformed credentials and destinations", async () => {
  for (const bad of [
    "",
    "  ",
    123,
    null,
    "sk-proj-" + key,
    "temp:" + key,
    "snx_temp_" + key,
    key + "\r\nX: bad",
    key + " ",
    "x".repeat(1025),
  ]) {
    await assert.rejects(changeSoniox({}, "save", "eu", bad, storage));
  }
  for (const region of [
    "us",
    "jp",
    "in",
    "EU",
    "jp.us",
    "__proto__",
    "https://invalid",
    ["eu"],
    null,
  ])
    await assert.rejects(saved(region));
  for (const change of [
    { isAsyncEncryptionAvailable: async () => false },
    { getSelectedStorageBackend: () => "basic_text" },
    { encryptStringAsync: async () => Buffer.alloc(0) },
  ])
    await assert.rejects(
      changeSoniox({}, "save", "eu", key, { ...storage, ...change }),
    );
  await assert.rejects(changeSoniox({}, "enable", "eu", undefined, storage));
  await assert.rejects(changeSoniox({}, "invent", "eu", undefined, storage));
});

function fixture(overrides = {}) {
  const sockets = [],
    events = [];
  class Fake extends EventEmitter {
    constructor(url, options) {
      super();
      Object.assign(this, {
        url,
        options,
        readyState: 0,
        bufferedAmount: 0,
        writes: [],
      });
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.emit("open");
    }
    send(data, options) {
      this.writes.push({ data, options });
    }
    message(packet) {
      this.emit("message", Buffer.from(JSON.stringify(packet)), false);
    }
    close() {
      this.readyState = 3;
      this.emit("close");
    }
    terminate() {
      this.terminated = true;
      this.close();
    }
  }
  const stream = new SonioxStream(
    {
      region: "eu",
      language: ["cs", "en"],
      readKey: async () => key,
      ready: () => events.push(["ready"]),
      preview: (t) => events.push(["preview", t]),
      failed: (m) => events.push(["failed", m]),
      final: (t) => events.push(["final", t]),
      ...overrides,
    },
    Fake,
  );
  return { sockets, stream, events };
}
const token = (text, is_final = false) => ({ text, is_final });
const block = Buffer.alloc(640, 16);
async function opened(opts) {
  const f = fixture(opts);
  f.stream.push(block);
  await turn();
  assert.equal(f.sockets.length, 1);
  const ws = f.sockets[0];
  ws.open();
  return { ...f, ws };
}

test("EU only, authenticated handshake, non-strict language hints and raw mono audio", async () => {
  for (const [region, sub, language, hints] of [
    ["eu", "eu.", ["cs", "en"], ["cs", "en"]],
    ["eu", "eu.", ["en", "cs"], ["en", "cs"]],
    ["eu", "eu.", "cs", ["cs"]],
    ["eu", "eu.", "auto", undefined],
  ]) {
    const { ws, stream } = await opened({ region, language });
    assert.equal(
      ws.url,
      "wss://stt-rt." + sub + "soniox.com/transcribe-websocket",
    );
    assert.deepEqual(ws.options.headers, { Authorization: "Bearer " + key });
    assert.equal(ws.options.followRedirects, false);
    assert.equal(ws.options.perMessageDeflate, false);
    assert.ok(ws.options.maxPayload <= 131072);
    const start = JSON.parse(ws.writes[0].data);
    assert.deepEqual(start, {
      model: "stt-rt-v6",
      audio_format: "pcm_s16le",
      sample_rate: 16000,
      num_channels: 1,
      enable_endpoint_detection: false,
      ...(hints ? { language_hints: hints } : {}),
    });
    assert.deepEqual(ws.writes[1].data, block);
    stream.close();
    assert.equal(ws.terminated, true);
  }
});

test("replace the provisional suffix, append confirmed fragments just once and await the terminal frame", async () => {
  const { ws, stream, events } = await opened();
  ws.message({ tokens: [token("Zapiš ", true), token("the dead line")] });
  ws.message({
    tokens: [token("the deadline", true), token(" is next Thursday")],
  });
  ws.message({ tokens: [token(" is next Friday", true), token(" a pošli")] });
  ws.message({ tokens: [token(" a neposílej")] });
  assert.deepEqual(events.slice(-1), [
    ["preview", "Zapiš the deadline is next Friday a neposílej"],
  ]);
  stream.push(Buffer.from([1, 0]));
  stream.finish();
  stream.finish();
  assert.deepEqual(
    ws.writes.slice(2).map((x) => x.data),
    [Buffer.from([1, 0]), ""],
  );
  assert.equal(ws.writes.at(-1).options?.binary ?? false, false);
  ws.message({
    tokens: [
      token(" a ", true),
      token("neposílej", true),
      token("<fin>", true),
    ],
  });
  assert.equal(events.at(-1)[0], "preview");
  ws.message({
    tokens: [token(".", true)],
    finished: true,
    final_audio_proc_ms: 1560,
    total_audio_proc_ms: 1680,
  });
  ws.message({ tokens: [token("Again", true)], finished: true });
  assert.deepEqual(
    events.filter((x) => x[0] === "final"),
    [["final", "Zapiš the deadline is next Friday a neposílej."]],
  );
  assert.equal(events.filter((x) => x[0] === "failed").length, 0);
  assert.equal(ws.readyState, 3);
});

test("no connection is possible to another region or on a malformed language preference", async () => {
  for (const bad of [
    { region: "us" },
    { region: "jp" },
    { region: "eu.soniox.com" },
    { language: ["cs", "en", "cs"] },
    { language: "en x" },
  ]) {
    const { sockets, stream, events } = fixture(bad);
    stream.push(block);
    await turn();
    assert.equal(sockets.length, 0);
    assert.equal(events.at(-1)[0], "failed");
  }
});
test("a fast release while connecting flushes each byte and a single text EOF in order", async () => {
  const { sockets, stream, events } = fixture();
  assert.equal(sockets.length, 0);
  for (let i = 0; i < 16; i++) stream.push(Buffer.alloc(640, i));
  stream.finish();
  await turn();
  const ws = sockets[0];
  ws.open();
  assert.equal(ws.writes.length, 18);
  for (let i = 0; i < 16; i++)
    assert.deepEqual(ws.writes[1 + i].data, Buffer.alloc(640, i));
  assert.equal(ws.writes.at(-1).data, "");
  ws.message({ tokens: [token("Ano", true)] });
  assert.equal(
    events.some(([k]) => k === "final"),
    false,
  );
  ws.message({ tokens: [], finished: true });
  assert.deepEqual(events.at(-1), ["final", "Ano"]);
});

test("Stop cancels decryption, handshake, and pending finalisation without leaking stale words", async () => {
  const pending = Promise.withResolvers();
  const a = fixture({ readKey: () => pending.promise });
  a.stream.push(block);
  a.stream.close();
  pending.resolve(key);
  await turn();
  assert.equal(a.sockets.length, 0);
  const b = fixture();
  b.stream.push(block);
  await turn();
  b.stream.close();
  b.sockets[0].open();
  assert.equal(b.sockets[0].writes.length, 0);
  for (const ending of [false, true]) {
    const { ws, stream, events } = await opened();
    if (ending) stream.finish();
    stream.close();
    ws.message({ tokens: [token("zrušeno", true)], finished: true });
    ws.emit("error", Error(key));
    assert.deepEqual(events, [["ready"]]);
    assert.equal(ws.terminated, true);
  }
});

test("protocol failures never promote partial words, expose diagnostics or retry", async () => {
  const attacks = [
    (ws) => ws.emit("message", Buffer.from("{"), false),
    (ws) => ws.emit("message", Buffer.alloc(140000), false),
    (ws) => ws.emit("message", Buffer.from("{}"), true),
    (ws) => ws.message({ tokens: [{ text: "missing flag" }] }),
    (ws) => ws.message({ tokens: [token("no\u202e", true)] }),
    (ws) => ws.message({ tokens: [token("x".repeat(4097), true)] }),
    (ws) => ws.message({ tokens: "broken" }),
    (ws) => ws.message({ tokens: [], finished: true }),
    (ws) => ws.message({ error_code: 401, error_message: key }),
    (ws) => ws.message({ error_code: 402, error_message: key }),
    (ws) => ws.message({ error_code: 429, error_message: key }),
    (ws) => ws.emit("error", Error(key)),
    (ws) => ws.close(),
    (ws, s) => {
      ws.bufferedAmount = 1e7;
      s.push(block);
    },
    (ws, s) => {
      s.finish();
      ws.message({ tokens: [token("unsafe")], finished: true });
    },
    (ws, s) => {
      s.finish();
      ws.close();
    },
  ];
  for (const action of attacks) {
    const { ws, events, sockets, stream } = await opened();
    ws.message({ tokens: [token("preview")] });
    action(ws, stream);
    ws.message({ tokens: [token("late", true)], finished: true });
    assert.deepEqual(
      events.map((x) => x[0]),
      ["ready", "preview", "failed"],
      String(action),
    );
    assert.ok(!JSON.stringify(events).includes(key));
    assert.equal(sockets.length, 1);
  }
});

test("connection and terminal timeouts fail closed even if more messages arrive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wait = fixture();
  wait.stream.push(block);
  await turn();
  t.mock.timers.tick(10000);
  assert.equal(wait.events.at(-1)?.[0], "failed");
  const a = await opened();
  a.ws.message({ tokens: [token("example", true)] });
  a.stream.finish();
  t.mock.timers.tick(10000);
  assert.equal(a.events.at(-1)?.[0], "failed");
  assert.equal(a.ws.terminated, true);
});

test("confirmed text can grow without changing the displayed sentence", async () => {
  const changes = [];
  const { stream, ws } = await opened({
    preview: (text, fixed) => changes.push([text, fixed]),
  });
  ws.message({ tokens: [token(" Ahoj"), token(" world")] });
  ws.message({ tokens: [token(" Ahoj", true), token(" world")] });
  ws.message({ tokens: [token(" world")] });
  ws.message({ tokens: [token(" world", true)] });
  assert.deepEqual(changes, [
    ["Ahoj world", 0],
    ["Ahoj world", 4],
    ["Ahoj world", 10],
  ]);
  stream.close();
});
