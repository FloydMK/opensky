const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Live = require("../app/realtime");
const {
  VoiceCall,
  Duplex,
  liveModel,
  realtimeModels,
  validChoice,
  storeVoiceKey,
  voiceKey,
  invalid,
} = require("../app/voice-call");
const { VoicePlayback } = require("../app/voice-playback");
const key = "sk-proj-" + "x".repeat(36);
const pcm = new Int16Array(480).fill(500).buffer;
const delta = Buffer.from(pcm).toString("base64");
const turn = () => new Promise((resolve) => setImmediate(resolve));

class Socket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.packets = [];
    this.bufferedAmount = 0;
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  send(raw) {
    this.packets.push(JSON.parse(raw));
  }
  event(event) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
  close() {
    this.readyState = 3;
  }
  terminate() {
    this.terminated = true;
    this.close();
  }
}
function fixture(t, model = liveModel, control = false, language) {
  const events = [],
    errors = [],
    work = [];
  let now = 0;
  const call = new VoiceCall(
    42,
    { model, control, speaker: "marin", minutes: 5, language },
    (event, data) => events.push({ event, data }),
    (error) => errors.push(error),
    () => now,
  );
  const Client = model === liveModel ? Duplex : Live;
  const client = new Client(
    key,
    {
      spoken: call,
      model,
      preferences: "never send this private note",
      error: (message) => call.end(message),
      done: () => work.push("done"),
      status: () => {},
      cancel: () => {},
      frame: async () => {
        work.push("frame");
        return "data:image/jpeg;base64,AAAA";
      },
      act: async (steps) => {
        work.push(steps);
        return "OK";
      },
      observe: async () => {
        work.push("observe");
        return "";
      },
    },
    Socket,
  );
  const ws = client.ws;
  t.after(() => {
    call.close();
    client.close();
    ws.emit("close");
  });
  const ready = () => {
    ws.open();
    ws.event(
      model === liveModel
        ? { type: "session.started", session: { id: "s1", model } }
        : { type: "session.updated", session: ws.packets[0].session },
    );
    assert.ok(call.online);
    assert.ok(call.audio(pcm));
    client.audio(pcm);
  };
  return {
    call,
    client,
    ws,
    events,
    errors,
    work,
    ready,
    time: (value) => (now = value),
  };
}

test("voice protocols use the selected languages without inheriting private notes or extra tools", (t) => {
  for (const model of [liveModel, ...realtimeModels]) {
    for (const control of model === liveModel ? [false] : [false, true]) {
      for (const [language, expected] of [
        [["cs", "en"], /Czech and English.*ambiguous, reply in Czech/],
        [["en", "cs"], /English and Czech.*ambiguous, reply in English/],
        ["fr", /French/],
        [["cs", "en\nunsafe"], /latest spoken or typed request/],
      ]) {
        const { ready, ws, work } = fixture(t, model, control, language);
        ready();
        const { instructions, tools } = ws.packets[0].session;
        assert.match(instructions, expected);
        assert.doesNotMatch(instructions, /unsafe|private note/);
        assert.equal(tools?.length || 0, control ? 1 : 0);
        if (!control) assert.match(instructions, /cannot see the screen/);
        assert.deepEqual(work, []);
      }
    }
  }
});

