// A tap keeps the normal voice conversation. Holding the shortcut is a
// separate recording. Optional streaming starts only after the gesture resolves.
// The recording has no assistant client, endpoint detection, action or frame.
const { isLoud } = require("./speech");
const { languagePair } = require("./languages");
const block = 640; // 20 ms, 16 kHz, mono signed PCM16
const maxBlocks = 1500;
const unavailable =
  "Fluid Speech Pro couldn’t start. Try Whisper in Voice settings.";
const missed = "Didn’t catch that. Try again?";
const tooLong = "Recording stopped at 30 seconds. Try a shorter request.";

function acceptsFluid({ bundled, ...input }) {
  return !!bundled && acceptsMotion(input);
}
function acceptsMotion({ platform, arch, custom, direct, provider, language }) {
  return (
    platform === "win32" &&
    arch === "x64" &&
    !custom &&
    !direct &&
    provider !== "minicpm" &&
    (["auto", "cs", "en"].includes(language) ||
      (languagePair(language) &&
        language.includes("cs") &&
        language.includes("en")))
  );
}

class FluidInput {
  constructor({
    id,
    engine,
    mode = "pending",
    makeStream,
    conversation,
    display,
    failed,
    final,
  }) {
    Object.assign(this, {
      id,
      engine,
      mode,
      makeStream,
      conversation,
      display,
      failed,
      final,
    });
    this.parts = [];
    this.blocks = 0;
    this.loud = 0;
    this.mark = 0;
  }
  begin() {
    if (this.closed || this.started) return;
    this.started = true;
    if (!this.makeStream) this.startLocal();
    if (this.mode === "tap") this.connect();
  }
  startLocal() {
    if (!this.engine) return;
    this.engine.start().then(
      () => {
        if (this.closed || this.sealed) return;
        this.warm = true;
        this.display("ready");
        this.preview();
      },
      () => this.fail(unavailable),
    );
  }
  tap() {
    if (this.closed || this.mode !== "pending") return;
    this.mode = "tap";
    if (this.started) this.connect();
  }
  connect() {
    try {
      const client = this.conversation();
      if (client.rate !== 16000 || !client.speech?.recognize) throw Error();
      const speech = client.speech;
      // Preserve the provider's end-of-speech logic, confirmation rules and
      // voice-only restrictions. A final request takes priority over previews.
      if (this.makeStream) {
        speech.useStreamingTranscription(
          (callbacks) =>
            this.makeStream({
              ...callbacks,
              ready: () => {
                if (!this.closed) this.display("ready");
              },
              preview: (text, fixed) => {
                if (!this.closed) this.display("preview", text, fixed);
              },
            }),
          (message) => this.fail(message),
        );
        this.idle();
      } else {
        speech.useLocalTranscription(
          async (wav, signal) => {
            this.cancelPreview();
            const pcm = Buffer.from(
              wav.slice(wav.indexOf(",") + 1),
              "base64",
            ).subarray(44);
            const text = await this.engine.decode(pcm, signal);
            return text.replace(/[.!?。]+$/u, "").trim();
          },
          undefined,
          speech.complete,
        );
      }
      this.client = client;
      for (const data of this.parts) client.audio(data);
      this.parts = [];
    } catch {
      this.fail(
        this.makeStream
          ? "Soniox couldn’t finish. Check your connection and try again."
          : unavailable,
      );
    }
  }
  idle() {
    if (!this.makeStream || this.closed) return;
    if (this.silence) return this.silence.refresh();
    this.silence = setTimeout(
      () => this.fail("Voice stopped after 90 seconds of silence."),
      90000,
    );
  }
  pause() {
    if (this.makeStream && this.mode === "tap") {
      this.client?.speech.reset();
      this.idle();
    }
  }
  hold() {
    if (this.closed || this.mode !== "pending") return;
    this.mode = "hold";
    if (this.started) {
      this.display("hold");
      if (this.makeStream) this.forward();
    }
  }
  forward() {
    if (!this.voiced) {
      // Keep at most one second of initial quiet audio. A silent gesture
      // does not even open a connection. Count all samples toward the cap.
      if (this.parts.length > 50) this.parts.shift();
      return;
    }
    this.stream ??= this.makeStream({
      ready: () => {
        if (!this.closed && !this.closing) this.display("ready");
      },
      preview: (text, fixed) => {
        if (!this.closed && !this.closing) this.display("preview", text, fixed);
      },
      failed: (message) => this.fail(message),
      final: (text) => {
        if (!this.closed && this.sealed) this.final(text);
      },
    });
    for (const data of this.parts) {
      if (this.closed) return;
      this.stream.push(data);
    }
    this.parts = [];
  }
  push(bytes, tail = false) {
    if (this.closed || !this.started || this.sealed) return;
    if (
      !(bytes instanceof ArrayBuffer) ||
      (tail
        ? !this.closing || bytes.byteLength >= block || bytes.byteLength % 2
        : bytes.byteLength !== block)
    )
      return this.fail(missed);
    const data = Buffer.from(bytes);
    if (this.mode === "tap") {
      this.client.audio(data);
      if (this.makeStream) {
        if (this.client.speech.active) this.idle();
        return;
      }
      const speech = this.client.speech;
      if (!speech.active || speech.pending) {
        this.cancelPreview();
        this.mark = 0;
      } else if (!speech.quiet) this.preview();
      return;
    }
    if (this.closing && !tail && ++this.queued > 8) return this.fail(missed);
    if (data.length) {
      if (++this.blocks > maxBlocks) return this.fail(tooLong);
      this.parts.push(data);
      this.loud = isLoud(data) ? this.loud + 1 : 0;
      if (this.loud >= 4) this.voiced = true;
    }
    if (this.mode === "hold" && this.makeStream) {
      this.forward();
      if (this.closed) return;
    }
    if (tail) return this.finish();
    if (this.mode === "hold" && this.voiced && !this.closing) this.preview();
  }
  preview() {
    if (!this.warm || this.closed || this.closing || this.previewJob) return;
    const speech = this.client?.speech;
    if (
      speech
        ? !speech.active || speech.pending
        : this.mode !== "hold" || !this.voiced
    )
      return;
    const parts = speech ? speech.parts : this.parts;
    // Keep at most eight seconds in a preview. Skip silence and superseded
    // prefixes. The final pass always has the entire recording.
    if (
      parts.length - this.mark < (this.mark ? 38 : 30) ||
      !parts.slice(-30).some(isLoud)
    )
      return;
    this.mark = parts.length;
    const job = (this.previewJob = new AbortController());
    const clipped = parts.length > 400;
    const pcm = Buffer.concat(parts.slice(-400));
    this.engine
      .decode(pcm, job.signal)
      .then(
        (text) => {
          if (this.previewJob === job && text)
            this.display("preview", clipped ? "… " + text : text);
        },
        () => {},
      )
      .finally(() => {
        if (this.previewJob === job) this.previewJob = null;
      });
  }
  cancelPreview() {
    this.previewJob?.abort();
    this.previewJob = null;
  }
  release() {
    if (this.closed || this.closing || this.mode !== "hold") return;
    if (!this.started) return this.fail(missed);
    this.closing = true;
    this.queued = 0;
    this.cancelPreview();
    this.flushTimer = setTimeout(() => this.fail(missed), 650);
    this.display("seal");
  }
  async finish() {
    clearTimeout(this.flushTimer);
    this.sealed = true;
    if (!this.voiced) return this.fail(missed);
    if (this.makeStream) return this.stream.finish();
    const pcm = Buffer.concat(this.parts);
    this.parts = [];
    const job = (this.finalJob = new AbortController());
    try {
      const text = await this.engine.decode(pcm, job.signal);
      if (this.closed) return;
      if (!text) return this.fail(missed);
      this.final(text);
    } catch {
      this.fail(unavailable);
    }
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.failed(message);
  }
  close() {
    this.closed = true;
    this.stream?.close();
    if (this.makeStream) this.client?.speech.reset();
    clearTimeout(this.silence);
    this.parts = [];
    clearTimeout(this.flushTimer);
    this.cancelPreview();
    this.finalJob?.abort();
  }
}
module.exports = { FluidInput, acceptsFluid, acceptsMotion, tooLong };
