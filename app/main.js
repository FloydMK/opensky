const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  desktopCapturer,
  session,
  systemPreferences,
  safeStorage,
  clipboard,
  ClipboardItem,
  nativeImage,
  shell,
} = require("electron");
// The request must survive failed session detection. Exit before registering
// provider handlers or loading saved auto-listen preferences on any fallback.
const waylandOnly = process.env.OPENSKY_WAYLAND_LOCAL === "1";
const linux = process.platform === "linux";
const windows = process.platform === "win32";
const driver = linux ? require("./linux").linux() : require("./native");
const { wayland } = driver;
if (waylandOnly && !wayland) {
  console.error(
    "OPENSKY_WAYLAND_LOCAL requires a niri or Sway Wayland session.",
  );
  return app.exit(1);
}

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  languageCatalog,
  languageScope,
  languageCode,
  languageInstructions,
  whisperLanguage,
} = require("./languages");
const { LocalCommands, folders, programs, validate } = require("./commands");
const { windowsApps, openWindowsApp } = require("./windows-apps");
const Live = require("./realtime");
const { Gemini } = require("./gemini");
const LocalVision = require("./local-vision");
const MiniCPM = require("./minicpm");
const { Vercel, CustomGateway, gatewayModels } = require("./vercel");
const { DeepSeek, deepseekModels } = require("./deepseek");
const {
  ready,
  discover,
  transcribe,
  endpoint,
  usePackagedWhisper,
  WhisperUnavailable,
} = require("./local-services");
const { WhisperServer } = require("./whisper");
const { Subscription, Server } = require("./codex");
const { OpenRouter, OpenRouterText, catalog } = require("./openrouter");
const { OpenAI, Google } = require("./openai");
const { TrustedRouter, trustedRouterModels } = require("./trustedrouter");
const {
  takeProviderEnvironment,
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  codexModels,
  liveModels,
  slots,
  reviewLevel,
  askLess,
  listensOnOpen,
} = require("./providers");
const { setOption } = require("./options");
const { checkKey, inspectServer } = require("./connections");
const { trouble, unanswered, unsure } = require("./trouble");
const { serviceName, isLive } = require("./ai");
const { Hotkey, labels } = require("./hotkey");
const { useConnectorFolder, installConnector } = require("./connector");
const codex = require("./codex");
const { OnDevice } = require("./on-device");
const { Setup } = require("./setup-window");
const { Presence } = require("./presence");
const { normalizeBaseUrl } = require("./gateway-url");
const { Updates } = require("./updates");
const { permissions, requestMicrophone, OldAccess } = require("./permissions");
const { compact, BarBounds, steadyBar, onlyRoom } = require("./bar-bounds");
const {
  Overlay,
  Visibility,
  everywhere,
  letGo,
  mail,
  onTop,
  watchActiveWindow,
} = require("./visibility");
const { Pointer, Unseen, withinDisplay } = require("./pointer");
const { Guard, needsReview } = require("./controls/guard");
const { Answer } = require("./controls/answer");
const {
  frontApp,
  frontWindow,
  keepFront,
  settledWindow,
} = require("./controls/front");
const { Numbers, numberCommand } = require("./controls/numbers");
const { platformAccess } = require("./controls/platform");
const { pointTarget } = require("./controls/map");
const { closeLabelWorker } = require("./pointing");
const { isWorkflow, managesWorkflows, workflow } = require("./workflows");
const {
  approve,
  patchMatches,
  reviewing,
  reviewCount,
} = require("./controls/review");
const { paste } = require("./paste");
const { portalDisplay, portalSource } = require("./gnome");
const { createShare, primarySource, displayKey } = require("./share");
const { Login, LOGIN_FLAG } = require("./login");
const {
  pointerMode,
  movedDuringAction,
  watchMovement,
  foreground,
  typeWindowsText,
  macText,
} = require("./input-guard");
const { language, translate } = require("./i18n");
let locale = "en";
const tr = (text, values) => translate(locale, text, values);
let visibility;
const provider = () =>
  config.provider || availableKey(config, providerEnv) || "chatgpt";
let auth;
async function account(login) {
  auth?.close("Sign-in cancelled.");
  const client = (auth = new Server());
  try {
    const list = async () =>
      codexModels((await client.request("model/list")).data);
    if (await client.account()) return await list();
    if (!login) return [];
    const { authUrl, loginId } = await client.request("account/login/start", {
      type: "chatgpt",
    });
    const url = new URL(authUrl);
    if (url.origin !== "https://auth.openai.com")
      throw Error("Unexpected sign-in location.");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Sign-in timed out. Try again.")),
        180000,
      );
      client.onError = (message) => {
        clearTimeout(timer);
        reject(Error(message));
      };
      client.onEvent = ({ method, params }) => {
        if (method !== "account/login/completed" || params.loginId !== loginId)
          return;
        clearTimeout(timer);
        if (params.success) resolve(true);
        else reject(Error("Sign-in was cancelled."));
      };
      shell.openExternal(authUrl).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    return await list();
  } finally {
    client.close();
    if (auth === client) auth = null;
  }
}
const localOnlyMessage = "Try scroll, screenshot, open or label.";
function setupHandler(name, fn) {
  if (!waylandOnly) ipcMain.handle(name, fn);
}
const shortcuts = new LocalCommands();
// Keep overlay bounds and input transparency under XWayland. Hyprland handles
// actual input and capture, including native Wayland clients.
// GNOME does the same through its desktop portal.
const compositor = Boolean(driver.hypr || driver.gnome);
if (compositor) app.commandLine.appendSwitch("ozone-platform", "x11");
// Electron selects Wayland or X11 before running this file. Let the GNOME
// relaunch pass the original environment to Opensky itself, once.
const relaunch =
  driver.gnome &&
  !process.argv.includes("--stop") &&
  !process.argv.some((arg) => arg.startsWith("--ozone-platform="));
const providerEnv = relaunch ? {} : takeProviderEnvironment(process.env);
const mac = process.platform === "darwin";
let bar,
  overlay,
  presence,
  setup,
  hotkey,
  onDevice,
  live,
  voice = false,
  busy = false,
  epoch = 0,
  previous,
  escapeTime = 0,
  escapeTimer,
  idleTimer,
  clearMarks,
  stopActiveWatch;
// A custom port means someone runs their own speech server.
let whisper = null;
const packagedPrograms = (name) =>
  app.isPackaged
    ? path.join(process.resourcesPath, name)
    : path.join(
        __dirname,
        "../vendor",
        name,
        (mac ? "mac" : "win") + "-" + process.arch,
      );
function packagedWhisper() {
  if (linux || process.env.OPENSKY_WHISPER_PORT) return;
  const server = new WhisperServer(packagedPrograms("whisper"));
  server.incomplete = !server.available();
  // From source, people may not have built it. An installed app always has it.
  if (server.incomplete && !app.isPackaged) return;
  whisper = server;
  usePackagedWhisper(server);
}
let config = {},
  configPath,
  shortcut,
  barReady = false,
  startedAtLogin = false;
let toBar = (...message) => bar.webContents.send(...message);
const ui = (name, data) => bar && !bar.isDestroyed() && toBar("ui", name, data);
// What the menu says while something happens.
let doingNow = "";
const status = (text) => {
  doingNow = text;
  ui("status", text);
};
// Show how a request ended: “done”, “reply”, “paused”, “missed” or “notice”.
function end(kind, data) {
  ui("end", {
    kind,
    ...(kind === "notice" ? { notice: data } : { text: data }),
  });
  // The practice in setup moves on when a request has worked.
  setup?.ended(kind);
}
// Messages reach us translated. Keep the original to tell what went wrong.
const originals = new Map();
const trace = (text, values) => {
  const out = tr(text, values);
  if (originals.size > 200) originals.clear();
  originals.set(out, text);
  return out;
};
// The request as it was typed or heard, so nobody has to repeat it.
let request = "",
  acted = false;
const paused = (message) => ({
  title: tr("Paused"),
  text: message.replace(/^[^·]+· /, ""),
  left: { label: tr("Stop"), act: "dismiss" },
  right: { label: tr("Carry on"), act: "carry" },
});
function problem(message) {
  const original = originals.get(message) || message;
  if (original === "Action cancelled") {
    if (!answered || answered.why === "stop") return;
    return end("notice", unanswered(answered.why, answered.effect, tr));
  }
  if (original === "Paused · You took control")
    return end("paused", tr("Paused. You took over."));
  // There is nothing to carry on, set up or switch to in local-only mode.
  if (waylandOnly)
    return end("notice", {
      title: tr(
        original.startsWith("Paused · ") ? "Paused" : "That didn’t work",
      ),
      text: original.startsWith("Paused · ")
        ? tr(message).replace(/^[^·]+· /, "")
        : tr(message),
      right: { label: tr("OK"), act: "dismiss" },
    });
  if (original.startsWith("Paused · ") || original === "Cancelled")
    return end("notice", paused(tr(message)));
  end(
    "notice",
    trouble(message, {
      original,
      connection: provider(),
      platform: process.platform,
      tr,
    }),
  );
}
const primary = () => screen.getPrimaryDisplay();
// On GNOME the person picks which display to share.
const shared = () => {
  if (!driver.gnome) return primary();
  const display = portalDisplay(screen.getAllDisplays(), driver.portal.bounds);
  if (!display) throw Error("Can't verify the display selected in GNOME.");
  return display;
};
const apiKey = () => readKey(provider(), config, safeStorage, providerEnv);
function reviewPosition() {
  if (!windows || !bar?.isVisible())
    return {
      display: shared(),
      anchor: driver.gnome ? undefined : layout.anchor(),
    };
  const b = bar.getBounds();
  // Follow a dragged bar. The capture source and input coordinates still
  // belong to the shared display.
  return {
    display: screen.getDisplayMatching(b),
    anchor: {
      center: b.x + b.width / 2,
      top: b.y + b.height + 6,
      above: b.y - 6,
    },
  };
}
function targetPoint({ x, y }, bounds) {
  return {
    x:
      bounds.x +
      Math.min(bounds.width - 1, Math.round((x * bounds.width) / 1000)),
    y:
      bounds.y +
      Math.min(bounds.height - 1, Math.round((y * bounds.height) / 1000)),
  };
}
const guard = new Guard({
  access: platformAccess(),
  atControl: windows
    ? (item, run) =>
        visibility.clearFor(targetPoint(item, primary().bounds), run)
    : undefined,
  bounds: () => {
    if (
      compositor ||
      (mac && !systemPreferences.isTrustedAccessibilityClient(false))
    )
      return null;
    const display = primary();
    if (mac) return display.bounds;
    if (linux && display.scaleFactor !== 1) return null;
    return linux
      ? display.bounds
      : screen.dipToScreenRect(null, display.bounds);
  },
  showLabel: mark,
  read: () => media("frame"),
  front: frontApp,
  approve: async (proposal) => {
    let keyboard = false,
      clicked = false,
      touched = false;
    // Never carry sound from an approval into a cloud utterance.
    dictation?.pause();
    const spoken = await canHearAnswer(proposal.signal);
    const front = mac ? keepFront({ read: frontApp, delay }) : null;
    let allowed;
    try {
      allowed = await approve(proposal, tr, {
        locale,
        ...reviewPosition(),
        globalKeys: !driver.gnome,
        listen: spoken ? listenForAnswer : undefined,
        onEnd: (why, question) => {
          answered = { why, question, effect: proposal.kind };
        },
        onStop: () => stop(),
        onVisible: (visible) => {
          ui("review", visible);
          visibility.review(visible);
        },
        onClick: (allow) => {
          touched = true;
          clicked = allow;
        },
        onShortcut: () => {
          keyboard = true;
        },
      });
      // Only a click in the question moves the keyboard. After a timeout the
      // person may be typing in the bar.
      // Clicking its text brings Opensky forward too, whatever answers it.
      const forward = () => !bar.isFocused() && frontApp()?.pid === process.pid;
      if (front && (touched || forward())) {
        await front.restore(proposal.signal);
        // The bar couldn't hide again while it had the keyboard.
        visibility.review(false);
      }
    } finally {
      // Also when the question couldn't be shown.
      front?.stop();
    }
    if (allowed && keyboard && driver.waitForApprovalRelease)
      await waitKeys(driver.waitForApprovalRelease, {
        signal: proposal.signal,
      });
    // The click on Allow belongs to the review. Subsequent input still pauses.
    if (allowed && driver.gnome && !proposal.signal.aborted)
      await driver.reviewed();
    return allowed && (clicked ? "click" : keyboard ? "keys" : true);
  },
  clicks: () => driver.clicks?.(),
  strokes: () => driver.strokes?.(),
  inFront: frontNow,
  reviewMode,
  patchMatches,
});
function reviewMode() {
  // A temporary connection never inherits a provider's reduced review setting.
  return call?.control ? "all" : reviewLevel(config);
}
// The answer to a question is always recognized on this computer. Without a
// speech server here, people click or use the keys. It never goes to an AI.
let answer, answered;
async function canHearAnswer(signal) {
  if (call) return false;
  if (!voice || !whisperLanguage(languageScope(config))) return false;
  return Promise.race([
    ready("whisper", fetch, signal).then(
      () => true,
      () => false,
    ),
    delay(600).then(() => false),
  ]);
}
function listenForAnswer({ words, answer: reply, level }) {
  const language = languageScope(config);
  const heard = new Answer({
    rate: live?.rate || 24000,
    words,
    level,
    answer: reply,
    transcribe: (audio, signal) =>
      transcribe(audio, fetch, signal, language, tr),
  });
  answer = heard;
  return {
    close() {
      heard.close();
      if (answer === heard) answer = null;
    },
  };
}
const numbers = new Numbers({
  guard,
  size: () => primary().bounds,
  show: (points) => mark({ action: "numbers", points }),
  hide: clearOverlay,
  click: (step) => act([step]),
  expire: () => {
    if (!busy && !voice) globalShortcut.unregister("Escape");
    if (!busy) end("note", tr("Numbers hidden."));
  },
});
let numberedEpoch;
async function navigate(command) {
  shortcuts.reset();
  if (command === "show" && voice && !live?.speech?.recognize)
    return tr("Stop live sharing before showing numbers.");
  const token = (numberedEpoch = epoch);
  try {
    if (!windows && (command === "show" || Number.isInteger(command)))
      visibility.park();
    return tr(await numbers.run(command));
  } finally {
    if (numberedEpoch === token) numberedEpoch = undefined;
  }
}
const permissionState = () =>
  permissions(
    process.platform,
    systemPreferences,
    driver.hypr,
    undefined,
    undefined,
    driver.gnome,
  );
