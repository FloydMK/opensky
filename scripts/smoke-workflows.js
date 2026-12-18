const assert = require("node:assert/strict");
const { ipcMain, screen, systemPreferences } = require("electron");
const { Guard } = require("../app/controls/guard");

// Exercise the real command handler, including the post-action read. Supply
// synthetic frames and intercept input before submitting any scroll command.
module.exports = async function testReplay({
  bar,
  overlay,
  driver,
  send,
  check,
}) {
  const original = {
    scroll: driver.scroll,
    move: driver.move,
    focus: driver.focus,
    enterHeld: driver.enterHeld,
    waitForEnterRelease: driver.waitForEnterRelease,
    isFocused: bar.isFocused,
    map: Guard.prototype.map,
    send: bar.webContents.send,
    cursor: screen.getCursorScreenPoint,
    trusted: systemPreferences.isTrustedAccessibilityClient,
  };
  const scrolls = [];
  let frame = 0;
  try {
    driver.scroll = (dy) => scrolls.push(dy);
    driver.move = () => assert.fail("unexpected pointer movement");
    Guard.prototype.map = async () => [];
    if (process.platform === "darwin")
      systemPreferences.isTrustedAccessibilityClient = () => true;
    // Move during the first scroll's result check. Starting a new action
    // batch for the next scroll would accept the new position as its origin.
    screen.getCursorScreenPoint = () => ({ x: frame >= 2 ? 180 : 100, y: 100 });
    bar.webContents.send = function (channel, event, data) {
      if (channel !== "ui" || event !== "media")
        return original.send.apply(this, arguments);
      assert.equal(data.kind, "frame");
      const sender = bar.webContents;
      ipcMain.emit(
        "result",
        { sender, senderFrame: sender.mainFrame },
        data.id,
        "synthetic frame " + ++frame,
      );
    };
    // With no other foreground window, Windows can leave the bar focused.
    // Labels still display, but a mixed workflow must stop before any input.
    driver.focus = () => {};
    bar.isFocused = () => true;
    // send() uses requestSubmit(), without a physical keypress. Test
    // both paths explicitly so an unrelated Enter on the host desktop
    // cannot decide which branch the replay exercises.
    if (process.platform === "win32") driver.enterHeld = () => false;
    await send('save workflow visual ["label Ready"]');
    await check('said==="Saved visual"');
    if (process.platform === "win32") {
      let interrupted = false;
      driver.enterHeld = () => true;
      driver.waitForEnterRelease = async (options) => {
        interrupted = options.interrupted();
        if (interrupted) throw Error("Paused · You took control");
      };
      await send("run workflow visual");
      await check('mode==="paused" && said==="Paused. You took over."');
      assert.equal(interrupted, true);
      driver.enterHeld = () => false;
      driver.waitForEnterRelease = original.waitForEnterRelease;
    }
    await send("run workflow visual");
    await check('said==="Workflow complete"');
    await send('save workflow mixed ["label Ready","scroll down"]');
    await check('said==="Saved mixed"');
    await send("run workflow mixed");
    await check('mode==="paused" && said==="Paused. You took over."');
    assert.equal(frame, 0);
    assert.deepEqual(scrolls, []);
    bar.isFocused = original.isFocused;
    console.log("Retained focus allows labels and blocks mixed workflows");
    await send('save workflow twice ["scroll down","scroll down"]');
    await check('said==="Saved twice"');
    if (process.platform === "win32") {
      bar.showInactive();
      bar.isFocused = () => false;
    }
    await send("run workflow twice");
    if (process.platform === "linux") {
      await check('mode==="paused" && said==="Paused. You took over."');
      assert.deepEqual(scrolls, [600]);
      assert.equal(frame, 2);
    } else {
      await check('said==="Workflow complete"');
      assert.deepEqual(scrolls, [600, 600]);
      if (process.platform === "win32") {
        assert.ok(bar.isVisible() && overlay.isVisible());
        assert.ok(
          await overlay.webContents.executeJavaScript(
            'document.querySelectorAll(".pointer.instant").length === 1',
          ),
        );
        console.log(
          "The bar and blue pointer are visible after positionless scrolling",
        );
      }
    }
    console.log("A moving mouse pauses a workflow only on Linux");
  } finally {
    driver.scroll = original.scroll;
    driver.move = original.move;
    driver.focus = original.focus;
    if (process.platform === "win32") {
      driver.enterHeld = original.enterHeld;
      driver.waitForEnterRelease = original.waitForEnterRelease;
    }
    bar.isFocused = original.isFocused;
    Guard.prototype.map = original.map;
    screen.getCursorScreenPoint = original.cursor;
    bar.webContents.send = original.send;
    if (process.platform === "darwin")
      systemPreferences.isTrustedAccessibilityClient = original.trusted;
  }
};
