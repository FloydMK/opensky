// Optional, explicitly started OpenAI calls. They never become the default
// provider or inherit its desktop access, instructions or listening settings.
const WebSocket = require("ws");
const { isLoud } = require("./speech");
const { languageInstructions } = require("./languages");
const liveModel = "gpt-live-1.1";
const realtimeModels = ["gpt-realtime-2.1", "gpt-realtime-2.1-mini"];
const invalid =
  "Couldn’t open this voice session. Check the key, model access and connection.";
const ended = "Voice session ended.";
const idle = "Voice stopped after 90 seconds of silence.";
const limited = "Voice stopped at the session limit.";
const style = (call) =>
  "Speak naturally and briefly. " +
  languageInstructions(call.language) +
  " Preserve proper names and numbers. Ask when a name or a negation is unclear.";
const talkOnly = (call) =>
  style(call) +
  " This is an audio-only conversation. You cannot see the screen, use tools, look up information or act on the computer. Do not delegate work or claim to have taken actions.";
const format = { type: "audio/pcm", rate: 24000 };
// Allow only fixed explanations across the process boundary. Never relay
// service text, request details or URLs from a socket error.
const keyProblem = "Check your OpenAI API key.";
const accessProblem = "Check project access to this voice model.";
const chargeProblem =
  "OpenAI rate limit or quota reached. Check your usage and try again.";
function voiceProblem(code) {
  switch (code) {
    case 401:
    case "invalid_api_key":
    case keyProblem:
      return keyProblem;
    case 403:
    case "model_not_found":
    case "permission_denied":
    case accessProblem:
      return accessProblem;
    case 429:
    case "rate_limit_exceeded":
    case "insufficient_quota":
    case chargeProblem:
      return chargeProblem;
    default:
      return invalid;
  }
}

function validChoice(value) {
  return (
    !!value &&
    typeof value === "object" &&
    [liveModel, ...realtimeModels].includes(value.model) &&
    ["marin", "cedar"].includes(value.speaker) &&
    [5, 15, 30].includes(value.minutes) &&
    typeof value.control === "boolean" &&
    (!value.control || realtimeModels.includes(value.model))
  );
}
function validKey(value) {
  return (
    typeof value === "string" &&
    /^sk-(?:proj-|svcacct-)[A-Za-z0-9_-]{16,480}$/.test(value)
  );
}
async function storeVoiceKey(config, key, storage) {
  // Separate encrypted slot: a new voice key cannot replace a working AI.
  const next = { ...config };
  if (key === null) {
    delete next.voiceSecret;
    return next;
  }
  if (
    !validKey(key) ||
    !(await storage.isAsyncEncryptionAvailable()) ||
    storage.getSelectedStorageBackend?.() === "basic_text"
  )
    throw Error("Use an OpenAI project key and unlock the Windows key store.");
  const sealed = await storage.encryptStringAsync(key);
  if (!Buffer.isBuffer(sealed) || !sealed.length) throw Error(invalid);
  next.voiceSecret = sealed.toString("base64");
  return next;
}
async function voiceKey(config, storage, environment, rotate) {
  // Honour the same priority as the existing OpenAI connection, but never
  // select an unrelated provider or write into its encrypted slot.
  let token = config.voiceSecret ? undefined : environment();
  if (!token) {
    const sealed = config.voiceSecret || config.secret;
    if (
      typeof sealed !== "string" ||
      !sealed ||
      sealed.length > 16384 ||
      !(await storage.isAsyncEncryptionAvailable()) ||
      storage.getSelectedStorageBackend?.() === "basic_text"
    )
      throw Error(invalid);
    const decoded = await storage.decryptStringAsync(
      Buffer.from(sealed, "base64"),
    );
    token = decoded.result;
    if (
      validKey(token) &&
      config.voiceSecret &&
      decoded.shouldReEncrypt &&
      rotate
    )
      rotate(await storeVoiceKey(config, token, storage));
  }
  if (!validKey(token)) throw Error(invalid);
  return token;
}
function audioBytes(delta) {
  if (
    typeof delta !== "string" ||
    !delta ||
    delta.length > 512000 ||
    delta.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(delta)
  )
    throw Error(invalid);
  const bytes = Buffer.from(delta, "base64");
  if (!bytes.length || bytes.length % 2) throw Error(invalid);
  return bytes;
}
function cleanDelta(delta) {
  if (typeof delta !== "string" || delta.length > 8192) throw Error(invalid);
  return delta.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,
    "",
  );
}

