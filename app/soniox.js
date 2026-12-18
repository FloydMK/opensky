// Optional EU transcription, one connection per utterance. This endpoint
// is never taken from a preference, document, model reply or renderer.
const WebSocket = require("ws");
const endpoint = "wss://stt-rt.eu.soniox.com/transcribe-websocket";
const validRegion = (region) => region === "eu";
const validKey = (key) =>
  typeof key === "string" &&
  /^[\x21-\x7e]{12,512}$/.test(key) &&
  !/^(?:sk-|AIza|gh[pousr]_|github_pat_|temp:|snx_temp_)/i.test(key);
const unlocked = async (storage) =>
  (await storage.isAsyncEncryptionAvailable()) &&
  storage.getSelectedStorageBackend?.() !== "basic_text";
const keyProblem = "Check your Soniox project key and region.";
const unavailable =
  "Soniox couldn’t finish. Check your connection and try again.";
const noSpeech = "Didn’t catch that. Try again?";
const billing = "Check your Soniox balance and usage limits.";
const limit = "Soniox is busy. Try again later.";
function problem(code) {
  switch (code) {
    case 401:
    case 403:
      return keyProblem;
    case 402:
      return billing;
    case 429:
      return limit;
    default:
      return unavailable;
  }
}
function sonioxProfile(config, available) {
  const saved =
    validRegion(config.sonioxRegion) &&
    typeof config.sonioxSecret === "string" &&
    !!config.sonioxSecret;
  return {
    saved,
    region: saved ? config.sonioxRegion : undefined,
    enabled: saved && available && config.sonioxVoice === true,
    available,
  };
}
async function sonioxKey(config, storage) {
  const { sonioxRegion: region, sonioxSecret: secret } = config;
  if (
    !validRegion(region) ||
    typeof secret !== "string" ||
    !secret ||
    secret.length > 16384 ||
    !(await unlocked(storage))
  )
    throw Error(keyProblem);
  const { result } = await storage.decryptStringAsync(
    Buffer.from(secret, "base64"),
  );
  const value = JSON.parse(result);
  if (
    value?.service !== "soniox" ||
    value.region !== region ||
    !validKey(value.key)
  )
    throw Error(keyProblem);
  return value.key;
}
async function changeSoniox(config, action, region, key, storage) {
  if (!validRegion(region)) throw Error(keyProblem);
  const next = { ...config };
  delete next.sonioxVoice;
  if (action === "save") {
    if (!validKey(key) || !(await unlocked(storage))) throw Error(keyProblem);
    // Seal the region inside the credential. Editing a preference must never
    // cause an existing key to be presented to a different region.
    const sealed = await storage.encryptStringAsync(
      JSON.stringify({ service: "soniox", region, key }),
    );
    if (!Buffer.isBuffer(sealed) || !sealed.length || sealed.length > 12288)
      throw Error(keyProblem);
    next.sonioxRegion = region;
    next.sonioxSecret = sealed.toString("base64");
    return next;
  }
  if (key !== undefined || region !== config.sonioxRegion)
    throw Error(keyProblem);
  if (action === "remove") {
    delete next.sonioxRegion;
    delete next.sonioxSecret;
  } else if (action === "enable") {
    await sonioxKey(config, storage);
    next.sonioxVoice = true;
  } else if (action !== "disable") throw Error(keyProblem);
  return next;
}

function request(language) {
  const hints = Array.isArray(language)
    ? language
    : language === "auto"
      ? []
      : [language];
  if (
    hints.length > 2 ||
    hints.some((id) => id !== "cs" && id !== "en") ||
    new Set(hints).size !== hints.length
  )
    throw Error(unavailable);
  return JSON.stringify({
    model: "stt-rt-v6",
    audio_format: "pcm_s16le",
    sample_rate: 16000,
    num_channels: 1,
    enable_endpoint_detection: false,
    ...(hints.length ? { language_hints: hints } : {}),
  });
}