const login = new Login({ app });
const updates = new Updates({
  tr,
  app,
  shell,
  busy: () => busy || voice || draftId !== undefined,
  beforeRestart: () => stop(),
  // The bar asks, so the answer is one of its two buttons.
  ask: async ({ title, text, action }) => {
    await show();
    confirmUpdate?.(false);
    return new Promise((resolve) => {
      confirmUpdate = resolve;
      end("notice", {
        title,
        text,
        ...(action && { left: { label: tr("Later"), act: "dismiss" } }),
        right: action
          ? { label: action, act: "update" }
          : { label: tr("OK"), act: "dismiss" },
      });
    });
  },
  // An update is waiting, or was taken back.
  offered: () => {
    presence?.refresh();
    if (bar?.isVisible()) updates.offer ? tellNews() : ui("offer");
  },
  progress: (text, percent) => {
    updateProgress = text;
    if (percent !== undefined)
      ui("update", { title: text, text: tr("You can keep working."), percent });
    refreshSettings();
  },
});
let updateProgress = "";
// What the bar mentions when it has nothing else to say, one at a time. That it
// asks less since the update, that it keeps itself up to date, and then each
// update that’s waiting.
let quietOpen = false;
function tellNews() {
  if (waylandOnly || !config.onboarded || setup?.active) return;
  // They’ve read enough when setup closes. It waits for the next time.
  if (quietOpen) return void (quietOpen = false);
  if (config.asksLess === false)
    return ui("offer", {
      title: tr("Opensky asks less now"),
      text: tr(
        "It checks with you only when it matters, like before paying or deleting. You can go back to approving every step.",
      ),
      seen: "asks:seen",
      left: { label: tr("Change"), act: "settings", page: "ask" },
      right: { label: tr("OK"), act: "dismiss" },
    });
  if (updates.shouldTell(config.automaticUpdates))
    return ui("offer", {
      ...(updates.installs()
        ? {
            title: tr("Opensky keeps itself up to date"),
            text: tr(
              "Once a day, it gets new versions from GitHub and installs them when you quit. GitHub sees your internet address, but nothing you say or do.",
            ),
          }
        : {
            title: tr("Opensky checks for updates"),
            text: tr(
              "Once a day, it asks GitHub if there’s a new version. GitHub sees your internet address, but nothing you say or do.",
            ),
          }),
      seen: "daily:on",
      left: { label: tr("Turn off"), act: "daily:off" },
      right: { label: tr("Keep on"), act: "dismiss" },
    });
  const update = updates.offer;
  if (!update) return;
  const { version } = update;
  ui("offer", {
    ...(updates.ready
      ? {
          title: tr("Opensky {version} is ready", { version }),
          text: tr("It restarts in a few seconds and keeps your settings."),
          right: { label: tr("Restart"), act: "update:restart" },
        }
      : {
          title: tr("Opensky {version} is available", { version }),
          text: tr("This copy can’t update itself. Download the new one."),
          right: { label: tr("View release"), act: "update:page" },
        }),
    close: "update:later",
    left: { label: tr("Later"), act: "update:later" },
  });
}
async function checkForUpdates() {
  await updates.check();
}
function write(next) {
  // A change of assistant or speech route must not quietly restore a
  // previous cloud choice when the user comes back from a local mode.
  if (
    next.sonioxVoice &&
    (next.voice === false ||
      next.provider !== config.provider ||
      next.localVoice !== config.localVoice ||
      next.routerAudio !== config.routerAudio ||
      !acceptsMotionInput(next))
  ) {
    next = { ...next };
    delete next.sonioxVoice;
  }
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
}
// The text of a setting's window never decides more than that setting.
function change(name, value) {
  const next = setOption(config, name, value);
  if (name === "autoListen" && value && config.voice === false)
    throw Error("Turn on Voice first.");
  write(next);
  if (name === "automaticUpdates") updates.schedule(value);
  if (name === "show") applyPresence();
  // These shape a session, so the next request starts a new one.
  if (
    [
      "language",
      "preferences",
      "speed",
      "localVoice",
      "fluidVoice",
      "autoListen",
      "voice",
    ].includes(name)
  )
    stop();
  if (!useFluid() || config.voice === false) fluid?.close();
  refreshSettings();
  return settings();
}
// Paid voice sessions have a separate, one-shot entry point. The shortcut,
// a saved preference or a provider response cannot start one.
const {
  VoiceCall,
  Duplex,
  liveModel,
  validChoice,
  storeVoiceKey,
  voiceKey,
  voiceProblem,
  keyProblem,
  invalid: callError,
} = require("./voice-call");
let call;
function voiceOptions() {
  if (!windows || !config.onboarded || config.voice === false) return;
  return {
    saved: !!config.voiceSecret,
    existing: !!(config.secret || providerEnv.OPENAI_API_KEY),
  };
}
function availableForCall(event) {
  return (
    fromBar(event) &&
    bar.isFocused() &&
    !!voiceOptions() &&
    !setup?.active &&
    !busy &&
    !call &&
    !reviewing() &&
    draftId === undefined &&
    (!dictation || dictation.mode === "tap")
  );
}
let gesture;
ipcMain.on("voiceGesture", (event, kind) => {
  if (kind === "draft") {
    if (
      fromBar(event) &&
      bar.isFocused() &&
      draftId !== undefined &&
      !voice &&
      !busy &&
      !reviewing()
    )
      gesture = { kind, id: draftId, at: performance.now() };
    return;
  }
  if (
    availableForCall(event) &&
    !voice &&
    !dictation &&
    ["talk", "share", "save", "remove", "mic"].includes(kind)
  )
    gesture = { kind, at: performance.now() };
});
function consumeGesture(event, kind) {
  if (!fromBar(event)) return false;
  const last = gesture;
  gesture = undefined;
  return (
    last?.kind === kind &&
    performance.now() - last.at < 1500 &&
    availableForCall(event) &&
    !voice &&
    !dictation
  );
}
ipcMain.on("voiceMenu", (event) => {
  if (
    !fromBar(event) ||
    !voiceOptions() ||
    busy ||
    reviewing() ||
    setup?.active ||
    call ||
    draftId !== undefined ||
    (dictation && dictation.mode !== "tap")
  )
    return;
  if (voice || dictation) stop();
  show({ listen: false, news: false });
  ui("open", "conversation");
});
ipcMain.handle("voiceKey", async (event, key) => {
  if (!consumeGesture(event, key === null ? "remove" : "save"))
    throw Error("Voice settings unavailable.");
  try {
    const before = config;
    const updated = await storeVoiceKey(before, key, safeStorage);
    if (before !== config || !availableForCall(event) || voice || dictation)
      throw Error();
    write(updated);
  } catch {
    throw Error("Use an OpenAI project key and unlock the Windows key store.");
  }
  return settings();
});
// The isolated preload owns these four physical buttons. There is no
// general renderer method for reading, writing or activating a Soniox key.
function canChangeSoniox(event) {
  return (
    windows &&
    fromBar(event) &&
    bar.isFocused() &&
    config.onboarded &&
    !setup?.active &&
    !voice &&
    !busy &&
    !call &&
    !reviewing() &&
    !dictation &&
    draftId === undefined
  );
}
let savingSoniox = false;
ipcMain.on("sonioxControl", async (event, action, key) => {
  if (!canChangeSoniox(event) || savingSoniox) {
    if (fromBar(event)) ui("sonioxResult", false);
    return;
  }
  savingSoniox = true;
  const before = config;
  try {
    if (action === "enable" && !sonioxOptions()?.available) throw Error();
    const next = await changeSoniox(before, action, "eu", key, safeStorage);
    if (before !== config || !canChangeSoniox(event)) throw Error();
    write(next);
    if (useSoniox()) fluid?.close();
    refreshSettings();
    ui("sonioxResult", true);
  } catch {
    ui("sonioxResult", false);
  } finally {
    savingSoniox = false;
  }
});
ipcMain.handle("conversation", async (event, options) => {
  if (
    !consumeGesture(event, options?.control ? "share" : "talk") ||
    !validChoice(options)
  )
    throw Error("Voice settings unavailable.");
  if (!["ready", "test"].includes(permissionState().mic))
    throw Error("Voice stopped. Check your microphone and try again.");
  const id = ++voiceSequence;
  const current = new VoiceCall(
    id,
    { ...options, language: languageScope(config) },
    (name, data) => {
      if (call === current) ui(name, data);
    },
    (message) => {
      if (call !== current) return;
      stop();
      end("notice", {
        title: tr("OpenAI voice"),
        text: tr(message),
        left: { label: tr("Close"), act: "dismiss" },
        right:
          message === keyProblem
            ? { label: tr("API key"), act: "settings", page: "voiceKey" }
            : { label: tr("Voice"), act: "settings", page: "conversation" },
      });
    },
  );
  // Retire outstanding callbacks and tracks belonging to the former provider.
  sharing.end();
  ui("releaseDisplay");
  call = current;
  voice = busy = true;
  holding = bar.isFocused();
  request = "";
  acted = false;
  clearTimeout(idleTimer);
  live?.close();
  live = null;
  numbers.clear();
  shortcuts.reset();
  watchEscape();
  ui("busy", true);
  status(tr("Connecting to {service}", { service: "OpenAI" }));
  try {
    const before = config;
    const key = await voiceKey(
      before,
      safeStorage,
      () => providerEnv.OPENAI_API_KEY,
      (updated) => {
        if (call === current && !current.closed && before === config)
          write(updated);
      },
    );
    if (call !== current || current.closed) return;
    if (live) throw Error(callError);
    connect(current, key);
    if (!(await current.gate.promise) || call !== current) return;
    busy = false;
    ui("busy", false);
    presence?.setToolTip(listeningTip());
    return {
      capture: false,
      rate: 24000,
      call: id,
      model: current.model,
      control: current.control,
      minutes: current.minutes,
    };
  } catch {
    current.end(callError);
  }
});
ipcMain.on("played", (event, id, serial, ms) => {
  if (fromBar(event) && call && id === call.id) call.progress(serial, ms);
});
function settings() {
  const scope = languageScope(config);
  const secondaryLanguage = Array.isArray(scope) ? scope[1] : undefined;
  if (waylandOnly)
    return {
      wayland: true,
      locale,
      platform: process.platform,
      language: languageCode(config.language),
      secondaryLanguage,
      languages: languageCatalog(),
    };
  // A broken autostart path must not stop the rest of Settings from loading.
  const loginStatus = login.status();
  const connection = provider();
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    openaiVoice: voiceOptions(),
    soniox: sonioxOptions(),
    automaticUpdates: config.automaticUpdates !== false,
    updatesItself: updates.installs(),
    updateProgress,
    provider: connection,
    configured: configured(),
    model: modelSettings(config, providerEnv)[connection] || chosen,
    models: modelSettings(config, providerEnv),
    locale,
    credentials: credentials(config, providerEnv),
    customBaseUrl: config.customBaseUrl || "",
    // Who turns speech into text: this computer or the AI itself.
    hears: hearsDirectly() ? "ai" : "here",
    language: languageCode(config.language),
    secondaryLanguage,
    languages: languageCatalog(),
    preferences: config.preferences || "",
    slow: !!config.slow,
    steadyBar: steadyBar(config.steadyBar, primary()),
    reviewMode: reviewMode(),
    shareControls: config.shareControls === true,
    // Only these desktops can name their buttons.
    controlNames: !driver.hypr && !driver.gnome,
    pointerMode: pointerMode(config.pointerMode),
    speed: config.speed || "",
    shortcut,
    shortcutKeys: labels(shortcut),
    shortcutFixed: !!driver.gnome,
    show: config.show || "both",
    startAtLogin: loginStatus.enabled,
    startAtLoginAvailable: loginStatus.available,
    startAtLoginError: loginStatus.error,
    startedAtLogin,
    voice: config.voice !== false,
    autoListen: automaticVoice(),
    packagedVoice: !!whisper,
    fluidAvailable: fluidAvailable(),
    fluidVoice: useFluid(),
    onboarded: !!config.onboarded,
    setupStep: config.setupStep || "",
    platform: process.platform,
    hypr: !!driver.hypr,
    gnome: !!driver.gnome,
    permissions: permissionState(),
  };
}
// The optional runtime lives beside the packaged app, never in the profile.
// A device or language without this bundle keeps its existing voice path.
const {
  SonioxStream,
  sonioxProfile,
  changeSoniox,
  sonioxKey,
} = require("./soniox");
const { bundledFluid } = require("./fluid-engine");
const { FluidInput, acceptsMotion, tooLong } = require("./fluid-input");
const fluid = windows
  ? bundledFluid(app.isPackaged && process.resourcesPath)
  : null;
