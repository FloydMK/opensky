// Windows integration test. Launch via node scripts/start.js scripts/check-voice.js.
// Use real renderer, worklet, key store, IPC and session state. Replace all
// providers, devices, system shortcuts and desktop actions before app startup.
const {
  app,
  BrowserWindow,
  globalShortcut,
  desktopCapturer,
  shell,
  session,
  safeStorage,
  ipcMain,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { setTimeout: wait } = require("node:timers/promises");
const assert = require("node:assert/strict");
if (process.platform !== "win32" || process.arch !== "x64") {
  console.log("The optional voice profile requires Windows x64.");
  app.exit(0);
  return;
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-voice-test-"));
app.setPath("userData", dir);
process.argv.push("--login");
app.commandLine.appendSwitch("mute-audio");
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("disable-background-networking");
app.getPreferredSystemLanguages = () => ["en-GB"];
for (const name of Object.keys(process.env))
  if (/^(OPENSKY_|OPENAI_|CODEX_)|API_KEY$/.test(name))
    delete process.env[name];
const profile = path.join(dir, "preferences.json");
fs.writeFileSync(
  profile,
  JSON.stringify({
    onboarded: true,
    automaticUpdates: false,
    provider: "chatgpt",
    voice: true,
    asksLess: true,
    autoListen: true,
    localVoice: true,
    language: "auto",
    reviewMode: "matters",
    show: "taskbar",
    steadyBar: true,
  }),
);
const prefs = () => JSON.parse(fs.readFileSync(profile, "utf8"));
const unexpected = [];
function denied() {
  unexpected.push("external access");
  throw Error("Unexpected network, action or system prompt");
}
global.fetch = denied;
require("node:tls").connect = denied;
require("node:http").request = require("node:https").request = denied;
require("node:net").createConnection = denied;
const sockets = [];
const fakeKey = "sk-proj-" + "x".repeat(36);
const caption = "Můžeme pokračovat česky, or switch to English.";
const chunk = Buffer.alloc(24000).toString("base64");
let delayStart = false;
const realtimeTranscripts = [];
const cloudTurns = [];
const projectKey = "test-project-" + "x".repeat(36);
const lead = "Do poznámek napiš ";
const suffix = "the deadline is next Friday a nic neposílej.";
class SonioxMock extends EventEmitter {
  constructor(options) {
    super();
    assert.equal(options.headers.Authorization, "Bearer " + projectKey);
    assert.equal(options.followRedirects, false);
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.bytes = 0;
    cloudTurns.push(this);
    setImmediate(() => {
      if (!this.readyState) {
        this.readyState = 1;
        this.emit("open");
      }
    });
  }
  send(data, { binary }) {
    if (!this.start) {
      assert.equal(binary, false);
      this.start = JSON.parse(data);
      assert.deepEqual(this.start, {
        model: "stt-rt-v6",
        audio_format: "pcm_s16le",
        num_channels: 1,
        sample_rate: 16000,
        language_hints: ["cs", "en"],
        enable_endpoint_detection: false,
      });
    } else if (binary) {
      assert.ok(
        Buffer.isBuffer(data) &&
          data.length <= 640 &&
          data.length &&
          !this.ended,
      );
      this.bytes += data.length;
      if (this.bytes === 5120)
        this.answer({
          tokens: [
            { text: lead, is_final: true },
            { text: "the deadline is next Thursday", is_final: false },
          ],
        });
    } else {
      assert.equal(data, "");
      assert.ok(!this.ended);
      this.ended = true;
    }
  }
  answer(data) {
    this.emit("message", Buffer.from(JSON.stringify(data)), false);
  }
  complete() {
    assert.ok(this.ended);
    this.answer({ tokens: [{ text: suffix, is_final: true }] });
    this.answer({ tokens: [], finished: true });
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close();
  }
}
class Socket extends EventEmitter {
  constructor(url, options) {
    super();
    if (url === "wss://stt-rt.eu.soniox.com/transcribe-websocket")
      return new SonioxMock(options);
    assert.equal(options.headers.Authorization, "Bearer " + fakeKey);
    this.isLive = url === "wss://api.openai.com/v1/live/sessions";
    assert.ok(
      this.isLive ||
        /^wss:\/\/api\.openai\.com\/v1\/realtime\?model=gpt-realtime-2\.1(-mini)?$/.test(
          url,
        ),
    );
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.input = 0;
    this.silent = 0;
    sockets.push(this);
    setImmediate(() => {
      if (!this.readyState) {
        this.readyState = 1;
        this.emit("open");
      }
    });
  }
  event(event) {
    setImmediate(() =>
      this.emit("message", Buffer.from(JSON.stringify(event))),
    );
  }
  send(raw) {
    const e = JSON.parse(raw);
    switch (e.type) {
      case "session.start":
      case "session.update":
        this.session = e.session;
        if (!delayStart)
          this.event({
            type: this.isLive ? "session.started" : "session.updated",
            session: e.session,
          });
        return;
      case "session.input_audio.append":
      case "input_audio_buffer.append": {
        const bytes = Buffer.from(e.audio, "base64");
        if (bytes.length !== 960) return denied();
        this.input++;
        this.silent = bytes.some((x) => x) ? 0 : this.silent + 1;
        if (this.input === 7) {
          if (this.isLive) {
            this.event({
              type: "session.output_transcript.delta",
              delta: caption,
            });
            this.event({ type: "session.output_audio.delta", delta: chunk });
          } else {
            this.event({ type: "input_audio_buffer.speech_started" });
            if (!this.session.tools.length)
              this.event({ type: "input_audio_buffer.committed" });
          }
        }
        return;
      }
      case "conversation.item.create": {
        if (
          this.session?.tools?.length !== 1 ||
          e.item.content?.[0]?.type !== "input_image" ||
          !e.item.content[0].image_url.startsWith("data:image/")
        )
          return denied();
        this.images = (this.images || 0) + 1;
        return;
      }
      case "response.create": {
        const response = {
          id: "synthetic-reply",
          metadata: e.response.metadata,
          status: "completed",
          output: [],
        };
        this.event({ type: "response.created", response });
        this.event({
          type: "response.output_audio.delta",
          delta: chunk,
          response_id: response.id,
          item_id: "audio-item",
          content_index: 0,
        });
        this.event({
          type: "response.output_audio_transcript.delta",
          response_id: response.id,
          delta: caption,
        });
        this.event({ type: "response.done", response });
        return;
      }
      case "session.close":
        this.event({ type: "session.closed" });
        return;
      default:
        denied();
    }
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close();
  }
}
require("ws");
require.cache[require.resolve("ws")].exports = Socket;
shell.openExternal = denied;
desktopCapturer.getSources = denied;
const keys = new Map();
Object.assign(globalShortcut, {
  register(key, fn) {
    keys.set(key, fn);
    return true;
  },
  unregister: (key) => keys.delete(key),
  unregisterAll: () => keys.clear(),
  isRegistered: (key) => keys.has(key),
});
let down = false;
const driver = require("../app/native");
Object.assign(driver, {
  shortcutHeld: () => down,
  enterHeld: () => false,
  active: () => undefined,
  focus: () => false,
  click: denied,
  move: denied,
  screenshot: denied,
  press: denied,
  type: denied,
  scroll: denied,
  typing: () => false,
  pressing: () => false,
  clicks: () => 0,
  strokes: () => 0,
});
// Stub the OS accessibility provider. The synthetic canvas has no controls.
Object.assign(require("../app/controls/guard").Guard.prototype, {
  saw() {},
  async observe(_frame, share) {
    assert.equal(share, false);
    return "";
  },
});
const word = "Zkontroluj prosím pull request pro OpenSky.";
const draft = "Zkontroluj prosím pull request";
const edits = [],
  decoded = [];
require("../app/fluid-engine").bundledFluid = () => ({
  async start() {},
  close() {},
  async decode(bytes, signal) {
    const preview = down;
    decoded.push({ length: bytes.length, preview });
    await wait(55);
    signal.throwIfAborted();
    return preview ? draft : word;
  },
});
let tap = 0;
Object.assign(require("../app/codex"), {
  Server: class {
    async account() {
      return false;
    }
    close() {}
  },
  Subscription: class extends require("../app/codex").Subscription {
    constructor(key, callbacks) {
      super(
        key,
        callbacks,
        class {
          close() {}
        },
      );
      assert.match(
        callbacks.preferences,
        /Czech and English.*ambiguous, reply in Czech/,
      );
      assert.deepEqual(callbacks.language, ["cs", "en"]);
      const original = this.speech.useLocalTranscription.bind(this.speech);
      this.speech.useLocalTranscription = (...args) => {
        tap++;
        return original(...args);
      };
    }
    async start() {}
    async ask(text, audio, pending) {
      if (audio && pending) {
        assert.equal(Buffer.from(audio.split(",")[1], "base64").length, 44);
        realtimeTranscripts.push(
          await this.speech.transcript(
            audio,
            pending.controller.signal,
            pending,
          ),
        );
        return this.done("Synthetic voice reply");
      }
      edits.push(text);
      this.done("Synthetic reply");
    }
    // Keep the real 16 kHz audio, interrupt and cleanup paths.
  },
});
let played = 0;
const submissions = [];
ipcMain.on("command", (_, text, id) =>
  submissions.push({ length: text.length, id }),
);
ipcMain.on("played", (_, id, serial, ms) => {
  if (serial > 0 && ms > 0) played++;
});
let displayHandler;
app.whenReady().then(() => {
  const s = session.defaultSession;
  s.setDisplayMediaRequestHandler = (handler) => {
    displayHandler = handler;
  };
  s.webRequest.onBeforeRequest(({ url }, callback) => {
    const cancel = /^https?:|^wss?:/i.test(url);
    if (cancel) unexpected.push("network");
    callback({ cancel });
  });
  s.setPermissionRequestHandler((web, permission, callback) => callback(false));
});
require("../app/main");
async function verify() {
  const until = async (test, what) => {
    for (let i = 0; i < 220; i++) {
      if (await test()) return;
      await wait(25);
    }
    throw Error("Timeout waiting for " + what);
  };
  let bar;
  await until(
    () =>
      (bar = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith("bar.html"),
      )),
    "bar",
  );
  const content = bar.webContents;
  const deniedDisplay = async () => {
    const result = await new Promise((resolve) =>
      displayHandler({ frame: content.mainFrame }, resolve),
    );
    assert.equal(result, null);
    assert.deepEqual(unexpected, []);
  };
  const run = (code) => content.executeJavaScript(code, true);
  async function check(code) {
    try {
      await until(() => run(code), code);
    } catch (e) {
      console.error(
        "Synthetic transport",
        sockets.map((s) => ({
          live: s.isLive,
          input: s.input,
          session: !!s.session,
          state: s.readyState,
        })),
        unexpected.length,
        played,
      );
      console.error(
        "Synthetic bar state",
        await run(
          'JSON.stringify({mode,voice,audioReady,ready:!!prefs?.fluidVoice,page,said,hint,notice:$("sheet").innerText})',
        ),
      );
      throw e;
    }
  }
  await check("typeof prefs!=='undefined' && prefs?.shortcut && settled");
  assert.ok(!bar.isVisible());
  assert.equal(await run("prefs.fluidVoice"), true);
  assert.equal(await run("voice"), false);
  assert.equal(sockets.length, 0);
  if (typeof safeStorage.encryptString === "function") {
    // The existing provider stores keys in Electron's older format.
    const old = safeStorage.encryptString(fakeKey).toString("base64");
    assert.equal(
      await require("../app/voice-call").voiceKey(
        { secret: old },
        safeStorage,
        () => undefined,
      ),
      fakeKey,
    );
    console.log("Legacy OpenAI key format read using the async Windows store");
  }
  // A test web page may only create its own oscillator. There is no hardware
  // microphone, display, clipboard, host key event or audible output involved.
  await run(`
    window.tracks=[];
    window.displayAttempts=0;
    window.generators=[];
    navigator.mediaDevices.getDisplayMedia=async()=>{displayAttempts++;throw Error("No display access");};
    navigator.mediaDevices.getUserMedia=async()=>{
      const ctx=new AudioContext(),dest=ctx.createMediaStreamDestination(),osc=ctx.createOscillator();
      window.testTone=osc;if(!window.quiet)osc.connect(dest);osc.start();await ctx.resume();
      tracks.push(dest.stream.getAudioTracks()[0]);generators.push(ctx);
      return dest.stream;
    };
    true
  `);
  const shortcut = keys.get(await run("prefs.shortcut"));
  assert.equal(typeof shortcut, "function");
  let hasFocus = true;
  bar.setOpacity(0);
  bar.isFocused = () => hasFocus;
  bar.blur = () => {};
  bar.showInactive = () => bar.show();
  const click = async (selector) => {
    const css = JSON.stringify(selector);
    await check("document.querySelector(" + css + ")?.offsetWidth > 0");
    await run(
      "document.querySelector(" + css + ').scrollIntoView({block:"nearest"})',
    );
    await wait(100);
    const pos = await run(
      "(()=>{const r=document.querySelector(" +
        css +
        ").getBoundingClientRect();return {x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2)}})()",
    );
    for (const type of ["mouseDown", "mouseUp"])
      content.sendInputEvent({ type, ...pos, button: "left", clickCount: 1 });
    await wait(45);
  };
  const key = (name) => {
    for (const type of ["keyDown", "keyUp"])
      content.sendInputEvent({ type, keyCode: name });
  };
  async function picture(name) {
    await wait(275);
    const geometry = await run(`(()=>{
      const r=panel.getBoundingClientRect();
      return {x:r.x,y:r.y,width:r.width,height:r.height,iw:innerWidth,ih:innerHeight,
      overflow:panel.scrollWidth-panel.clientWidth};
    })()`);
    assert.ok(
      geometry.width <= geometry.iw + 1 &&
        geometry.height <= geometry.ih + 1 &&
        geometry.overflow <= 1,
      JSON.stringify(geometry),
    );
    if (process.argv.includes("--pictures")) {
      // Capture only the synthetic bar's own pixels, never the desktop.
      const image = await content.capturePage();
      assert.ok(!image.isEmpty());
      fs.writeFileSync(path.join(dir, name + ".png"), image.toPNG(), {
        flag: "wx",
      });
    }
  }
  // Exercise the real picker, IPC, settings file and keyboard with a
  // disposable profile. No user microphone or desktop is needed.
  bar.show();
  await run("openSettings('language')");
  const search = async (value) => {
    await run(`(() => {
      const field = document.querySelector(".language-page .find");
      field.focus();
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event("input"));
    })()`);
  };
  const pairCheck = async (first, second) => {
    await check(`prefs.language===${JSON.stringify(first)} &&
      prefs.secondaryLanguage===${JSON.stringify(second)} && !document.querySelector('.language-page[aria-busy]')`);
    const saved = prefs();
    assert.equal(saved.language, first);
    assert.equal(saved.secondaryLanguage, second);
    assert.equal(saved.reviewMode, "matters");
    assert.equal(saved.provider, "chatgpt");
  };
  await check('page==="language" && document.activeElement.matches(".find")');
  assert.equal(await run('$("language-second").disabled'), true);
  await picture("language-auto");
  await search("cestina");
  key("Enter");
  await pairCheck("cs");
  assert.equal(await run("input.lang"), "cs");
  await click("#language-second");
  await search("cestina");
  assert.equal(
    await run('$("language-options").querySelectorAll(".md").length'),
    0,
  );
  await search("en");
  key("Down");
  await check('document.activeElement.matches("#language-options .md")');
  // Chromium activates a focused button on the Enter character event.
  for (const type of ["keyDown", "char", "keyUp"])
    content.sendInputEvent({ type, keyCode: type === "char" ? "\r" : "Enter" });
  await pairCheck("cs", "en");
  assert.equal(await run("input.lang"), "");
  await check(
    '$("language-hint").textContent.includes("Czech") && prefs.fluidVoice',
  );
  await picture("languages");
  await click("#language-swap");
  await pairCheck("en", "cs");
  await check(
    '$("language-hint").textContent.includes("English") && prefs.fluidVoice',
  );
  await click("#language-swap");
  await pairCheck("cs", "en");
  await click("#language-second");
  await click("#language-options .md");
  await pairCheck("cs");
  await click("#language-first");
  await click("#language-options .md");
  await pairCheck("auto");
  await click("#language-pair-cs-en");
  await pairCheck("cs", "en");
  assert.equal(
    await run(
      'sky.invoke("set","language",["en","en"]).then(()=>false,()=>true)',
    ),
    true,
  );
  await pairCheck("cs", "en");
  assert.equal(
    await run('sky.invoke("settings").then(x=>x.secondaryLanguage)'),
    "en",
  );
  await run("settingsBack()");
  await check(
    'page==="voice" && document.querySelector(\'[data-page="language"]\').textContent.includes("English")',
  );
  await picture("voice-languages");
  await run("closeSettings()");
  assert.equal(await run("tracks.length"), 0);
  assert.equal(sockets.length, 0);
  down = true;
  shortcut();
  await check("localVoice?.held && localVoice.preview");
  await run('sky.invoke("set","language",["en","cs"]).then(()=>true)');
  down = false;
  await check(
    '!voice && !stream && !context && !localVoice && !reviewId && mode==="idle"',
  );
  await pairCheck("en", "cs");
  assert.equal(await run("tracks.at(-1).readyState"), "ended");
  await wait(120);
  assert.equal(await run("!!reviewId"), false);
  assert.equal(edits.length, 0);
  await run('sky.invoke("set","language",["cs","en"]).then(()=>true)');
  await pairCheck("cs", "en");
  console.log(
    "Language search, keyboard, order, removal, preset, validation, saved settings and cancellation during dictation passed",
  );
  async function hold() {
    down = true;
    shortcut();
    await check("localVoice?.held && audioReady && localVoice.preview");
    assert.equal(await run('$("provisional").textContent'), draft);
    assert.equal(await run("context.sampleRate"), 16000);
    await deniedDisplay();
    await picture("preview");
    down = false;
    await check('mode==="draft" && !voice && !stream && !context');
    await deniedDisplay();
    assert.equal(await run("editor.value"), word);
    assert.equal(await run("tracks.at(-1).readyState"), "ended");
    assert.equal(edits.length, 0);
    assert.equal(sockets.length, 0);
  }
  await hold();
  await picture("review");
  await run('$("send-transcript").click()');
  assert.equal(submissions.length, 0);
  await run('sky.send("command",editor.value,reviewId)');
  await wait(60);
  assert.equal(submissions.length, 1);
  assert.equal(edits.length, 0);
  assert.equal(await run('mode==="draft"'), true);
  submissions.length = 0;
  key("Escape");
  await check('mode==="idle" && !reviewId && !editor.value');
  assert.equal(edits.length, 0);
  down = true;
  shortcut();
  await check("localVoice?.held && localVoice.preview");
  down = false;
  await check('mode==="draft"');
  assert.ok(decoded.at(-1).length > decoded.at(-2).length);
  await run(
    'editor.value="Please confirm the date of the meeting."; editor.focus()',
  );
  hasFocus = false;
  key("Enter");
  await check(
    'mode==="draft" && !editor.readOnly && $("review-destination").textContent.includes("Ask ChatGPT") && $("review-destination").textContent.includes("Not sent")',
  );
  assert.equal(edits.length, 0);
  hasFocus = true;
  await wait(100);
  key("Enter");
  await until(() => edits.length, "accepted draft");
  assert.equal(submissions.length, 2);
  assert.equal(submissions[0].id, submissions[1].id);
  assert.deepEqual(edits, ["Please confirm the date of the meeting."]);
  await run('sky.send("stop");closeSheet();window.quiet = true');
  await check('!busy && !voice && mode==="idle"');
  down = false;
  shortcut();
  await check("audioReady && !!localVoice && !localVoice.held");
  assert.equal(tap, 1);
  assert.equal(sockets.length, 0);
  await run("window.quiet=false");
  await click("#talk");
  await check('page==="conversation" && !voice && !localVoice');
  assert.equal(await run("tracks.at(-1).readyState"), "ended");
  assert.equal(await run('!!$("start-call")'), false);
  console.log(
    "Quiet launch, tap, held preview, final, Escape, rejected and edited Enter passed",
  );
  const sneaky =
    'sky.invoke("conversation",{model:"gpt-realtime-2.1",speaker:"marin",minutes:5,control:true}).then(()=>false,()=>true)';
  assert.equal(await run(sneaky), true);
  assert.equal(
    await run('sky.invoke("voiceKey",null).then(()=>false,()=>true)'),
    true,
  );
  await click('[data-page="voiceKey"]');
  await check('page==="voiceKey"');
  assert.equal(await run('$("voice-key").type'), "password");
  await picture("key");
  await run(
    '$("voice-key").value=' +
      JSON.stringify(fakeKey) +
      ';$("voice-key").dispatchEvent(new Event("input"));true',
  );
  await click("#save-voice-key");
  await check('prefs.openaiVoice.saved && page==="conversation"');
  assert.ok(prefs().voiceSecret && !JSON.stringify(prefs()).includes(fakeKey));
  assert.equal(
    await run('JSON.stringify(prefs).includes("voiceSecret")'),
    false,
  );
  await run('$("start-call").click()');
  assert.equal(sockets.length, 0);
  console.log(
    "No scripted starts, no unprompted key changes, encrypted project key and redacted preferences passed",
  );
  // This is the actual isolated preload and main process. The only speech
  // source is the oscillator above. No service receives test audio or keys.
  const priorOpenAI = prefs().voiceSecret;
  await run('openSettings("voice")');
  await click('[data-page="soniox"]');
  await check('page==="soniox" && $("soniox-key").type==="password"');
  await picture("soniox-key");
  await run(
    '$("soniox-key").value=' +
      JSON.stringify(projectKey) +
      ';$("soniox-key").dispatchEvent(new Event("input"));$("soniox-save").click();sky.send("sonioxControl","enable");true',
  );
  await wait(60);
  assert.equal(prefs().sonioxSecret, undefined);
  await click("#soniox-save");
  await check(
    'prefs.soniox.saved && !prefs.soniox.enabled && !!$("soniox-enable")',
  );
  assert.equal(prefs().voiceSecret, priorOpenAI);
  assert.ok(
    prefs().sonioxSecret && !JSON.stringify(prefs()).includes(projectKey),
  );
  assert.equal(
    await run('JSON.stringify(prefs).includes("sonioxSecret")'),
    false,
  );
  await run('$("soniox-enable").click()');
  await wait(40);
  assert.equal(prefs().sonioxVoice, undefined);
  assert.equal(cloudTurns.length, 0);
  await click("#soniox-enable");
  await check(
    'prefs.soniox.enabled && !prefs.fluidVoice && !!$("soniox-disable")',
  );
  assert.equal(prefs().sonioxRegion, "eu");
  await picture("soniox-enabled");
  await run("settingsBack()");
  await check('!$("settings").textContent.includes("never saved or sent")');
  await picture("soniox-options");
  await run("closeSettings()");
  for (const automatic of [true, false]) {
    assert.equal(
      await run('sky.invoke("voice",' + automatic + ").then(x=>!!x)"),
      false,
    );
  }
  assert.equal(cloudTurns.length, 0);
  const localCount = decoded.length;
  down = true;
  shortcut();
  await check(
    'localVoice?.held && localVoice.soniox && localVoice.preview?.includes("Thursday")',
  );
  assert.equal(await run('$("words").textContent.includes("Soniox EU")'), true);
  assert.equal(cloudTurns.length, 1);
  assert.equal(await run("context.sampleRate"), 16000);
  await deniedDisplay();
  assert.equal(
    await run('$("provisional").firstElementChild.textContent'),
    lead.trim(),
  );
  await picture("soniox-preview");
  down = false;
  await until(() => cloudTurns[0].ended, "held Soniox EOF");
  assert.equal(await run("tracks.at(-1).readyState"), "ended");
  assert.equal(await run("!!reviewId"), false);
  cloudTurns[0].complete();
  await check('mode==="draft" && !voice && !stream && !context');
  assert.equal(await run("editor.value"), lead + suffix);
  assert.equal(cloudTurns[0].readyState, 3);
  assert.equal(edits.length, 1);
  await picture("soniox-review");
  key("Escape");
  await check('!reviewId && !editor.value && mode==="idle"');
  assert.equal(edits.length, 1);
  down = false;
  shortcut();
  await check(
    "voice && localVoice?.soniox && !localVoice.held && localVoice.preview",
  );
  assert.equal(cloudTurns.length, 2);
  await run("window.testTone.disconnect()");
  await until(() => cloudTurns[1].ended, "voice turn EOF");
  assert.deepEqual(realtimeTranscripts, []);
  cloudTurns[1].complete();
  await until(() => realtimeTranscripts.length === 1, "final voice transcript");
  assert.deepEqual(realtimeTranscripts, [lead + suffix.slice(0, -1)]);
  await click("#stop");
  await check("!voice && !stream && !localVoice");
  await run("closeSheet()");
  await click("#go");
  await check("localVoice?.soniox && localVoice.preview");
  assert.equal(cloudTurns.length, 3);
  await click("#stop");
  await check("!voice && !stream && !localVoice");
  assert.equal(cloudTurns[2].readyState, 3);
  cloudTurns[2].answer({
    finished: true,
    tokens: [{ text: "late", is_final: true }],
  });
  assert.equal(realtimeTranscripts.length, 1);
  down = true;
  shortcut();
  await check("localVoice?.held && localVoice.preview");
  down = false;
  await until(() => cloudTurns.at(-1).ended, "aborted hold EOF");
  cloudTurns.at(-1).answer({ error_code: 401, error_message: projectKey });
  await check(
    '!reviewId && !localVoice && !voice && !stream && hint.includes("Soniox")',
  );
  assert.ok(
    !(await run('document.body.innerText+" "+hint')).includes(projectKey),
  );
  assert.equal(decoded.length, localCount);
  assert.equal(sockets.length, 0);
  assert.equal(cloudTurns.length, 4);
  assert.equal(edits.length, 1);
  await run('openSettings("conversation")');
  console.log(
    "Soniox EU encrypted opt-in, tap, physical mic, held review, Stop, Esc and interrupted finalisation passed",
  );

  await picture("menu");
  const modelButton = (n) => ".mds .md:nth-child(" + n + ")";
  for (const [index, model] of [
    "gpt-live-1.1",
    "gpt-realtime-2.1",
    "gpt-realtime-2.1-mini",
  ].entries()) {
    if (index) {
      await click("#talk");
      await check('page==="conversation" && $("call-access").hidden');
      await click(modelButton(2));
      assert.equal(await run('$("call-access").ariaChecked'), "false");
      await click("#call-access");
      assert.equal(await run('$("call-access").ariaChecked'), "true");
      if (index === 1) await picture("share");
      await click(modelButton(1));
      await click(modelButton(index + 1));
      assert.equal(await run('$("call-access").ariaChecked'), "false");
    }
    const before = played;
    await click("#start-call");
    await check("conversation?.player && audioReady && !busy");
    assert.equal(await run("conversation.model"), model);
    assert.equal(await run("conversation.control"), false);
    assert.equal(await run("context.sampleRate"), 24000);
    assert.equal(
      await run('$("caption").lastElementChild.lastChild.data'),
      caption,
    );
    await until(() => played > before, "playback progress");
    const ws = sockets.at(-1);
    assert.match(
      ws.session.instructions,
      /Czech and English.*ambiguous, reply in Czech/,
    );
    if (!index) {
      ws.event({ type: "session.input_transcript.delta", delta: "Prosím " });
      ws.event({
        type: "session.output_transcript.delta",
        delta: " Go ahead.",
      });
      ws.event({ type: "session.input_transcript.delta", delta: "anglicky." });
      await check('$("caption").textContent.includes("Prosím anglicky.")');
      assert.equal(
        await run('$("caption").firstElementChild.lastChild.data'),
        caption + " Go ahead.",
      );
      await picture("call");
      for (let i = 0; i < 20; i++)
        ws.event({
          type: "session.output_transcript.delta",
          delta: "<b>text</b> ".repeat(30),
        });
      await check('$("caption").childElementCount>=9');
      assert.equal(await run('$("caption").querySelectorAll("b").length'), 0);
      await run('$("caption").scrollTop=0');
      ws.event({
        type: "session.output_transcript.delta",
        delta: "Next words",
      });
      await check('$("caption").textContent.includes("Next words")');
      assert.equal(await run('$("caption").scrollTop'), 0);
    }
    assert.ok(!ws.session.tools?.length);
    await deniedDisplay();
    await click("#call-mute");
    await until(() => ws.silent >= 4, "silent PCM");
    assert.equal(await run("tracks.at(-1).enabled"), false);
    await click("#call-mute");
    await until(() => ws.silent === 0, "resumed PCM");
    await run(
      'sky.send("next","retry");sky.send("command","other input");true',
    );
    assert.equal(await run(sneaky), true);
    if (index === 0) keys.get("Escape")();
    else await click("#stop");
    await check(
      '!conversation && !voice && !stream && !context && mode==="idle"',
    );
    assert.equal(await run("tracks.at(-1).readyState"), "ended");
    await until(() => ws.readyState === 3, "closed transport");
    assert.equal(edits.length, 1);
    assert.equal(prefs().provider, "chatgpt");
    assert.equal(prefs().reviewMode, "matters");
    assert.equal(sockets.length, index + 1);
    console.log(
      model,
      "startup, IPC audio, captions, playback, mute, resume and stop passed",
    );
  }
  await click("#talk");
  await check('page==="conversation"');
  delayStart = true;
  const count = await run("tracks.length");
  await click("#start-call");
  await until(() => sockets.length === 4, "synthetic delay");
  await click("#stop");
  await until(() => sockets.at(-1).readyState === 3, "cancelled startup");
  sockets.at(-1).event({ type: "session.started", session: { id: "late" } });
  await check("!voice && !conversation && !busy");
  assert.equal(await run("tracks.length"), count);
  assert.equal(await run("displayAttempts"), 0);
  delayStart = false;
  await run(`
    window.testCanvas=document.createElement("canvas");
    window.testCanvas.width=320;window.testCanvas.height=180;
    navigator.mediaDevices.getDisplayMedia=async()=>{
      displayAttempts++;
      const mock=testCanvas.captureStream(12);
      tracks.push(mock.getVideoTracks()[0]);
      const brush=testCanvas.getContext("2d");
      brush.fillStyle="#235";
      window.paint=setInterval(()=>brush.fillRect(0,0,320,180),70);
      return mock;
    }; true`);
  await click("#talk");
  await click(modelButton(2));
  await click("#call-access");
  await click("#start-call");
  await check("audioReady && conversation?.control && busy");
  const shared = sockets.at(-1);
  assert.equal(shared.session.tools.length, 1);
  assert.match(
    shared.session.instructions,
    /Czech and English.*ambiguous, reply in Czech/,
  );
  await deniedDisplay();
  await wait(400);
  assert.equal(await run("displayAttempts"), 0);
  assert.equal(
    await run('sky.invoke("settings").then(x=>x.reviewMode)'),
    "all",
  );
  assert.equal(prefs().reviewMode, "matters");
  // Simulate Windows handing focus back to the original target.
  hasFocus = false;
  shared.event({ type: "input_audio_buffer.committed" });
  await check("conversation?.player && !busy && !display");
  hasFocus = true;
  await run("clearInterval(paint)");
  assert.equal(shared.images, 1);
  assert.equal(await run("displayAttempts"), 1);
  await deniedDisplay();
  await picture("shared-call");
  await click("#stop");
  await check("!voice && !conversation");
  assert.equal(
    await run('sky.invoke("settings").then(x=>x.reviewMode)'),
    "matters",
  );
  console.log(
    "Screen mode sends only one synthetic canvas after speech, then releases capture and restores prior approvals",
  );
  await click("#talk");
  await click('[data-page="voiceKey"]');
  assert.equal(cloudTurns.length, 4);
  await click("#remove-voice-key");
  await check('page==="conversation" && !prefs.openaiVoice.saved');
  assert.equal(prefs().voiceSecret, undefined);
  assert.ok(prefs().sonioxSecret);
  await run('openSettings("soniox")');
  await click("#soniox-disable");
  await check(
    "!prefs.soniox.enabled && prefs.fluidVoice && prefs.soniox.saved",
  );
  // Never silently resume cloud dictation when coming back from a language
  // which uses a different speech path.
  await click("#soniox-enable");
  await check("prefs.soniox.enabled");
  await run('sky.invoke("set","language","fr").then(()=>true)');
  assert.equal(prefs().sonioxVoice, undefined);
  await run('sky.invoke("set","language",["cs","en"]).then(()=>true)');
  await run('openSettings("soniox")');
  await check("prefs.soniox.saved && !prefs.soniox.enabled");
  await click("#soniox-remove");
  await check('!prefs.soniox.saved && !!$("soniox-key")');
  assert.equal(prefs().sonioxSecret, undefined);
  assert.equal(prefs().sonioxVoice, undefined);
  assert.equal(prefs().sonioxRegion, undefined);
  await run("closeSettings()");
  shortcut();
  await check("audioReady && !!localVoice");
  await click("#stop");
  await check("!voice && !stream");
  assert.equal(sockets.length, 5);
  assert.equal(await run("displayAttempts"), 1);
  assert.equal(await run('tracks.every(t=>t.readyState==="ended")'), true);
  await run("Promise.all(generators.map(c=>c.close())).then(()=>true)");
  assert.deepEqual(unexpected, []);
  console.log(
    "Connection cancellation, key removal and return to local voice passed. No provider, hardware microphone, screen capture or desktop action.",
  );
  if (process.argv.includes("--pictures"))
    console.log("Synthetic bar only", path.basename(dir));
}
setTimeout(() => {
  console.error("Integration timeout");
  app.exit(1);
}, 50000).unref();
app
  .whenReady()
  .then(verify)
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e);
      app.exit(1);
    },
  );
