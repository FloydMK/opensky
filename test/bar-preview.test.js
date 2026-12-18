const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const assert = require("node:assert/strict");
const { translate } = require("../app/i18n");

// The real bar script with just enough of a page around it.
function loadBar(options = {}) {
  const elements = new Map();
  const sent = [];
  const processors = [];
  let emit;
  function element(id, children = []) {
    const classes = new Set();
    const attributes = {};
    return {
      id,
      value: "",
      placeholder: "",
      textContent: "",
      children,
      dataset: {},
      style: {
        setProperty(name, value) {
          this[name] = value;
        },
      },
      offsetHeight: 42,
      offsetWidth: 80,
      scrollTop: 0,
      hidden: ["sheet", "settings"].includes(id),
      classList: {
        toggle: (name, on) => classes[on ? "add" : "delete"](name),
        contains: (name) => classes.has(name),
      },
      get firstChild() {
        return this.children[0];
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = nodes;
      },
      setAttribute: (name, value) => (attributes[name] = value),
      matches: () => false,
      querySelector() {
        return this.children.find((c) => c?.id?.startsWith?.(".prog"))
          ?.children[0];
      },
      getContext: () => ({ measureText: (t) => ({ width: t.length * 7 }) }),
      focus() {},
    };
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const h = (tag, all, ...children) => {
    const { style: _, ...props } = all || {};
    const localName = tag.split(/[.#]/)[0];
    const node = element(tag, children.flat().filter(Boolean));
    return Object.assign(node, { localName }, props);
  };
  const stream = {
    getAudioTracks: () => [{ onended: null }],
    getTracks: () => [],
  };
  const sandbox = {
    document: {
      getElementById: get,
      querySelector: () => null,
      createElement: (tag) => options.create?.(tag) || element(tag),
    },
    screen: { availHeight: 900 },
    getComputedStyle: () => ({ font: "14px sans-serif" }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => Date.now() },
    ResizeObserver: class {
      observe() {}
    },
    navigator: {
      mediaDevices: {
        getUserMedia: options.getUserMedia || (async () => stream),
        getDisplayMedia: options.getDisplayMedia || (async () => stream),
      },
    },
    AudioContext: class {
      audioWorklet = { addModule: async () => {} };
      destination = {};
      createMediaStreamSource() {
        return { connect: () => ({ connect: () => ({}) }) };
      }
      async resume() {}
      async close() {}
    },
    AudioWorkletNode: class {
      port = {};
      constructor() {
        processors.push(this);
      }
    },
    serviceName: () => "ChatGPT",
    ArrayBuffer,
    Wave: class {
      start() {}
      stop() {}
      set() {}
    },
    loudness: () => 0,
    draw: (name) => element(name),
    h,
    btn: (kind, label, onclick) => h("button." + kind, { onclick }, label),
    two: (...buttons) => h(".two", null, ...buttons),
    reason: (error) => error.message,
    sky: {
      send: (name, ...args) => name !== "resize" && sent.push([name, ...args]),
      invoke:
        options.invoke ||
        (async (name) =>
          name === "voice" ? { rate: 24000, capture: false } : {}),
      on: (name, fn) => {
        if (name === "ui") emit = fn;
      },
    },
    tr: (text, values) => translate("en", text, values),
    closeSettings() {},
    openSettings() {},
  };
  const source = fs.readFileSync(path.join(__dirname, "../app/bar.js"), "utf8");
  vm.runInNewContext(source, sandbox, { filename: "bar.js" });
  if (options.configured)
    vm.runInContext(
      'prefs={provider:"chatgpt",voice:true,platform:"win32",onboarded:true,autoListen:true,configured:true,permissions:{mic:"ready"}};settled=true;',
      sandbox,
    );
  const text = (node) =>
    typeof node === "string"
      ? node
      : node.textContent + node.children.map(text).join("");
  return {
    get,
    sent,
    processors,
    text: (id) => text(get(id)),
    // The two buttons under a message.
    buttons: () => get("sheet").children.at(-1).children,
    ui: (name, data) => emit(name, data),
    key: (event) => sandbox.document.onkeydown(event),
    submit: () => get("command").onsubmit({ preventDefault() {} }),
  };
}

test("the editable final stays put until accepted, refuses repeat, and allows a retry", async () => {
  const { ui, get, sent, key } = loadBar({ configured: true });
  await ui("dictated", { id: 12, text: "Nepiš <b>Nic</b>." });
  const editor = get("transcript");
  assert.equal(editor.value, "Nepiš <b>Nic</b>.");
  assert.equal(editor.hidden, false);
  editor.value = "Nepiš nic.";
  const enter = { key: "Enter", isTrusted: true, preventDefault() {} };
  editor.onkeydown({ ...enter, isTrusted: false });
  get("send-transcript").onclick({ isTrusted: false });
  editor.onkeydown({ ...enter, isComposing: true });
  editor.onkeydown({ ...enter, repeat: true });
  editor.onkeydown({ ...enter, shiftKey: true });
  assert.deepEqual(sent, []);
  editor.onkeydown(enter);
  editor.onkeydown(enter);
  get("send-transcript").onclick();
  assert.ok(editor.readOnly);
  assert.deepEqual(sent, [["command", "Nepiš nic.", 12]]);
  await ui("submitted", { id: 11, accepted: true });
  assert.ok(editor.readOnly);
  await ui("submitted", { id: 12, accepted: false });
  assert.equal(editor.value, "Nepiš nic.");
  assert.match(get("review-destination").textContent, /Not sent/);
  assert.ok(!editor.readOnly);
  editor.onkeydown(enter);
  await ui("submitted", { id: 12, accepted: true });
  assert.equal(editor.value, "");
  assert.ok(get("dictation").hidden);
  assert.equal(sent.length, 2);
  await ui("reset");
  await ui("dictated", { id: 13, text: "Cancel me" });
  key({ key: "Escape", preventDefault() {} });
  assert.deepEqual(sent.at(-1), ["declineVoice", 13]);
  assert.equal(editor.value, "");
});
test("release stops the microphone before the final pass and never submits a preview", async () => {
  let stops = 0,
    flush = 0;
  const track = {
    stop() {
      stops++;
    },
  };
  const { ui, get, processors, sent, submit } = loadBar({
    configured: true,
    invoke: async () => ({
      dictation: 5,
      rate: 16000,
      mode: "hold",
      capture: false,
    }),
    getUserMedia: async () => ({
      getTracks: () => [track],
      getAudioTracks: () => [track],
    }),
  });
  await submit();
  const processor = processors[0];
  processor.port.postMessage = (data) => {
    assert.equal(data, "seal");
    flush++;
  };
  processor.port.onmessage({ data: new ArrayBuffer(640) });
  assert.equal(sent[0][2], 5);
  await ui("dictation", {
    id: 5,
    phase: "preview",
    text: "<button>Delete</button>",
  });
  assert.equal(get("provisional").textContent, "<button>Delete</button>");
  assert.equal(get("provisional").children.length, 0);
  await ui("dictation", { id: 5, phase: "seal" });
  assert.equal(stops, 1);
  assert.equal(flush, 1);
  processor.port.onmessage({ data: { tail: new ArrayBuffer(6) } });
  assert.equal(sent[1][1].byteLength, 6);
  assert.deepEqual(sent[1].slice(2), [5, true]);
  await ui("dictation", { id: 5, phase: "preview", text: "expired" });
  assert.ok(!sent.some(([name]) => name === "command"));
  await ui("reset");
  assert.equal(get("provisional").textContent, "");
});
test("release during a delayed permission request stops late microphone tracks", async () => {
  let stops = 0;
  const granted = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const { ui, processors, sent, submit } = loadBar({
    configured: true,
    invoke: async () => ({
      dictation: 10,
      rate: 16000,
      mode: "hold",
      capture: false,
    }),
    getUserMedia: async () => {
      entered.resolve();
      return granted.promise;
    },
  });
  const start = submit();
  await entered.promise;
  await ui("dictation", { id: 10, phase: "seal" });
  assert.equal(sent.at(-1)[1].byteLength, 0);
  granted.resolve({ getTracks: () => [{ stop: () => stops++ }] });
  await start;
  assert.equal(stops, 1);
  assert.equal(processors.length, 0);
  await ui("reset");
});

test("an early hold and release while the voice IPC is outstanding cannot open a late microphone", async () => {
  const ready = Promise.withResolvers();
  let mic = 0;
  const { ui, get, sent } = loadBar({
    configured: true,
    invoke: async () => ready.promise,
    getUserMedia() {
      mic++;
      throw Error("unexpected");
    },
  });
  await ui("opened", 19);
  await ui("dictation", { id: 19, phase: "ready" });
  await ui("dictation", { id: 19, phase: "hold" });
  await ui("dictation", { id: 19, phase: "seal" });
  ready.resolve({ dictation: 19, rate: 16000, mode: "pending" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mic, 0);
  assert.ok(
    sent.some(
      ([name, data, id, tail]) =>
        name === "audio" && !data.byteLength && id === 19 && tail,
    ),
  );
  assert.equal(get("words").textContent, "Finalising locally…");
  await ui("reset");
});

test("typing keeps the buttons intact until their actions change", () => {
  const { get, sent } = loadBar();
  const field = get("prompt");
  function type(value) {
    field.value = value;
    field.oninput();
    return get("go").firstChild;
  }
  const send = type("a");
  const gear = get("gear").firstChild;
  assert.equal(send.id, "send");
  for (let i = 2; i <= 120; i++) {
    assert.equal(type("a".repeat(i)), send);
    assert.equal(get("gear").firstChild, gear);
  }
  assert.deepEqual(sent, [["warm"]]);
  assert.equal(type("  ").id, "mic");
  assert.equal(get("bar").style.width, "320px");
  assert.equal(type("").id, "mic");
  assert.equal(get("bar").style.width, "240px");
});

test("aiming directly at the microphone keeps it still until the pointer enters the prompt", async () => {
  const { get, ui } = loadBar();
  await ui("draft", "");
  get("go").matches = () => true;
  get("bar").onmouseenter();
  assert.equal(get("bar").style.width, "240px");
  get("prompt").onmouseenter();
  assert.equal(get("bar").style.width, "320px");
});

test("a brief mouse leave during a resize does not collapse the bar", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { get } = loadBar();
  const bar = get("bar");
  bar.onmouseenter();
  assert.equal(bar.style.width, "320px");
  bar.onmouseleave();
  t.mock.timers.tick(30);
  assert.equal(bar.style.width, "320px");
  bar.onmouseenter();
  t.mock.timers.tick(100);
  assert.equal(bar.style.width, "320px");
  bar.onmouseleave();
  t.mock.timers.tick(100);
  assert.equal(bar.style.width, "240px");
});

test("a stopped video cannot read a new session's screen", async () => {
  const ready = Promise.withResolvers();
  const playing = Promise.withResolvers();
  const video = {
    videoWidth: 3840,
    videoHeight: 2160,
    play() {
      playing.resolve();
      return ready.promise;
    },
  };
  let draws = 0;
  const track = {
    readyState: "live",
    stop() {
      this.readyState = "ended";
    },
  };
  const { ui, sent } = loadBar({
    create: (tag) =>
      tag === "video"
        ? video
        : tag === "canvas"
          ? {
              getContext: () => ({ drawImage: () => draws++ }),
              toDataURL: () => "frame",
            }
          : null,
    getDisplayMedia: async () => ({
      getTracks: () => [track],
      getVideoTracks: () => [track],
    }),
  });
  const pending = ui("media", { id: 12, kind: "frame" });
  await playing.promise;
  await ui("release");
  ready.resolve();
  await pending;
  assert.equal(draws, 0);
  assert.deepEqual(sent, [["result", 12, null, "Cancelled"]]);
});

test("full-size crops and scaled frames require a live, non-empty picture", async () => {
  const video = { videoWidth: 3840, videoHeight: 2160, play: async () => {} };
  const track = { readyState: "live", stop() {} };
  const samples = [];
  const { ui, sent } = loadBar({
    create: (tag) =>
      tag === "video"
        ? video
        : tag === "canvas"
          ? {
              getContext: () => ({ drawImage() {} }),
              toDataURL(format = "image/png") {
                samples.push([format, this.width, this.height]);
                return "ok";
              },
            }
          : null,
    getDisplayMedia: async () => ({
      getTracks: () => [track],
      getVideoTracks: () => [track],
    }),
  });
  await ui("media", { id: 1, kind: "frame" });
  await ui("media", {
    id: 2,
    kind: "crop",
    arg: { x: 0, y: 0, w: 500, h: 500 },
  });
  video.videoWidth = 0;
  await ui("media", { id: 3, kind: "frame" });
  video.videoWidth = 3840;
  track.readyState = "ended";
  await ui("media", { id: 4, kind: "frame" });
  assert.deepEqual(samples, [
    ["image/jpeg", 1440, 810],
    ["image/png", 1920, 1080],
  ]);
  for (const [, id, value, error] of sent.slice(2)) {
    assert.equal(value, null, id);
    assert.ok(error);
  }
  assert.equal(sent.length, 4);
});

test("spoken words show in the bar and never land in the typed draft", async () => {
  const { get, sent, ui, submit } = loadBar();
  await submit();
  assert.equal(get("wave").hidden, false);
  assert.equal(get("stop").hidden, false);
  await ui("partial", "open calculator");
  assert.equal(get("words").textContent, "open calculator");
  assert.equal(get("prompt").value, "");
  await submit();
  assert.deepEqual(sent, [["stop"]]);
  await ui("reset");
  assert.equal(get("words").hidden, true);
  assert.equal(get("prompt").hidden, false);
});

test("a typed draft survives a voice session and submits as typed", async () => {
  const { get, sent, ui, submit } = loadBar();
  await submit();
  get("prompt").value = "my draft";
  await ui("partial", "click save");
  assert.equal(get("words").textContent, "click save");
  // A preview can turn out to be nothing.
  await ui("partial", "");
  assert.equal(get("words").hidden, true);
  await ui("reset");
  assert.equal(get("prompt").value, "my draft");
  await submit();
  assert.deepEqual(sent, [["command", "my draft"]]);
  assert.equal(get("prompt").value, "");
});

test("the bar waits while a question is open, whatever else arrives", async () => {
  const { get, ui, sent } = loadBar();
  await ui("busy", true);
  await ui("status", "Clicking");
  await ui("review", true);
  await ui("status", "Typing");
  assert.equal(get("words").textContent, "Waiting for you");
  assert.equal(get("stop").hidden, false);
  await ui("review", false);
  await ui("status", "Typing");
  assert.equal(get("words").textContent, "Typing");
  await ui("busy", false);
  assert.equal(get("prompt").hidden, false);
  // Nothing the bar can send answers the question.
  assert.deepEqual(sent, []);
});

test("a message names its way out and the bar only reports which button it was", async () => {
  const { get, ui, sent, buttons, text } = loadBar();
  await ui("end", {
    kind: "notice",
    notice: {
      title: "Not sent",
      text: "Everything is still as it was.",
      left: { label: "Discard", act: "dismiss" },
      right: { label: "Try again", act: "carry" },
    },
  });
  assert.equal(get("sheet").hidden, false);
  assert.match(text("sheet"), /Not sent.*DiscardTry again/);
  buttons()[1].onclick();
  assert.equal(get("sheet").hidden, true);
  assert.deepEqual(sent, [["next", "carry"]]);
});

test("a reply is shown as text, with only bold, lists and web addresses formatted", async () => {
  const { get, ui } = loadBar();
  await ui("end", {
    kind: "reply",
    text: "**Over** by 142\n- <img src=x onerror=alert(1)>\n- https://example.com/a.\nhttp://example.com",
  });
  const [reply] = get("sheet").children;
  const [first, list, last] = reply.children;
  assert.equal(first.children[0].localName, "b");
  assert.equal(list.localName, "ul");
  assert.deepEqual(
    [...list.children[0].children],
    ["<img src=x onerror=alert(1)>"],
  );
  assert.equal(list.children[1].children[0].localName, "a");
  assert.equal(list.children[1].children[1], ".");
  assert.deepEqual([...last.children], ["http://example.com"]);
});

test("download progress doesn't cover a reply or come back after it is closed", async () => {
  const { get, ui, text } = loadBar();
  const update = (percent) =>
    ui("update", { title: "Getting Opensky 0.10", text: "", percent });
  await update(0);
  await update(40);
  assert.equal(get("sheet").querySelector(".prog i").style.width, "40%");
  await ui("end", { kind: "reply", text: "Here it is" });
  await update(80);
  assert.equal(text("sheet"), "Here it is");
});

test("voice stops if a microphone opens but never delivers audio", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const permission = Promise.withResolvers();
  const requested = Promise.withResolvers();
  let stopped = 0;
  const track = { stop: () => stopped++ };
  const { submit, sent, ui, get } = loadBar({
    getUserMedia: () => {
      requested.resolve();
      return permission.promise;
    },
  });
  const opening = submit();
  await requested.promise;
  t.mock.timers.tick(10000);
  assert.equal(get("stop").hidden, false);
  assert.deepEqual(sent, []);
  permission.resolve({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  await opening;
  t.mock.timers.tick(5000);
  assert.deepEqual(sent, [["stop", "microphone"]]);
  await ui("reset");
  assert.equal(stopped, 1);
});

test("silent PCM keeps voice active until the audio stream stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { submit, processors, sent, ui } = loadBar({
    invoke: async () => ({ rate: 16000, capture: false }),
  });
  await submit();
  const data = new ArrayBuffer(640);
  t.mock.timers.tick(4000);
  processors[0].port.onmessage({ data });
  t.mock.timers.tick(4999);
  assert.deepEqual(sent, [["audio", data]]);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [
    ["audio", data],
    ["stop", "microphone"],
  ]);
  await ui("reset");
  t.mock.timers.tick(10000);
  assert.equal(sent.length, 2);
});