let dictation,
  draftId,
  voiceSequence = 0;
function acceptsMotionInput(settings = config) {
  return acceptsMotion({
    platform: process.platform,
    arch: process.arch,
    custom: !!process.env.OPENSKY_WHISPER_PORT,
    direct: hearsDirectly(),
    provider: provider(),
    language: languageScope(settings),
  });
}
function fluidAvailable() {
  return !!fluid && acceptsMotionInput();
}
function sonioxOptions() {
  if (!windows || !config.onboarded) return;
  return sonioxProfile(config, config.voice !== false && acceptsMotionInput());
}
function useSoniox() {
  return sonioxOptions()?.enabled === true;
}
function useFluid() {
  return fluidAvailable() && config.fluidVoice !== false && !useSoniox();
}
function usesDictation() {
  return useSoniox() || useFluid();
}
function clearDictation() {
  dictation?.close();
  dictation = undefined;
  draftId = undefined;
}
function newDictation(mode) {
  const id = ++voiceSequence;
  const source = useSoniox() ? config : null;
  const soniox = !!source;
  const current = new FluidInput({
    id,
    mode,
    engine: soniox ? null : fluid,
    makeStream: soniox
      ? (callbacks) =>
          new SonioxStream({
            ...callbacks,
            region: "eu",
            language: languageScope(source),
            readKey: () => sonioxKey(source, safeStorage),
          })
      : undefined,
    conversation: connect,
    display: (phase, text, fixed) => {
      if (dictation !== current) return;
      if (phase === "seal") {
        busy = true;
        presence?.setToolTip(
          soniox ? tr("Finishing with Soniox…") : tr("Transcribing locally…"),
        );
      }
      ui("dictation", { id, phase, text, fixed, soniox });
    },
    failed: (message) => {
      if (dictation !== current) return;
      if (!current.started) {
        clearDictation();
        ui("expired", id);
        return;
      }
      stop();
      end("note", tr(message));
    },
    final: (text) => {
      if (dictation !== current || !voice || reviewing()) return;
      // No command, screen or AI until the user accepts this editable result.
      stop();
      draftId = id;
      show({ listen: false, news: false });
      ui("dictated", { id, text, soniox });
    },
  });
  return (dictation = current);
}
function shortcutVoice(down) {
  if (dictation) return stop();
  const current = newDictation(down ? "pending" : "tap");
  ui("opened", current.id);
  if (!down) return;
  return {
    hold: () => current.hold(),
    up: (held) => (held ? current.release() : current.tap()),
    limit: () => current.fail(tooLong),
  };
}
ipcMain.on("declineVoice", (event, id) => {
  if (!fromBar(event) || !Number.isSafeInteger(id)) return;
  if (id === draftId || (id === dictation?.id && !dictation.started))
    clearDictation();
});
function automaticVoice() {
  return listensOnOpen(config, {
    voiceHere: !!whisper || useSoniox(),
    direct: hearsDirectly(),
  });
}
function hearsDirectly() {
  const id = provider();
  return (
    isLive(id) ||
    (id === "openrouter" && !!config.routerAudio) ||
    (id === "chatgpt" && !config.localVoice)
  );
}
function refreshSettings() {
  if (waylandOnly) return;
  const data = settings();
  ui("prefs", data);
  setup?.send("prefs", data);
}
// Handlers answer only Opensky's own bar and setup window, never a frame
// inside them.
const ours = (event) => setup?.owns(event) || fromBar(event);
function handle(name, fn) {
  setupHandler(name, (event, ...args) => {
    if (!ours(event)) throw Error("Unknown window.");
    if (call) throw Error("Voice settings unavailable.");
    return fn(...args);
  });
}
handle("set", change);
handle("account", (login) => account(login === true));
handle("checkUpdates", checkForUpdates);
handle("startAtLogin", (enabled) => {
  if (typeof enabled !== "boolean") throw Error("Choose on or off.");
  login.set(enabled);
  refreshSettings();
  return settings();
});
handle("openLink", (address) => {
  const url = URL.parse(address);
  if (url?.protocol !== "https:" || url.username || url.password)
    throw Error("Opensky only opens secure web addresses.");
  return shell.openExternal(url.href);
});
handle("openSetup", (step) => setup.open(step));
// Setup reports where it is. Once somebody reaches the practice, Opensky is
// ready to use, so closing the window there doesn't start it over next time.
const onboard = (next) => ({
  ...next,
  onboarded: true,
  reviewMode: next.reviewMode || reviewMode(),
});
function remember(step) {
  const next = setOption(config, "setupStep", step);
  write(["practice", "ready"].includes(step) ? onboard(next) : next);
  presence?.refresh();
}
handle("setup", async (action, value) => {
  if (action === "begin") return setup.begin();
  if (action === "card") return setup.card;
  if (action === "helperKind") return setup.kind;
  if (action === "helper" && ["ctl", "scr"].includes(value))
    return setup.showHelper(value);
  if (action === "listen") {
    if (!whisperLanguage(languageScope(config))) throw Error("Typing only.");
    await ready("whisper");
    // Loading takes a moment. Never listen once they've left that screen.
    if (setup.step !== "voice") return;
    setup.startTrial();
    bar.showInactive();
    return ui("listen");
  }
  if (action === "quiet") return setup.stopTrial();
  if (action === "showBar") return show();
  if (action === "finish") {
    const next = onboard(config);
    delete next.setupStep;
    write(next);
    setup.close();
    refreshSettings();
    quietOpen = true;
    return show();
  }
});
// ChatGPT's own sign-in program. People who already have one keep it.
handle("connector", async () => {
  try {
    return void codex.command();
  } catch {
    let last = 0;
    await installConnector({
      progress: (done, total) => {
        if (done < total && Date.now() - last < 150) return;
        last = Date.now();
        setup.send("connector", { done, total });
      },
    }).catch((error) => {
      throw Error(
        {
          space: "There isn’t enough free space for the ChatGPT connector.",
          changed:
            "The ChatGPT connector didn’t arrive intact, so Opensky threw it away. Try again.",
        }[error.kind] ||
          "The ChatGPT connector couldn’t be downloaded. Check your internet connection.",
      );
    });
  }
});
handle("onDevice", (action) => {
  if (action === "download") onDevice.download();
  else if (action === "cancel") onDevice.cancel();
  return onDevice.state();
});
handle("shortcut", async (action, value) => {
  if (action === "record") hotkey.pause();
  else if (action === "cancel") hotkey.resume();
  else if (action === "change") {
    const result = await hotkey.change(value);
    if (result.value) {
      shortcut = result.value;
      write({ ...config, shortcut });
      refreshSettings();
    }
    return result.error ? { ...result, keys: labels(value) } : result;
  }
});
// Connect only after the service accepted the key. Until then, the AI that
// worked before stays in place.
handle("connect", async (choice) => {
  const { connection, model, key = "", address } = choice || {};
  if (typeof key !== "string" || typeof model !== "string")
    throw Error("Choose a model first.");
  const same = connection === provider() && config.provider;
  const prefs = {
    ...config,
    provider: connection,
    model,
    key: key.trim(),
    baseUrl: address ?? config.customBaseUrl,
    preferences: config.preferences || "",
    reviewMode: reviewMode(),
    // A new AI never inherits permission to read names, or to be sent sound
    // as soon as the bar opens. A “no” to listening stays a no.
    autoListen: same || !config.autoListen ? config.autoListen : undefined,
    shareControls: same ? config.shareControls : false,
  };
  // Check the form first, so a key is only ever sent to its own service.
  const next = saveConfig(config, prefs, safeStorage, providerEnv);
  const secret = readKey(connection, next, safeStorage, providerEnv);
  if (slots[connection] && connection !== "custom" && (key || !same))
    await checkKey(connection, model, secret).catch((error) => {
      throw error.text ? Error(tr(error.text, error.values)) : error;
    });
  // Speech stays here whenever Opensky brings its own speech server.
  next.routerAudio =
    connection === "openrouter" &&
    !whisper &&
    !!routerList?.find((m) => m.id === model)?.audio;
  next.onboarded = !!config.onboarded;
  const before = reviewMode();
  write(next);
  chosen = "";
  stop();
  refreshSettings();
  // “Never ask” was a choice for the AI they had. Say that it ended.
  if (next.reviewMode !== before)
    end("notice", {
      title: tr("Opensky asks again"),
      text: tr(
        "You switched AI, so it checks with you before anything that matters.",
      ),
      left: { label: tr("Change"), act: "settings", page: "ask" },
      right: { label: tr("OK"), act: "dismiss" },
    });
  return settings();
});
handle("forgetKey", () => {
  const slot = slots[provider()];
  if (!slot) return settings();
  const next = { ...config };
  if (next.autoListen) delete next.autoListen;
  delete next[slot];
  write(next);
  stop();
  refreshSettings();
  return settings();
});
handle("inspectServer", (address, key, name) =>
  inspectServer(
    address,
    typeof key === "string" && key ? key.trim() : readSavedServerKey(address),
    fetch,
    name,
  ).catch((error) => {
    throw error.text ? Error(tr(error.text, error.values)) : error;
  }),
);
// A saved key belongs to one address and is never sent to another.
function readSavedServerKey(address) {
  const next = { ...config, customBaseUrl: normalizeBaseUrl(address) };
  return readKey("custom", next, safeStorage, providerEnv) || "";
}
let routerList;
// Everything the current service offers, for people who want another model.
handle("models", async () => {
  const id = provider();
  const list = {
    openrouter: async () => (routerList = await catalog()),
    trustedrouter: trustedRouterModels,
    vercel: gatewayModels,
    deepseek: async () =>
      deepseekModels(readKey("deepseek", config, safeStorage, providerEnv)),
    chatgpt: () => account(false),
    ollama: async () =>
      (await discover("ollama", fetch, false)).models.map((id) => ({ id })),
    custom: async () =>
      (
        await inspectServer(
          config.customBaseUrl,
          readSavedServerKey(config.customBaseUrl),
        )
      ).models.filter((m) => m.sees !== false),
  }[id];
  return list ? (await list()).map((m) => ({ id: m.id })) : [];
});
const openMicrophone = () =>
  shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
