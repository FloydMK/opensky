// Only restore a window we parked ourselves. User-initiated hides take priority.
class Visibility {
  constructor(win) {
    this.win = win;
  }
  // Automatic listening can hand focus back before the first paint on Windows.
  showOnReady(activate, listening, platform = process.platform) {
    if (platform !== "win32" || !listening) return activate();
    if (!this.parked && !this.win.isDestroyed() && !this.win.isVisible())
      this.win.showInactive();
  }
  park(point) {
    if (this.win.isDestroyed() || !this.win.isVisible() || this.win.isFocused())
      return false;
    if (point) {
      const b = this.win.getBounds();
      if (
        point.x < b.x ||
        point.y < b.y ||
        point.x >= b.x + b.width ||
        point.y >= b.y + b.height
      )
        return false;
    }
    this.parked = true;
    this.win.hide();
    return true;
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
    this.parked = false;
    if (!this.win.isDestroyed() && !this.win.isVisible())
      this.win.showInactive();
  }
}

// Change native window state only at the start and end of an appearance.
// In particular, a run of pointer movements should only update the renderer.
class Overlay {
  constructor(win, bounds, excluded) {
    this.win = win;
    this.bounds = bounds;
    this.checkExclusion = excluded;
    this.pointing = this.excluded = false;
  }
  draw(mark) {
    const win = this.win;
    if (win.isDestroyed()) return false;
    const hidden = !win.isVisible();
    if (hidden) win.setBounds(this.bounds());
    const entering = mark.action === "pointer" && (!this.pointing || hidden);
    if (entering) {
      this.excluded = false;
      win.setContentProtection(true);
      this.pointing = true;
    }
    if (hidden) win.showInactive();
    // Probe the actual visible window, never a guess made on startup.
    // If Windows cannot confirm it, keep the opacity fallback for captures.
    if (entering && this.checkExclusion) {
      try {
        this.excluded = this.checkExclusion() === true;
      } catch {}
    }
    win.webContents.send("mark", mark);
    return true;
  }
  clear(replacingLabel = false) {
    const win = this.win;
    if (win.isDestroyed()) return;
    if (!this.pointing && !win.isVisible()) return;
    if (replacingLabel && !this.pointing) {
      // Avoid tearing down and reallocating a full 4K surface for each label.
      win.webContents.send("clear");
      return true;
    }
    win.hide();
    if (this.pointing) win.setContentProtection(false);
    this.pointing = this.excluded = false;
    win.webContents.send("clear");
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
  watchActiveWindow,
};
