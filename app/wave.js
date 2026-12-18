// The voice shape: a mountain ridge that rises with the real microphone level.
const hash = (n) => {
  const s = Math.sin(n * 127.1) * 43758.5453;
  return s - Math.floor(s);
};
// Adjacent ridge samples often use the same integer endpoints. Keep only
// mathematical values in a fixed-size table, independent of the microphone.
const ridgeIndices = new Float64Array(1024);
const ridgeValues = new Float64Array(1024);
function endpoint(i) {
  const slot = i & 1023;
  // Both slots start at zero and hash(0) is zero.
  if (ridgeIndices[slot] !== i) {
    ridgeIndices[slot] = i;
    ridgeValues[slot] = hash(i);
  }
  return ridgeValues[slot];
}
const noise = (x) => {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return endpoint(i) * (1 - u) + endpoint(i + 1) * u;
};
function ridge(x, seed) {
  let value = 0;
  let size = 0.56;
  let rate = 1;
  for (let octave = 0; octave < 6; octave++) {
    value +=
      size * (1 - Math.abs(2 * noise(x * rate + seed + octave * 17) - 1));
    size *= 0.46;
    rate *= 2.07;
  }
  return value;
}
function drawWave(canvas, level, time) {
  const ratio = Math.min(2, devicePixelRatio) || 1;
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return;
  if (
    canvas.width !== Math.round(width * ratio) ||
    canvas.height !== Math.round(height * ratio)
  ) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext("2d");
  const style = getComputedStyle(canvas);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const base = height - 1.5;
  for (const [name, alpha, pace, stretch] of [
    ["--color-ice", 0.35, 1.7, 1.12],
    ["--color-text", 0.95, 1, 0.85],
  ]) {
    context.beginPath();
    context.moveTo(0, base);
    for (let x = 0; x <= width; x += 2) {
      const edge = Math.sin((Math.PI * x) / width);
      const peak = ridge((x / width) * 4.5 + time / (900 * pace), 5 + pace * 9);
      context.lineTo(
        x,
        base - edge * (2 + peak * (4 + level * 19) * (height / 26)) * stretch,
      );
    }
    context.lineTo(width, base);
    context.closePath();
    context.globalAlpha = alpha;
    context.fillStyle = style.getPropertyValue(name);
    context.fill();
  }
  context.globalAlpha = 1;
}
// Draws only while the canvas is on screen. Levels arrive with the audio.
class Wave {
  constructor(canvas) {
    this.canvas = canvas;
    this.level = this.target = 0;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
  }
  set(level) {
    this.target = Math.max(0, Math.min(1, level));
  }
  start() {
    this.running = true;
    if (this.hidden || this.frame != null) return;
    const step = (time) => {
      // Meter motion follows elapsed time, even at 144 Hz. A fractional
      // deadline avoids slipping to 24 fps on a 120 Hz display.
      const interval = 1000 / 30;
      if (this.next == null || time >= this.next - 0.5) {
        const elapsed = this.last == null ? 1000 / 60 : time - this.last;
        this.last = time;
        if (this.next == null || time >= this.next + interval) this.next = time;
        this.next += interval;
        this.level +=
          (this.target - this.level) * (1 - 0.78 ** (elapsed * 0.06));
        drawWave(this.canvas, this.level, this.still.matches ? 0 : time);
      }
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
  pause() {
    cancelAnimationFrame(this.frame);
    this.frame = this.last = this.next = null;
  }
  visible(on) {
    this.hidden = !on;
    if (!on) this.pause();
    else if (this.running) this.start();
  }
  stop() {
    this.running = false;
    this.pause();
    this.level = this.target = 0;
  }
}
// Speech sits between about -50 and -15 dB. Map that range to the ridge.
function loudness(bytes) {
  const samples = new Int16Array(bytes.buffer ?? bytes);
  let power = 0;
  for (const sample of samples) power += sample * sample;
  const db = 10 * Math.log10(power / samples.length / 2 ** 30 + 1e-9);
  return Math.max(0, Math.min(1, (db + 52) / 36));
}
if (typeof module !== "undefined") module.exports = { loudness, ridge };