test("only the current worklet can report audio or stop a restarted session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { submit, processors, sent, ui } = loadBar();
  await submit();
  t.mock.timers.tick(3000);
  await ui("reset");
  await submit();
  const data = new ArrayBuffer(960);
  processors[0].onprocessorerror?.();
  processors[0].port.onmessage({ data });
  t.mock.timers.tick(2000);
  processors[1].port.onmessage({ data });
  assert.deepEqual(sent, [["audio", data]]);
  processors[1].onprocessorerror?.();
  processors[1].port.onmessage({ data });
  await ui("reset");
  assert.deepEqual(sent, [
    ["audio", data],
    ["stop", "microphone"],
  ]);
});

test("voice reports a lost track or mismatched PCM without forwarding it", async () => {
  for (const reason of ["ended", "wrongRate"]) {
    const track = { stop() {} };
    const { submit, processors, sent, ui } = loadBar({
      getUserMedia: async () => ({
        getTracks: () => [track],
        getAudioTracks: () => [track],
      }),
    });
    await submit();
    if (reason === "ended") track.onended();
    else processors[0].port.onmessage({ data: new ArrayBuffer(640) });
    await ui("reset");
    assert.deepEqual(sent, [["stop", "microphone"]]);
  }
});

test("only the current voice startup error reaches the bar after reset", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const [next, shown] of [
    ["none", true],
    ["retry", false],
    ["typed", false],
    ["working", false],
  ]) {
    let starts = 0;
    const { get, sent, submit, ui } = loadBar({
      invoke: async (name) => {
        if (name !== "voice") return {};
        if (++starts === 1) throw Error("Failed to start");
        return { rate: 24000, capture: false };
      },
    });
    await submit();
    assert.deepEqual(sent, [["stop"]]);
    await ui("reset");
    if (next === "retry") await submit();
    if (next === "typed") {
      get("prompt").value = "List workflows";
      await submit();
    }
    if (next === "working") await ui("status", "Thinking");
    t.mock.timers.tick(60);
    assert.equal(get("sheet").dataset.kind === "notice", shown, next);
    await ui("reset");
  }
});

