// Opensky shows its own pointer and leaves the person's mouse alone. macOS and
// Windows have one real pointer and send a click to whatever is under it. So
// Opensky borrows it for a few hundredths of a second and puts it back where
// the hand would have left it.
const { setTimeout: wait } = require("node:timers/promises");

class Pointer {
  constructor({ driver, cursor, toScreen = (p) => p, delay = wait }) {
    Object.assign(this, { driver, cursor, toScreen, delay });
  }
  // Never click in the middle of somebody's drag.
  async free(check) {
    for (let i = 0; i < 100; i++) {
      await check();
      if (!this.driver.pressing?.()) return;
      await this.delay(50);
    }
    throw Error("Paused · You took control");
  }
  // `act` sends the input. It runs at most once, right after the last check.
  async borrow(target, check, act) {
    await this.free(check);
    const home = this.cursor();
    const place = this.toScreen(target);
    await this.driver.move(place);
    try {
      // Windows can keep it there, whatever the hand does.
      this.driver.pin?.(place);
      // Apps need a moment to notice what is under the pointer.
      await this.delay(15);
      await check();
      // A hand on the mouse may have moved it meanwhile. Moving again is safe.
      // The click itself says where it belongs.
      const now = this.cursor();
      if (now.x !== target.x || now.y !== target.y)
        await this.driver.move(place);
      await act(place);
      await this.delay(30);
    } finally {
      this.driver.unpin?.();
      const now = this.cursor();
      const hand = { x: now.x - target.x, y: now.y - target.y };
      // No hand gets that far in this time, or exactly back to where it
      // started. The position wasn't up to date.
      if (
        Math.hypot(hand.x, hand.y) > 200 ||
        (now.x === home.x && now.y === home.y)
      )
        hand.x = hand.y = 0;
      await this.driver.move(
        this.toScreen({
          x: Math.round(home.x + hand.x),
          y: Math.round(home.y + hand.y),
        }),
      );
    }
  }
}

// Opensky checks that nothing changed at a target before it clicks, and its own
// pointer is right there. macOS and Windows 11 leave it out of pictures of the
// screen. Windows 10 can't do that for a see-through window, so it fades there
// until the picture is taken.
class Unseen {
  constructor({ win, needed, showing, exposure, delay = wait }) {
    Object.assign(this, { win, needed, showing, exposure, delay, reading: 0 });
  }
  async read(picture) {
    if (!this.needed || this.win.isDestroyed()) return picture();
    if (!this.showing() && !this.reading) {
      // An unprotected pointer can appear and disappear while the renderer
      // is reading a background frame. Discard that frame in either case.
      const start = this.exposure?.();
      const result = await picture();
      if (this.showing() || start !== this.exposure?.())
        throw Error("Cancelled");
      return result;
    }
    ++this.reading;
    try {
      if (this.reading === 1) this.win.setOpacity(0);
      // A shared screen sends 24 pictures a second. Wait for a fresh one.
      await this.delay(120);
      return await picture(true);
    } finally {
      if (!--this.reading && !this.win.isDestroyed()) this.win.setOpacity(1);
    }
  }
}

// A positionless scroll uses the physical mouse. Never project a point from a
// different display onto the edge of the shared one.
function withinDisplay(point, bounds) {
  const x = ((point.x - bounds.x) * 1000) / bounds.width;
  const y = ((point.y - bounds.y) * 1000) / bounds.height;
  if (x >= 0 && y >= 0 && x < 1000 && y < 1000) return { x, y };
}

module.exports = { Pointer, Unseen, withinDisplay };
