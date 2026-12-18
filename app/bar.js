const $ = (id) => document.getElementById(id);
const input = $("prompt");
const panel = $("bar");
const wave = new Wave($("wave"));
$("stop").append(draw("stop"));
$("copy-reply").append(draw("copy"));

let prefs,
  // What the bar is doing. Only the main process changes it, except for a
  // voice session that is starting here.
  mode = "idle",
  said = "",
  hint = "",
  over = false,
  voice = false,
  audioReady = false,
  busy = false,
  stream,
  context,
  audioTimer,
  doneTimer,
  recordTimer,
  recorder,
  display,
  opening,
  displayVersion = 0,
  version = 0,
  reading = false,
  copiedTimer;
const video = document.createElement("video");
video.muted = true;

// The window is transparent, so it must never be larger than what is drawn.
// Grow it before the bar grows and shrink it after, or the edges are cut off.
let size = { width: 240, height: 42 },
  shrink;
const measure = document.createElement("canvas").getContext("2d");
function wantedWidth() {
  if (conversation || panel.classList.contains("voice-settings"))
    return Math.min(428, screen.availWidth || 428);
  if (localVoice?.soniox && mode === "listening")
    return Math.min(452, screen.availWidth || 452);
  if (!$("talk").hidden && (mode === "idle" || !said))
    return prefs?.steadyBar || over ? 292 : 260;
  if (!$("dictation").hidden) return Math.min(452, screen.availWidth || 452);
  if (reading) return Math.min(464, screen.availWidth || 464);
  if (!$("sheet").hidden || !$("settings").hidden) return 352;
  if (mode === "idle" && (!hint || input.value))
    return (over && !prefs?.steadyBar) || input.value ? 320 : 240;
  if (mode === "listening" && !said) return prefs?.steadyBar ? 240 : 190;
  const style = getComputedStyle(input);
  measure.font = style.font || style.fontSize + " sans-serif";
  const extra = {
    idle: 136,
    listening: 180,
    paused: 88 + $("carry").offsetWidth,
  };
  return Math.min(
    400,
    Math.max(
      220,
      Math.ceil(measure.measureText(said || hint).width) + (extra[mode] || 118),
    ),
  );
}
function resize(width, height) {
  if (width === size.width && height === size.height) return;
  size = { width, height };
  sky.send("resize", width, height);
}
function fit() {
  const width = wantedWidth();
  if (panel.style.width !== width + "px") panel.style.width = width + "px";
  const height = panel.offsetHeight;
  if (!height) return;
  resize(Math.max(width, size.width), Math.max(height, size.height));
  clearTimeout(shrink);
  if (width < size.width || height < size.height)
    shrink = setTimeout(() => resize(width, panel.offsetHeight || height), 230);
}
// A width transition produces a notification on every frame. Only a
// change of height (wrapping, a sheet opening) needs another native fit.
let observedHeight;
new ResizeObserver(() => {
  const height = panel.offsetHeight;
  if (!height || height === observedHeight) return;
  observedHeight = height;
  fit();
}).observe(panel);
// Long pages scroll inside the sheet, so the bar stays in reach.
function setRoom() {
  const room = Math.max(160, (screen.availHeight || 800) - 24);
  $("settings").style.maxHeight = room + "px";
  $("sheet").style.maxHeight = room - 42 + "px";
  panel.style.setProperty("--reply-room", Math.max(72, room - 98) + "px");
}
setRoom();
// A dock, a taskbar or a display-scale change can shorten the work area
// while a sheet is open. The current screen is enough for this calculation.
screen.onchange = () => {
  setRoom();
  fit();
};

