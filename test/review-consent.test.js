const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");

// The actual approval handlers, with an isolated clock and no OS shortcuts.
function open(hand = false) {
  const ipcMain = new EventEmitter();
  let elapsed = 0,
    panel,
    key,
    answer,
    shortcuts = 0;
  class Window extends EventEmitter {
    constructor() {
      super();
      panel = this;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        setWindowOpenHandler() {},
        send() {},
      });
    }
    getBounds() {
      return {};
    }
    setBounds() {}
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    showInactive() {}
    async loadFile() {}
    isDestroyed() {
      return !!this.closed;
    }
    destroy() {
      this.closed = true;
    }
  }
  const electron = {
    BrowserWindow: Window,
    ipcMain,
    globalShortcut: {
      register(_name, listener) {
        key = listener;
        return true;
      },
      unregister() {},
    },
  };
  const path = require.resolve("../app/controls/review");
  const load = createRequire(path);
  const api = compileFunction(
    readFileSync(path, "utf8") + "\nreturn module.exports;",
    ["require", "module", "performance", "__dirname"],
  )(
    (name) => (name === "electron" ? electron : load(name)),
    { exports: {} },
    { now: () => 1 + elapsed },
    require("node:path").dirname(path),
  );
  const controller = new AbortController();
  const decision = api.approve(
    {
      step: { action: "type", text: "Draft" },
      hand,
      signal: controller.signal,
    },
    (s) => s,
    {
      display: { workArea: { x: 0, y: 0, width: 1200, height: 900 } },
      listen(opts) {
        answer = opts.answer;
        return { close() {} };
      },
      onShortcut() {
        shortcuts++;
      },
    },
  );
  const event = {
    sender: panel.webContents,
    senderFrame: panel.webContents.mainFrame,
  };
  const emit = (name, value) => ipcMain.emit("opensky:" + name, event, value);
  emit("painted", 200);
  return {
    decision,
    pending: api.reviewing,
    key,
    answer,
    read: () => emit("read"),
    click: (value) => emit("review", value),
    at: (time) => {
      elapsed = time;
    },
    shortcuts: () => shortcuts,
    cancel: () => controller.abort(),
  };
}

for (const method of ["click", "key", "answer"]) {
  test(
    "approval by " + method + " waits for reading and a settled question",
    async (t) => {
      const view = open();
      t.after(view.cancel);
      view.read();
      view.at(399);
      view[method](true);
      assert(view.pending());
      assert.equal(view.shortcuts(), 0);
      view.at(400);
      view[method](true);
      assert(!view.pending());
      assert.equal(await view.decision, true);
      assert.equal(view.shortcuts(), method === "key" ? 1 : 0);
    },
  );
}
test("a shortcut cannot approve unread details and speech cannot approve a manual question", async (t) => {
  const view = open(true);
  t.after(view.cancel);
  view.at(900);
  view.key();
  assert(view.pending());
  view.read();
  view.answer(true);
  assert(view.pending());
  view.key();
  assert.equal(await view.decision, true);
  assert.equal(view.shortcuts(), 1);
});
test("refusal, Stop and cancellation take effect before the reading pause ends", async () => {
  for (const refuse of [
    (v) => v.click(false),
    (v) => v.click("stop"),
    (v) => v.answer(false),
    (v) => v.cancel(),
  ]) {
    const view = open();
    refuse(view);
    assert(!view.pending());
    view.at(800);
    view.key();
    assert.equal(view.shortcuts(), 0);
    assert.equal(await view.decision, false);
  }
});