const maxPayload = 128 * 1024;
const maxBacklog = 6 * 32000; // six seconds of mono 16 kHz PCM16
const invalidText =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
class SonioxStream {
  constructor(
    { region, language, readKey, ready, preview, failed, final },
    Socket = WebSocket,
  ) {
    Object.assign(this, {
      region,
      language,
      readKey,
      ready,
      preview,
      failed,
      final,
      Socket,
    });
    this.pending = [];
    this.confirmed = "";
    this.last = "";
    this.fixed = 0;
    this.frames = 0;
    this.bytes = 0;
    this.inbound = 0;
  }
  push(pcm) {
    if (this.closed || this.ending) return;
    if (
      !Buffer.isBuffer(pcm) ||
      !pcm.length ||
      pcm.length > 640 ||
      pcm.length % 2 ||
      (this.bytes += pcm.length) > 30 * 32000
    )
      return this.fail();
    if (this.opened) return this.send(pcm);
    if (this.bytes > maxBacklog || this.pending.length >= 300)
      return this.fail();
    this.pending.push(pcm);
    if (this.pending.length === 1) this.open();
  }
  async open() {
    this.timer = setTimeout(() => this.fail(), 6000);
    this.lifetime = setTimeout(() => this.fail(), 38000);
    try {
      if (!validRegion(this.region)) return this.fail(keyProblem);
      this.start = request(this.language);
      const key = await this.readKey();
      if (this.closed) return;
      if (!validKey(key)) return this.fail(keyProblem);
      const ws = (this.ws = new this.Socket(endpoint, {
        headers: { Authorization: "Bearer " + key },
        followRedirects: false,
        rejectUnauthorized: true,
        handshakeTimeout: 5800,
        perMessageDeflate: false,
        maxPayload,
      }));
      ws.on("error", () => this.fail());
      ws.on("close", () => this.fail());
      ws.on("unexpected-response", (_, response) => {
        this.fail(problem(response.statusCode));
        response.destroy();
      });
      ws.on("message", (data, binary) => this.receive(data, binary));
      ws.once("open", () => {
        if (this.closed) return;
        this.opened = true;
        clearTimeout(this.timer);
        this.send(this.start);
        for (const pcm of this.pending) {
          if (this.closed) return;
          this.send(pcm);
        }
        this.pending = [];
        if (this.closed) return;
        if (this.ending) this.endAudio();
        else this.ready();
      });
    } catch {
      this.fail(keyProblem);
    }
  }
  send(data) {
    if (this.closed) return;
    if (this.ws.readyState !== 1 || this.ws.bufferedAmount > maxBacklog)
      return this.fail();
    try {
      this.ws.send(data, { binary: Buffer.isBuffer(data) });
    } catch {
      this.fail();
    }
  }
  finish() {
    if (this.closed || this.ending) return;
    if (!this.bytes) return this.fail(noSpeech);
    this.ending = true;
    if (this.opened) this.endAudio();
  }
  endAudio() {
    // One utterance per connection. Only an empty TEXT frame ends this
    // stream. An empty binary packet would leave it open and billable.
    this.eof = true;
    this.timer = setTimeout(() => this.fail(), 6000);
    this.send("");
  }
  receive(data, binary) {
    if (this.closed) return;
    if (
      !this.opened ||
      binary ||
      !Buffer.isBuffer(data) ||
      data.length > maxPayload ||
      ++this.frames > 2500 ||
      (this.inbound += data.length) > 8 * 1024 * 1024
    )
      return this.fail();
    let msg;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      return this.fail();
    }
    if (!msg || typeof msg !== "object") return this.fail();
    if (
      msg.error_code !== undefined ||
      msg.error_type !== undefined ||
      msg.error_message !== undefined
    )
      return this.fail(problem(msg.error_code));
    if (
      !Array.isArray(msg.tokens) ||
      msg.tokens.length > 2048 ||
      (msg.finished !== undefined && typeof msg.finished !== "boolean") ||
      (msg.finished && !this.eof)
    )
      return this.fail();
    // A response replaces the complete provisional suffix. It carries only
    // newly committed words. Keep the provider's spacing and accents intact.
    let partial = "";
    for (const token of msg.tokens) {
      if (
        typeof token?.text !== "string" ||
        typeof token.is_final !== "boolean" ||
        !token.text.isWellFormed() ||
        invalidText.test(token.text) ||
        token.translation_status === "translation"
      )
        return this.fail();
      if (token.text === "<end>" || token.text === "<fin>") continue;
      if (token.is_final) {
        if (partial) return this.fail();
        this.confirmed += token.text;
      } else partial += token.text;
      if (this.confirmed.length + partial.length > 4096) return this.fail();
    }
    if (msg.finished) {
      if (partial) return this.fail();
      const text = this.confirmed.trim();
      if (!text) return this.fail(noSpeech);
      this.close(true);
      this.final(text);
    } else if (!this.ending) {
      const text = (this.confirmed + partial).trim();
      const fixed = this.confirmed.trim().length;
      if (text === this.last && fixed === this.fixed) return;
      this.last = text;
      this.fixed = fixed;
      this.preview(text, fixed);
    }
  }
  fail(message = unavailable) {
    if (this.closed) return;
    this.close();
    this.failed(message);
  }
  close(graceful = false) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.lifetime);
    this.pending = [];
    this.confirmed = this.last = "";
    this.readKey = null;
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === 3) return;
    if (graceful && ws.readyState === 1) {
      ws.close();
      if (ws.readyState !== 3) {
        const timer = setTimeout(() => ws.terminate(), 1000);
        ws.once("close", () => clearTimeout(timer));
      }
    } else ws.terminate();
  }
}
module.exports = { SonioxStream, sonioxProfile, changeSoniox, sonioxKey };