const oldAccess =
  mac && app.isPackaged
    ? new OldAccess(path.join(process.resourcesPath, "../Info.plist"))
    : null;
handle("permissions", async (action) => {
  // Only for something that's off, and only after a press on its button.
  const off = { input: "allow", screen: "allow", mic: "settings" }[action];
  const cleared =
    off && oldAccess && permissionState()[action] === off
      ? await oldAccess.clear(action)
      : false;
  if (action === "input" && mac) {
    systemPreferences.isTrustedAccessibilityClient(true);
    if (!systemPreferences.isTrustedAccessibilityClient(false))
      shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }
  if (action === "input" && driver.gnome) await testSharing();
  if (action === "screen" && mac)
    shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  // Ask with the system's own prompt. A “no” comes back as the new state.
  if (action === "askMic" && mac)
    await requestMicrophone(systemPreferences, null).catch(() => {});
  if (action === "mic" && mac)
    // With the old entry gone, macOS can ask again in its own window.
    await requestMicrophone(
      systemPreferences,
      cleared && permissionState().mic === "allow" ? null : openMicrophone,
    ).catch(() => {});
  if (action === "mic" && process.platform === "win32")
    shell.openExternal("ms-settings:privacy-microphone");
  if (action === "help" && linux)
    shell.openExternal(
      "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
    );
  return permissionState();
});
// One check for everything. The picture is measured here and then dropped.
handle("testAccess", async () => {
  if (driver.gnome) await testSharing();
  const frame = await media("frame");
  const image = nativeImage.createFromDataURL(frame);
  if (image.isEmpty()) throw Error("Opensky couldn’t see the screen.");
  if (!busy && !voice) ui("release");
  const state = permissionState();
  if (config.voice !== false && !hearsDirectly() && !linux)
    await (useFluid() ? fluid.start() : ready("whisper"));
  refreshSettings();
  return state;
});
const layout = new BarBounds();
function position(size) {
  const bounds = bar.getBounds();
  const next = layout.fit(screen, bounds, size);
  if (Object.keys(next).some((key) => next[key] !== bounds[key]))
    bar.setBounds(next);
  // macOS draws the shadow from the shape of the window's contents.
  if (mac) bar.invalidateShadow();
}
// The icon, the shortcut and a second launch all lead here.
function open() {
  if (waylandOnly || config.onboarded) return show();
  if (setup.active) return setup.returnToWindow();
  return setup.open(config.setupStep || "welcome");
}
// What the menu says. Trouble comes first, with the way to fix it.
function presenceState() {
  const state = {
    tr,
    keys: labels(shortcut),
    busy: busy || draftId !== undefined || reviewing(),
    listening: waylandOnly || config.voice === false ? undefined : voice,
    updates: !waylandOnly,
    updateReady: !!updates.ready,
    settings: !waylandOnly,
    text: tr("Ready"),
  };
  if (waylandOnly) return state;
  const off = (text, label, id) =>
    Object.assign(state, { kind: "warn", text: tr(text), fix: { id, label } });
  const { mic, input, screen } = permissionState();
  if (reviewing())
    Object.assign(state, { kind: "warn", text: tr("Waiting for you") });
  else if (busy)
    Object.assign(state, { kind: "busy", text: doingNow || tr("Working") });
  else if (voice) Object.assign(state, { kind: "busy", text: tr("Listening") });
  else if (!config.onboarded)
    off("Setup isn’t finished", tr("Finish setup"), "setup");
  else if (config.voice !== false && ["settings", "restricted"].includes(mic)) {
    off("Microphone is off", tr("Turn on microphone"), "mic");
    state.listening = undefined;
  } else if (mac && (input !== "ready" || screen !== "ready"))
    off("Some access is off", tr("Turn on access"), "access");
  return state;
}
function applyPresence() {
  presence.apply(config.show || "both");
}
function choose(id) {
  if (id === "stop") return stop();
  if (id === "quit") return app.quit();
  if (id === "updates") return checkForUpdates();
  if (id === "setup") return open();
  if (id === "access") return setup.open("access");
  if (id === "mic") return openMicrophone();
  if (id === "show") return open();
  // Settings has boxes to type in, such as for a key. While Opensky listens,
  // the bar would give the keyboard back to another app at the first sound.
  if (draftId !== undefined) return show({ listen: false, news: false });
  if (id === "settings" && voice) stop();
  show({ listen: false });
  if (id === "listen") {
    if (useSoniox()) gesture = { kind: "mic", at: performance.now() };
    ui("listen");
  }
  if (id === "settings") ui("open", "main");
}
// Opening the bar starts listening. Coming back to one that was only out of
// the way, or opening it for something else, doesn't.
async function show({ listen = true, news = true } = {}) {
  if (!bar || bar.isDestroyed()) return;
  const opened =
    listen && !bar.isVisible() && !visibility?.parked && !setup?.active;
  visibility?.forget();
  if (!bar.isFocused()) {
    if (waylandOnly) {
      if (busy) stop();
      const { signal } = guard;
      const target = await wayland.target(signal).catch((error) => ({ error }));
      if (signal.aborted || bar.isDestroyed()) return;
      previous = target;
    } else previous = driver.active?.();
  }
  bar.show();
  bar.focus();
  guard.access.warm?.();
  ui("focus");
  if (waylandOnly && previous?.error) problem(previous.error.message);
  if (news) tellNews();
  if (opened && !busy && !voice && !useSoniox()) ui("opened");
}
// The bar stays above other windows, so it would cover GNOME's dialog.
async function share() {
  if (!driver.gnome) return;
  const token = epoch;
  if (!driver.ready() && bar.isVisible()) {
    visibility.parked = true;
    bar.hide();
  }
  try {
    await driver.open();
  } finally {
    // After Stop, the bar may be hidden for the next request instead.
    if (token === epoch) visibility.restore();
  }
}
// Checking the permission isn't a reason to keep sharing.
async function testSharing() {
  const token = epoch;
  try {
    await share();
    await capture();
  } finally {
    if (token === epoch) {
      if (!busy && !voice) driver.close();
      show({ listen: false });
    }
  }
}
// While Opensky waits for the first words, the bar keeps the keyboard, so
// people can type instead. It hands it back as soon as they speak.
let holding = false;
// When a window gets the keyboard back, the ring around its text box fades in
// again. The first picture waits for that, or the next one looks different.
let handedBack = -Infinity;
const rested = () => delay(Math.max(0, handedBack + 250 - performance.now()));
function handBack() {
  if (!holding) return;
  holding = false;
  if (!bar || bar.isDestroyed() || !bar.isFocused()) return;
  handedBack = performance.now();
  letGo(bar, previous, driver.focus);
}
// People can click the bar between two spoken requests. Nothing is running then,
// so it isn't a takeover. The bar keeps the keyboard until they speak again. If
// they typed in it, such as in Settings, it stays there. Their next letters must
// not end up in another app, so the request pauses instead.
function barFocused() {
  if (voice && !busy && !linux) holding = "clicked";
}
function barTyped({ type }) {
  if (type === "keyDown" && holding === "clicked") holding = false;
}
async function release() {
  await share();
  if (!bar || bar.isDestroyed()) return;
  if (!bar.isFocused()) {
    if (driver.gnome) await driver.release();
    return;
  }
  handedBack = performance.now();
  if (driver.hypr) {
    await driver.release();
    return;
  }
  if (linux) {
    bar.hide();
    bar.showInactive();
    if (driver.gnome) await driver.release();
    return;
  }
  // Remember the window only if Windows agreed to give it the keyboard.
  let window;
  const forced = letGo(bar, previous, (target) => {
    window = driver.focus?.(target) ? target : undefined;
  });
  return { forced, window };
}
function watchEscape() {
  if (!globalShortcut.isRegistered("Escape"))
    globalShortcut.register("Escape", () => {
      const now = Date.now();
      if (now - escapeTime < 1000) {
        stop();
        bar.hide();
      } else {
        stop();
        watchEscape();
        clearTimeout(escapeTimer);
        escapeTimer = setTimeout(() => {
          if (!busy && !voice && !numbers.active)
            globalShortcut.unregister("Escape");
        }, 1050);
        end("note", tr("Stopped. Press Esc again to hide."));
      }
      escapeTime = now;
    });
}
function clearOverlay(replacingLabel = false) {
  clearTimeout(clearMarks);
  clearTimeout(pointerTimer);
  // Keep the empty window for a direct label replacement only. If that
  // command stalls or fails, retire it even when no new mark arrives.
  if (overlay?.clear(replacingLabel === true))
    clearMarks = setTimeout(clearOverlay, 100);
}
const sharing = createShare(async () => {
  const selected = driver.gnome && driver.portal.bounds;
  if (driver.gnome && !selected) return null;
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 0, height: 0 },
  });
  if (!driver.gnome)
    return primarySource(
      sources,
      primary().id,
      driver.primaryScreen,
      screen.getAllDisplays().length,
    );
  return selected === driver.portal.bounds
    ? portalSource(sources, screen.getAllDisplays(), selected)
    : null;
});
function cancel(replacingLabel = false) {
  if (call) {
    sharing.end();
    ui("releaseDisplay");
  }
  // Whisper interrupts at speech onset, before we know the next command.
  guard.reset(numbers.active);
  disarm();
  epoch++;
  ui("cancel");
  if (!numbers.active) clearOverlay(replacingLabel);
}
function stop(message = "") {
  gesture = undefined;
  clearDictation();
  call?.close();
  call = undefined;
  numbers.clear();
  shortcuts.reset();
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  cancel();
  sharing.end();
  live?.close();
  live = null;
  // Ends GNOME's screen sharing. Only a new command or voice session opens it.
  driver.close?.();
  // Release the OCR pool with the session; a new one is built on demand.
  closeLabelWorker();
  voice = busy = holding = false;
  visibility?.restore();
  presence?.setToolTip("Opensky");
  globalShortcut.unregister("Escape");
  ui("reset");
  if (message) problem(message);
}
function listeningTip() {
  if (dictation?.makeStream) return "Soniox EU";
  if (call)
    return call.control
      ? tr("Opensky · Sharing screen and microphone")
      : tr("OpenAI voice");
  return liveModels[provider()] || provider() === "minicpm"
    ? tr("Opensky · Sharing screen and microphone")
    : tr("Opensky · Listening");
}
function finish(message, kind = "done") {
  if (guard.unverified || guard.unverifiedClick) {
    kind = "notice";
    // It held the rest back, because the keys would have gone somewhere else.
    message = guard.lost
      ? paused(tr("Paused · The target changed. Ask again."))
      : unsure(tr);
  }
  guard.reset(numbers.active);
  restPointer();
  visibility?.restore();
  presence?.setToolTip(voice ? listeningTip() : "Opensky");
  disarm();
  busy = false;
  end(kind, message);
  ui("busy", false);
  if ((dictation || call) && voice) ui("releaseDisplay");
  if (!voice) {
    if (!numbers.active) globalShortcut.unregister("Escape");
    ui("release");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      live?.close();
      live = null;
    }, 90000);
  }
}
// Only monitor physical input while a model is deciding what to do.
const cursor = () =>
  compositor ? driver.cursor() : screen.getCursorScreenPoint();
