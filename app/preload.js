const { contextBridge, ipcRenderer: ipc } = require("electron");
// Only this isolated preload can issue a one-use voice gesture. The page
// cannot manufacture it with sky.send() or a scripted DOM click.
if (typeof document !== "undefined") {
  // A secret is accepted only from this password field on a trusted click
  // or Enter. Never expose a credential-management method through sky.
  function sonioxKey() {
    const field = document.getElementById("soniox-key");
    const save = document.getElementById("soniox-save");
    if (!field || field.type !== "password" || !save || save.disabled) return;
    const value = field.value.trim();
    field.value = "";
    save.disabled = true;
    if (value) ipc.send("sonioxControl", "save", value);
  }
  document.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted) return;
      const button = event.target.closest?.("button");
      if (!button || button.disabled) return;
      if (button.id === "soniox-save") return sonioxKey();
      if (
        ["soniox-enable", "soniox-disable", "soniox-remove"].includes(button.id)
      ) {
        ipc.send("sonioxControl", button.id.slice(7));
        return;
      }
      if (
        button.id === "go" &&
        !button.hidden &&
        !document.getElementById("prompt")?.value.trim()
      )
        ipc.send("voiceGesture", "mic");
      if (button.id === "send-transcript") {
        ipc.send("voiceGesture", "draft");
      } else if (button.id === "start-call") {
        const access = document.getElementById("call-access");
        const share =
          !!access &&
          !access.hidden &&
          access.getAttribute("aria-checked") === "true";
        ipc.send("voiceGesture", share ? "share" : "talk");
      } else if (
        button.id === "save-voice-key" ||
        button.id === "remove-voice-key"
      ) {
        ipc.send(
          "voiceGesture",
          button.id === "save-voice-key" ? "save" : "remove",
        );
      }
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (
        !event.isTrusted ||
        event.key !== "Enter" ||
        event.repeat ||
        event.isComposing
      )
        return;
      if (event.target.id === "soniox-key") {
        event.preventDefault();
        sonioxKey();
        return;
      }
      if (event.target.id === "voice-key") ipc.send("voiceGesture", "save");
      if (
        event.target.id === "transcript" &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.target.readOnly &&
        event.target.value.trim()
      )
        ipc.send("voiceGesture", "draft");
    },
    true,
  );
}
contextBridge.exposeInMainWorld("sky", {
  on: (name, fn) => {
    if (name === "ui") ipc.on(name, (_, ...args) => fn(...args));
  },
  send: (name, ...args) => {
    if (
      [
        "resize",
        "stop",
        "hide",
        "result",
        "audio",
        "declineVoice",
        "voiceMenu",
        "played",
        "command",
        "next",
        "warm",
      ].includes(name)
    )
      ipc.send(name, ...args);
  },
  invoke: (name, ...args) => {
    if (
      [
        "voice",
        "voiceKey",
        "conversation",
        "settings",
        "set",
        "connect",
        "models",
        "permissions",
        "testAccess",
        "shortcut",
        "startAtLogin",
        "checkUpdates",
        "openLink",
        "openSetup",
      ].includes(name)
    )
      return ipc.invoke(name, ...args);
  },
});
