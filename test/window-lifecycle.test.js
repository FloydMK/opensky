const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const {
  Visibility,
  everywhere,
  letGo,
  mail,
  watchActiveWindow,
  onTop,
} = require("../app/visibility");

test("showing a window over full-screen apps keeps the Dock icon", () => {
  const calls = [];
  everywhere({ setVisibleOnAllWorkspaces: (...args) => calls.push(args) });
  assert.deepEqual(calls, [
    [true, { visibleOnFullScreen: true, skipTransformProcessType: true }],
  ]);
  // Without that option, macOS turns Opensky into an app without a Dock icon
  // each time a window is made. So nothing may call it directly.
  const folder = path.join(__dirname, "../app");
  const direct = fs
    .readdirSync(folder, { recursive: true })
    .filter((file) => file.endsWith(".js") && file !== "visibility.js")
    .filter((file) =>
      fs
        .readFileSync(path.join(folder, file), "utf8")
        .includes("setVisibleOnAllWorkspaces"),
    );
  assert.deepEqual(direct, []);
});

function fakeWindow() {
  let destroyed = false;
  let visible = true;
  let focused = false;
  const assertAlive = () => {
    if (destroyed) throw new TypeError("Object has been destroyed");
  };
  return {
    isDestroyed: () => destroyed,
    isVisible: () => {
      assertAlive();
      return visible;
    },
    isFocused: () => {
      assertAlive();
      return focused;
    },
    getBounds: () => {
      assertAlive();
      return { x: 0, y: 0, width: 480, height: 94 };
    },
    hide: () => {
      assertAlive();
      visible = false;
    },
    showInactive: () => {
      assertAlive();
      visible = true;
    },
    setFocused: (value) => {
      focused = value;
    },
    destroy: () => {
      destroyed = true;
    },
  };
}

test("a protected bar stays visible throughout reads and unrelated input", async () => {
  const win = fakeWindow();
  const events = [];
  win.setContentProtection = (on) => events.push(on);
  win.hide = () => assert.fail("bar flickered");
  const bar = new Visibility(
    win,
    () => {
      events.push("verify");
      return true;
    },
    () => assert.fail("unexpected delay"),
  );
  for (let i = 0; i < 10; i++) {
    await bar.clearFor(null, (hidden) => assert.equal(hidden, false));
    await bar.clearFor({ x: 480, y: 20 }, (hidden) =>
      assert.equal(hidden, false),
    );
  }
  assert.deepEqual(events, [true, ...Array(10).fill("verify")]);
});

test("a click under the bar holds it aside through nested and concurrent reads", async () => {
  const win = fakeWindow();
  const started = Promise.withResolvers();
  const read = Promise.withResolvers();
  const bar = new Visibility(
    win,
    () => true,
    async () => {},
  );
  const action = bar.clearFor({ x: 479, y: 93 }, async (hidden) => {
    assert.ok(hidden && !win.isVisible());
    await bar.clearFor(null, () => assert.ok(!win.isVisible()));
    assert.ok(!win.isVisible());
    started.resolve();
    return read.promise;
  });
  await started.promise;
  await assert.rejects(
    bar.clearFor(null, () => {
      throw Error("failed");
    }),
    /failed/,
  );
  assert.ok(!win.isVisible());
  read.resolve("sent once");
  assert.equal(await action, "sent once");
  assert.ok(win.isVisible() && !win.isFocused());
  assert.equal(bar.parked, false);
});

test("an unverified exclusion hides only for the read and respects takeover", async () => {
  const win = fakeWindow();
  let allowed = true;
  const bar = new Visibility(
    win,
    () => {
      if (allowed) return true;
      throw Error("unavailable");
    },
    async () => {},
  );
  await bar.clearFor(null, () => assert.ok(win.isVisible()));
  allowed = false;
  await assert.rejects(
    bar.clearFor(null, (hidden) => {
      assert.ok(hidden && !win.isVisible());
      throw Error("interrupted");
    }),
    /interrupted/,
  );
  assert.ok(win.isVisible());
  win.setFocused(true);
  await assert.rejects(
    bar.clearFor(null, () => assert.fail("read")),
    /took control/,
  );
  assert.ok(win.isVisible());
  win.setFocused(false);
  win.hide();
  await bar.clearFor(null, () => assert.ok(!win.isVisible()));
  assert.ok(!win.isVisible());
});

