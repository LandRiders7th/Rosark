const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("avatarAPI", {
  resize: (width, height) => ipcRenderer.send("avatar:resize", width, height),
  close: () => ipcRenderer.send("avatar:close"),
  hide: () => ipcRenderer.send("avatar:hide"),
  pin: (enabled) => ipcRenderer.send("avatar:pin", enabled),
  ready: () => ipcRenderer.send("avatar:ready"),
  mode: () => ipcRenderer.invoke("avatar:mode"),
  spout2Status: () => ipcRenderer.invoke("avatar:spout2-status"),
  onSpout2Output: (callback) => {
    ipcRenderer.on("avatar:spout2-output", (_event, active, generation) =>
      callback(Boolean(active), Number(generation) || 0)
    );
  },
  spout2OutputReady: (active, generation) =>
    ipcRenderer.send(
      "avatar:spout2-output-ready",
      Boolean(active),
      Number(generation) || 0
    ),
  chat: (messages) => ipcRenderer.invoke("avatar:chat", messages),
  pickFiles: () => ipcRenderer.invoke("avatar:pick-files"),
  stopChat: () => ipcRenderer.send("avatar:stop-chat"),
  rewind: (payload) => ipcRenderer.invoke("avatar:rewind", payload),
  clearChat: () => ipcRenderer.invoke("avatar:clear-chat"),
  history: () => ipcRenderer.invoke("avatar:history"),
  echoChat: (text) => ipcRenderer.invoke("avatar:echo-chat", text),
  setBuildMode: (enabled) =>
    ipcRenderer.invoke("avatar:set-build-mode", Boolean(enabled)),
  speak: (text) => ipcRenderer.send("avatar:speak", text),
  stopSpeaking: () => ipcRenderer.send("avatar:stop-speaking"),
  setChatHidden: (hidden) =>
    ipcRenderer.send("avatar:set-chat-hidden", Boolean(hidden)),
  setChatboxVisible: (visible) =>
    ipcRenderer.send("avatar:chatbox-visibility", Boolean(visible)),
  onPlayAudio: (callback) => {
    ipcRenderer.on("avatar:play-audio", (_event, payload) => callback(payload));
  },
  onAudioStop: (callback) => {
    ipcRenderer.on("avatar:audio-stop", () => callback());
  },
  onModelSwitch: (callback) => {
    ipcRenderer.on("avatar:model-switch", (_event, url) => callback(url));
  },
  switchModel: (url) => ipcRenderer.send("avatar:switch-model", url),
  selfie: (dataUrl) => ipcRenderer.send("avatar:selfie", dataUrl),
  onRequestSelfie: (callback) => {
    ipcRenderer.on("avatar:request-selfie", () => callback());
  },
  onSettings: (callback) => {
    ipcRenderer.on("avatar:settings", (_event, settings) => callback(settings));
  },
  onBackground: (callback) => {
    ipcRenderer.on("avatar:bg", (_event, color) => callback(color));
  },
  onBackgroundImage: (callback) => {
    ipcRenderer.on("avatar:background-image", (_event, url) => callback(url));
  },
  onBackgroundLighting: (callback) => {
    ipcRenderer.on("avatar:background-lighting", (_event, url) =>
      callback(url)
    );
  },
  onSettingsTab: (callback) => {
    ipcRenderer.on("avatar:settings-tab", (_event, active) =>
      callback(Boolean(active))
    );
  },
  onSessionPreview: (callback) => {
    ipcRenderer.on("avatar:session-preview", (_event, active) =>
      callback(Boolean(active))
    );
  },
  onFrontMoveMode: (callback) => {
    ipcRenderer.on("avatar:front-move-mode", (_event, enabled) =>
      callback(Boolean(enabled))
    );
  },
  moveFrontLayer: (payload) =>
    ipcRenderer.send("avatar:front-layer-moved", payload || {}),
  onBackgroundGeometry: (callback) => {
    ipcRenderer.on("avatar:background-geometry", (_event, payload) =>
      callback(payload)
    );
  },
  onChromeInset: (callback) => {
    ipcRenderer.on("avatar:chrome-inset", (_event, payload) => callback(payload));
  },
  onPointerLeave: (callback) => {
    ipcRenderer.on("avatar:pointer-leave", () => callback());
  },
  onRefreshChat: (callback) => {
    ipcRenderer.on("avatar:refresh-chat", () => callback());
  },
  onAvatarNote: (callback) => {
    ipcRenderer.on("avatar:avatar-note", (_event, message) =>
      callback(message)
    );
  },
  onAction: (callback) => {
    ipcRenderer.on("avatar:action", (_event, name) => callback(name));
  },
  sendPlayback: (state) => ipcRenderer.send("avatar:playback", state),
  onPlaybackCommand: (callback) => {
    ipcRenderer.on("avatar:playback-command", (_event, message) =>
      callback(message)
    );
  },
  sendSpeechState: (speaking) =>
    ipcRenderer.send("avatar:speech-state", Boolean(speaking)),
  triggerCommand: (payload) =>
    ipcRenderer.send("avatar:command-trigger", payload || {}),
  updateLightPosition: (payload) =>
    ipcRenderer.send("avatar:update-light-position", payload || {}),
  sendCurrentView: (payload) =>
    ipcRenderer.send("avatar:current-view", payload || {}),
  onRequestView: (callback) => {
    ipcRenderer.on("avatar:request-view", () => callback());
  },
  onResetView: (callback) => {
    ipcRenderer.on("avatar:reset-view", (_event, view) => callback(view || null));
  },
  onThinking: (callback) => {
    ipcRenderer.on("avatar:thinking", (_event, payload) => callback(payload || {}));
  },
  onStopSpeech: (callback) => {
    ipcRenderer.on("avatar:stop-speech", () => callback());
  },
  onResetLayout: (callback) => {
    ipcRenderer.on("avatar:reset-layout", () => callback());
  },
  sendDiagnostics: (payload) =>
    ipcRenderer.send("avatar:viewer-diagnostics", payload || {}),
  onRequestDiagnostics: (callback) => {
    ipcRenderer.on("avatar:request-diagnostics", () => callback());
  },
});
