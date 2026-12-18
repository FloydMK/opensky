const { setTimeout: wait } = require("node:timers/promises");

function confirmed(check) {
  try {
    return check?.() === true;
  } catch {
    return false;
  }
}

// Only restore a window we parked ourselves. User-initiated hides take priority.
class Visibility {
  constructor(win, checkExclusion, delay = wait) {
    this.win = win;
    this.checkExclusion = checkExclusion;
    this.delay = delay;
    if (checkExclusion) {
      // Protect the bar before the first paint. Verify the visible handle on
      // every read, including after a display change or a failed request.
      try {
        win.setContentProtection(true);
      } catch {}
    }
  }
  // Automatic listening can hand focus back before the first paint on Windows.
  showOnReady(activate, listening, platform = process.platform) {
    if (platform !== "win32" || !listening) return activate();
    if (!this.parked && !this.win.isDestroyed() && !this.win.isVisible())
      this.win.showInactive();
  }
  covers(point) {
    if (this.win.isDestroyed() || !this.win.isVisible()) return false;
    if (!point) return true;
    const b = this.win.getBounds();
    return (
      point.x >= b.x &&
      point.y >= b.y &&
      point.x < b.x + b.width &&
      point.y < b.y + b.height
    );
  }
  park(point) {
    if (!this.covers(point) || this.win.isFocused()) return false;
    this.parked = true;
    this.win.hide();
    return true;
  }
  // On Windows a protected bar can stay on screen. Only step aside for an
  // input directly under it or when Windows cannot exclude it from capture.
  // A nested target check must not bring the bar back over a pending click.
  async clearFor(point, run, captureBounds) {
    if (this.win.isDestroyed()) throw Error("Cancelled");
    if (!this.pending) {
      if (!this.covers(point)) return run(false);
      const protectedNow = confirmed(this.checkExclusion);
      if (!point) {
        if (protectedNow) return run(false);
        if (captureBounds) {
          const b = this.win.getBounds();
          const d = captureBounds();
          if (
            b.x >= d.x + d.width ||
            b.x + b.width <= d.x ||
            b.y >= d.y + d.height ||
            b.y + b.height <= d.y
          )
            return run(false);
        }
      }
      if (!this.park(point)) throw Error("Paused · You took control");
      this.pending = { users: 0, protectedNow };
    }
    const ticket = this.pending;
    ++ticket.users;
    const check = () => {
      if (
        ticket !== this.pending ||
        this.win.isDestroyed() ||
        this.win.isVisible()
      )
        throw Error("Cancelled");
    };
    try {
      await (ticket.ready ??= this.delay(35));
      check();
      // Rechecking a protected target can reuse the latest clean frame.
      const result = await run(!!point || !ticket.protectedNow);
      check();
      return result;
    } finally {
      if (!--ticket.users && this.pending === ticket) this.restore();
    }
  }
  forget() {
    this.parked = false;
    this.pending = null;
  }
  // Temporarily reveal a bar we hid for capture. Hide it again before
  // rechecking the target, unless the user has taken focus.
  review(visible) {
    if (!this.parked || this.win.isDestroyed()) return;
    if (this.win.isVisible() === visible) return;
    if (visible) this.win.showInactive();
    else if (!this.win.isFocused()) this.win.hide();
  }
  restore() {
    if (!this.parked) return;
    this.forget();
    if (!this.win.isDestroyed() && !this.win.isVisible())
      this.win.showInactive();
  }
}

// Change native window state only at the start and end of an appearance.
// In particular, a run of pointer movements should only update the renderer.
class Overlay {
  constructor(
    win,
    bounds,
    excluded,
    send = (...args) => win.webContents.send(...args),
  ) {
    this.win = win;
    this.bounds = bounds;
    this.checkExclusion = excluded;
    this.unprotected = 0;
    this.send = send;
    this.pointing = this.excluded = false;
  }
  needsFade() {
    if (!this.pointing || this.win.isDestroyed() || !this.win.isVisible())
      return false;
    const wasExcluded = this.excluded;
    this.excluded = confirmed(this.checkExclusion);
    if (wasExcluded && !this.excluded) ++this.unprotected;
    return !this.excluded;
  }
  draw(mark) {
    const win = this.win;
    if (win.isDestroyed()) return false;
    const hidden = !win.isVisible();
    if (hidden) win.setBounds(this.bounds());
    const entering = mark.action === "pointer" && (!this.pointing || hidden);
    if (entering) {
      this.excluded = false;
      try {
        win.setContentProtection(true);
      } catch {}
      this.pointing = true;
    }
    if (hidden) win.showInactive();
    // Probe the actual visible window, never a guess made on startup.
    // If Windows cannot confirm it, keep the opacity fallback for captures.
    if (entering && this.checkExclusion && this.needsFade()) ++this.unprotected;
    this.send("mark", mark);
    return true;
  }
  clear(replacingLabel = false) {
    const win = this.win;
    if (win.isDestroyed()) return;
    if (!this.pointing && !win.isVisible()) return;
    if (replacingLabel && !this.pointing) {
      // Avoid tearing down and reallocating a full 4K surface for each label.
      this.send("clear");
      return true;
    }
    win.hide();
    if (this.pointing) {
      try {
        win.setContentProtection(false);
      } catch {}
    }
    this.pointing = this.excluded = false;
    this.send("clear");
  }
}

// On every desktop and over full-screen apps. By default this also turns a Mac
// app into one without a Dock icon, each time. Opensky's windows are panels,
// which macOS shows over full-screen apps either way.
function everywhere(win) {
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
}

// Above other windows. Windows puts the usual level right behind the taskbar,
// which a full-screen window pushes down, and Opensky would go down with it.
function onTop(win, platform = process.platform) {
  win.setAlwaysOnTop(true, platform === "win32" ? "pop-up-menu" : "floating");
}

function watchActiveWindow(win, onActive, intervalMs = 200) {
  const timer = setInterval(() => {
    if (win.isDestroyed()) {
      clearInterval(timer);
      return;
    }
    if (!win.isFocused()) onActive();
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Give the keyboard back to the window people came from. Windows can leave the
// bar focused after both steps, and Opensky would take that for a takeover.
function letGo(win, target, focus, platform = process.platform) {
  win.blur();
  if (target) focus?.(target);
  if (platform !== "win32" || !win.isVisible() || !win.isFocused())
    return false;
  win.hide();
  win.showInactive();
  if (target) focus?.(target);
  return true;
}

// A window can be painted, and shown, before its scripts run. What the app says
// until then waits here, or it would be lost.
function mail(page) {
  let waiting = [];
  page.once("did-finish-load", () => {
    const early = waiting;
    waiting = null;
    for (const message of early) page.send(...message);
  });
  return (...message) =>
    waiting ? void waiting.push(message) : page.send(...message);
}
module.exports = {
  Overlay,
  Visibility,
  everywhere,
  letGo,
  mail,
  onTop,
  watchActiveWindow,
};
