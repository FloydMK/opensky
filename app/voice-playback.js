// Schedule mono 24 kHz PCM on the microphone's Web Audio clock. Keep
// playback and microphone graphs separate. Only capture enters the worklet.
class VoicePlayback {
  constructor(context, report) {
    this.context = context;
    this.report = report;
    this.nodes = new Set();
    this.timeline = [];
    this.next = 0;
    this.elapsed = 0;
  }
  play(bytes, serial) {
    if (
      !(bytes instanceof Uint8Array) ||
      !bytes.byteLength ||
      bytes.byteLength % 2 ||
      bytes.byteLength > 384000
    )
      throw Error();
    const ctx = this.context;
    if (
      ctx.state === "closed" ||
      this.next - ctx.currentTime > 30 ||
      this.nodes.size >= 1800
    )
      throw Error();
    const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const buffer = ctx.createBuffer(1, bytes.byteLength / 2, 24000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++)
      samples[i] = pcm.getInt16(i * 2, true) / 32768;
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.onended = () => {
      this.nodes.delete(node);
      node.disconnect();
    };
    this.nodes.add(node);
    const start =
      this.next >= ctx.currentTime ? this.next : ctx.currentTime + 0.035;
    this.next = start + buffer.duration;
    if (serial) {
      if (this.serial !== serial) {
        this.serial = serial;
        this.elapsed = 0;
      }
      this.timeline.push({
        start,
        end: this.next,
        offset: this.elapsed,
        serial,
      });
      this.elapsed += buffer.duration;
      this.interval ??= setInterval(() => this.progress(), 60);
    }
    node.start(start);
  }
  progress() {
    const at =
      this.context.currentTime -
      (this.context.outputLatency || 0) -
      (this.context.baseLatency || 0);
    let last;
    while (this.timeline.length) {
      const segment = this.timeline[0];
      if (segment.start > at) break;
      last = segment;
      if (segment.end > at) break;
      this.timeline.shift();
    }
    if (last)
      this.report(
        last.serial,
        Math.floor(1000 * (last.offset + Math.min(at, last.end) - last.start)),
      );
    if (!this.timeline.length) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
  clear() {
    clearInterval(this.interval);
    this.interval = null;
    for (const node of this.nodes) {
      node.onended = null;
      try {
        node.stop();
      } catch {}
      node.disconnect();
    }
    this.nodes.clear();
    this.timeline = [];
    this.next = this.elapsed = 0;
    this.serial = undefined;
  }
}
if (typeof module !== "undefined") module.exports = { VoicePlayback };