// On a Mac and on Windows, Opensky has its own pointer, so people can keep
// using their mouse. On Linux it still drives the only one there is, and
// moving that takes over.
const ownPointer = !linux;
const pointer = new Pointer({
  driver,
  cursor: () => screen.getCursorScreenPoint(),
  toScreen: (p) => (mac ? p : screen.dipToScreenPoint(p)),
});
const tookMouse = (from, to) =>
  !ownPointer && movedDuringAction(config.pointerMode, from, to);
let monitor;
function disarm() {
  clearInterval(monitor);
  monitor = null;
}
function arm() {
  handBack();
  disarm();
  const moved = watchMovement(config.pointerMode);
  let reading = false;
  const id = (monitor = setInterval(
    async () => {
      if (reading) return;
      reading = true;
      let current;
      try {
        current = await cursor();
      } catch (e) {
        if (id === monitor) stop(e.message);
        return;
      } finally {
        reading = false;
      }
      if (id !== monitor) return;
      if (bar.isDestroyed()) return disarm();
      if (
        (!ownPointer && moved(current)) ||
        driver.typing() ||
        bar.isFocused()
      ) {
        live?.interrupt();
        finish(tr("Paused. You took over."), "paused");
      }
    },
    driver.hypr ? 140 : 45,
  ));
}
let requestId = 0;
const requests = new Map();
function fromBar(event) {
  return (
    bar &&
    !bar.isDestroyed() &&
    event.sender === bar.webContents &&
    event.senderFrame != null &&
    event.senderFrame === bar.webContents.mainFrame
  );
}
ipcMain.on("result", (event, id, value, error) => {
  if (fromBar(event)) requests.get(id)?.(value, error);
});
async function capture() {
  const output = await driver.monitor();
  const shot = await driver.screenshot(output.name);
  const img = driver.gnome
    ? nativeImage.createFromBitmap(shot.image, {
        width: shot.width,
        height: shot.height,
      })
    : nativeImage.createFromBuffer(shot);
  if (img.isEmpty()) throw Error("No screen image from the desktop.");
  return img;
}
// A protected bar and pointer stay visible throughout the task.
// Check both windows even for background frames and cropped pictures.
function screenAllowed() {
  if (call) return call.canShare;
  return draftId === undefined && (!dictation || dictation.mode === "tap");
}
function media(kind, arg) {
  if (!screenAllowed()) return Promise.reject(Error("Cancelled"));
  // Recordings stay local. Keep their timer and Stop button available even
  // on older Windows versions that cannot exclude a transparent window.
  if (!windows || kind === "record") return takeMedia(kind, arg);
  const token = epoch;
  return visibility.clearFor(
    null,
    (barHidden) =>
      unseen.read((pointerHidden) => {
        if (token !== epoch) throw Error("Cancelled");
        return takeMedia(kind, arg, barHidden || pointerHidden);
      }),
    () => primary().bounds,
  );
}
async function takeMedia(kind, arg, afterHide = false) {
  if (driver.gnome && kind === "record") shared();
  if (compositor && kind !== "record") {
    let img = await capture();
    const { width, height } = img.getSize();
    if (kind === "crop") {
      const x = Math.floor((width * arg.x) / 1000),
        y = Math.floor((height * arg.y) / 1000);
      return img
        .crop({
          x,
          y,
          width: Math.max(1, Math.floor((width * arg.w) / 1000)),
          height: Math.max(1, Math.floor((height * arg.h) / 1000)),
        })
        .toDataURL();
    }
    if (Math.max(width, height) > 1440)
      img = img.resize(width >= height ? { width: 1440 } : { height: 1440 });
    return "data:image/jpeg;base64," + img.toJPEG(78).toString("base64");
  }
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(
      () => requests.get(id)?.(null, "Screen capture timed out."),
      25000,
    );
    requests.set(id, (value, error) => {
      clearTimeout(timer);
      requests.delete(id);
      if (error) reject(Error(error));
      else resolve(value);
    });
    ui("media", {
      id,
      kind,
      arg,
      afterHide,
      fresh: driver.gnome && kind === "record",
    });
  });
}
function mark(s) {
  if (!overlay?.draw(s)) return;
  clearTimeout(clearMarks);
  clearTimeout(pointerTimer);
  if (s.action !== "numbers") clearMarks = setTimeout(clearOverlay, 7000);
}
// Opensky's own pointer glides to where it's about to act. It's kept out of
// screenshots, or the check that nothing changed there would see it.
let pointerTimer, unseen;
async function showPointer({ x, y }, instant = false) {
  const slow = !!config.slow;
  if (!overlay?.draw({ action: "pointer", x, y, slow, instant })) return;
  clearTimeout(pointerTimer);
  clearTimeout(clearMarks);
  if (!instant) await delay(slow ? 720 : 220);
}
function tapPointer() {
  if (overlay?.pointing) overlay.draw({ action: "tap" });
}
// It stays between steps and leaves soon after the work ends.
function restPointer() {
  if (!overlay?.pointing) return;
  clearTimeout(pointerTimer);
  pointerTimer = setTimeout(clearOverlay, windows ? 1500 : 900);
}
async function openProgram(name) {
  if (folders.includes(name)) {
    const error = await shell.openPath(app.getPath(name));
    if (error) throw Error("Could not open the " + name + " folder.");
    return;
  }
  if (linux) return driver.launch(name);
  if (process.platform === "win32" && windowsApps.includes(name))
    return openWindowsApp(name);
  const target = programs[name][mac ? 0 : 1];
  if (mac) await promisify(execFile)("/usr/bin/open", ["-a", target]);
  else if (target.endsWith(".exe"))
    await new Promise((resolve, reject) => {
      const child = require("node:child_process").spawn(target, [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  else await shell.openExternal(target);
}
// Whether opening this app brings back a window that's in front already. On
// Windows, most apps open another one, and text has to wait for that.
function alreadyThere(name) {
  const target = programs[name]?.[mac ? 0 : 1];
  const app = target && frontApp();
  if (!app) return false;
  if (mac) return app.file === target + ".app";
  return (
    app.id.toLowerCase() === target.replace(/:$/, ".exe") && /:$/.test(target)
  );
}
// What the bar says while something happens. Never the words being typed.
function doing({ action, text }) {
  if (action === "open")
    return tr("Opening {name}", {
      name: text.replace(/^\w/, (c) => c.toUpperCase()),
    });
  return tr(
    {
      move: "Moving the mouse",
      click: "Clicking",
      double_click: "Clicking",
      right_click: "Clicking",
      type: "Typing",
      press: "Pressing keys",
      scroll: "Scrolling",
      copy_region: "Taking a screenshot",
      record: "Recording",
    }[action] || "Working",
  );
}
// Connections report these steps in English. Anything else is a reply that
// is still being written.
const steps = {
  "Transcribing locally…": "Working",
  "Looking…": "Looking at your screen",
  "Thinking…": "Thinking",
  "Thinking locally…": "Thinking",
  "Checking…": "Checking the result",
  "Connecting to ChatGPT…": "Connecting to ChatGPT",
};
function progress(text) {
  if (text === "Listening…") return ui("listening");
  if (Object.hasOwn(steps, text)) return status(tr(steps[text]));
  ui("answering", text);
}
let executing;
// Count the person's clicks and keys as they come, from the first picture until
// nothing is running and the microphone is off. A Mac does that itself. Windows forgets a short click that
// brought another window to the front.
let counting;
function countInput() {
  if (counting || process.platform !== "win32") return;
  counting = setInterval(() => {
    driver.clicks?.();
    driver.strokes?.();
    if (busy || voice || executing !== undefined) return;
    clearInterval(counting);
    counting = undefined;
  }, 10);
  counting.unref?.();
}
async function act(steps, localOnly = false) {
  validate(steps);
  if (!steps.every((s) => ["label", "line", "box", "wait"].includes(s.action)))
    acted = true;
  return runBatch(steps, localOnly);
}
// A workflow resolves names as the desktop changes. Keep ownership of the
// desktop and the expected pointer for the entire sequence, including waits.
async function runBatch(steps, localOnly, resolveStep) {
  if (executing === epoch || reviewing())
    throw Error("Paused · Another action is pending.");
  const token = (executing = epoch);
  countInput();
  try {
    return await execute(steps, localOnly, resolveStep);
  } finally {
    if (executing === token) executing = undefined;
  }
}
// The same without waiting, or null. Only Windows can tell at once.
function frontNow() {
  const window = process.platform === "win32" && driver.active();
  return window && !driver.passing?.(window) ? window : null;
}
// The window that has the keyboard, once Windows has finished moving it.
const inFront = (check, expected) =>
  foreground(driver.active, check, delay, {
    expected,
    passing: driver.passing,
  });
async function keyboardTarget(signal, check, expected) {
  signal.throwIfAborted();
  let target;
  if (process.platform === "win32") target = await inFront(check, expected);
  else if (mac) target = await settledWindow(frontWindow, expected, delay);
  else if (driver.keyboardTarget) target = await driver.keyboardTarget(signal);
  else return null;
  signal.throwIfAborted();
  if (!target) throw Error("Paused · The target changed. Ask again.");
  return target;
}
async function execute(steps, localOnly, resolveStep) {
  disarm();
  if (!localOnly) shortcuts.reset();
  const token = epoch;
  const { signal } = guard;
  const bounds = compositor ? await driver.monitor() : primary().bounds;
  let last = await cursor(),
    result = "";
  const check = async (reviewed = false) => {
    if (token !== epoch) throw Error("Cancelled");
    // The question just closed. Its app may not have the keyboard back yet.
    if (reviewed && process.platform === "win32") await inFront(() => check());
    const current = await cursor();
    if (reviewed && !ownPointer) last = current;
    if (token !== epoch) throw Error("Cancelled");
    if (tookMouse(last, current) || bar.isFocused() || driver.typing())
      throw Error("Paused · You took control");
    return current;
  };
  for (const [index, step] of steps.entries()) {
    let s = step;
    if (resolveStep) {
      await check();
      s = await resolveStep(step, check);
      await check();
      if (!s) continue;
      validate([s]);
    }
    const a = s.action;
    if (token !== epoch) throw Error("Cancelled");
    const pointerInput = a.includes("click") || a === "scroll";
    if (!["label", "line", "box", "open", "record"].includes(a)) await check();
    status(doing(s));
    // Approval may move the pointer. Preserve the original destination for
    // model clicks that omitted a position. Explicit built-in commands keep
    // their existing behavior, including the local scroll shortcut.
    if (!localOnly && a.includes("click") && s.x == null) {
      const position = withinDisplay(last, bounds);
      if (!position) throw Error("Pointer outside the primary display.");
      s = { ...s, ...position };
    }
    // Bind each key step before review. An earlier click may legitimately
    // select a window, but approval must never transfer to another one.
    const target =
      a === "type" || a === "press"
        ? await keyboardTarget(signal, check)
        : null;
    const checkKeys = async () => {
      const changed = "Paused · The target changed. Ask again.";
      if (
        target &&
        process.platform !== "win32" &&
        (await keyboardTarget(signal, check, target)) !== target
      )
        throw Error(changed);
      await stays?.();
      // A focus lookup can itself await a helper. Check takeover again.
      await check();
      // The window can be away for a moment. A click meanwhile still counts.
      const both = async () => {
        await check();
        await stays?.();
      };
      if (
        process.platform === "win32" &&
        (await inFront(both, target)) !== target
      )
        throw Error(changed);
      await stays?.();
    };
    // It arrives while the target is checked, and before any question.
    const p =
      s.x != null && (a === "move" || pointerInput) && targetPoint(s, bounds);
    const shown = ownPointer && p ? showPointer(s) : null;
    const before = localOnly
      ? {}
      : await guard.before(s, check, {
          requireReview: !!resolveStep,
          arriving: windows ? shown : null,
        });
    if (token !== epoch) throw Error("Cancelled");
    let arrived = false;
    // What the person does from here on isn't part of this step. `own` is what
    // Opensky is about to add to the counts. A Mac counts its shortcuts too.
    let hand;
    const starts = (own = {}) => {
      hand = {
        ...guard.hands(),
        own,
        window: frontNow(),
        there: a === "open" && alreadyThere(s.text),
        // Whether keys follow. They must not go where the person just clicked.
        keys: steps
          .slice(index + 1)
          .some(({ action }) => action === "type" || action === "press"),
      };
    };
    const clicking = async (place) => {
      const double = a === "double_click" ? 2 : 1;
      // Windows tells that a button went down, not how often.
      starts({ clicks: mac ? double : 1 });
      await driver.click(place, a === "right_click" ? "right" : "left", double);
      // Look once, so the next press counts by itself.
      driver.clicks?.();
    };
    starts({ strokes: mac && a === "press" ? 1 : 0 });
    const stays = !localOnly && target ? guard.stays() : null;
    const verify = async () => {
      if (localOnly) return;
      if (token !== epoch) throw Error("Cancelled");
      if (a === "move") return guard.hover(s, before);
      const feedback = await guard.after(s, steps[index + 1], {
        arrived,
        settle: true,
        hand,
      });
      if (feedback) result = [result, feedback].filter(Boolean).join(" ");
    };
    if (before.pressed) {
      Object.assign(hand, before.hands);
      tapPointer();
      await delay(55);
      await verify();
      if (guard.unverified) break;
      continue;
    }
    if (["label", "box", "line"].includes(a)) {
      mark(s);
      continue;
    }
    if (a === "copy_region") {
      if (!windows && visibility.park()) await delay(55);
      const data = await media("crop", s);
      await check();
      const prefix = "data:image/png;base64,";
      if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
      const image = new Blob(
        [Buffer.from(data.slice(prefix.length), "base64")],
        {
          type: "image/png",
        },
      );
      await clipboard.write([new ClipboardItem({ "image/png": image })]);
      result = localOnly ? tr("Screenshot copied") : "Screenshot copied";
      continue;
    }
    if (a === "record") {
      ui("record", s.seconds);
      const data = await media("record", s.seconds);
      if (token !== epoch) return;
      const file = path.join(
        app.getPath("videos"),
        "Opensky-" + Date.now() + ".webm",
      );
      await fs.promises.writeFile(file, Buffer.from(data));
      result = localOnly
        ? tr(mac ? "Saved to Movies" : "Saved to Videos")
        : "Saved " + path.basename(file);
      continue;
    }
    if (a === "open") {
      await openProgram(s.text);
      if (!localOnly) await delay(220);
      await verify();
      if (guard.unverified) break;
      continue;
    }
    if (a === "wait") {
      await delay(400);
      continue;
    }
    if (mac && !systemPreferences.isTrustedAccessibilityClient(false))
      throw Error("Allow Accessibility in Settings to control apps.");
    if (ownPointer && (a === "move" || pointerInput)) {
      // Without a place, it means where the person is pointing.
      const at = p || (await check());
      if (p) last = p;
      await shown;
      await check();
      const send = (place) => {
        if (windows && visibility.covers(at))
          throw Error("Paused · You took control");
        if (a === "scroll") {
          if (windows) {
            // A wheel event has no coordinates. Check where it will go
            // synchronously, after any waits for the pointer or a drag.
            const now = screen.getCursorScreenPoint();
            if (
              visibility.covers(now) ||
              (!p && (now.x !== at.x || now.y !== at.y))
            )
              throw Error("Paused · You took control");
          }
          return driver.scroll(s.dy);
        }
        tapPointer();
        return clicking(place);
      };
      const perform = async () => {
        await check();
        if (a.includes("click") && !localOnly) await guard.recheck(before, s);
        if (p && pointerInput) {
          await pointer.borrow(at, check, send);
          arrived = true;
        } else {
          await pointer.free(check);
          if (pointerInput) {
            if (windows) {
              const position = withinDisplay(at, bounds);
              if (position) await showPointer(position, true);
              else if (overlay.pointing) clearOverlay();
            }
            await send(pointer.toScreen(at));
          } else {
            // Hovering only works while the real pointer stays there.
            await driver.move(pointer.toScreen(at));
          }
        }
      };
      if (windows && pointerInput) await visibility.clearFor(at, perform);
      else {
        if (pointerInput && visibility.park(at)) await delay(35);
        await perform();
      }
    } else if (p) {
      const start = last;
      const frames = config.slow ? 16 : 1;
      if (pointerInput && visibility.park(p)) await delay(35);
      for (let i = 1; i <= frames; i++) {
        // Compare before the pointer gets there. A link that lights up under it
        // is Opensky's own doing.
        if (i === frames && a.includes("click") && !localOnly)
          await guard.recheck(before, s);
        await check();
        last = {
          x: Math.round(start.x + ((p.x - start.x) * i) / frames),
          y: Math.round(start.y + ((p.y - start.y) * i) / frames),
        };
        await driver.move(compositor ? last : screen.dipToScreenPoint(last));
        if (frames > 1) await delay(12);
      }
      if (a.includes("click")) await delay(15);
      if (a.includes("click")) await check();
    }
    if (!ownPointer && pointerInput) {
      if (!p && visibility.park(last)) {
        await delay(35);
        await check();
      }
      if (a.includes("click")) {
        if (!p && !localOnly) {
          await guard.recheck(before, s);
          await check();
        }
        await clicking(last);
      }
      if (a === "scroll") {
        await check();
        await driver.scroll(s.dy);
      }
    }
    if (a === "press") {
      await checkKeys();
      // Otherwise our global stop shortcut intercepts Escape before it
      // reaches the active app (e.g. leaving a text box in Excalidraw).
      const sendEscape =
        s.text.trim().toLowerCase() === "escape" &&
        globalShortcut.isRegistered("Escape");
      if (sendEscape) globalShortcut.unregister("Escape");
      try {
        await driver.press(s.text, signal);
      } finally {
        if (sendEscape && token === epoch && (busy || voice)) watchEscape();
      }
    }
    if (a === "type" && driver.gnome && !(await driver.typable(s.text)))
      // Terminals paste from the selection, other apps from the clipboard.
      await paste(s.text, {
        places: [clipboard, clipboard.selection],
        ClipboardItem,
        signal,
        beforeSend: async () => {
          await delay(60);
          await checkKeys();
        },
        send: async () => {
          await driver.paste();
          await delay(250);
        },
      });
    else if (a === "type" && process.platform === "win32")
      await typeWindowsText(
        s.text,
        driver,
        async () => {
          await check();
          await stays?.();
        },
        (ms) => {
          if (!localOnly && token === epoch) live?.typingPause?.(ms);
          return delay(ms);
        },
        target,
      );
    else if (a === "type") {
      for (const chunk of mac
        ? macText(s.text)
        : driver.gnome
          ? s.text.match(/.{1,60}/gsu)
          : [s.text]) {
        await checkKeys();
        await driver.type(chunk, signal);
        await delay(12);
      }
    }
    if (a === "type") guard.wrote(s.text);
    if (!localOnly) await delay(config.slow ? 250 : 55);
    await verify();
    if (guard.unverified) break;
  }
  return result;
}
// The model ChatGPT picked when nobody chose one.
let chosen = "";
function configured() {
  return Boolean(config.provider || availableKey(config, providerEnv));
}
function connect(spoken, projectKey) {
  if (waylandOnly) throw Error(tr(localOnlyMessage));
  if (!spoken && !configured())
    throw Error(
      tr(
        "Choose a connection in Settings and save before sharing your screen.",
      ),
    );
  clearTimeout(idleTimer);
  if (live) return live;
  const language = languageScope(config);
  const mode = spoken ? "api" : provider();
  const key = spoken ? projectKey : apiKey();
  if (slots[mode] && mode !== "custom" && !key)
    throw Error("Check your " + serviceName(mode) + " API key.");
  const Client = {
    chatgpt: Subscription,
    openai: OpenAI,
    google: Google,
    api: spoken?.model === liveModel ? Duplex : Live,
    gemini: Gemini,
    routerlive: Gemini,
    here: LocalVision,
    ollama: LocalVision,
    studio: LocalVision,
    minicpm: MiniCPM,
    openrouter: config.routerAudio ? OpenRouter : OpenRouterText,
    trustedrouter: TrustedRouter,
    vercel: Vercel,
    deepseek: DeepSeek,
    custom: CustomGateway,
  }[mode];
  let settled;
  // Only when a request is on its way. While somebody is still talking, the
  // bar stays, with Stop in reach.
  function prepare() {
    handBack();
    if (!reviewing() && (windows || visibility.park())) {
      presence?.setToolTip(voice ? listeningTip() : tr("Opensky · Working"));
      if (!windows) settled = delay(55);
    }
  }
  return (live = new Client(key, {
    prepare,
    tr: trace,
    provider: mode,
    spoken,
    model: spoken?.model ?? modelSettings(config, providerEnv)[mode],
    ...(mode === "custom" ? { baseUrl: config.customBaseUrl } : {}),
    ...(mode === "here" ? { server: () => onDevice.start() } : {}),
    speed: config.speed,
    selected: (model) => {
      chosen = model;
      refreshSettings();
    },
    audioEnabled: !!config.routerAudio,
    localVoice: mode === "chatgpt" && !!config.localVoice,
    language,
    preferences: spoken
      ? ""
      : [config.preferences, languageInstructions(language)]
          .filter(Boolean)
          .join("\n"),
    cancel,
    shortcuts,
    workflow: (text) => {
      request = text;
      acted = false;
      return isWorkflow(text) ? runWorkflow(text, true) : undefined;
    },
    observe: (frame, share = true) =>
      guard.observe(frame, !spoken && share && config.shareControls === true),
    point: (text) => guard.point(text, language),
    partial: (text) => ui("partial", text),
    numbers: (text) => {
      const command = numberCommand(text, numbers.active, language);
      if (command !== undefined) return navigate(command);
      numbers.clear();
    },
    act: (steps, localOnly) => {
      if (spoken && (call !== spoken || !spoken.canShare || reviewing()))
        throw Error(callError);
      return act(
        steps,
        !spoken && !!localOnly && !steps.some((s) => needsReview(s)),
      );
    },
    // After doing something, a few words are enough. An answer stays open.
    done: (message) =>
      spoken
        ? call === spoken && finish("", "spoken")
        : message.startsWith("Paused · ")
          ? stop(message)
          : finish(
              tr(message),
              acted && message.length <= 48 && !/[\n?]/.test(message)
                ? "done"
                : "reply",
            ),
    missed: () => finish(tr("Didn’t catch that. Try again?"), "missed"),
    preview: () => visibility?.restore(),
    error: spoken ? (message) => spoken.end(voiceProblem(message)) : stop,
    status: (text) => {
      if (spoken && (spoken.closed || call !== spoken)) return;
      // They started to speak. A pause in the sentence no longer hides the bar,
      // so give the keyboard back now, well before anything is sent.
      if (text === "Listening…" && !spoken) handBack();
      busy = true;
      ui("busy", true);
      watchEscape();
      progress(text);
    },
    frame: async (background = false, working = false) => {
      if (spoken && (call !== spoken || !spoken.canShare || reviewing()))
        throw Error(callError);
      const token = epoch;
      // Keep the sharing indicator and Stop button visible between commands.
      if (background !== true) prepare();
      await settled;
      if (background !== true) await rested();
      if (token !== epoch || reviewing()) return "";
      const count = reviewCount();
      countInput();
      // A picture from a moment ago comes with the counts from back then.
      const { frame, hands } = (background !== true && guard.takeFrame()) || {
        hands: guard.hands(),
        frame: await media("frame"),
      };
      if (token === epoch && (background !== true || working))
        guard.saw(frame, hands);
      return token === epoch && count === reviewCount() && !reviewing()
        ? frame
        : "";
    },
    arm,
  }));
}
ipcMain.handle("settings", (event) => {
  if (!ours(event)) throw Error("Unknown window.");
  return settings();
});
const links = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  vercel:
    "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  trustedrouter: "https://trustedrouter.com/console/api-keys",
  voiceGuide: "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
};
handle("getKey", (id) => {
  if (Object.hasOwn(links, id)) return shell.openExternal(links[id]);
});
ipcMain.on("resize", (event, width, height) => {
  if (!fromBar(event) || !Number.isFinite(width) || !Number.isFinite(height))
    return;
  position({ width, height });
});
ipcMain.on("stop", (event, reason) => {
  if (setup?.trial) return setup.failedTrial();
  if (event.sender === bar?.webContents && reason === "microphone")
    return stop("Voice stopped. Check your microphone and try again.");
  stop();
});
ipcMain.on("quit", (event) => {
  if (fromBar(event)) app.quit();
});
ipcMain.on("hide", (event) => {
  if (!fromBar(event)) return;
  stop();
  if (!bar.isDestroyed()) bar.hide();
});
ipcMain.on("audio", (event, bytes, id, tail = false) => {
  if (!fromBar(event)) return;
  if (call) {
    // Local audio and stale IPC from a previous call are never forwarded.
    if (id !== call.id || !voice || tail || !call.audio(bytes, reviewing()))
      return;
    live?.audio(bytes);
    return;
  }
  // A stale local packet can never enter a trial, another session or an AI
  // audio path. While approval is open only the dedicated local answer runs.
  if (id !== undefined || dictation) {
    if (
      !voice ||
      !dictation ||
      id !== dictation.id ||
      typeof tail !== "boolean"
    )
      return;
    if (reviewing()) {
      if (
        dictation.mode === "tap" &&
        !tail &&
        bytes instanceof ArrayBuffer &&
        bytes.byteLength === 640
      )
        answer?.audio(bytes);
      return;
    }
    return dictation.push(bytes, tail);
  }
  if (setup?.trial) return setup.audio(bytes);
  if (!voice) return;
  // While a question is open, nothing said reaches the AI.
  if (reviewing()) answer?.audio(bytes);
  else live?.audio(bytes);
});
ipcMain.handle("voice", async (event, automatic = false, id) => {
  if (call || !fromBar(event) || draftId !== undefined) return;
  if (
    id !== undefined &&
    (!Number.isSafeInteger(id) ||
      id !== dictation?.id ||
      !automatic ||
      !usesDictation() ||
      setup?.active)
  )
    return;
  if (dictation && (id !== dictation.id || dictation.started)) return;
  // Trying the voice in setup uses the same microphone, and nothing else.
  if (setup?.trial) {
    if (mac) {
      const { trial } = setup;
      const allowed = await requestMicrophone(systemPreferences, null).then(
        () => true,
        () => false,
      );
      if (setup.trial !== trial) return;
      if (!allowed) return setup.failedTrial("microphone");
    }
    return { capture: false, rate: 16000 };
  }
  // A launch, automatic reopen, trial or renderer-only request cannot grant
  // microphone access to a paid cloud session. Native shortcuts carry an ID.
  if (
    useSoniox() &&
    id === undefined &&
    (automatic !== false || !consumeGesture(event, "mic"))
  )
    return;
  const requested = epoch;
  try {
    return await startListening(requested, automatic === true, id);
  } catch (error) {
    if (requested === epoch) stop(error.message);
  }
});
async function startListening(requested, automatic, id) {
  if (waylandOnly) throw Error(localOnlyMessage);
  if (config.voice === false) return;
  if (automatic && (!config.onboarded || !automaticVoice())) return;
  if (!configured()) {
    setup.open("ai");
    return;
  }
  if (!hearsDirectly() && !whisperLanguage(languageScope(config)))
    throw Error(
      "Opensky can’t turn this language into text on this computer yet. Type instead, or choose another language.",
    );
  if (mac)
    await requestMicrophone(systemPreferences, null).catch((error) => {
      // Opening at login shouldn't greet anyone with a problem.
      if (automatic) return Promise.reject(Error("Cancelled"));
      throw error;
    });
  if (requested !== epoch) return;
  request = "";
  if (usesDictation() && !setup?.active) {
    if (voice || busy || reviewing()) return;
    const current = dictation ?? newDictation("tap");
    if (id !== undefined && id !== current.id) return;
    clearTimeout(idleTimer);
    holding = automatic && bar.isFocused();
    voice = true;
    watchEscape();
    presence?.setToolTip(listeningTip());
    current.begin();
    if (current.closed) return;
    return {
      capture: false,
      rate: 16000,
      dictation: current.id,
      mode: current.mode,
      soniox: !!current.makeStream,
    };
  }
  const client = connect();
  if (requested !== epoch) return;
  if (!client.speech?.recognize) numbers.clear();
  if (client.voiceReady) {
    watchEscape();
    busy = true;
    ui("busy", true);
    status(
      hearsDirectly()
        ? tr("Connecting to {service}", { service: serviceName(provider()) })
        : tr("Starting voice…"),
    );
    try {
      await client.voiceReady();
    } catch (error) {
      if (requested !== epoch) return;
      stop();
      if (!(error instanceof WhisperUnavailable)) throw error;
      end("notice", {
        title: tr("Voice couldn’t start"),
        text: tr(error.text, { url: endpoint("whisper") }),
        left: { label: tr("Type instead"), act: "dismiss" },
        right: { label: tr("Try again"), act: "listen" },
      });
      return;
    }
    busy = false;
  }
  if (requested !== epoch) return;
  const target = previous;
  holding = automatic && !linux && !hearsDirectly() && bar.isFocused();
  let forced = false;
  try {
    if (!holding) forced = (await release())?.forced;
    if (forced)
      await inFront(() => {
        if (requested !== epoch) throw Error("Cancelled");
      }, target);
  } catch (e) {
    // Stop closes the GNOME session that release() was waiting for.
    if (requested === epoch) throw e;
  }
  if (requested !== epoch) return;
  // Windows wouldn't let go of the bar at first. Make sure that the window
  // people came from has the keyboard. A later refocus still interrupts.
  if (forced && (!target || bar.isFocused() || driver.active() !== target)) {
    stop("Paused · Click the window you want to use, then try again.");
    return;
  }
  voice = true;
  ui("busy", false);
  presence?.setToolTip(listeningTip());
  watchEscape();
  return { capture: !compositor, rate: client.rate || 24000 };
}
// Prepare the local CLI during typing. No microphone, frames or prompt are sent.
ipcMain.on("warm", (event) => {
  if (!fromBar(event)) return;
  if (
    waylandOnly ||
    !configured() ||
    provider() !== "chatgpt" ||
    dictation ||
    draftId !== undefined ||
    live ||
    busy ||
    voice
  )
    return;
  try {
    const candidate = connect();
    const report = candidate.error;
    candidate.error = (message) => {
      if (busy || voice) report(message);
      else if (live === candidate) {
        live = null;
      }
    };
    idleTimer = setTimeout(() => {
      if (live === candidate) {
        candidate.close();
        live = null;
      }
    }, 90000);
  } catch {
    // Reported when they send the request.
  }
});
function runWorkflow(input, voice, failed) {
  shortcuts.reset();
  numbers.clear();
  return workflow(input, {
    directory: app.getPath("userData"),
    voice,
    guard,
    run: (steps, resolveStep) => {
      // The bar can retain focus on Windows when no other window is open.
      // Pure labels use the same validated path as a direct overlay command.
      // Even one non-label step requires takeover checks from the start.
      if (steps.every((step) => step.action === "label")) return act(steps);
      return runBatch(steps, false, resolveStep);
    },
  }).catch((error) => {
    failed?.();
    return error.message;
  });
}
// Only direct bar submissions can run these commands. Never fall through
// to model requests, numbered controls or the normal desktop driver.
async function waylandCommand(event, input) {
  if (!bar?.isFocused() || event.sender !== bar.webContents) return;
  const step = shortcuts.match(input, languageScope(config));
  if (!["scroll", "copy_region", "open", "label"].includes(step?.action))
    return end("note", tr(localOnlyMessage));
  cancel();
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    validate([step]);
    if (step.action === "open" || step.action === "label") {
      bar.hide();
      if (step.action === "open") await openProgram(step.text);
      else mark(step);
    } else {
      if (previous?.error) throw previous.error;
      if (!previous) throw Error("Focus a window before opening Opensky.");
      await wayland.send(step, previous, guard.signal, () => {
        if (!bar.isFocused() || !previous)
          throw Error("Paused · The target changed. Ask again.");
        bar.hide();
      });
    }
    if (token !== epoch) return;
    shortcuts.completed(step);
    finish(tr(step.action === "copy_region" ? "Screenshot copied" : "Done"));
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
// Wait until the keys that started this are up and a window has the keyboard.
// Windows can name none for a moment, or the taskbar, but another one, or
// anything else the person presses, is a takeover. `window` is the one that was
// given the keyboard. Without it, the first one that shows up has to stay.
async function waitKeys(lifted, { signal, window, ...options }) {
  const origin = screen.getCursorScreenPoint();
  const interrupted = () => {
    let now = driver.active();
    if (now && now !== window && driver.passing?.(now)) now = null;
    window ||= now;
    return (
      bar?.isDestroyed() ||
      bar?.isFocused() ||
      (!!now && now !== window) ||
      tookMouse(origin, screen.getCursorScreenPoint())
    );
  };
  await lifted({ ...options, signal, interrupted });
  const now = await inFront(() => {
    signal.throwIfAborted();
    if (interrupted() || driver.typing() || driver.pressing())
      throw Error("Paused · You took control");
  }, window);
  if (!now || (window && now !== window))
    throw Error("Paused · The target changed. Ask again.");
}
ipcMain.on("command", (event, input, id) => {
  if (call || !fromBar(event) || typeof input !== "string") return;
  if (!input.trim()) return;
  const dictated = id !== undefined;
  if (dictated || draftId !== undefined) {
    const approval = gesture;
    gesture = undefined;
    if (
      !dictated ||
      id !== draftId ||
      approval?.kind !== "draft" ||
      approval.id !== id ||
      performance.now() - approval.at >= 1500 ||
      !bar.isFocused() ||
      input.length > 4096 ||
      busy ||
      voice ||
      reviewing() ||
      setup?.active ||
      !usesDictation()
    ) {
      if (dictated) ui("submitted", { id, accepted: false });
      return;
    }
    draftId = undefined;
    ui("submitted", { id, accepted: true });
  }
  if (dictation && dictation.mode !== "tap") return;
  if (waylandOnly) return waylandCommand(event, input);
  request = input;
  return run(input, dictated);
});
// Buttons in the bar only name a step. They never carry a request or approve.
let confirmUpdate;
ipcMain.on("next", (event, act) => {
  if (call || !fromBar(event) || typeof act !== "string") return;
  const answer = confirmUpdate;
  confirmUpdate = null;
  answer?.(act === "update");
  if (waylandOnly) return;
  if (act === "asks:seen") return write({ ...config, asksLess: true });
  if (act === "daily:on") {
    // The message is on screen, so checks can start. Seeing an old one must
    // not undo a choice made in Settings since.
    if (typeof config.automaticUpdates !== "boolean")
      change("automaticUpdates", true);
    return;
  }
  if (act === "daily:off") return void change("automaticUpdates", false);
  if (act === "update:later") return updates.later();
  if (act === "update:page") return updates.page();
  if (act === "update:restart") return updates.restart();
  if (act.startsWith("setup:")) return setup.open(act.slice(6));
  if (act === "listen") return ui("listen");
  if (act !== "retry" && act !== "carry") return;
  // A live conversation has no words to repeat.
  if (!request) return ui("listen");
  const local =
    shortcuts.match(request, languageScope(config)) || isWorkflow(request);
  run(
    act === "retry" || local
      ? request
      : "Carry on with this request. Part of it may already be done, so look at the screen first: " +
          request,
  );
});
async function run(input, dictated = false) {
  const language = languageScope(config);
  acted = false;
  const command = numberCommand(input, numbers.active, language);
  if (command === undefined) numbers.clear();
  const step =
    command === undefined
      ? shortcuts.match(input, language)
      : { action: "numbers", command };
  const target = !step && pointTarget(input, language);
  const saved = isWorkflow(input);
  // File operations stay local on GNOME. Replay still requests sharing.
  const localWorkflow = driver.gnome && saved && managesWorkflows(input);
  if (!saved && !step && !configured() && !target) {
    ui("draft", input);
    setup.open("ai");
    return;
  }
  if (live) live.interrupt();
  else cancel(process.platform === "win32" && step?.action === "label");
  watchEscape();
  clearTimeout(idleTimer);
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    // Only grant a release window to Enter already held at submission.
    // A button submit or a later keypress must use the normal input guard.
    const enterHeld = driver.enterHeld?.();
    const keys = enterHeld ? driver.heldKeys?.() : [];
    let window;
    // Wayland has no local control map. Don't open GNOME's screen-sharing
    // dialog just to report that a number command has no matching control.
    if (!localWorkflow && (command === undefined || !compositor))
      window = (await release())?.window;
    if (token !== epoch) return;
    // Keys must reach the window people came from, however they sent this.
    if (enterHeld || (window && ["press", "type"].includes(step?.action))) {
      await waitKeys(driver.waitForEnterRelease, {
        signal: guard.signal,
        window,
        keys,
      });
      if (token !== epoch) return;
    }

    if (saved) {
      await delay(35);
      if (token !== epoch) return;
      const { signal } = guard;
      let kind = "done";
      const result = await runWorkflow(input, dictated, () => (kind = "reply"));
      if (token !== epoch || signal.aborted) return;
      // Taking over pauses a workflow like any other request.
      if (result.startsWith("Paused · ")) stop(result);
      else finish(tr(result), kind);
    } else if (step) {
      if (!["label", "open", "record"].includes(step.action)) await delay(35);
      if (token !== epoch) return;
      const result =
        step.action === "numbers"
          ? await navigate(step.command)
          : await act([step], !dictated || !needsReview(step));
      if (token === epoch) {
        shortcuts.completed(step);
        const done = tr("Done");
        // Advice about the numbers isn't a success. It goes in the bar.
        const note = step.action === "numbers" && result && result !== done;
        finish(result || done, note ? "note" : "done");
      }
    } else {
      if (target) {
        arm();
        status(tr("Looking at your screen"));
      }
      if (await guard.point(input, language)) {
        if (token === epoch) finish(tr("Marked"));
        return;
      }
      if (token !== epoch) return;
      if (!configured()) {
        finish(tr("Couldn’t find that on your screen."), "reply");
        return;
      }
      const client = connect();
      const request = client.ask(input);
      // Realtime starts its own epoch synchronously inside ask().
      const requestEpoch = epoch;
      await request.catch((e) => {
        if (requestEpoch === epoch) client.fail(e.message);
      });
    }
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
function windowFor(file, options) {
  const win = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(
        __dirname,
        file === "overlay" ? "overlay-preload.js" : "preload.js",
      ),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    ...options,
  });
  onTop(win);
  everywhere(win);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, file + ".html"));
  return win;
}
function cleanup() {
  hotkey?.released();
  clearDictation();
  call?.close();
  call = undefined;
  fluid?.close();
  numbers.clear();
  guard.reset();
  epoch++;
  disarm();
  stopActiveWatch?.();
  stopActiveWatch = null;
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  clearTimeout(clearMarks);
  updates.close();
  driver.close?.();
  closeLabelWorker();
  live?.close();
  live = null;
  auth?.close();
  auth = null;
  whisper?.close();
  onDevice?.close();
  setup?.close();
}
if (relaunch) {
  app.relaunch({
    // An AppImage unmounts its own executable when it exits.
    execPath: process.env.APPIMAGE || process.execPath,
    args: [...process.argv.slice(1), "--ozone-platform=x11"],
  });
  app.exit();
} else if (
  !app.requestSingleInstanceLock({ waylandOnly }) ||
  process.argv.includes("--stop")
)
  app.quit();
else
  app.whenReady().then(() => {
    startedAtLogin = login.launchedAtLogin();
    locale = language(app.getPreferredSystemLanguages()[0] || app.getLocale());
    configPath = path.join(app.getPath("userData"), "preferences.json");
    if (driver.gnome) {
      const file = path.join(app.getPath("userData"), "gnome-session");
      driver.portal.token = {
        load: () => {
          try {
            return fs.readFileSync(file, "utf8");
          } catch {
            return null;
          }
        },
        save: (token) => fs.writeFileSync(file, token, { mode: 0o600 }),
      };
      // GNOME has its own stop button. Stop listening too, not just sharing.
      driver.portal.ended = (message) => {
        if (busy || voice) stop(message);
      };
    }
    if (fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (saved && typeof saved === "object")
          config = waylandOnly
            ? {
                language: saved.language,
                secondaryLanguage: saved.secondaryLanguage,
              }
            : askLess(saved);
      } catch {
        console.warn("Could not read preferences. Using defaults.");
      }
    }
    packagedWhisper();
    useConnectorFolder(path.join(app.getPath("userData"), "connector"));
    // Voice works with every model here. Keep the choice of anyone who made one.
    if (whisper) config = { localVoice: true, ...config };
    session.defaultSession.setDisplayMediaRequestHandler((req, callback) => {
      if (
        waylandOnly ||
        !bar ||
        bar.isDestroyed() ||
        req.frame !== bar.webContents.mainFrame ||
        !screenAllowed()
      )
        return callback(null);
      sharing.answer(callback);
    });
    // GNOME forgets skipTaskbar when a window hides, then announces that it
    // “is ready” each time it returns. A toolbar never gets that notification.
    const type = driver.gnome ? { type: "toolbar" } : {};
    const layer = windowFor("overlay", {
      focusable: false,
      ...(mac ? { type: "panel" } : type),
      ...primary().bounds,
    });
    layer.setIgnoreMouseEvents(true);
    overlay = new Overlay(
      layer,
      () => shared().bounds,
      process.platform === "win32"
        ? () => driver.leftOut(layer.getNativeWindowHandle())
        : null,
      mail(layer.webContents),
    );
    if (windows) {
      unseen = new Unseen({
        win: layer,
        needed: true,
        showing: () => overlay.needsFade(),
        exposure: () => overlay.unprotected,
      });
    }
    bar = windowFor("bar", {
      ...compact,
      ...(mac ? { type: "panel" } : type),
    });
    toBar = mail(bar.webContents);
    // Audio and capture must keep running while parked, but drawing needn't.
    const syncVisibility = () => ui("visible", bar.isVisible());
    bar.on("show", syncVisibility);
    bar.on("hide", syncVisibility);
    bar.on("blur", () => {
      gesture = undefined;
    });
    bar.webContents.on("did-finish-load", syncVisibility);
    bar.webContents.on("render-process-gone", () => {
      if (call || dictation) stop();
    });
    visibility = new Visibility(
      bar,
      windows ? () => driver.leftOut(bar.getNativeWindowHandle()) : undefined,
    );
    if (waylandOnly)
      bar.on("blur", () => {
        previous = undefined;
      });
    bar.on("focus", barFocused);
    bar.webContents.on("before-input-event", (_, input) => barTyped(input));
    bar.setBounds(layout.initial(primary()));
    if (process.platform === "win32")
      stopActiveWatch = watchActiveWindow(bar, () => {
        previous = driver.active();
      });
    if (!waylandOnly) {
      onDevice = new OnDevice({
        programs: packagedPrograms("llama"),
        folder: path.join(app.getPath("userData"), "models"),
        changed: (state) => setup?.send("onDevice", state),
      });
      setup = new Setup({
        permissions: permissionState,
        transcribe: (audio, signal) =>
          transcribe(audio, fetch, signal, languageScope(config), tr),
        isScroll: (text) =>
          shortcuts.match(text, languageScope(config))?.action === "scroll",
        stopListening: () => {
          ui("reset");
          bar.hide();
        },
        showBar: show,
        remember,
      });
    }
    const toggle = (down = false) => {
      if (!bar.isVisible() && setup?.pressed()) return;
      if (draftId !== undefined) return show({ listen: false, news: false });
      // Invoking the shortcut is an explicit request even when the bar is
      // already open. Never start a second listener or approve pending work.
      if (windows && !setup?.active && config.onboarded && automaticVoice()) {
        if (voice || busy || reviewing()) return stop();
        show({ listen: false, news: false });
        if (usesDictation()) return shortcutVoice(down);
        ui("opened", "shortcut");
        return;
      }
      if (bar.isVisible() && bar.isFocused()) {
        stop();
        bar.hide();
      } else {
        open();
      }
    };
    hotkey = new Hotkey(globalShortcut, toggle, { held: driver.shortcutHeld });
    // GNOME and the Wayland-only mode set their shortcut in the desktop.
    if (!driver.gnome && !waylandOnly)
      hotkey.start(config.shortcut).then((value) => {
        shortcut = value;
        refreshSettings();
        presence.refresh();
      });
    presence = new Presence({ state: presenceState, choose, open: show, tr });
    applyPresence();
    if (!waylandOnly) updates.schedule(config.automaticUpdates);
    // macOS activates the app on its first launch. That must not reveal a
    // login start; a later Dock click still opens the bar.
    app.on("activate", (_, visible) => {
      if (setup?.active) return visible ? undefined : setup.returnToWindow();
      if (!startedAtLogin || barReady) open();
    });
    app.on("second-instance", (_, argv, _cwd, data) => {
      if (argv.includes("--stop")) {
        stop();
        if (!bar.isDestroyed()) bar.hide();
      } else if (argv.includes("--settings") && !waylandOnly)
        choose("settings");
      else if (
        !argv.includes(LOGIN_FLAG) &&
        Boolean(data?.waylandOnly) === waylandOnly
      )
        open();
    });
    let sharedKey = displayKey(primary());
    let steady = steadyBar(config.steadyBar, primary());
    function displayChanged(_, display, metrics) {
      if (bar.isDestroyed()) return;
      if (onlyRoom(metrics)) return position();
      const current = primary();
      const next = displayKey(current);
      const changed = sharedKey !== next;
      sharedKey = next;
      if (
        busy ||
        reviewing() ||
        numbers.active ||
        numberedEpoch === epoch ||
        (changed && voice)
      )
        stop(tr("Display changed. Ask again."));
      else if (changed) {
        sharing.end();
        clearOverlay();
        ui("releaseDisplay");
      }
      position();
      const preferred = steadyBar(config.steadyBar, current);
      if (preferred !== steady && typeof config.steadyBar !== "boolean")
        refreshSettings();
      steady = preferred;
    }
    screen.on("display-metrics-changed", displayChanged);
    screen.on("display-removed", displayChanged);
    if (waylandOnly || process.platform === "win32")
      screen.on("display-added", displayChanged);
    // A login launch waits in the tray; the shortcut and tray menu still work.
    bar.once("ready-to-show", () => {
      barReady = true;
      if (startedAtLogin) return;
      if (!waylandOnly && !config.onboarded)
        return setup.open(config.setupStep || "welcome");
      if (process.argv.includes("--settings") && !waylandOnly)
        return choose("settings");
      visibility.showOnReady(show, voice);
    });
    bar.on("closed", () => {
      cleanup();
      app.quit();
    });
  });
app.on("will-quit", () => {
  cleanup();
  globalShortcut.unregisterAll();
});