// Scope all input and output to one call. Silence and duration are measured
// independently of the renderer so a closed or frozen window cannot keep billing.
class VoiceCall {
  constructor(id, options, emit, finish, now = () => performance.now()) {
    if (!validChoice(options)) throw Error(invalid);
    const { model, speaker, control, minutes } = options;
    Object.assign(this, {
      id,
      model,
      speaker,
      control,
      minutes,
      language: options.language,
      emit,
      finish,
      now,
    });
    this.gate = Promise.withResolvers();
    this.gate.promise.catch(() => {});
    this.initial = this.now();
    this.serial = 0;
    this.sent = this.played = 0;
    this.ends = [];
    this.timer = setInterval(() => this.check(), 1000);
    this.timer.unref?.();
  }
  ready() {
    if (this.closed || this.online) return;
    this.online = true;
    this.began = this.last = this.micAt = this.now();
    this.hasInput = false;
    this.available = 50;
    this.gate.resolve(true);
  }
  check() {
    const at = this.now();
    if (this.closed) return;
    if (!this.online) {
      if (at - this.initial >= 15000) this.end(invalid);
      return;
    }
    if (at - this.began >= this.minutes * 60000) return this.end(limited);
    if (at - this.micAt >= 12000) return this.end(ended);
    if (at - this.last >= 90000) return this.end(idle);
  }
  audio(bytes, reviewing = false) {
    if (
      this.closed ||
      !this.online ||
      !(bytes instanceof ArrayBuffer) ||
      bytes.byteLength !== 960
    )
      return false;
    const at = this.now();
    // A worklet emits one 20 ms packet at a time. Allow a short scheduling
    // stall, never a burst of arbitrary prerecorded audio or an unbounded queue.
    this.available = Math.min(50, this.available + (at - this.micAt) / 20);
    if (
      this.available < 1 ||
      at - this.micAt >= 12000 ||
      at - this.began >= this.minutes * 60000
    ) {
      this.end(at - this.began >= this.minutes * 60000 ? limited : ended);
      return false;
    }
    this.available--;
    this.micAt = at;
    if (reviewing) {
      this.speechAt = undefined;
      this.loud = 0;
      return false;
    }
    this.hasInput = true;
    this.loud = isLoud(Buffer.from(bytes)) ? (this.loud || 0) + 1 : 0;
    if (this.loud) this.speechAt = at;
    if (this.loud >= 4) this.last = at;
    return true;
  }
  takeSpeech() {
    const heard =
      this.hasInput &&
      this.speechAt !== undefined &&
      this.now() - this.speechAt < 5000;
    this.speechAt = undefined;
    return heard;
  }
  get canShare() {
    return !!(
      this.control &&
      this.desktopTurn &&
      this.hasInput &&
      !this.closed
    );
  }
  caption(who, delta, turn) {
    if (this.closed || !this.hasInput) return;
    const text = cleanDelta(delta);
    if (text) this.emit("caption", { id: this.id, who, text, turn });
  }
  play(delta, item, index) {
    // Until the first worklet packet, the renderer cannot play anything.
    if (this.closed || !this.hasInput) return;
    const bytes = audioBytes(delta);
    if (
      this.sent - this.played + bytes.length / 48 > 30000 ||
      this.ends.length >= 1800
    )
      return this.end(ended);
    if (isLoud(bytes)) this.last = this.now();
    if (this.model !== liveModel) {
      if (
        typeof item !== "string" ||
        !item ||
        item.length > 256 ||
        !Number.isSafeInteger(index) ||
        index < 0
      )
        throw Error(invalid);
    }
    if (!this.clip || this.clip.item !== item || this.clip.index !== index) {
      this.serial++;
      this.clip = { item, index, ms: 0, heard: 0, offset: this.sent };
    }
    this.clip.ms += bytes.length / 48;
    this.sent += bytes.length / 48;
    this.ends.push(this.sent);
    this.emit("speaker", { id: this.id, serial: this.serial, bytes });
  }
  progress(serial, ms) {
    if (
      this.clip &&
      this.serial === serial &&
      Number.isSafeInteger(ms) &&
      ms > this.clip.heard &&
      ms <= Math.ceil(this.clip.ms)
    ) {
      this.clip.heard = ms;
      this.played = Math.min(this.sent, this.clip.offset + ms);
      while (this.ends.length && this.ends[0] <= this.played) this.ends.shift();
    }
  }
  cut() {
    if (this.closed) return;
    const clip = this.clip;
    this.clip = null;
    this.sent = this.played = 0;
    this.ends = [];
    this.emit("hush", { id: this.id });
    if (!clip?.item || clip.heard >= Math.floor(clip.ms)) return;
    return {
      item_id: clip.item,
      content_index: clip.index,
      audio_end_ms: clip.heard,
    };
  }
  end(message) {
    if (this.closed) return;
    this.close();
    this.finish(message);
  }
  close() {
    clearInterval(this.timer);
    this.closed = true;
    this.gate.resolve(false);
    this.hasInput = false;
    this.ends = [];
    this.clip = null;
  }
}