test("only fixed voice models, limits, speakers and explicit per-session access are accepted", () => {
  const base = {
    model: liveModel,
    control: false,
    speaker: "cedar",
    minutes: 15,
  };
  assert.ok(validChoice(base));
  for (const deny of [
    { model: "other" },
    { control: true },
    { control: 1 },
    { minutes: 120 },
    { minutes: "5" },
    { speaker: "custom" },
  ])
    assert.equal(validChoice({ ...base, ...deny }), false);
  for (const model of realtimeModels)
    assert.ok(validChoice({ ...base, model, control: true, minutes: 30 }));
});
test("a voice key is encrypted separately and can be removed without changing the configured provider", async () => {
  const profile = { provider: "chatgpt", secret: "other", autoListen: true };
  const store = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(text).map((x) => x ^ 19),
    decryptStringAsync: async (bytes) => ({
      result: bytes.map((x) => x ^ 19).toString(),
      shouldReEncrypt: true,
    }),
  };
  const saved = await storeVoiceKey(profile, key, store);
  assert.ok(!JSON.stringify(saved).includes(key));
  assert.equal(
    await voiceKey(
      saved,
      store,
      () => assert.fail(),
      (rotated) => assert.deepEqual(rotated, saved),
    ),
    key,
  );
  assert.deepEqual(await storeVoiceKey(saved, null, store), profile);
  assert.equal(
    await voiceKey(
      { secret: saved.voiceSecret },
      store,
      () => null,
      () => assert.fail(),
    ),
    key,
  );
  assert.equal(await voiceKey(profile, store, () => key), key);
  await assert.rejects(
    voiceKey(
      saved,
      { ...store, isAsyncEncryptionAvailable: async () => false },
      () => key,
    ),
  );
  await assert.rejects(
    storeVoiceKey(profile, key, {
      ...store,
      encryptStringAsync: async () => Buffer.alloc(0),
    }),
  );
  for (const candidate of [
    null,
    "sk-admin-" + "y".repeat(30),
    "sk-or-" + "y".repeat(36),
    "sk-tr-v1-" + "x".repeat(40),
    key + "\r\nBad",
    key + " ",
    {},
    123,
  ]) {
    if (candidate !== null)
      await assert.rejects(() => storeVoiceKey(profile, candidate, store));
    await assert.rejects(() => voiceKey(profile, store, () => candidate));
  }
  await assert.rejects(() =>
    storeVoiceKey(profile, key, {
      ...store,
      isAsyncEncryptionAvailable: async () => false,
    }),
  );
  await assert.rejects(() =>
    storeVoiceKey(profile, key, {
      ...store,
      getSelectedStorageBackend: () => "basic_text",
    }),
  );
});
test("GPT-Live waits for session.started and streams audio and captions on the primary socket only", async (t) => {
  const { client, ws, call, events, work } = fixture(t);
  ws.open();
  client.audio(pcm);
  assert.equal(ws.url, "wss://api.openai.com/v1/live/sessions");
  assert.equal(ws.options.headers.Authorization, "Bearer " + key);
  assert.equal(ws.options.followRedirects, false);
  assert.equal(ws.packets.length, 1);
  const startup = ws.packets[0];
  assert.equal(startup.type, "session.start");
  assert.deepEqual(startup.session.delegation, { type: "client" });
  assert.equal(startup.session.audio.format.rate, 24000);
  assert.equal(startup.session.model, "gpt-live-1.1");
  assert.equal(startup.session.audio.output.voice, "marin");
  assert.doesNotMatch(JSON.stringify(startup), /private note|sk-proj/);
  ws.event({
    type: "session.started",
    session: { id: "s1", model: liveModel },
  });
  assert.equal(await call.gate.promise, true);
  ws.event({ type: "session.output_transcript.delta", delta: "Not ready" });
  ws.event({ type: "session.output_audio.delta", delta });
  assert.deepEqual(events, []);
  assert.ok(call.audio(pcm));
  client.audio(pcm);
  assert.deepEqual(ws.packets[1], {
    type: "session.input_audio.append",
    audio: delta,
  });
  ws.event({ type: "session.input_transcript.delta", delta: "Prosím " });
  ws.event({
    type: "session.output_transcript.delta",
    delta: "\u202eSharePoint",
  });
  ws.event({ type: "session.output_audio.delta", delta });
  assert.deepEqual(
    events.map((x) => x.event),
    ["caption", "caption", "speaker"],
  );
  assert.equal(events[1].data.text, "SharePoint");
  assert.equal(events[2].data.bytes.byteLength, 960);
  ws.event({
    type: "session.delegation.created",
    delegation: { id: "job", target: "client" },
  });
  assert.equal(ws.packets.at(-1).type, "session.commentary.append");
  assert.equal(ws.packets.at(-1).delegation_id, "job");
  assert.deepEqual(work, []);
  client.close();
  assert.equal(ws.packets.at(-1).type, "session.close");
  ws.event({ type: "session.output_audio.delta", delta });
  assert.equal(events.length, 3);
  ws.event({ type: "session.closed" });
  assert.equal(ws.readyState, 3);
});
test("only fixed key, model and quota advice reaches the voice UI", async (t) => {
  for (const model of [liveModel, ...realtimeModels]) {
    for (const [status, pattern] of [
      [401, /API key/],
      [403, /project access/],
      [429, /quota/],
      [500, /Couldn’t open/],
    ]) {
      const { ws, errors } = fixture(t, model);
      ws.emit("unexpected-response", null, {
        statusCode: status,
        resume() {},
        data: key,
      });
      assert.equal(errors.length, 1);
      assert.match(errors[0], pattern);
      assert.ok(!errors[0].includes(key));
    }
    const { ready, errors, ws } = fixture(t, model);
    ready();
    ws.event({
      type: "error",
      error: { message: key, code: "insufficient_quota" },
    });
    await turn();
    assert.match(errors[0], /quota/);
    assert.ok(!errors[0].includes(key));
  }
});
test("invalid speech data, stale sessions and provider errors cannot expose raw server details", async (t) => {
  for (const bad of [
    { type: "error", error: { message: key } },
    { type: "session.output_audio.delta", delta: "AA==" },
    { type: "session.output_audio.delta", delta: "invalid" },
    { type: "session.delegation.created", delegation: { target: "responses" } },
  ]) {
    const { ready, errors, ws, call } = fixture(t);
    ready();
    ws.event(bad);
    assert.deepEqual(errors, [invalid]);
    assert.ok(call.closed);
  }
  const { call, client, errors, ws } = fixture(t);
  client.close();
  call.close();
  ws.event({ type: "session.started", session: { id: "late" } });
  assert.equal(await call.gate.promise, false);
  assert.equal(ws.packets.length, 0);
  assert.deepEqual(errors, []);
});
test("connection, capture, inactivity and overall time limits stop a call exactly once", (t) => {
  for (const [kind, at] of [
    ["pending", 15000],
    ["mic", 12000],
    ["quiet", 90000],
    ["limit", 300000],
  ]) {
    const { call, ready, time, errors } = fixture(t);
    if (kind !== "pending") ready();
    if (kind === "quiet" || kind === "limit") {
      for (let i = 10000; i < at; i += 10000) {
        time(i);
        call.audio(kind === "quiet" ? new ArrayBuffer(960) : pcm);
      }
    }
    time(at);
    call.check();
    call.check();
    assert.equal(errors.length, 1);
    if (kind === "quiet") assert.match(errors[0], /silence/);
    if (kind === "limit") assert.match(errors[0], /limit/);
    assert.ok(call.closed);
    assert.equal(call.audio(pcm), false);
  }
  const { call, ready } = fixture(t);
  assert.equal(call.audio(pcm), false);
  ready();
  for (const bad of [null, {}, new ArrayBuffer(640), new Uint8Array(960)])
    assert.equal(call.audio(bad), false);
});
async function talk(client) {
  await client.receive({ type: "input_audio_buffer.speech_started" });
  await client.receive({ type: "input_audio_buffer.committed" });
  await client.receive({
    type: "response.created",
    response: { id: "r1", metadata: { turn: client.turn } },
  });
}
test("Realtime voice-only sessions exchange audio, interrupt playback and never obtain an image or tool", async (t) => {
  for (const model of realtimeModels) {
    const { ready, ws, client, call, events, work } = fixture(t, model);
    ready();
    assert.equal(ws.url, "wss://api.openai.com/v1/realtime?model=" + model);
    const { session } = ws.packets[0];
    assert.deepEqual(session.tools, []);
    assert.deepEqual(session.output_modalities, ["audio"]);
    assert.equal(session.audio.input.turn_detection.type, "semantic_vad");
    assert.equal(session.audio.input.turn_detection.create_response, false);
    assert.equal(session.audio.output.voice, "marin");
    assert.ok(!JSON.stringify(session).includes("private note"));
    await talk(client);
    assert.equal(ws.packets.at(-1).type, "response.create");
    const out = {
      type: "response.output_audio.delta",
      response_id: "r1",
      item_id: "a",
      content_index: 0,
      delta,
    };
    await client.receive({ ...out, response_id: "wrong" });
    await client.receive(out);
    assert.equal(events.filter((x) => x.event === "speaker").length, 1);
    const serial = events.at(-1).data.serial;
    call.progress(serial + 1, 19);
    call.progress(serial, 1000);
    call.progress(serial, 11);
    await client.receive({ type: "input_audio_buffer.speech_started" });
    assert.equal(ws.packets.at(-2).type, "response.cancel");
    assert.deepEqual(ws.packets.at(-1), {
      type: "conversation.item.truncate",
      item_id: "a",
      content_index: 0,
      audio_end_ms: 11,
    });
    await client.receive(out);
    assert.equal(events.filter((x) => x.event === "speaker").length, 1);
    await assert.rejects(
      client.receive({
        type: "response.output_item.done",
        item: { type: "function_call" },
      }),
    );
    assert.deepEqual(work, []);
  }
});
test("only the opted-in Realtime session may request desktop work through the existing guarded handler", async (t) => {
  const { ready, ws, client, work } = fixture(t, realtimeModels[0], true);
  ready();
  assert.equal(ws.packets[0].session.tools.length, 1);
  await talk(client);
  assert.ok(work.includes("frame") && work.includes("observe"));
  const item = {
    type: "function_call",
    name: "desktop",
    call_id: "test",
    arguments: JSON.stringify({ steps: [{ action: "scroll", dy: 15 }] }),
    status: "completed",
  };
  await client.receive({
    type: "response.output_item.done",
    response_id: "r1",
    item,
  });
  await turn();
  assert.equal(work.filter(Array.isArray).length, 1);
  await client.receive({
    type: "response.done",
    response: {
      id: "r1",
      status: "completed",
      metadata: { turn: client.turn },
      output: [item],
    },
  });
  assert.equal(work.filter(Array.isArray).length, 1);
});
test("a refused voice-only session with unexpected tools never takes the microphone", async (t) => {
  const { call, errors, ws } = fixture(t, realtimeModels[0]);
  ws.open();
  ws.event({
    type: "session.updated",
    session: { tools: [{ name: "desktop" }] },
  });
  await turn();
  assert.equal(await call.gate.promise, false);
  assert.deepEqual(errors, [invalid]);
});
test("PCM scheduling preserves order and cuts off all outstanding buffers", (t) => {
  const nodes = [],
    progress = [];
  const ctx = {
    currentTime: 1,
    outputLatency: 0.01,
    destination: {},
    createBuffer: (_, length, rate) => ({
      duration: length / rate,
      getChannelData: () => new Float32Array(length),
    }),
    createBufferSource() {
      const node = {
        connect() {},
        disconnect() {},
        start(at) {
          this.at = at;
        },
        stop() {
          this.stopped = true;
        },
      };
      nodes.push(node);
      return node;
    },
  };
  const player = new VoicePlayback(ctx, (serial, ms) =>
    progress.push([serial, ms]),
  );
  t.after(() => player.clear());
  player.play(new Uint8Array(pcm), 2);
  player.play(new Uint8Array(pcm), 2);
  assert.ok(nodes[0].at >= 1 && nodes[1].at >= nodes[0].at + 0.0199);
  ctx.currentTime = 1.073;
  player.progress();
  assert.equal(progress[0][0], 2);
  assert.ok(progress[0][1] >= 27 && progress[0][1] <= 29);
  player.clear();
  assert.ok(nodes.every((n) => n.stopped));
  assert.equal(player.nodes.size, 0);
  assert.throws(() => player.play(new Uint8Array(3), 2));
});
test("no speech or screen work on handshake, silent input, review, stale or unsolicited events", async (t) => {
  const { client, ws, call, events, work, time } = fixture(
    t,
    realtimeModels[0],
    true,
  );
  ws.open();
  ws.event({ type: "session.updated", session: ws.packets[0].session });
  assert.equal(call.hasInput, false);
  await talk(client);
  assert.deepEqual(work, []);
  assert.equal(call.audio(pcm, true), false);
  assert.equal(call.hasInput, false);
  await talk(client);
  assert.ok(call.audio(new ArrayBuffer(960)));
  await talk(client);
  call.audio(pcm);
  time(5000);
  await talk(client);
  assert.deepEqual(events, []);
  assert.deepEqual(work, []);
  assert.equal(ws.packets.length, 1);
  call.audio(pcm);
  await talk(client);
  const frames = work.length;
  assert.ok(frames > 0);
  await talk(client);
  assert.equal(work.length, frames);
});
test("buffered sends are discarded on Stop and neither channel blindly queues paid audio", (t) => {
  for (const model of [liveModel, ...realtimeModels]) {
    {
      const { ready, client, ws } = fixture(t, model);
      ready();
      ws.bufferedAmount = 123;
      client.close();
      assert.equal(ws.terminated, true);
      assert.notEqual(ws.packets.at(-1).type, "session.close");
    }
    {
      const { ready, call, errors } = fixture(t, model);
      ready();
      for (let i = 1; i < 50; i++) assert.ok(call.audio(pcm));
      assert.equal(call.audio(pcm), false);
      assert.equal(errors.length, 1);
    }
    {
      const { ready, call, events, errors } = fixture(t, model);
      ready();
      const long = Buffer.alloc(48000 * 6).toString("base64");
      for (let i = 0; i < 5; i++) call.play(long, "item", 0);
      assert.equal(events.length, 5);
      call.progress(events[0].data.serial, 6000);
      call.play(long, "item", 0);
      assert.equal(events.length, 6);
      call.play(long, "item", 0);
      assert.equal(events.length, 6);
      assert.equal(errors.length, 1);
    }
  }
});
test("stale Realtime events cannot replace an assigned response ID or jump between tool rounds", async (t) => {
  const { ready, client, ws, work, events } = fixture(
    t,
    realtimeModels[0],
    true,
  );
  ready();
  await talk(client);
  const one = ws.packets.at(-1).response.metadata;
  await client.receive({
    type: "response.created",
    response: { id: "duplicate", metadata: one },
  });
  assert.equal(client.id, "r1");
  const tool = {
    type: "function_call",
    name: "desktop",
    call_id: "once",
    status: "completed",
    arguments: JSON.stringify({ steps: [{ action: "scroll", dy: 15 }] }),
  };
  const done = {
    type: "response.done",
    response: { id: "r1", status: "completed", metadata: one, output: [tool] },
  };
  await client.receive(done);
  const two = ws.packets.at(-1).response.metadata;
  assert.notDeepEqual(one, two);
  await client.receive({
    type: "response.created",
    response: { id: "r1", metadata: one },
  });
  await client.receive({
    type: "response.output_item.done",
    response_id: "r1",
    item: { ...tool, call_id: "late" },
  });
  await client.receive({
    type: "response.output_audio.delta",
    response_id: "r1",
    delta,
    item_id: "late",
    content_index: 0,
  });
  await client.receive(done);
  assert.equal(client.id, null);
  assert.equal(client.pending, true);
  assert.equal(work.filter(Array.isArray).length, 1);
  assert.equal(events.filter((x) => x.event === "speaker").length, 0);
  await client.receive({
    type: "response.created",
    response: { id: "r2", metadata: two },
  });
  await client.receive({
    type: "response.done",
    response: { status: "completed", metadata: two, output: [tool] },
  });
  assert.equal(client.pending, true);
  await client.receive({
    type: "response.done",
    response: { id: "r2", status: "completed", metadata: two, output: [] },
  });
  assert.equal(client.pending, false);
});