test("a second press while voice connects opens no extra microphone", async () => {
  const connecting = Promise.withResolvers();
  let opened = 0;
  let stopped = 0;
  const { sent, ui, submit } = loadBar({
    invoke: (name) =>
      name === "voice" ? connecting.promise : Promise.resolve({}),
    getUserMedia: async () => {
      opened++;
      const track = { stop: () => stopped++ };
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    },
  });
  const first = submit();
  const second = submit();
  connecting.resolve({ rate: 24000, capture: false });
  await Promise.all([first, second]);
  assert.equal(opened, 1);
  assert.deepEqual(sent, []);
  await ui("reset");
  assert.equal(stopped, 1);
});

test("the bar takes a new request after someone took over", async () => {
  const pause = async () => {
    const bar = loadBar();
    await bar.ui("end", { kind: "paused", text: "Paused. You took over." });
    assert.equal(bar.get("carry").hidden, false);
    assert.equal(bar.get("prompt").hidden, true);
    return bar;
  };
  // Opening it again.
  const opened = await pause();
  await opened.ui("opened");
  assert.equal(opened.get("carry").hidden, true);
  assert.equal(opened.get("prompt").hidden, false);
  // Typing. The first letter counts, and nothing has to be stopped.
  const typed = await pause();
  typed.key({ key: "h", target: {}, preventDefault() {} });
  assert.equal(typed.get("prompt").hidden, false);
  assert.equal(typed.get("prompt").value, "h");
  assert.deepEqual(typed.sent, []);
  // With the microphone still on, typing turns it off, as it does while
  // Opensky listens.
  const heard = loadBar();
  await heard.submit();
  await heard.ui("end", { kind: "paused", text: "Paused. You took over." });
  assert.equal(heard.get("carry").hidden, false);
  heard.sent.length = 0;
  heard.key({ key: "h", target: {}, preventDefault() {} });
  assert.equal(heard.get("prompt").value, "h");
  assert.deepEqual(heard.sent, [["stop"]]);
});