test("Stop cancels a late input and a stale read cannot restore the next action", async () => {
  const win = fakeWindow();
  const gate = Promise.withResolvers();
  const bar = new Visibility(
    win,
    () => false,
    () => gate.promise,
  );
  const late = bar.clearFor({ x: 24, y: 20 }, () => assert.fail("late click"));
  bar.restore();
  const next = bar.clearFor(null, () => {
    bar.forget();
    return "stale";
  });
  gate.resolve();
  await assert.rejects(late, /Cancelled/);
  await assert.rejects(next, /Cancelled/);
  assert.ok(!win.isVisible());
});

test("marks sent before the overlay has loaded arrive in order, including Stop", () => {
  const { Overlay } = require("../app/visibility");
  const win = fakeWindow();
  const page = new EventEmitter();
  const events = [];
  page.send = (name, data) => events.push(data?.action ?? name);
  win.setContentProtection = () => {};
  let verified = true;
  const layer = new Overlay(
    win,
    () => ({}),
    () => verified,
    mail(page),
  );
  layer.draw({ action: "pointer", x: 5, y: 10 });
  layer.draw({ action: "tap" });
  assert.equal(layer.needsFade(), false);
  verified = false;
  assert.equal(layer.needsFade(), true);
  layer.clear();
  assert.deepEqual(events, []);
  page.emit("did-finish-load");
  assert.deepEqual(events, ["pointer", "tap", "clear"]);
  assert.ok(!win.isVisible());
});

test("repeated moves reuse the visible, protected window", () => {
  const { Overlay } = require("../app/visibility");
  const win = fakeWindow();
  win.hide();
  const log = [];
  const show = win.showInactive;
  win.showInactive = () => {
    log.push("show");
    show();
  };
  win.setBounds = () => log.push("bounds");
  win.setContentProtection = (on) => log.push(on);
  win.webContents = { send: (channel) => log.push(channel) };
  const layer = new Overlay(
    win,
    () => ({}),
    () => {
      assert.ok(win.isVisible());
      log.push("verify");
      return true;
    },
  );
  for (let i = 0; i < 30; ++i) layer.draw({ action: "pointer", x: i });
  assert.equal(layer.excluded, true);
  assert.deepEqual(log.slice(0, 4), ["bounds", true, "show", "verify"]);
  assert.deepEqual(log.slice(4), Array(30).fill("mark"));
  log.length = 0;
  layer.clear();
  layer.clear();
  assert.deepEqual(log, [false, "clear"]);
  assert.equal(layer.excluded, false);
  log.length = 0;
  layer.draw({ action: "label" });
  layer.draw({ action: "box" });
  assert.deepEqual(log, ["bounds", "show", "mark", "mark"]);
  log.length = 0;
  assert.equal(layer.clear(true), true);
  assert.ok(win.isVisible());
  layer.draw({ action: "label" });
  assert.deepEqual(log, ["clear", "mark"]);
  layer.clear();
  assert.ok(!win.isVisible());
  layer.draw({ action: "pointer" });
  layer.clear(true);
  assert.ok(
    !win.isVisible(),
    "A protected pointer must not be held for a label",
  );
  win.destroy();
  layer.clear();
  layer.draw({ action: "tap" });
});

test("capture exclusion is checked on each new pointer appearance", () => {
  const { Overlay } = require("../app/visibility");
  const win = fakeWindow();
  win.setContentProtection = () => {};
  win.setBounds = () => {};
  win.webContents = { send() {} };
  let protectedNow = true;
  const layer = new Overlay(
    win,
    () => ({}),
    () => protectedNow,
  );
  layer.draw({ action: "pointer" });
  assert.ok(layer.excluded);
  layer.clear();
  protectedNow = false;
  layer.draw({ action: "pointer" });
  assert.ok(!layer.excluded && layer.pointing);
});

test("Windows first paint after voice startup keeps the target focused", () => {
  const win = fakeWindow();
  const visibility = new Visibility(win);
  win.hide();
  visibility.showOnReady(assert.fail, true, "win32");
  assert.ok(win.isVisible());
  assert.ok(!win.isFocused());
  assert.ok(visibility.park());
  visibility.restore();
  win.setFocused(true);
  assert.equal(visibility.park(), false);
});

test("first paint never reveals a Windows bar already parked for capture", () => {
  const win = fakeWindow();
  const visibility = new Visibility(win);
  assert.ok(visibility.park());
  visibility.showOnReady(assert.fail, true, "win32");
  assert.ok(!win.isVisible());
  visibility.restore();
  assert.ok(win.isVisible());
});

