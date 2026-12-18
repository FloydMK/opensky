// The bar at rest. It only grows when there is something to show.
const compact = { width: 240, height: 42 };

// Keep the bar's top center as its anchor. A panel that grows near a
// display edge may have to shift, but closing it should undo that shift.
// Dragging either size establishes a new anchor on the current display.
class BarBounds {
  // At fractional Windows scale, a half-pixel origin can make a 42 DIP
  // window report 43 DIP, triggering another resize at the same location.
  initial(display, size = compact) {
    const area = display.workArea;
    const top = area.y + 7;
    const scale = display.scaleFactor ?? 1;
    const align =
      process.platform === "win32" &&
      !Number.isInteger(top * scale) &&
      Number.isInteger((top + 1) * scale);
    return this.place(area, null, size, align ? 8 : 7);
  }
  // At fractional scale Electron can report a larger size than we set.
  fit(screen, current, size = this.last ?? current) {
    const { bounds, workArea } = screen.getDisplayMatching(current);
    // Electron can return a display even when the bar's screen is gone.
    if (
      current.x + current.width <= bounds.x ||
      current.y + current.height <= bounds.y ||
      current.x >= bounds.x + bounds.width ||
      current.y >= bounds.y + bounds.height
    )
      return this.initial(screen.getPrimaryDisplay(), size);
    return this.place(workArea, current, size);
  }

  // Where the bar hangs, for a sheet that should line up with it.
  anchor() {
    return this.last && { center: this.center, top: this.last.y };
  }

  place(area, current, size = compact, inset = 7) {
    const within = (value, low, high) =>
      Math.min(high, Math.max(low, Math.ceil(value)));
    const width = within(size.width, 180, Math.min(area.width, 480));
    const height = within(size.height, compact.height, area.height - 24);
    if (!current) {
      this.center = area.x + area.width / 2;
      this.top = area.y + inset;
    } else if (current.x !== this.last?.x || current.y !== this.last?.y) {
      this.center = current.x + (this.last?.width ?? current.width) / 2;
      this.top = current.y;
    }
    const x = Math.max(
      area.x,
      Math.min(
        Math.round(this.center - width / 2),
        area.x + area.width - width,
      ),
    );
    const y = Math.max(
      area.y,
      Math.min(this.top, area.y + area.height - height),
    );
    this.last = { x, y, width, height };
    return this.last;
  }
}
// A centred hover resize moves the microphone away from the mouse and
// reallocates a translucent surface. On high-refresh UHD displays, keep
// the idle width and show Settings directly. An explicit choice wins.
function steadyBar(saved, display, platform = process.platform) {
  if (typeof saved === "boolean") return saved;
  if (platform !== "win32" || !(display.displayFrequency >= 120)) return false;
  const { width, height } = display.bounds;
  const scale = display.scaleFactor || 1;
  return (
    Math.max(width, height) * scale >= 3800 &&
    Math.min(width, height) * scale >= 2100
  );
}
// The Dock or the taskbar took or gave back some room, for example for the icon
// of an app that just opened. Nothing on the display moved, so clicks still
// land where they should.
const onlyRoom = (metrics) =>
  !!metrics?.length && metrics.every((metric) => metric === "workArea");
module.exports = { compact, BarBounds, steadyBar, onlyRoom };
