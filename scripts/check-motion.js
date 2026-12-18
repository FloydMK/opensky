// Run with node scripts/start.js scripts/check-motion.js.
// Only the two local renderers run. No desktop capture, providers or input.
const { app, BrowserWindow, ipcMain, screen, session } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
app.setPath(
  "userData",
  fs.mkdtempSync(path.join(os.tmpdir(), "opensky-motion-")),
);
const file = (name) => path.join(__dirname, "../app", name);

async function view(name, bounds) {
  const special =
    name === "overlay" && fs.existsSync(file("overlay-preload.js"));
  const win = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    show: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    resizable: false,
    webPreferences: {
      preload: file(special ? "overlay-preload.js" : "preload.js"),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  win.setIgnoreMouseEvents(true);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  await win.loadFile(file(name + ".html"));
  return win;
}

function trajectory() {
  const x = innerWidth * 0.75;
  const y = innerHeight * 0.7;
  movePointer({ x: 750, y: 700, slow: false });
  // Seek both the entrance animation and the movement on the same timeline.
  const animations = peak.getAnimations();
  const positions = [0, 20, 50, 100, 150, 200, 220].map((time) => {
    for (const effect of animations) {
      effect.pause();
      effect.currentTime = time;
    }
    const matrix = new DOMMatrixReadOnly(getComputedStyle(peak).transform);
    return Math.round(Math.hypot(matrix.e - x, matrix.f - y));
  });
  return { positions, animations: animations.length };
}

// Measure the actual outline and screen matrix, including the compressed
// midpoint of a tap. The cursor body must point back onto the display.
function checkEdges() {
  const targets = [0, 1, 500, 999, 1000];
  const pixel = (n, extent) =>
    Math.min(extent - 1, Math.round((n * extent) / 1000));
  let worst = 0,
    outside = 0,
    samples = 0;
  for (const x of targets)
    for (const y of targets) {
      movePointer({ x, y, instant: true });
      const path = peak.querySelector("path");
      const length = path.getTotalLength();
      for (const tapping of [false, true]) {
        if (tapping) {
          tapPointer();
          for (const fx of path.ownerSVGElement.getAnimations()) {
            fx.pause();
            fx.currentTime = 100;
          }
        }
        const m = path.getScreenCTM();
        const tip = new DOMPoint(68, 26).matrixTransform(m);
        worst = Math.max(
          worst,
          Math.hypot(
            tip.x - pixel(x, innerWidth),
            tip.y - pixel(y, innerHeight),
          ),
        );
        for (let i = 0; i <= 64; ++i) {
          const p = path.getPointAtLength((i * length) / 64).matrixTransform(m);
          outside = Math.max(
            outside,
            -p.x,
            p.x - innerWidth,
            -p.y,
            p.y - innerHeight,
          );
        }
        ++samples;
      }
    }
  return { samples, worst, outside };
}

function stream(sections) {
  // A long formatted reply, followed by short updates to its last paragraph.
  const lines = Array.from(
    { length: sections },
    (_, i) =>
      "**Section " +
      i +
      "** See https://example.com/" +
      i +
      " for details.\n- First\n- Second\n",
  );
  const prefix = lines.join("");
  const timings = [];
  let text = prefix + "Working";
  showReply(text);
  const first = document.querySelector(".reply").firstChild;
  void panel.offsetHeight;
  for (let i = 0; i < 120; ++i) {
    text += " next";
    const start = performance.now();
    showReply(text);
    // Include layout, even if the browser could batch it. The benchmark
    // stops before paint, IPC, model inference or network activity.
    void panel.offsetHeight;
    timings.push(performance.now() - start);
  }
  const current = document.querySelector(".reply");
  const stable = first === current.firstChild;
  const correct = current.isEqualNode(reply(text));
  return {
    stable,
    correct,
    total: Number(timings.reduce((a, b) => a + b, 0).toFixed(2)),
  };
}

function typePrompt() {
  input.value = "";
  input.oninput();
  void panel.offsetHeight;
  const start = performance.now();
  for (let i = 0; i < 120; ++i) {
    input.value += i % 8 ? "a" : "b";
    input.oninput();
    void panel.offsetHeight;
  }
  const total = Number((performance.now() - start).toFixed(2));
  const valid = input.value.length === 120 && $("go").title === "Send";
  input.value = "";
  input.oninput();
  return { total, valid };
}

function compareReplies() {
  const examples = [
    "Title\n- First\n- Second\n\n- Third\n1. A\n2. B\n# Heading\n   \nEnd",
    "  - one\n  - **two**\n\n• three\n- four\n5) final",
    "See https://example.com/a.\nA **long** reply\nمرحبا\nSnímek",
    "a\n123. list\n  \n### title\n##\n#  a\n    *   abc\n----\nhttps://example.com/a?b=1",
    "<b>literal</b>\n**title**\n - \n- more\nhttps://example.org",
  ];
  for (const example of examples) {
    for (const chunk of [1, 2, 5, 13]) {
      for (let i = 0; i < example.length + chunk; i += chunk) {
        const text = example.slice(0, i);
        showReply(text);
        if (!document.querySelector(".reply").isEqualNode(reply(text)))
          throw Error(
            "Stream and complete rendering differ at " + JSON.stringify(text),
          );
      }
    }
  }
  return true;
}

async function check() {
  session.defaultSession.setPermissionRequestHandler((_, __, answer) =>
    answer(false),
  );
  session.defaultSession.setDisplayMediaRequestHandler((_, answer) =>
    answer({}),
  );
  ipcMain.handle("settings", () => ({
    language: "en",
    locale: "en",
    steadyBar: true,
    platform: process.platform,
  }));
  const main = screen.getPrimaryDisplay();
  const target = screen
    .getAllDisplays()
    .sort(
      (a, b) => b.size.width * b.scaleFactor - a.size.width * a.scaleFactor,
    )[0];
  console.log(
    "Test display",
    target.size,
    target.scaleFactor,
    target.displayFrequency,
    "primary:",
    target.id === main.id,
  );
  const overlay = await view("overlay", target.bounds);
  const result = await overlay.webContents.executeJavaScript(
    "(" + trajectory + ")()",
  );
  console.log("Pointer distance from target (DIP)", result);
  const edges = await overlay.webContents.executeJavaScript(
    "(" + checkEdges + ")()",
  );
  console.log("Pointer edges and tap (DIP)", edges);
  assert.ok(edges.samples === 50 && edges.worst <= 0.5 && edges.outside < 2);
  const bar = await view("bar", { ...target.bounds, width: 400, height: 360 });
  assert.ok(
    await bar.webContents.executeJavaScript("(" + compareReplies + ")()"),
  );
  for (const sections of [3, 80]) {
    const times = [];
    for (let i = 0; i < 8; ++i) {
      const sample = await bar.webContents.executeJavaScript(
        "(" + stream + ")(" + sections + ")",
      );
      if (i) times.push(sample.total);
      assert.ok(sample.correct && sample.stable);
    }
    times.sort((a, b) => a - b);
    console.log("120 streamed updates incl. layout (ms)", {
      sections,
      times,
      median: times[3],
    });
  }
  await bar.webContents.executeJavaScript("closeSheet();refresh();0");
  const times = [];
  for (let i = 0; i < 8; ++i) {
    const sample = await bar.webContents.executeJavaScript(
      "(" + typePrompt + ")()",
    );
    assert.ok(sample.valid);
    if (i) times.push(sample.total);
  }
  times.sort((a, b) => a - b);
  console.log("120 prompt updates incl. layout (ms)", {
    times,
    median: times[3],
  });
  assert.ok(
    result.positions.every((d) => d <= 74),
    "The pointer must start near its target",
  );
  assert.ok(result.positions.at(-1) <= 1);
}
setTimeout(() => app.exit(1), 30000).unref();
app
  .whenReady()
  .then(check)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