test("ordinary Windows launches and other platforms still activate the bar", () => {
  for (const [platform, listening] of [
    ["win32", false],
    ["darwin", true],
    ["linux", true],
  ]) {
    const win = fakeWindow();
    const visibility = new Visibility(win);
    visibility.showOnReady(() => win.setFocused(true), listening, platform);
    assert.ok(win.isFocused());
  }
});

test("the bar really gives the keyboard back on Windows", () => {
  const calls = [];
  const focus = (window) => calls.push(window);
  // Windows can say the bar still has the keyboard after another window got it.
  // Every typed request would then pause as if the person had taken over.
  const win = fakeWindow();
  win.blur = () => {};
  win.setFocused(true);
  const { hide } = win;
  win.hide = () => (hide(), win.setFocused(false));
  assert.equal(letGo(win, "notes", focus, "win32"), true);
  assert.equal(win.isFocused(), false);
  assert.equal(win.isVisible(), true);
  assert.deepEqual(calls, ["notes", "notes"]);
  // No flicker when blur was enough, and none on a Mac.
  for (const platform of ["win32", "darwin"]) {
    const other = fakeWindow();
    other.setFocused(true);
    other.blur = () => platform === "win32" && other.setFocused(false);
    other.hide = () => assert.fail("The bar disappeared");
    assert.equal(letGo(other, null, focus, platform), false);
  }
  // A bar already hidden for a screenshot stays hidden.
  const parked = fakeWindow();
  parked.blur = () => {};
  parked.hide();
  parked.setFocused(true);
  assert.equal(letGo(parked, null, focus, "win32"), false);
  assert.equal(parked.isVisible(), false);
});
test("review reveals only a parked bar and preserves focus takeover", () => {
  const win = fakeWindow();
  const visibility = new Visibility(win);
  win.hide();
  visibility.review(true);
  assert.equal(win.isVisible(), false);
  win.showInactive();
  visibility.review(false);
  assert.equal(win.isVisible(), true);
  assert(visibility.park());
  visibility.review(true);
  assert(win.isVisible());
  assert(!win.isFocused());
  visibility.review(false);
  assert(!win.isVisible());
  visibility.review(true);
  win.setFocused(true);
  visibility.review(false);
  assert(win.isVisible());
  assert(win.isFocused());
  win.destroy();
  assert.doesNotThrow(() => visibility.review(false));
});

test("Visibility.park ignores a destroyed window instead of throwing", () => {
  const win = fakeWindow();
  const visibility = new Visibility(win);
  assert.equal(visibility.park(), true);
  visibility.restore();
  win.destroy();
  assert.equal(visibility.park(), false);
  assert.doesNotThrow(() => visibility.restore());
});

test("watchActiveWindow polls unfocused live windows and stops safely on destroy or stop()", async () => {
  const win = fakeWindow();
  let reads = 0;
  const stop = watchActiveWindow(
    win,
    () => {
      reads++;
    },
    10,
  );
  await delay(35);
  assert.ok(reads >= 1);

  win.setFocused(true);
  const whileFocused = reads;
  await delay(30);
  assert.equal(reads, whileFocused);

  win.setFocused(false);
  win.destroy();
  await delay(30);
  assert.equal(reads, whileFocused);
  stop();
});

test("watchActiveWindow cleanup stops polling immediately", async () => {
  const win = fakeWindow();
  let reads = 0;
  const stop = watchActiveWindow(
    win,
    () => {
      reads++;
    },
    10,
  );
  stop();
  await delay(30);
  assert.equal(reads, 0);
});

test("what the app says before the bar can listen arrives once it can", () => {
  const got = [];
  const page = new EventEmitter();
  page.send = (...args) => got.push(args);
  const send = mail(page);
  // The bar can be painted, and shown, before its scripts run.
  send("ui", "offer", { title: "Opensky asks less now" });
  send("ui", "opened");
  assert.deepEqual(got, []);
  page.emit("did-finish-load");
  send("ui", "busy", true);
  assert.deepEqual(got, [
    ["ui", "offer", { title: "Opensky asks less now" }],
    ["ui", "opened"],
    ["ui", "busy", true],
  ]);
});

test("Windows keeps Opensky above a full-screen app, not behind the taskbar", () => {
  // Electron puts every level below this one behind the taskbar.
  for (const [platform, level] of [
    ["win32", "pop-up-menu"],
    ["darwin", "floating"],
    ["linux", "floating"],
  ]) {
    const calls = [];
    onTop({ setAlwaysOnTop: (...args) => calls.push(args) }, platform);
    assert.deepEqual(calls, [[true, level]]);
  }
});
