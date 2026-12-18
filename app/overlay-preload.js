// The click-through layer only draws. It has no command or capture channel.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("sky", {
  on(name, fn) {
    if (name === "mark" || name === "clear")
      ipcRenderer.on(name, (_, ...args) => fn(...args));
  },
});