function realtimeSession(call, instructions, tool) {
  return {
    type: "realtime",
    output_modalities: ["audio"],
    reasoning: { effort: "low" },
    instructions: call.control
      ? instructions.replace("Answer briefly in text", "Answer briefly aloud") +
        "\n" +
        style(call)
      : talkOnly(call),
    tools: call.control ? [tool] : [],
    audio: {
      input: {
        format,
        turn_detection: {
          type: "semantic_vad",
          eagerness: "auto",
          create_response: false,
          interrupt_response: false,
        },
      },
      output: { format, voice: call.speaker },
    },
  };
}

// GPT-Live uses its own full-duplex protocol. Client delegation here can
// only report that tools are unavailable. It never routes to another agent.
class Duplex {
  constructor(key, { spoken, error }, Socket = WebSocket) {
    if (!spoken || spoken.model !== liveModel || spoken.control)
      throw Error(invalid);
    this.call = spoken;
    this.rate = 24000;
    this.error = error;
    this.ws = new Socket("wss://api.openai.com/v1/live/sessions", {
      headers: { Authorization: "Bearer " + key },
      handshakeTimeout: 10000,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: 1024 * 1024,
    });
    this.ws.on("open", () => {
      if (this.closed) return;
      this.send({
        type: "session.start",
        session: {
          model: liveModel,
          instructions: talkOnly(spoken),
          audio: { format, output: { voice: spoken.speaker } },
          delegation: { type: "client" },
        },
      });
    });
    this.ws.on("message", (data) => {
      try {
        this.receive(JSON.parse(data));
      } catch {
        this.fail();
      }
    });
    this.ws.on("unexpected-response", (_, response) => {
      response.resume();
      this.fail(response.statusCode);
    });
    this.ws.on("error", () => this.fail());
    this.ws.on("close", () => {
      clearTimeout(this.force);
      this.fail();
    });
  }
  send(event) {
    if (this.closed) return;
    if (this.ws.readyState !== 1 || this.ws.bufferedAmount > 512000)
      return this.fail();
    try {
      this.ws.send(JSON.stringify(event));
    } catch {
      this.fail();
    }
  }
  audio(bytes) {
    if (!this.call.hasInput || this.closed) return;
    this.send({
      type: "session.input_audio.append",
      audio: Buffer.from(bytes).toString("base64"),
    });
  }
  receive(event) {
    if (event.type === "session.closed") {
      clearTimeout(this.force);
      this.ws.close();
      if (!this.closed) this.fail();
      return;
    }
    if (this.closed) return;
    if (event.type === "error") return this.fail(event.error?.code);
    if (event.type === "session.started") {
      if (event.session?.model && event.session.model !== liveModel)
        return this.fail();
      this.call.ready();
      return;
    }
    if (!this.call.online) return;
    switch (event.type) {
      case "session.output_audio.delta":
        return this.call.play(event.delta);
      case "session.input_transcript.delta":
        return this.call.caption("you", event.delta);
      case "session.output_transcript.delta":
        return this.call.caption("ai", event.delta);
      case "session.delegation.created": {
        const task = event.delegation;
        if (
          task?.target !== "client" ||
          typeof task.id !== "string" ||
          !task.id ||
          task.id.length > 256
        )
          return this.fail();
        this.send({
          type: "session.commentary.append",
          delegation_id: task.id,
          content:
            "No tools or desktop access are available in this conversation. Say so and offer verbal guidance.",
        });
      }
    }
  }
  fail(code) {
    if (this.closed) return;
    this.close();
    this.error(voiceProblem(code));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (
      this.ws.readyState === 1 &&
      this.call.online &&
      !this.ws.bufferedAmount
    ) {
      try {
        this.ws.send(JSON.stringify({ type: "session.close" }));
      } catch {
        this.ws.terminate();
        return;
      }
      this.force = setTimeout(() => this.ws.terminate(), 2500);
      this.force.unref?.();
    } else if (this.ws.readyState !== 3) this.ws.terminate();
  }
}

module.exports = {
  VoiceCall,
  Duplex,
  liveModel,
  realtimeModels,
  validChoice,
  storeVoiceKey,
  voiceKey,
  realtimeSession,
  voiceProblem,
  keyProblem,
  invalid,
};