function announce(text) {
  if ($("live").textContent !== text) $("live").textContent = text;
}
function actionIcon(button, name, label) {
  if (button.dataset.icon !== name) {
    button.replaceChildren(draw(name));
    button.dataset.icon = name;
  }
  if (button.title !== label) {
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}
// Only these transitions affect the controls and the width of the bar.
const inputState = () =>
  !input.value ? "empty" : input.value.trim() ? "typed" : "space";
let conversation;
function startCall(session) {
  const c = (conversation = {
    ...session,
    started: performance.now(),
    muted: false,
  });
  const clock = () => {
    if (conversation !== c) return;
    const s = Math.max(
      0,
      c.minutes * 60 - Math.floor((performance.now() - c.started) / 1000),
    );
    $("time-left").textContent =
      Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  };
  clock();
  c.timer = setInterval(clock, 1000);
  $("call-mode").textContent = c.control
    ? tr("Voice + screen + actions")
    : tr("Voice only");
  $("call-mode").classList.toggle("shared", c.control);
  $("call-mute").textContent = tr("Mute mic");
  $("call-mute").dataset.muted = "false";
  $("call-mute").disabled = true;
  $("caption").textContent = tr("Starting voice…");
  $("time-left").title = tr("Time remaining");
  $("time-left").setAttribute("aria-label", tr("Time remaining"));
  $("caption").setAttribute("aria-label", tr("Live captions"));
  $("call-panel").hidden = false;
}
function endCall() {
  if (!conversation) return;
  clearInterval(conversation.timer);
  conversation.player?.clear();
  conversation = undefined;
  $("call-panel").hidden = true;
  $("caption").textContent = "";
}
function callEvent(name, data) {
  const c = conversation;
  if (!c || data.id !== c.call) return;
  if (name === "hush") {
    c.player?.clear();
    return;
  }
  if (name === "speaker") {
    if (!context || !audioReady) return;
    c.player ??= new VoicePlayback(context, (serial, ms) =>
      sky.send("played", c.call, serial, ms),
    );
    try {
      c.player.play(data.bytes, data.serial);
    } catch {
      sky.send("stop", "playback");
      reset();
    }
    return;
  }
  if (name === "caption") {
    const area = $("caption");
    // GPT-Live can speak and listen at the same time. Keep both lines alive.
    // Append to text nodes so a manual scroll or selection survives new words.
    const follow =
      area.scrollHeight - area.clientHeight - area.scrollTop < 12 &&
      (getSelection()?.isCollapsed ?? true);
    if (!c.lines) {
      c.lines = new Map();
      area.replaceChildren();
    }
    const at = performance.now();
    let line = c.lines.get(data.who);
    if (
      !line?.node.isConnected ||
      line.turn !== data.turn ||
      at - line.at > 1800 ||
      line.value.length > 640
    ) {
      const value = document.createTextNode("");
      const label = h(
        "span",
        null,
        (data.who === "you" ? tr("You") : "AI") + "  ·  ",
      );
      const node = h("div", { dir: "auto" }, label, value);
      area.append(node);
      line = { node, value, turn: data.turn };
      c.lines.set(data.who, line);
      while (area.childElementCount > 12) area.firstElementChild.remove();
    }
    line.at = at;
    line.value.appendData(data.text.slice(-2000));
    if (follow) area.scrollTop = area.scrollHeight;
  }
}
$("talk").onclick = () => sky.send("voiceMenu");
$("call-mute").onclick = () => {
  const c = conversation;
  if (!c || !stream) return;
  c.muted = !c.muted;
  for (const track of stream.getAudioTracks()) track.enabled = !c.muted;
  $("call-mute").dataset.muted = String(c.muted);
  $("call-mute").textContent = c.muted ? tr("Unmute mic") : tr("Mute mic");
  refresh();
};
let paintedInput;
// A provisional line is display-only. The editable result has its own form
// controls and is never copied into the command field or sent on key repeat.
const editor = $("transcript");
let localVoice, reviewId;
const voiceBadge = (soniox) => (soniox ? "Soniox EU  ·  " : "Fluid  ·  ");
function paintDictation() {
  const local = localVoice;
  const reviewing = mode === "draft";
  const preview = mode === "listening" && (local?.held || local?.preview);
  const showing = preview || local?.sealing;
  $("dictation").hidden = !(showing || reviewing);
  $("provisional").hidden = !showing;
  $("duration").hidden = !preview || !local?.held;
  editor.hidden = $("review-actions").hidden = !reviewing;
  if (showing) {
    const text =
      local.preview ||
      (local.sealing
        ? tr(local.soniox ? "Finishing with Soniox…" : "Transcribing locally…")
        : !audioReady
          ? tr("Starting voice…")
          : local.warm
            ? tr("Listening…")
            : tr(local.soniox ? "Listening…" : "Loading Fluid Speech Pro…"));
    const area = $("provisional");
    area.dataset.empty = String(!local.preview);
    const fixed = local.soniox && local.preview ? local.fixed || 0 : 0;
    if (
      area.textContent !== text ||
      Number(area.dataset.fixed || 0) !== fixed
    ) {
      area.dataset.fixed = String(fixed);
      if (fixed) {
        const prefix = text.slice(0, fixed);
        // Keep committed words still. Only the provisional tail can change.
        if (
          area.firstElementChild?.textContent === prefix &&
          area.lastChild?.nodeType === 3
        )
          area.lastChild.data = text.slice(fixed);
        else
          area.replaceChildren(
            h("span", null, prefix),
            document.createTextNode(text.slice(fixed)),
          );
      } else area.textContent = text;
      area.scrollTop = area.scrollHeight;
    }
  }
}
function hideTranscript() {
  sendingDraft = editor.readOnly = false;
  localVoice = reviewId = undefined;
  editor.value = "";
  $("provisional").textContent = "";
}
function localEvent({ id, phase, text, fixed, soniox }) {
  const local = localVoice;
  if (local?.id !== id || local.sealing) return;
  if (soniox === true) local.soniox = true;
  if (phase === "seal") {
    local.sealing = true;
    clearTimeout(audioTimer);
    stream?.getTracks().forEach((t) => t.stop());
    if (!local.processor) {
      release();
      context?.close();
      context = null;
      stream = null;
      sky.send("audio", new ArrayBuffer(0), id, true);
    } else local.processor.port.postMessage("seal");
    voice = false;
    waiting = false;
    busy = true;
    show(
      "working",
      tr(local.soniox ? "Finishing with Soniox…" : "Finalising locally…"),
    );
    return;
  }
  if (phase === "ready") local.warm = true;
  if (phase === "hold") {
    local.held = true;
    waiting = false;
    $("duration").textContent = "0:00";
    show("listening", voiceBadge(local.soniox) + tr("Release to review"));
    closeSheet();
  }
  if (phase === "preview" && mode === "listening") {
    local.preview = text;
    local.fixed = fixed;
    waiting = false;
    if (!local.held) said = voiceBadge(local.soniox) + tr("Voice preview");
    closeSheet();
  }
  refresh();
}
function reviewTranscript({ id, text, soniox }) {
  reviewId = id;
  editor.value = text;
  editor.setAttribute("aria-label", tr("Review transcript"));
  editor.setAttribute(
    "aria-description",
    tr("Enter sends. Shift + Enter adds a line. Esc discards."),
  );
  draftButtons();
  show("draft", voiceBadge(soniox) + tr("Review transcript"));
  editor.focus();
  editor.setSelectionRange?.(text.length, text.length);
}
let sendingDraft = false;
function draftButtons(retry = false) {
  const target = tr("Ask {service}", {
    service: tr(serviceName(prefs.provider)),
  });
  $("review-destination").textContent = retry
    ? target + "  ·  " + tr("Not sent. Try again.")
    : target;
  $("send-transcript").replaceChildren(
    sendingDraft ? tr("Sending…") : tr("Send"),
    h("kbd", null, "Enter"),
  );
  $("send-transcript").disabled = sendingDraft || !editor.value.trim();
  $("discard-transcript").replaceChildren(
    sendingDraft ? tr("Stop") : tr("Discard"),
    h("kbd", null, "Esc"),
  );
}
function submitTranscript(event) {
  if (
    !event?.isTrusted ||
    mode !== "draft" ||
    sendingDraft ||
    !reviewId ||
    !editor.value.trim()
  )
    return;
  sendingDraft = editor.readOnly = true;
  draftButtons();
  sky.send("command", editor.value, reviewId);
}
function submitted({ id, accepted }) {
  if (mode !== "draft" || id !== reviewId || !sendingDraft) return;
  sendingDraft = editor.readOnly = false;
  if (!accepted) {
    draftButtons(true);
    announce(tr("Not sent. Try again."));
    editor.focus();
    return;
  }
  hideTranscript();
  show("working", tr("Looking…"));
}
function discardTranscript() {
  if (mode !== "draft") return;
  if (sendingDraft) sky.send("stop");
  else sky.send("declineVoice", reviewId);
  hideTranscript();
  show("idle");
  input.focus();
}
editor.oninput = () => {
  $("send-transcript").disabled = !editor.value.trim();
};
editor.onkeydown = (e) => {
  if (e.isComposing || e.key !== "Enter" || e.shiftKey) return;
  e.preventDefault();
  if (!e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey) submitTranscript(e);
};
$("send-transcript").onclick = submitTranscript;
$("discard-transcript").onclick = discardTranscript;
function refresh() {
  paintedInput = inputState();
  const typed = paintedInput === "typed";
  const idle = mode === "idle";
  const running = voice || busy || ["listening", "working"].includes(mode);
  const recording = mode === "recording";
  panel.classList.toggle(
    "wide",
    idle && (prefs?.steadyBar || over || typed || !$("settings").hidden),
  );
  panel.classList.toggle("steady", !!prefs?.steadyBar);
  $("talk").hidden =
    !prefs?.openaiVoice ||
    conversation ||
    !!input.value ||
    busy ||
    !$("settings").hidden ||
    !$("sheet").hidden ||
    !(
      idle ||
      (mode === "listening" && !said && localVoice && !localVoice.held)
    );
  if (!$("talk").hidden) actionIcon($("talk"), "duplex", tr("OpenAI voice"));
  panel.classList.toggle("listening", mode === "listening");
  panel.classList.toggle(
    "heard",
    mode === "listening" && (!!said || !!conversation),
  );
  input.hidden = !idle;
  input.placeholder =
    !$("sheet").hidden && $("sheet").dataset.kind === "reply"
      ? tr("Ask a follow-up…")
      : hint || tr("Ask Opensky…");
  $("words").hidden =
    idle ||
    (mode === "listening" && !said && !conversation && !localVoice?.soniox);
  $("words").textContent =
    conversation && mode === "listening"
      ? conversation.muted
        ? tr("Microphone muted")
        : callModelName(conversation.model)
      : mode === "listening" && localVoice?.soniox && !said
        ? voiceBadge(true) + tr("Listening…")
        : said;
  $("rec").hidden = !recording;
  $("wave").hidden = mode !== "listening";
  $("gear").hidden = !idle || !!prefs?.wayland;
  const open = !$("settings").hidden;
  $("gear").setAttribute("aria-expanded", String(open));
  actionIcon(
    $("gear"),
    open ? "close" : "gear",
    tr(open ? "Close" : "Settings"),
  );
  const replying = !$("sheet").hidden && $("sheet").dataset.kind === "reply";
  $("reply-tools").hidden = !replying;
  if (replying) {
    if (!copiedTimer) $("copy-text").textContent = tr("Copy reply");
    $("expand-reply").setAttribute("aria-expanded", String(reading));
    actionIcon(
      $("expand-reply"),
      reading ? "collapse" : "expand",
      reading ? tr("Compact view") : tr("Expand reply"),
    );
    actionIcon($("close-reply"), "close", tr("Close reply"));
    $("close-reply").disabled = mode === "working";
  }
  $("carry").hidden = mode !== "paused";
  $("mark").hidden = !["working", "done"].includes(mode);
  $("mark").className = "st " + (mode === "done" ? "ok" : "go");
  $("stop").hidden = !(running || recording);
  // Typing works without a microphone. The button then sends what's written.
  const voiceOff = prefs?.wayland || prefs?.voice === false;
  $("go").hidden =
    running || recording || ["paused", "done", "draft"].includes(mode)
      ? true
      : voiceOff && !typed;
  $("go").classList.toggle("mic", !typed);
  $("go").classList.toggle("stop", typed);
  actionIcon(
    $("go"),
    typed ? "send" : "mic",
    typed
      ? tr("Send")
      : prefs?.soniox?.enabled
        ? voiceBadge(true) + tr("Start listening")
        : tr("Start listening"),
  );
  if (mode === "listening") wave.start();
  else wave.stop();
  paintDictation();
  fit();
}
function show(next, text = "") {
  if (localVoice && next !== "listening" && !localVoice.sealing) {
    localVoice.preview = "";
    $("provisional").textContent = "";
  }
  clearTimeout(doneTimer);
  clearInterval(recordTimer);
  mode = next;
  said = text;
  hint = "";
  if (!["idle", "listening"].includes(next)) closeSheet();
  announce(next === "listening" ? tr("Listening") : text);
  refresh();
}
function closeSheet() {
  clearTimeout(copiedTimer);
  copiedTimer = undefined;
  reading = false;
  panel.classList.toggle("reading", false);
  $("reply-tools").hidden = true;
  $("sheet").hidden = true;
  $("sheet").dataset.kind = "";
  $("sheet").replaceChildren();
}
function openSheet(kind, ...nodes) {
  if (!$("settings").hidden) closeSettings();
  if (reading || copiedTimer) closeSheet();
  $("sheet").replaceChildren(...nodes.filter(Boolean));
  $("sheet").dataset.kind = kind;
  $("sheet").hidden = false;
  $("sheet").scrollTop = 0;
  refresh();
}

// Replies are data. Only headings, bold, lists and web addresses are styled.
function inline(text) {
  return text
    .split(/(\*\*[^*\n]+\*\*|https:\/\/[^\s<>"”)\]]+[^\s<>"”)\].,;:!?])/)
    .filter(Boolean)
    .map((part) =>
      part.startsWith("**") && part.endsWith("**") && part.length > 4
        ? h("b", null, part.slice(2, -2))
        : part.startsWith("https://")
          ? h(
              "a",
              {
                role: "link",
                tabindex: "0",
                onclick: () => sky.invoke("openLink", part).catch(fail),
                onkeydown: (e) => e.key === "Enter" && e.currentTarget.click(),
              },
              part,
            )
          : part,
    );
}
const listItem = /^\s*(?:([-*•])|\d+[.)])\s+(.+)/;
const heading = /^(#{1,6})\s+/;
function appendLines(node, text, list) {
  for (const line of text.split("\n")) {
    const item = listItem.exec(line);
    if (item) {
      const kind = item[1] ? "ul" : "ol";
      if (list?.localName !== kind) node.append((list = h(kind)));
      list.append(h("li", null, ...inline(item[2])));
      continue;
    }
    list = null;
    const plain = line.trim();
    if (!plain) continue;
    const title = heading.exec(plain);
    if (title)
      node.append(
        h(
          "p",
          { role: "heading", "aria-level": title[1].length },
          ...inline(plain.slice(title[0].length)),
        ),
      );
    else node.append(h("p", null, ...inline(plain)));
  }
}
function reply(text) {
  const node = h(".reply", { tabindex: "0", dir: "auto", lang: input.lang });
  appendLines(node, text);
  return node;
}
const replySource = new WeakMap();
$("expand-reply").onclick = () => {
  reading = !reading;
  panel.classList.toggle("reading", reading);
  refresh();
};
$("close-reply").onclick = () => {
  closeSheet();
  refresh();
  if (!input.hidden) input.focus();
};
// Only a deliberate user action copies the current reply. No clipboard
// access from the main process or from streamed text.
$("copy-reply").onclick = async (event) => {
  if (!event.isTrusted) return;
  const node = document.querySelector("#sheet .reply");
  const source = replySource.get(node);
  if (!source) return;
  let label;
  try {
    await navigator.clipboard.writeText(source);
    label = tr("Copied");
  } catch {
    if (!node.isConnected) return;
    node.focus({ preventScroll: true });
    getSelection().selectAllChildren(node);
    label = tr("Selected for copying");
  }
  if (!node.isConnected) return;
  clearTimeout(copiedTimer);
  $("copy-text").textContent = label;
  announce(label);
  copiedTimer = setTimeout(() => {
    copiedTimer = undefined;
    $("copy-text").textContent = tr("Copy reply");
  }, 1800);
};
// Keep a selection inside the paragraph being written. A new list marker,
// link or bold span still goes through the normal formatter.
function extendParagraph(last, line) {
  if (
    last.localName !== "p" ||
    last.childNodes.length !== 1 ||
    last.firstChild.nodeType !== Node.TEXT_NODE ||
    line.includes("\n") ||
    listItem.test(line)
  )
    return false;
  const source = last.firstChild;
  const plain = line.trim();
  if (heading.test(plain) || last.hasAttribute("role")) return false;
  const parts = inline(plain);
  if (
    parts.length !== 1 ||
    typeof parts[0] !== "string" ||
    !parts[0].startsWith(source.data)
  )
    return false;
  const suffix = parts[0].slice(source.length);
  if (suffix) source.appendData(suffix);
  return true;
}
// Keep the scroll container and unchanged paragraphs while the answer grows.
// Replacing the sheet on each update drops keyboard focus and text selection.
function showReply(text) {
  const current = document.querySelector("#sheet .reply");
  if (!current) {
    const node = reply(text);
    replySource.set(node, text);
    return openSheet("reply", node);
  }
  const previous = replySource.get(current);
  if (current.lang !== input.lang) current.lang = input.lang;
  if (text === previous) return;
  const focused = current.contains(document.activeElement);
  if (previous !== undefined && text.startsWith(previous)) {
    // Formatting is line-local. Reparse only the unfinished line and new
    // lines, keeping existing lists, selection and links in place.
    let start = previous.length;
    if (text[start] === "\n") start++;
    else {
      start = previous.lastIndexOf("\n") + 1;
      if (previous.slice(start).trim()) {
        const last = current.lastElementChild;
        if (extendParagraph(last, text.slice(start))) {
          replySource.set(current, text);
          return;
        }
        if (last.localName === "p") last.remove();
        else {
          last.lastElementChild.remove();
          if (!last.childElementCount) last.remove();
        }
      }
    }
    // Continue a list only across adjacent lines. A blank line splits it.
    const preceding =
      start > 1 &&
      text.slice(text.lastIndexOf("\n", start - 2) + 1, start - 1).trim();
    appendLines(
      current,
      text.slice(start),
      preceding ? current.lastElementChild : null,
    );
    replySource.set(current, text);
    if (focused && !current.contains(document.activeElement))
      current.focus({ preventScroll: true });
    // ResizeObserver fits the window if the new lines changed its height.
    return;
  }
  // Providers can revise earlier text or replace the entire reply.
  const next = reply(text);
  const top = current.scrollTop;
  let index = 0;
  for (const child of [...next.children]) {
    const old = current.children[index++];
    if (!old) current.append(child);
    else if (!old.isEqualNode(child)) old.replaceWith(child);
  }
  while (current.children.length > index) current.lastChild.remove();
  if (focused && !current.contains(document.activeElement))
    current.focus({ preventScroll: true });
  current.scrollTop = top;
  replySource.set(current, text);
  refresh();
}
// A problem or a decision. The main process sends the words and names the
// action behind each button. Nothing here can approve anything.
function notice({ title, text, left, right, progress }) {
  mode = "idle";
  said = "";
  const button = (kind, b) =>
    btn(kind, b.label, () => {
      closeSheet();
      refresh();
      if (b.act === "settings") openSettings(b.page);
      else if (b.act === "mic") sky.invoke("permissions", "mic").catch(fail);
      else sky.send("next", b.act);
    });
  const buttons = [left && button("sec", left), right && button("pri", right)];
  openSheet(
    "notice",
    h("b.sh", null, title),
    h("p.sp2", { dir: "auto" }, text),
    progress !== undefined &&
      h(".prog", null, h("i", { style: `width:${progress}%` })),
    (left || right) && two(...buttons.filter(Boolean)),
  );
  announce(title + ". " + text);
}
// Something to say when the bar has nothing else to show. It never covers a
// reply, a problem or Settings, and never interrupts listening.
let offered,
  closing,
  settled = false;
function offer(data = offered) {
  offered = data;
  if (!data || !settled) return;
  if (voice || busy || starting !== undefined || mode !== "idle") return;
  if (!$("settings").hidden || !$("sheet").hidden || input.value.trim()) return;
  offered = undefined;
  notice(data);
  $("sheet").dataset.kind = "offer";
  closing = data.close;
  if (data.seen) sky.send("next", data.seen);
}
function fail(e) {
  notice({
    title: tr("That didn’t work"),
    text: tr(reason(e)),
    right: { label: tr("OK"), act: "dismiss" },
  });
}
function finish({ kind, text, notice: problem }) {
  if (kind === "spoken" && conversation) return show("listening");
  clearTimeout(startErrorTimer);
  if (kind === "notice") return notice(problem);
  if (kind === "paused") return show("paused", text);
  if (kind === "missed" || kind === "note") {
    show("idle");
    hint = text;
    announce(text);
    doneTimer = setTimeout(() => {
      show(voice ? "listening" : "idle");
    }, 5000);
    return refresh();
  }
  if (kind === "reply") {
    show(voice ? "listening" : "idle");
    showReply(text);
    return announce(text);
  }
  show("done", text);
  doneTimer = setTimeout(() => {
    if (mode === "done") show(voice ? "listening" : "idle");
  }, 2000);
}

let leaveTimer;
function expandOnHover() {
  clearTimeout(leaveTimer);
  if (prefs?.steadyBar || over || mode !== "idle") return;
  over = true;
  refresh();
}
panel.onmouseenter = () => {
  clearTimeout(leaveTimer);
  if (prefs?.steadyBar) return;
  // An expanding centred window moves the button by 40 DIP. Keep it
  // under the pointer for people aiming at the mic or the drag handle.
  if ($("go").matches(":hover") || panel.querySelector("img:hover")) return;
  expandOnHover();
};
input.onmouseenter = expandOnHover;
panel.onmouseleave = () => {
  // Moving the window underneath the cursor can send leave/enter together.
  clearTimeout(leaveTimer);
  if (!over) return;
  leaveTimer = setTimeout(() => {
    if (
      !over ||
      document.activeElement === $("gear") ||
      panel.matches(":hover")
    )
      return;
    over = false;
    refresh();
  }, 80);
};
input.oninput = () => {
  if (paintedInput !== inputState()) refresh();
  if (!prefs?.wayland && input.value.length === 1) sky.send("warm");
};
$("gear").onfocus = () => {
  over = true;
  refresh();
};
$("gear").onblur = () => {
  over = panel.matches(":hover");
  refresh();
};
function release() {
  version++;
  releaseDisplay();
}
function releaseDisplay() {
  displayVersion++;
  if (recorder?.state === "recording") recorder.stop();
  display?.getTracks().forEach((t) => t.stop());
  display = null;
  video.srcObject = null;
  frameCanvas.width = 0;
  opening = null;
}
function reset() {
  opened = false;
  endCall();
  hideTranscript();
  release();
  clearTimeout(audioTimer);
  context?.close();
  context = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  voice = audioReady = busy = waiting = false;
  if (!["idle", "done", "paused"].includes(mode)) show("idle");
  refresh();
}
async function startVoice(automatic, id, options) {
  const v = version;
  // Register before IPC. A release can overtake a delayed invoke response.
  if (id) localVoice = { id, blocks: 0 };
  const session = await (options
    ? sky.invoke("conversation", options)
    : id
      ? sky.invoke("voice", automatic, id)
      : sky.invoke("voice", automatic));
  if (v !== version || !session) {
    if (id) sky.send("declineVoice", id);
    if (v === version && id && localVoice?.id === id) hideTranscript();
    return;
  }
  if (session.call) startCall(session);
  voice = true;
  if (session.dictation && !id)
    localVoice = { id: session.dictation, blocks: 0 };
  if (localVoice && session.soniox) localVoice.soniox = true;
  if (localVoice?.sealing) {
    voice = false;
    return;
  }
  show("listening");
  if (session.mode === "hold" || localVoice?.held)
    localEvent({ id: session.dictation, phase: "hold" });
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  if (v !== version || localVoice?.sealing) {
    mic.getTracks().forEach((t) => t.stop());
    return;
  }
  stream = mic;
  function audioFailed() {
    if (v !== version) return;
    sky.send("stop", "microphone");
    // Drop queued audio and release capture before the main process replies.
    reset();
  }
  const track = mic.getAudioTracks()[0];
  if (!track || track.readyState === "ended") return audioFailed();
  track.onended = audioFailed;
  // Even complete silence produces a block every 20 ms. Start the deadline
  // after permission is granted, and avoid scheduling a timer per block.
  let lastBlock = performance.now();
  function checkAudio() {
    if (v !== version) return;
    const remaining = 5000 - (performance.now() - lastBlock);
    if (remaining <= 0) return audioFailed();
    audioTimer = setTimeout(checkAudio, remaining);
  }
  checkAudio();
  const rate = session.rate || 24000;
  context = new AudioContext({ sampleRate: rate });
  await context.audioWorklet.addModule("audio.js");
  if (v !== version) return;
  const processor = new AudioWorkletNode(context, "pcm");
  processor.onprocessorerror = audioFailed;
  if (localVoice) localVoice.processor = processor;
  processor.port.onmessage = ({ data }) => {
    if (v !== version) return;
    const local = localVoice;
    if (local?.sealing && data?.tail instanceof ArrayBuffer) {
      sky.send("audio", data.tail, local.id, true);
      release();
      context?.close();
      context = null;
      stream = null;
      local.processor = null;
      return;
    }
    if (!voice && !local?.sealing) return;
    if (data?.byteLength !== rate / 25) return audioFailed();
    lastBlock = performance.now();
    if (!audioReady) {
      audioReady = true;
      if (conversation) {
        $("call-mute").disabled = false;
        $("caption").textContent = tr("Listening…");
      }
      refresh();
    }
    if (!local?.sealing) wave.set(loudness(data));
    if (local) {
      if (++local.blocks % 50 === 0 && local.held)
        $("duration").textContent =
          "0:" + String(local.blocks / 50).padStart(2, "0");
      sky.send("audio", data, local.id);
    } else if (conversation)
      sky.send(
        "audio",
        conversation.muted ? new ArrayBuffer(data.byteLength) : data,
        conversation.call,
      );
    else sky.send("audio", data);
  };
  context
    .createMediaStreamSource(stream)
    .connect(processor)
    .connect(context.destination);
  await context.resume();
  if (v === version && session.capture) await capture();
}
$("command").onsubmit = async (e) => {
  e.preventDefault();
  if (conversation || reviewId || localVoice?.sealing || localVoice?.held)
    return;
  if (input.value.trim()) {
    clearTimeout(startErrorTimer);
    closeSheet();
    sky.send("command", input.value);
    input.value = "";
    refresh();
  } else if (prefs?.wayland || prefs?.voice === false) return;
  else if (voice) sky.send("stop");
  else await beginVoice();
};
// A second press while voice is still connecting would open another
// microphone that Stop never releases.
let starting;
// Stop clears the bar before a startup error shows. Only a new message or
// request may replace that error.
let startErrorTimer;
async function beginVoice(automatic = false, id, options) {
  if (starting === version) return;
  clearTimeout(startErrorTimer);
  if ($("sheet").dataset.kind === "offer") closeSheet();
  const requested = (starting = version);
  try {
    await startVoice(automatic, id, options);
  } catch (e) {
    // Stop can close the AudioContext while addModule is still loading.
    // A cancelled start must never shut down the next recording.
    if (requested !== version) return;
    sky.send("stop");
    startErrorTimer = setTimeout(() => fail(e), 60);
  } finally {
    if (starting === requested) starting = undefined;
  }
}
// The bar was just opened. Listen, unless there's something to read first or
// the microphone isn't allowed yet. Opening the bar never asks for that.
let opened = false,
  // From opening until the first words. Typing is still possible then.
  waiting = false;
async function listenOnOpen() {
  if (!opened || !settled) return;
  const id = typeof opened === "number" ? opened : undefined;
  const shortcut = opened === "shortcut" || !!id;
  opened = false;
  const decline = () => {
    if (id) sky.send("declineVoice", id);
  };
  if (
    !prefs.onboarded ||
    !prefs.configured ||
    !prefs.autoListen ||
    prefs.voice === false
  )
    return decline();
  if (!["ready", "test"].includes(prefs.permissions.mic)) return decline();
  if (shortcut && (voice || starting === version)) return sky.send("stop");
  if (voice || busy || input.value || !$("settings").hidden) return decline();
  if (mode !== "idle" && !(shortcut && mode === "done")) return decline();
  if (!$("sheet").hidden && !(shortcut && $("sheet").dataset.kind === "reply"))
    return decline();
  waiting = true;
  await beginVoice(true, id);
}
// Typing instead of speaking goes into the bar and stops listening.
function typeInstead(e) {
  if (conversation || localVoice?.held || localVoice?.sealing || reviewId)
    return;
  const paused = mode === "paused";
  if (!waiting && !paused && !(mode === "listening" && !said)) return;
  if (e.metaKey || e.ctrlKey || e.altKey || [...e.key].length !== 1) return;
  if (e.key === " " && e.target.closest?.("button")) return;
  e.preventDefault();
  if (paused) show("idle");
  // After a pause the microphone can still be on.
  if (!paused || voice) {
    reset();
    sky.send("stop");
  }
  input.value += e.key;
  refresh();
  input.focus();
}
$("stop").onclick = () => sky.send("stop");
$("carry").onclick = () => sky.send("next", "carry");
document.onkeydown = (e) => {
  if (e.isComposing) return;
  if (mode === "draft") {
    if (e.key === "Escape") {
      e.preventDefault();
      discardTranscript();
    }
    return;
  }
  if (
    e.key === "," &&
    (prefs?.platform === "darwin" ? e.metaKey : e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    !e.repeat &&
    prefs &&
    !prefs.wayland &&
    mode === "idle" &&
    !voice &&
    !busy &&
    $("settings").hidden &&
    $("sheet").hidden
  ) {
    e.preventDefault();
    openSettings();
    $("settings").querySelector("button")?.focus({ preventScroll: true });
    return;
  }
  if (e.key !== "Escape") return typeInstead(e);
  if (!$("settings").hidden) settingsBack();
  else if (!$("sheet").hidden) {
    const { kind } = $("sheet").dataset;
    if (kind === "notice") sky.send("next", "dismiss");
    if (kind === "offer" && closing) sky.send("next", closing);
    closeSheet();
    refresh();
  } else sky.send("hide");
};
function capture() {
  if (opening) return opening;
  const v = displayVersion;
  opening = (async () => {
    const s = await navigator.mediaDevices
      .getDisplayMedia({
        video: { frameRate: { ideal: 24, max: 24 } },
        audio: false,
      })
      .catch((cause) => {
        if (v !== displayVersion) throw Error("Cancelled");
        throw Error("Opensky couldn’t see the screen.", { cause });
      });
    if (v !== displayVersion) {
      s.getTracks().forEach((t) => t.stop());
      throw Error("Cancelled");
    }
    display = s;
    s.getVideoTracks()[0].onended = () => {
      if (s === display) sky.send("stop");
    };
    video.srcObject = s;
    await video.play();
    if (v !== displayVersion || s !== display) throw Error("Cancelled");
  })();
  // The next request starts over instead of repeating an old failure.
  opening.catch(() => {
    if (v === displayVersion) releaseDisplay();
  });
  return opening;
}
const frameCanvas = document.createElement("canvas");
// The decoder may still hold the frame from before the fallback hide.
function nextFrame() {
  return new Promise((resolve, reject) => {
    const handle = video.requestVideoFrameCallback(() => {
      clearTimeout(timer);
      resolve();
    });
    const timer = setTimeout(() => {
      video.cancelVideoFrameCallback(handle);
      reject(Error("No screen image from the desktop."));
    }, 1200);
  });
}
async function media(kind, arg, fresh = false, afterHide = false) {
  if (fresh) {
    // Bind every GNOME recording to a new verified source. Leave the voice
    // session and any newer recording alone on failure or cancellation.
    releaseDisplay();
    const current = displayVersion;
    try {
      return await media(kind, arg);
    } finally {
      if (current === displayVersion) releaseDisplay();
    }
  }
  const generation = displayVersion;
  const continuing = !!opening;
  await capture();
  if (generation !== displayVersion) throw Error("Cancelled");
  if (afterHide && continuing) await nextFrame();
  if (generation !== displayVersion) throw Error("Cancelled");
  if (
    display?.getVideoTracks()[0]?.readyState !== "live" ||
    !video.videoWidth ||
    !video.videoHeight
  )
    throw Error("No screen image from the desktop.");
  if (kind === "record") {
    const parts = [];
    const blob = await new Promise((resolve, reject) => {
      recorder = new MediaRecorder(display, { mimeType: "video/webm" });
      const current = recorder;
      current.ondataavailable = (e) => parts.push(e.data);
      current.onerror = () => reject(Error("Recording failed"));
      current.onstop = () => resolve(new Blob(parts));
      current.start();
      setTimeout(() => {
        if (current.state === "recording") current.stop();
      }, arg * 1000);
    });
    const data = await blob.arrayBuffer();
    if (generation !== displayVersion) throw Error("Cancelled");
    return data;
  }
  const { videoWidth: w, videoHeight: h } = video;
  const c = kind === "crop" ? document.createElement("canvas") : frameCanvas;
  const r = kind === "crop" ? arg : { x: 0, y: 0, w: 1000, h: 1000 };
  const scale = kind === "crop" ? 1 : Math.min(1, 1440 / Math.max(w, h));
  const width = Math.max(1, Math.round(((w * r.w) / 1000) * scale));
  const height = Math.max(1, Math.round(((h * r.h) / 1000) * scale));
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  c.getContext("2d").drawImage(
    video,
    (w * r.x) / 1000,
    (h * r.y) / 1000,
    (w * r.w) / 1000,
    (h * r.h) / 1000,
    0,
    0,
    c.width,
    c.height,
  );
  return kind === "crop" ? c.toDataURL() : c.toDataURL("image/jpeg", 0.78);
}
function record(seconds) {
  const started = performance.now();
  const clock = (s) =>
    Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  const tick = () => {
    said = tr("Recording, {now} of {total}", {
      now: clock(
        Math.min(seconds, Math.floor((performance.now() - started) / 1000)),
      ),
      total: clock(seconds),
    });
    refresh();
  };
  show("recording");
  tick();
  announce(said);
  recordTimer = setInterval(tick, 500);
}
sky.on("ui", async (name, data) => {
  switch (name) {
    case "visible":
      wave.visible(data);
      break;
    case "sonioxResult":
      sonioxResult(data);
      break;
    case "prefs":
      applyPrefs(data);
      break;
    case "open":
      openSettings(data);
      break;
    case "focus":
      if (mode === "draft") editor.focus();
      else if ($("settings").hidden) input.focus();
      break;
    case "speaker":
    case "hush":
    case "caption":
      callEvent(name, data);
      break;
    case "dictation":
      localEvent(data);
      break;
    case "submitted":
      submitted(data);
      break;
    case "dictated":
      reviewTranscript(data);
      break;
    case "expired":
      if (opened === data) opened = false;
      break;
    case "opened":
      // Opening the bar again starts something new.
      if (mode === "paused") show("idle");
      // On a cold start settings may still be loading. A second press
      // cancels the queued request before any microphone can start.
      if (Number.isSafeInteger(data)) opened = data;
      else if (data === "shortcut")
        opened = opened === "shortcut" ? false : "shortcut";
      else opened ||= true;
      listenOnOpen();
      break;
    case "draft":
      input.value = data;
      refresh();
      break;
    case "listen":
      if (!voice) beginVoice();
      break;
    case "review":
      // The question has its own window, right on top of the bar.
      if (data) show("waiting", tr("Waiting for you"));
      else if (mode === "waiting") show(voice ? "listening" : "working");
      break;
    case "status":
      clearTimeout(startErrorTimer);
      if (mode === "waiting" || mode === "recording") break;
      if (voice) waiting = false;
      show("working", data);
      break;
    case "listening":
      if (localVoice) localVoice.preview = "";
      if (voice) show("listening");
      break;
    case "answering": {
      clearTimeout(startErrorTimer);
      // A reply that is still being written.
      const switching = mode !== "working" || said !== tr("Answering");
      mode = "working";
      said = tr("Answering");
      if (switching) announce(said);
      if (switching && $("sheet").dataset.kind === "reply") refresh();
      showReply(data);
      break;
    }
    case "partial":
      if (mode === "listening") {
        waiting = false;
        said = data;
        refresh();
      }
      break;
    case "record":
      record(data);
      break;
    case "end":
      finish(data);
      break;
    case "busy":
      busy = data;
      if (!busy && ["working", "recording", "waiting"].includes(mode))
        show(voice ? "listening" : "idle");
      refresh();
      break;
    case "offer":
      // Nothing to offer any more, for example after a rejected update.
      if (!data && $("sheet").dataset.kind === "offer") closeSheet();
      offer(data ?? null);
      break;
    case "update":
      // Progress stays where it is. Closing it doesn't stop the download.
      if ($("sheet").dataset.kind === "update")
        $("sheet").querySelector(".prog i").style.width = data.percent + "%";
      else if (!data.percent) {
        notice({ ...data, progress: 0 });
        $("sheet").dataset.kind = "update";
      }
      break;
    case "reset":
      reset();
      break;
    case "release":
      release();
      break;
    case "releaseDisplay":
      releaseDisplay();
      break;
    case "cancel":
      if (recorder?.state === "recording") recorder.stop();
      break;
    case "media":
      try {
        sky.send(
          "result",
          data.id,
          await media(data.kind, data.arg, data.fresh, data.afterHide),
        );
      } catch (e) {
        sky.send("result", data.id, null, e.message);
      }
  }
});
