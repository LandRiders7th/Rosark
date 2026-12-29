import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMUtils } from "./three-vrm.module.js";
import { VRMAnimationLoaderPlugin } from "./vrm-animation/VRMAnimationLoaderPlugin.js";
import { convertVmdToVrma, isVpd, vpdToVmd } from "./vmd-core.js";

const params = new URLSearchParams(window.location.search);
const MODE = params.get("mode") || "window";
const MODEL = params.get("model") || "";
const BG = params.get("bg") || "";
// Preview instances back the Avatar/Movement library preview panes and the
// separate floating preview window. They show the model only, never chat.
const PREVIEW = params.get("preview") === "1";
// Qt composites its own native chat UI over the offscreen avatar stream, so
// this renderer instance must output avatar/front layers only.
const NATIVE_CHAT = params.get("native-chat") === "1";
let backgroundImage = params.get("background-image") || "";
const TRANSPARENT = params.get("transparent") !== "0";
// Background geometry lets the renderer paint the same crop of the program
// background as the GTK window behind it, so the two never look like a
// duplicated layer at the chat-stage edges.
let backgroundGeometry = {
  size: params.get("bg-size") || "",
  pos: params.get("bg-pos") || "",
};

let showThinking = false;
let debugMode = false;
let echoMode = false;
let debugShowFps = true;
let liveThinking = null;
let ttsEnabled = false;
let chatTtsEnabled = false;
let chatHidden = false;
let spout2OutputActive = false;
let composerHoverEnabled = false;
let composerVisible = true;
let composerPointer = null;
let lastChatboxVisibleSent = null;
let chromeInsetBottom = 0;
let chromeInsetTop = 0;
let ttsVoice = "";
let mouthOpen = 0;
// Idle render throttling: when nothing is moving/speaking/gesturing, drop the
// render rate from 60fps to ~5fps so the VRM viewer stops burning GPU/CPU.
// Any active speech, gesture, camera tween, blink or pointer activity
// immediately restores full speed.
let idleFrameSkip = 0;
const IDLE_FRAME_SKIP_MAX = 11; // render once every 12 frames (~5fps) when idle
let lastRenderTime = 0;
const IDLE_RENDER_INTERVAL_MS = 200; // max render interval when fully idle
// Desktop windows and offscreen/in-chat renderers share the same active
// cadence. The desktop window otherwise runs at display refresh (60fps+),
// while the offscreen stream is already capped at 30fps by Electron, which
// made the two avatars animate at different rates and burned GPU for frames
// that Spout2/PipeWire and the chat stage never use.
const ACTIVE_RENDER_INTERVAL_MS = 1000 / 30;
// Allow a frame that arrives just before the next 30fps slot (timer/rAF
// jitter); without this an offscreen 30Hz pulse can miss every other slot.
const ACTIVE_RENDER_EARLY_MS = 4;
let nextActiveRenderAt = 0;
let lastIdleLookX = 0;
let lastIdleLookY = 0;
let lastCameraKey = "";
let cameraChangedAt = 0;
let lightingChangedAt = 0;
let lastLookChangeAt = 0;
let selfieTimer = null;
let contextLost = false;
let lastRenderErrorAt = 0;

function reportViewerError(error) {
  const now = performance.now();
  if (now - lastRenderErrorAt < 1000) return;
  lastRenderErrorAt = now;
  console.error("[rosark] avatar render error:", error);
}

document.body.classList.add(
  MODE === "embed" || MODE === "offscreen" ? "embed-mode" : "window-mode"
);
if (PREVIEW) document.body.classList.add("preview-mode");
if (NATIVE_CHAT) document.body.classList.add("native-chat");

function applyBackgroundImage() {
  // The embedded/offscreen renderer is composited over the GTK window, which
  // already paints the program background. Painting it here as well produces
  // a second, slightly offset copy of the image. Keep the renderer transparent
  // so the window is the only visible background.
  if (MODE === "embed" || MODE === "offscreen") {
    document.body.style.backgroundImage = "none";
    return;
  }
  if (backgroundImage) {
    document.body.style.backgroundImage = `url(${JSON.stringify(backgroundImage)})`;
    if (backgroundGeometry.size && backgroundGeometry.pos) {
      document.body.style.backgroundSize = backgroundGeometry.size;
      document.body.style.backgroundPosition = backgroundGeometry.pos;
    } else {
      document.body.style.backgroundSize = "cover";
      document.body.style.backgroundPosition = "center";
    }
    document.body.style.backgroundRepeat = "no-repeat";
  } else {
    document.body.style.backgroundImage = "none";
  }
}

function applyBackground(color) {
  const value = String(color || "").trim();
  document.body.style.backgroundColor =
    !value || value === "transparent" || value === "#00000000" ? "transparent" : value;
  applyBackgroundImage();
}

applyBackground(TRANSPARENT ? "transparent" : BG);
window.avatarAPI?.onSpout2Output?.((active, generation) => {
  spout2OutputActive = Boolean(active);
  document.body.classList.toggle("spout2-output", spout2OutputActive);
  updateChatEmptyState();
  // In the desktop window hiding the chatbar also changes the effective
  // chatbox visibility reported back to the GTK host.
  notifyChatboxVisibility();
  let acknowledged = false;
  const acknowledge = () => {
    if (acknowledged) return;
    acknowledged = true;
    try {
      window.avatarAPI?.spout2OutputReady?.(
        spout2OutputActive,
        Number(generation) || 0
      );
    } catch {
      /* main process is going away */
    }
  };
  if (!spout2OutputActive) {
    acknowledge();
    return;
  }
  // Let the compositor paint at least one frame without the shared chat
  // chrome before Spout2/PipeWire capture is allowed to start.
  requestAnimationFrame(() => requestAnimationFrame(acknowledge));
  setTimeout(acknowledge, 150);
});
window.avatarAPI?.onBackground?.((color) => {
  applyBackground(color);
  if (!backgroundImage) applyLightingFromColor(color);
});
window.avatarAPI?.onBackgroundImage?.((url) => {
  backgroundImage = String(url || "").trim();
  applyBackgroundImage();
  if (!backgroundImage) applyLightingFromColor(BG);
});
window.avatarAPI?.onBackgroundGeometry?.((payload) => {
  if (!payload || typeof payload !== "object") return;
  backgroundGeometry = {
    size: String(payload.size || ""),
    pos: String(payload.pos || ""),
  };
  applyBackgroundImage();
});
window.avatarAPI?.onChromeInset?.((payload) => {
  if (!payload || typeof payload !== "object") return;
  const bottom = Math.max(0, Math.round(Number(payload.bottom) || 0));
  const top = Math.max(0, Math.round(Number(payload.top) || 0));
  chromeInsetBottom = bottom;
  chromeInsetTop = top;
  document.documentElement.style.setProperty(
    "--embed-chat-inset",
    `${bottom}px`
  );
  document.documentElement.style.setProperty(
    "--embed-header-inset",
    `${top}px`
  );
  // Re-clamp a saved transcript height now that the real header/composer
  // insets are known, so the hold bar can never start underneath the header.
  applySavedChatHeight();
});
window.avatarAPI?.onBackgroundLighting?.((url) => {
  applyBackgroundLighting(url);
});
const canvas = document.getElementById("view");
const loading = document.getElementById("loading");
const errorBox = document.getElementById("error");
const fpsCounter = document.getElementById("fps");
const frontLayersRoot = document.getElementById("frontlayers");

// Front frame layers rendered behind the in-chat transcript so conversation
// messages always stay in front of every frame image. The GTK host draws the
// same layers in Chat-off mode and the separate avatar window never shows them.
let frontLayerEntries = [];
let frontLayerMoveMode = false;
let frontLayerDrag = null;
const frontLayerNodes = new Map();

function normalizedFrontLayerData(value) {
  if (!Array.isArray(value)) return [];
  const output = [];
  const seen = new Set();
  value.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const id = String(item.id || `front-${index}`);
    const url = String(item.url || "").trim();
    if (!id || !url || seen.has(id)) return;
    seen.add(id);
    const number = (raw, fallback) => {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    output.push({
      id,
      url,
      x: Math.max(0, Math.min(1, number(item.x, 0.5))),
      y: Math.max(0, Math.min(1, number(item.y, 0.5))),
      scale: Math.max(25, Math.min(300, Math.round(number(item.scale, 100)))),
      roundCorners: Boolean(item.roundCorners),
      cornerRadius: Math.max(
        0,
        Math.min(128, Math.round(number(item.cornerRadius, 18)))
      ),
    });
  });
  return output;
}

function layoutFrontLayers() {
  const width = Math.max(1, window.innerWidth || 0);
  const height = Math.max(1, window.innerHeight || 0);
  for (const layer of frontLayerEntries) {
    const rec = frontLayerNodes.get(layer.id);
    if (!rec || !rec.nw || !rec.nh) continue;
    const nw = Math.max(1, rec.nw);
    const nh = Math.max(1, rec.nh);
    const scalePct = Math.max(25, Math.min(300, Math.round(Number(layer.scale) || 100)));
    const fit = Math.min(1, width / nw, height / nh) * (scalePct / 100);
    let dw = Math.max(8, Math.round(nw * fit));
    let dh = Math.max(8, Math.round(nh * fit));
    if (dw > width || dh > height) {
      const shrink = Math.min(width / Math.max(1, dw), height / Math.max(1, dh));
      dw = Math.max(8, Math.round(dw * shrink));
      dh = Math.max(8, Math.round(dh * shrink));
    }
    const maxX = Math.max(0, width - dw);
    const maxY = Math.max(0, height - dh);
    const xf = Math.max(0, Math.min(1, Number(layer.x) || 0));
    const yf = Math.max(0, Math.min(1, Number(layer.y) || 0));
    const left = Math.round(xf * maxX);
    const top = Math.round(yf * maxY);
    rec.x = left;
    rec.y = top;
    rec.w = dw;
    rec.h = dh;
    rec.el.style.width = `${dw}px`;
    rec.el.style.height = `${dh}px`;
    rec.el.style.left = `${left}px`;
    rec.el.style.top = `${top}px`;
  }
}

function syncFrontLayers(value) {
  const layers = normalizedFrontLayerData(value);
  frontLayerEntries = layers;
  if (!frontLayersRoot) return;
  const seen = new Set();
  for (const layer of layers) {
    seen.add(layer.id);
    let rec = frontLayerNodes.get(layer.id);
    if (!rec) {
      const el = document.createElement("img");
      el.className = "front-layer";
      el.alt = "";
      el.draggable = false;
      el.style.visibility = "hidden";
      const created = {
        el,
        url: "",
        nw: 0,
        nh: 0,
        x: 0,
        y: 0,
        w: 0,
        h: 0,
        layer,
      };
      el.addEventListener("load", () => {
        created.nw = el.naturalWidth || 0;
        created.nh = el.naturalHeight || 0;
        if (created.nw > 0 && created.nh > 0) {
          el.style.visibility = "visible";
        }
        layoutFrontLayers();
      });
      el.addEventListener("error", () => {
        el.style.visibility = "hidden";
      });
      rec = created;
      frontLayerNodes.set(layer.id, rec);
      frontLayersRoot.appendChild(el);
    }
    rec.layer = layer;
    if (rec.url !== layer.url) {
      rec.url = layer.url;
      rec.nw = 0;
      rec.nh = 0;
      rec.el.style.visibility = "hidden";
      rec.el.src = layer.url;
    }
    rec.el.style.borderRadius = layer.roundCorners
      ? `${layer.cornerRadius}px`
      : "0px";
  }
  for (const [id, rec] of [...frontLayerNodes.entries()]) {
    if (seen.has(id)) continue;
    if (frontLayerDrag && frontLayerDrag.id === id) frontLayerDrag = null;
    rec.el.remove();
    frontLayerNodes.delete(id);
  }
  layoutFrontLayers();
}

function frontLayerAtPoint(x, y) {
  for (let index = frontLayerEntries.length - 1; index >= 0; index -= 1) {
    const layer = frontLayerEntries[index];
    const rec = frontLayerNodes.get(layer.id);
    if (!rec || !rec.nw || !rec.w || !rec.h) continue;
    if (x >= rec.x && x <= rec.x + rec.w && y >= rec.y && y <= rec.y + rec.h) {
      return { layer, rec };
    }
  }
  return null;
}

function updateFrontLayerDrag(event) {
  if (!frontLayerDrag) return;
  const rec = frontLayerNodes.get(frontLayerDrag.id);
  if (!rec) {
    frontLayerDrag = null;
    return;
  }
  const width = Math.max(1, window.innerWidth || 0);
  const height = Math.max(1, window.innerHeight || 0);
  const maxX = Math.max(0, width - rec.w);
  const maxY = Math.max(0, height - rec.h);
  const nextX = Math.round(
    Math.max(
      0,
      Math.min(
        maxX,
        frontLayerDrag.originX + (event.clientX - frontLayerDrag.startX)
      )
    )
  );
  const nextY = Math.round(
    Math.max(
      0,
      Math.min(
        maxY,
        frontLayerDrag.originY + (event.clientY - frontLayerDrag.startY)
      )
    )
  );
  rec.x = nextX;
  rec.y = nextY;
  rec.el.style.left = `${nextX}px`;
  rec.el.style.top = `${nextY}px`;
  rec.layer.x = maxX > 0 ? Math.round((nextX / maxX) * 10000) / 10000 : 0;
  rec.layer.y = maxY > 0 ? Math.round((nextY / maxY) * 10000) / 10000 : 0;
}

function finishFrontLayerDrag(send = true) {
  if (!frontLayerDrag) return;
  const drag = frontLayerDrag;
  const rec = frontLayerNodes.get(drag.id);
  frontLayerDrag = null;
  if (rec) {
    rec.el.classList.remove("dragging");
    if (send) {
      window.avatarAPI?.moveFrontLayer?.({
        id: drag.id,
        x: rec.layer.x,
        y: rec.layer.y,
      });
    }
  }
}

function onFrontLayerPointerDown(event) {
  return;
  if (!frontLayerMoveMode || event.button !== 0) return;
  const hit = frontLayerAtPoint(event.clientX, event.clientY);
  if (!hit) return;
  frontLayerDrag = {
    id: hit.layer.id,
    startX: event.clientX,
    startY: event.clientY,
    originX: hit.rec.x,
    originY: hit.rec.y,
  };
  hit.rec.el.classList.add("dragging");
  event.preventDefault();
  event.stopPropagation();
}

function onFrontLayerPointerMove(event) {
  if (!frontLayerDrag) return;
  updateFrontLayerDrag(event);
  event.preventDefault();
  event.stopPropagation();
}

function onFrontLayerPointerUp(event) {
  if (!frontLayerDrag) return;
  updateFrontLayerDrag(event);
  finishFrontLayerDrag(true);
  event.preventDefault();
  event.stopPropagation();
}

function setFrontLayerMoveMode(enabled) {
  // Frame layers are positioned from the Theme library preview only and are
  // never draggable from the in-chat stage.
  frontLayerMoveMode = false;
  frontLayersRoot?.classList.remove("move-mode");
  document.body.classList.remove("front-move-mode");
  finishFrontLayerDrag(false);
}

window.addEventListener("pointerdown", onFrontLayerPointerDown, true);
window.addEventListener("pointermove", onFrontLayerPointerMove, true);
window.addEventListener("pointerup", onFrontLayerPointerUp, true);
window.addEventListener("pointercancel", onFrontLayerPointerUp, true);
window.addEventListener("resize", layoutFrontLayers);
window.addEventListener("blur", () => finishFrontLayerDrag(true));
window.avatarAPI?.onFrontMoveMode?.((enabled) =>
  setFrontLayerMoveMode(enabled)
);
window.avatarAPI?.onSettings?.((settings) => {
  if (
    settings &&
    typeof settings === "object" &&
    "frontFrameLayers" in settings
  ) {
    syncFrontLayers(settings.frontFrameLayers);
  }
});
window.avatarAPI?.onSettingsTab?.((active) => {
  document.body.classList.toggle("settings-tab-open", Boolean(active));
});
window.avatarAPI?.onSessionPreview?.((active) => {
  document.body.classList.toggle("session-previewing", Boolean(active));
});

function showError(message) {
  loading.hidden = true;
  errorBox.hidden = false;
  errorBox.textContent = String(message || "Could not load avatar");
}

const renderer = new THREE.WebGLRenderer({
  canvas,
  alpha: true,
  antialias: true,
  premultipliedAlpha: true,
  powerPreference: "high-performance",
});
renderer.setClearColor(0x000000, 0);
// A lost WebGL context (GPU reset/driver hiccup) must pause drawing instead
// of throwing every frame. Three.js restores its own state on the
// "webglcontextrestored" event; prevent the default so the browser actually
// attempts that restore.
canvas.addEventListener("webglcontextlost", (event) => {
  event.preventDefault();
  contextLost = true;
  try {
    loading.hidden = false;
    loading.textContent = "Restoring graphics…";
  } catch {
    /* ignore */
  }
});
canvas.addEventListener("webglcontextrestored", () => {
  contextLost = false;
  try {
    renderer.resetState();
  } catch {
    /* ignore */
  }
  loading.hidden = true;
});
// Cap pixel ratio at 1.5 to keep fill rate and frame time low on phone-sized
// and high-DPI displays; this is the biggest single source of VRM viewer lag.
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
// Shadow mapping doubles the draw work and is the heaviest single feature in
// the pipeline. The floating desktop avatar is rendered on the same GPU that
// drives the screen; skip shadows there (a faint ground blob) so a hang in
// the viewer can never take the whole display down with it.
renderer.shadowMap.enabled = !(MODE === "window" && !PREVIEW);
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 200);

const hemi = new THREE.HemisphereLight(0xffffff, 0x3a4050, 1.15);
scene.add(hemi);

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(12, 12),
  new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.22 })
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// ── dynamic lighting ────────────────────────────────────────────────────────
// Each configured light is a real DirectionalLight with its own color,
// brightness, direction and height. The background image/screen palette can
// still tint the lights and hemisphere light when adaptive matching is on.
const DEFAULT_VRM_LIGHTS = [
  {
    id: "key",
    name: "Key light",
    color: "#fff4e6",
    brightness: 100,
    azimuth: 35,
    elevation: 46,
    distance: 5.4,
    enabled: true,
    shadow: true,
  },
  {
    id: "fill",
    name: "Fill light",
    color: "#9fc4ff",
    brightness: 34,
    azimuth: -33,
    elevation: 22,
    distance: 4.2,
    enabled: true,
    shadow: false,
  },
  {
    id: "rim",
    name: "Rim light",
    color: "#ffffff",
    brightness: 50,
    azimuth: 203,
    elevation: 36,
    distance: 4.4,
    enabled: true,
    shadow: false,
  },
];

const DEFAULT_LIGHTING = {
  hemiSky: "#ffffff",
  hemiGround: "#3a4050",
  keyColor: "#fff4e6",
  fillColor: "#9fc4ff",
  rimColor: "#ffffff",
  hemiIntensity: 1.15,
  keyIntensity: 2.2,
  fillIntensity: 0.75,
  rimIntensity: 1.1,
  exposure: 1.05,
};

function lightColor(value, fallback = "#ffffff") {
  const text = String(value || "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(text)) {
    return `#${text
      .slice(1)
      .split("")
      .map((ch) => ch + ch)
      .join("")}`.toLowerCase();
  }
  return fallback;
}

function clampNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, number));
}

function normalizeAzimuth(value, fallback = 0) {
  let number = Number(value);
  if (!Number.isFinite(number)) number = fallback;
  while (number > 180) number -= 360;
  while (number < -180) number += 360;
  return Math.round(number * 10) / 10;
}

function normalizeViewerLights(list) {
  if (!Array.isArray(list)) {
    return DEFAULT_VRM_LIGHTS.map((item) => ({ ...item }));
  }
  const lights = [];
  const used = new Set();
  list.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const fallback = DEFAULT_VRM_LIGHTS[Math.min(index, DEFAULT_VRM_LIGHTS.length - 1)];
    let id = String(item.id || "").trim() || `light-${index + 1}`;
    while (used.has(id)) id = `${id}-${used.size + 1}`;
    used.add(id);
    lights.push({
      id,
      name: String(item.name || `Light ${index + 1}`).trim().slice(0, 48) || `Light ${index + 1}`,
      color: lightColor(item.color, fallback.color),
      brightness: Math.round(clampNumber(item.brightness, 10, 300, 100)),
      azimuth: normalizeAzimuth(item.azimuth, 0),
      elevation: Math.round(clampNumber(item.elevation, 0, 90, 30) * 10) / 10,
      distance: Math.round(clampNumber(item.distance, 2, 12, 5) * 100) / 100,
      enabled: item.enabled === undefined ? true : Boolean(item.enabled),
      shadow: Boolean(item.shadow),
    });
  });
  return lights;
}

let autoLighting = { ...DEFAULT_LIGHTING };
let lightingPreset = "";
const lightingSettings = {
  adaptive: true,
  lights: normalizeViewerLights(DEFAULT_VRM_LIGHTS),
  activeLight: "key",
};

const userLightGroup = new THREE.Group();
scene.add(userLightGroup);
const userLightEntries = [];

const lightingCurrent = {
  hemiSky: new THREE.Color(DEFAULT_LIGHTING.hemiSky),
  hemiGround: new THREE.Color(DEFAULT_LIGHTING.hemiGround),
  hemiIntensity: DEFAULT_LIGHTING.hemiIntensity,
  exposure: DEFAULT_LIGHTING.exposure,
};
const lightingTarget = {
  hemiSky: new THREE.Color(DEFAULT_LIGHTING.hemiSky),
  hemiGround: new THREE.Color(DEFAULT_LIGHTING.hemiGround),
  hemiIntensity: DEFAULT_LIGHTING.hemiIntensity,
  exposure: DEFAULT_LIGHTING.exposure,
};

const LIGHT_PRESETS = {
  warm: { key: "#ffd2a1", fill: "#ffb27a", rim: "#ffe6c7", hemi: 0.08, exposure: 0.04 },
  cool: { key: "#d7e9ff", fill: "#8fc8ff", rim: "#eaf4ff", hemi: 0.04, exposure: 0.02 },
  candle: { key: "#ffb35c", fill: "#ff8a3d", rim: "#ffd08a", hemi: -0.12, exposure: -0.03 },
  moonlight: { key: "#c8dcff", fill: "#7ea6ff", rim: "#dbe8ff", hemi: 0.06, exposure: -0.02 },
  studio: { key: "#ffffff", fill: "#eaf2ff", rim: "#ffffff", hemi: 0.22, exposure: 0.06 },
  neon: { key: "#ff9cf5", fill: "#74f0ff", rim: "#d7a4ff", hemi: 0.02, exposure: 0.04 },
  sunset: { key: "#ffbe7a", fill: "#ff7fa8", rim: "#ffe0a8", hemi: 0.0, exposure: 0.05 },
  golden: { key: "#ffe3a3", fill: "#ffc46b", rim: "#fff0c9", hemi: 0.1, exposure: 0.05 },
  dim: { key: "#9aa7bd", fill: "#66738c", rim: "#8e9bb3", hemi: -0.35, exposure: -0.12 },
};

function hexColor(color) {
  return `#${color.getHexString()}`;
}

function mixColor(base, blend, amount) {
  const value = new THREE.Color(base).lerp(new THREE.Color(blend), amount);
  return hexColor(value);
}

function createUserLightEntry(item) {
  const light = new THREE.DirectionalLight(item.color, 0);
  light.castShadow = false;
  light.shadow.mapSize.set(1024, 1024);
  light.shadow.camera.near = 0.1;
  light.shadow.camera.far = 20;
  light.shadow.camera.left = -3;
  light.shadow.camera.right = 3;
  light.shadow.camera.top = 4;
  light.shadow.camera.bottom = -1;
  light.shadow.bias = -0.0006;
  light.target.position.set(0, 0.9, 0);
  userLightGroup.add(light);
  userLightGroup.add(light.target);
  const entry = {
    id: item.id,
    light,
    target: light.target,
    currentColor: new THREE.Color(item.color),
    targetColor: new THREE.Color(item.color),
    currentIntensity: 0,
    targetIntensity: 0,
  };
  userLightEntries.push(entry);
  return entry;
}

function syncUserLights() {
  const wanted = new Set(lightingSettings.lights.map((item) => item.id));
  for (let index = userLightEntries.length - 1; index >= 0; index -= 1) {
    const entry = userLightEntries[index];
    if (wanted.has(entry.id)) continue;
    userLightGroup.remove(entry.light);
    userLightGroup.remove(entry.target);
    userLightEntries.splice(index, 1);
  }
  for (const item of lightingSettings.lights) {
    if (!userLightEntries.some((entry) => entry.id === item.id)) {
      createUserLightEntry(item);
    }
  }
}

function activeLightItem() {
  const active = String(lightingSettings.activeLight || "");
  return (
    lightingSettings.lights.find((item) => item.id === active) ||
    lightingSettings.lights.find((item) => item.enabled !== false) ||
    lightingSettings.lights[0] ||
    null
  );
}

function refreshLightingTarget() {
  lightingChangedAt = performance.now();
  syncUserLights();
  const palette = {
    ...DEFAULT_LIGHTING,
    ...(lightingSettings.adaptive ? autoLighting : DEFAULT_LIGHTING),
  };
  const preset = LIGHT_PRESETS[lightingPreset];
  let hemiSky = palette.hemiSky;
  let hemiGround = palette.hemiGround;
  let hemiIntensity = Number(palette.hemiIntensity);
  let exposure = Number(palette.exposure);
  if (preset) {
    hemiSky = mixColor(hemiSky, preset.rim, 0.3);
    hemiIntensity += Number(preset.hemi || 0);
    exposure += Number(preset.exposure || 0);
  }
  lightingTarget.hemiSky.set(hemiSky);
  lightingTarget.hemiGround.set(hemiGround);
  lightingTarget.hemiIntensity = hemiIntensity;
  lightingTarget.exposure = exposure;

  const paletteKeys = ["keyColor", "fillColor", "rimColor"];
  const presetKeys = ["key", "fill", "rim"];
  let shadowAssigned = false;
  lightingSettings.lights.forEach((item, index) => {
    const entry = userLightEntries.find((candidate) => candidate.id === item.id);
    if (!entry) return;
    const radius = clampNumber(item.distance, 2,12, 5);
    const az = THREE.MathUtils.degToRad(Number(item.azimuth) || 0);
    const el = THREE.MathUtils.degToRad(
      clampNumber(item.elevation, 0, 90, 30)
    );
    const level = Math.cos(el) * radius;
    entry.light.position.set(
      Math.sin(az) * level,
      0.9 + Math.sin(el) * radius,
      Math.cos(az) * level
    );
    entry.target.position.set(0, 0.9, 0);

    let color = lightColor(item.color, "#ffffff");
    if (lightingSettings.adaptive) {
      color = mixColor(
        color,
        palette[paletteKeys[index % paletteKeys.length]],
        0.55
      );
    }
    if (preset) {
      color = mixColor(
        color,
        preset[presetKeys[index % presetKeys.length]],
        0.55
      );
    }
    const brightness = clampNumber(item.brightness, 10, 300, 100) / 100;
    let intensity = brightness * 2.2;
    if (lightingSettings.adaptive) {
      intensity *= Number(palette.keyIntensity || 2.2) / 2.2;
    }
    const enabled = item.enabled !== false;
    entry.targetColor.set(color);
    entry.targetIntensity = enabled ? intensity : 0;
    const useShadow = Boolean(item.shadow) && enabled && !shadowAssigned;
    if (useShadow) shadowAssigned = true;
    entry.light.castShadow = useShadow;
  });
}

function applyLightingPreset(name) {
  const key = String(name || "").trim().toLowerCase();
  if (!key || key === "auto" || key === "background" || key === "reset") {
    lightingPreset = "";
    refreshLightingTarget();
    return;
  }
  if (!LIGHT_PRESETS[key]) return;
  lightingPreset = key;
  refreshLightingTarget();
}

function setAutoLighting(source) {
  autoLighting = { ...DEFAULT_LIGHTING, ...(source || {}) };
  refreshLightingTarget();
}

function paletteFromAverage(average, accent) {
  const base = new THREE.Color(
    average.r / 255,
    average.g / 255,
    average.b / 255
  );
  const highlight = new THREE.Color(accent.r / 255, accent.g / 255, accent.b / 255);
  const luminance =
    (0.2126 * average.r + 0.7152 * average.g + 0.0722 * average.b) / 255;
  const dark = luminance < 0.3;
  const bright = luminance > 0.68;
  const hemiSky = base.clone().lerp(new THREE.Color(0xffffff), bright ? 0.7 : 0.5);
  const hemiGround = base.clone().lerp(new THREE.Color(0x0e0f16), 0.55);
  const keyColor = base
    .clone()
    .lerp(new THREE.Color(0xffffff), 0.55)
    .offsetHSL(0, 0.06, 0.12);
  const fillColor = base.clone().lerp(new THREE.Color(0xb6d4ff), 0.5);
  const rimColor = highlight.clone().lerp(new THREE.Color(0xffffff), 0.4);
  return {
    hemiSky: hexColor(hemiSky),
    hemiGround: hexColor(hemiGround),
    keyColor: hexColor(keyColor),
    fillColor: hexColor(fillColor),
    rimColor: hexColor(rimColor),
    hemiIntensity: dark ? 1.3 : bright ? 0.95 : 1.1,
    keyIntensity: dark ? 2.55 : bright ? 1.55 : 2.05,
    fillIntensity: dark ? 0.95 : bright ? 0.6 : 0.75,
    rimIntensity: dark ? 1.5 : bright ? 0.85 : 1.05,
    exposure: dark ? 1.12 : bright ? 0.98 : 1.05,
  };
}

function applyLightingFromColor(color) {
  const value = String(color || "").trim().toLowerCase();
  if (!value || value === "transparent" || value === "#00000000") {
    setAutoLighting(DEFAULT_LIGHTING);
    return;
  }
  try {
    const parsed = new THREE.Color(value);
    const average = {
      r: Math.round(parsed.r * 255),
      g: Math.round(parsed.g * 255),
      b: Math.round(parsed.b * 255),
    };
    setAutoLighting(paletteFromAverage(average, average));
  } catch {
    setAutoLighting(DEFAULT_LIGHTING);
  }
}

let backgroundLightingToken = 0;

function applyBackgroundLighting(dataUrl) {
  const token = ++backgroundLightingToken;
  if (!dataUrl) {
    applyLightingFromColor(BG);
    return;
  }
  const image = new Image();
  image.onload = () => {
    if (token !== backgroundLightingToken) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(image, 0, 0, 32, 32);
      const pixels = context.getImageData(0, 0, 32, 32).data;
      let red = 0;
      let green = 0;
      let blue = 0;
      let count = 0;
      const bins = new Map();
      for (let index = 0; index < pixels.length; index += 4) {
        if (pixels[index + 3] < 16) continue;
        const r = pixels[index];
        const g = pixels[index + 1];
        const b = pixels[index + 2];
        red += r;
        green += g;
        blue += b;
        count += 1;
        const key = `${r >> 4}-${g >> 4}-${b >> 4}`;
        const bin = bins.get(key) || { n: 0, r: 0, g: 0, b: 0 };
        bin.n += 1;
        bin.r += r;
        bin.g += g;
        bin.b += b;
        bins.set(key, bin);
      }
      if (!count) {
        applyLightingFromColor(BG);
        return;
      }
      const average = {
        r: Math.round(red / count),
        g: Math.round(green / count),
        b: Math.round(blue / count),
      };
      let dominant = null;
      for (const bin of bins.values()) {
        if (!dominant || bin.n > dominant.n) dominant = bin;
      }
      const accent = dominant
        ? {
            r: Math.round(dominant.r / dominant.n),
            g: Math.round(dominant.g / dominant.n),
            b: Math.round(dominant.b / dominant.n),
          }
        : average;
      setAutoLighting(paletteFromAverage(average, accent));
    } catch {
      applyLightingFromColor(BG);
    }
  };
  image.onerror = () => {
    if (token !== backgroundLightingToken) return;
    applyLightingFromColor(BG);
  };
  image.src = dataUrl;
}

function updateLighting(dt) {
  const blend = Math.min(1, dt * 3.4);
  lightingCurrent.hemiSky.lerp(lightingTarget.hemiSky, blend);
  lightingCurrent.hemiGround.lerp(lightingTarget.hemiGround, blend);
  lightingCurrent.hemiIntensity +=
    (lightingTarget.hemiIntensity - lightingCurrent.hemiIntensity) * blend;
  lightingCurrent.exposure +=
    (lightingTarget.exposure - lightingCurrent.exposure) * blend;
  hemi.color.copy(lightingCurrent.hemiSky);
  hemi.groundColor.copy(lightingCurrent.hemiGround);
  hemi.intensity = lightingCurrent.hemiIntensity;
  renderer.toneMappingExposure = lightingCurrent.exposure;
  for (const entry of userLightEntries) {
    entry.currentColor.lerp(entry.targetColor, blend);
    entry.currentIntensity +=
      (entry.targetIntensity - entry.currentIntensity) * blend;
    entry.light.color.copy(entry.currentColor);
    entry.light.intensity = entry.currentIntensity;
  }
}

if (!backgroundImage) applyLightingFromColor(BG);
refreshLightingTarget();

let vrm = null;
let modelRoot = null;
let vrmaMixer = null;
let activeVrmAnimationAction = null;
let activeVrmAnimationFinish = null;
let activeVrmAnimationSpec = null;
let activeVrmAnimationFile = "";
let lastVrmAnimationSpec = null;
let lastVrmAnimationFile = "";
let lastVrmAnimationDuration = 0;
let lastVrmAnimationTime = 0;
let playbackLast = null;
let playbackNextAt = 0;
let vrmaRequestToken = 0;
const vrmaCache = new Map();
let modelHeight = 1.6;
let targetY = 0.9;
let distance = 3.0;
let baseYaw = 0;

// Orbit state
let yaw = 0;
let pitch = 0.06;
let zoomFactor = 1;
let baseDistance = 3.0;
let panX = 0;
let panY = 0;
let dragging = false;
let panning = false;
let lightDragging = false;
let panMode = false;
let lastLightSendAt = 0;
let lastX = 0;
let lastY = 0;

function normalizeDefaultViewSettings(value) {
  if (!value || typeof value !== "object") return null;
  const yaw = Number(value.yaw ?? 0);
  const pitch = Number(value.pitch ?? 0.02);
  const zoom = Number(value.zoom ?? 0.42);
  const panX = Number(value.pan_x ?? value.panX ?? 0);
  const panY = Number(value.pan_y ?? value.panY ?? 0);
  if (![yaw, pitch, zoom, panX, panY].every(Number.isFinite)) return null;
  return {
    yaw: Math.atan2(Math.sin(yaw), Math.cos(yaw)),
    pitch: Math.max(-1.45, Math.min(1.45, pitch)),
    zoom: Math.max(0.18, Math.min(8, zoom)),
    panX: Math.max(-3, Math.min(3, panX)),
    panY: Math.max(-3, Math.min(3, panY)),
  };
}

let defaultViewSettings = null;

// Camera limits. The pitch range reaches almost straight down and almost
// straight up so the avatar can be inspected from the top of the head to the
// soles of the feet.
const PITCH_MIN = -1.45;
const PITCH_MAX = 1.45;
const ZOOM_MIN = 0.18;
const ZOOM_MAX = 8;

// Model-driven camera moves are eased tweens. They stack with the user's
// orbit controls but a manual drag/wheel cancels the current tween.
let cameraTween = null;

function cancelCameraMotion() {
  cameraTween = null;
}

const VIEW_KEY = "rosark-avatar-view";
try {
  const saved = JSON.parse(localStorage.getItem(VIEW_KEY) || "null");
  if (saved) {
    if (Number.isFinite(saved.yaw)) yaw = saved.yaw;
    if (Number.isFinite(saved.pitch)) pitch = saved.pitch;
    if (Number.isFinite(saved.zoomFactor)) zoomFactor = saved.zoomFactor;
    if (Number.isFinite(saved.panX)) panX = saved.panX;
    if (Number.isFinite(saved.panY)) panY = saved.panY;
  }
} catch {
  /* storage unavailable */
}

function saveView() {
  try {
    localStorage.setItem(
      VIEW_KEY,
      JSON.stringify({ yaw, pitch, zoomFactor, panX, panY })
    );
  } catch {
    /* storage unavailable */
  }
}

// Idle / blink state
let blinkStart = null;
let nextBlink = 2.5 + Math.random() * 3.0;
let lookX = 0;
let lookY = 0;

const boneBase = new Map();
const bonePositionBase = new Map();
const clock = new THREE.Clock();

let rendererResizeTimer = null;

function resizeRenderer() {
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  // Resizing clears the WebGL buffer; never let the idle throttle delay the
  // first redraw of the new size.
  lastRenderTime = 0;
  nextActiveRenderAt = 0;
}

// Reallocating the WebGL drawing buffer on every window-resize event during a
// live corner drag can exhaust GPU memory and stall the display driver. The
// canvas is CSS-sized to the viewport, so it stretches for the few ms of the
// drag; only rebuild the buffer once the size has settled.
function scheduleRendererResize(delay = 160) {
  if (rendererResizeTimer) clearTimeout(rendererResizeTimer);
  rendererResizeTimer = setTimeout(() => {
    rendererResizeTimer = null;
    resizeRenderer();
  }, delay);
}

function frameModel() {
  const box = new THREE.Box3().setFromObject(modelRoot);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  modelHeight = Math.max(0.2, size.y);
  targetY = center.y;
  const fov = THREE.MathUtils.degToRad(camera.fov);
  baseDistance = (modelHeight / (2 * Math.tan(fov / 2))) * 1.16 + size.z * 0.25;
  distance = baseDistance * zoomFactor;
  ground.position.y = box.min.y - 0.005;
}

function clampPan() {
  const limit = Math.max(0.5, modelHeight * 1.2);
  panX = Math.max(-limit, Math.min(limit, panX));
  panY = Math.max(-limit, Math.min(limit, panY));
}

function updateCamera() {
  clampPan();
  const cosPitch = Math.cos(pitch);
  const lookY = targetY + panY;
  camera.position.set(
    panX + Math.sin(yaw) * distance * cosPitch,
    lookY + Math.sin(pitch) * distance,
    Math.cos(yaw) * distance * cosPitch
  );
  camera.lookAt(panX, lookY, 0);
}

// Model-driven aim presets. The model can frame the face or any other part of
// the body; the pan target is derived from the live VRM bone positions so it
// keeps working with avatars of different proportions.
const AIM_TARGETS = {
  "head-chest": { bones: ["head", "chest", "upperChest"], zoom: 0.36, lift: 0.06 },
  face: { bones: ["head"], zoom: 0.42, lift: 0.06 },
  head: { bones: ["head"], zoom: 0.42, lift: 0.06 },
  eyes: { bones: ["head"], zoom: 0.34, lift: 0.09 },
  chest: { bones: ["chest", "upperChest"], zoom: 0.58, lift: 0.0 },
  shoulders: { bones: ["chest", "upperChest"], zoom: 0.6, lift: 0.03 },
  body: { bones: [], zoom: 1.05, lift: 0.0 },
  torso: { bones: ["spine", "chest"], zoom: 0.66, lift: 0.0 },
  hips: { bones: ["hips"], zoom: 0.7, lift: 0.0 },
  waist: { bones: ["hips", "spine"], zoom: 0.68, lift: 0.0 },
  feet: { bones: ["leftFoot", "rightFoot"], zoom: 0.86, lift: 0.0 },
  foot: { bones: ["leftFoot", "rightFoot"], zoom: 0.8, lift: 0.0 },
  legs: { bones: ["leftUpperLeg", "rightUpperLeg"], zoom: 0.8, lift: 0.0 },
  hands: { bones: ["leftHand", "rightHand"], zoom: 0.5, lift: 0.0 },
  "left-hand": { bones: ["leftHand"], zoom: 0.46, lift: 0.0 },
  "right-hand": { bones: ["rightHand"], zoom: 0.46, lift: 0.0 },
};

function aimTargetFor(name) {
  const spec = AIM_TARGETS[String(name || "").toLowerCase().trim()];
  if (!spec || !vrm || !vrm.humanoid) return null;
  const points = [];
  for (const boneName of spec.bones) {
    const node = vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!node) continue;
    const point = new THREE.Vector3();
    node.getWorldPosition(point);
    points.push(point);
  }
  if (!points.length) {
    return { panX: 0, panY: 0, zoomFactor: spec.zoom };
  }
  const average = points
    .reduce((acc, point) => acc.add(point), new THREE.Vector3())
    .multiplyScalar(1 / points.length);
  return {
    panX: average.x,
    panY: average.y - targetY + spec.lift * modelHeight,
    zoomFactor: spec.zoom,
  };
}

function defaultCameraTarget() {
  const aim = aimTargetFor("head-chest");
  if (defaultViewSettings) {
    return {
      yaw: defaultViewSettings.yaw,
      pitch: Math.max(PITCH_MIN, Math.min(PITCH_MAX, defaultViewSettings.pitch)),
      zoomFactor: Math.max(
        ZOOM_MIN,
        Math.min(ZOOM_MAX, defaultViewSettings.zoom)
      ),
      panX: defaultViewSettings.panX * Math.max(0.2, modelHeight),
      panY: defaultViewSettings.panY * Math.max(0.2, modelHeight),
    };
  }
  return {
    yaw: 0,
    pitch: 0.02,
    zoomFactor: aim?.zoomFactor ?? AIM_TARGETS["head-chest"].zoom,
    panX: aim?.panX ?? 0,
    panY: aim?.panY ?? 0,
  };
}

function startCameraMove(name) {
  const move = String(name || "");
  const aimName = move.startsWith("aim ")
    ? move.slice(4).trim()
    : AIM_TARGETS[move]
      ? move
      : "";
  let target = null;
  let duration = 1200;
  if (aimName) {
    const aim = aimTargetFor(aimName);
    if (!aim) return;
    target = aim;
    duration = 1250;
  } else if (move === "reset") {
    target = defaultCameraTarget();
    duration = 1300;
  } else if (move === "close-up") {
    target = { pitch: 0.02, zoomFactor: 0.55, panX: 0, panY: 0.08 };
    duration = 1200;
  } else if (move === "full-body") {
    target = { pitch: 0.06, zoomFactor: 1.15, panX: 0, panY: 0 };
    duration = 1400;
  } else if (move === "push-in" || move === "zoom-in") {
    target = { pitch: 0.03, zoomFactor: zoomFactor * 0.72 };
    duration = 1100;
  } else if (move === "pull-back" || move === "zoom-out") {
    target = { pitch: 0.06, zoomFactor: zoomFactor * 1.25 };
    duration = 1200;
  } else if (move === "orbit-left") {
    target = { yaw: yaw + 0.85 };
    duration = 1700;
  } else if (move === "orbit-right") {
    target = { yaw: yaw - 0.85 };
    duration = 1700;
  } else if (move === "orbit-up") {
    target = { pitch: pitch - 0.45 };
    duration = 1400;
  } else if (move === "orbit-down") {
    target = { pitch: pitch + 0.45 };
    duration = 1400;
  } else if (move === "look-up" || move === "raise") {
    target = { pitch: pitch - 0.35 };
    duration = 1200;
  } else if (move === "look-down" || move === "lower") {
    target = { pitch: pitch + 0.35 };
    duration = 1200;
  } else if (move === "pan-left") {
    target = { panX: panX - Math.max(0.08, modelHeight * 0.16) };
    duration = 1100;
  } else if (move === "pan-right") {
    target = { panX: panX + Math.max(0.08, modelHeight * 0.16) };
    duration = 1100;
  } else if (move === "pan-up") {
    target = { panY: panY + Math.max(0.08, modelHeight * 0.16) };
    duration = 1100;
  } else if (move === "pan-down") {
    target = { panY: panY - Math.max(0.08, modelHeight * 0.16) };
    duration = 1100;
  } else if (move === "profile") {
    target = { yaw: yaw + 1.15, zoomFactor: zoomFactor * 0.9 };
    duration = 1600;
  }
  if (!target) return;
  const to = {
    yaw: Number.isFinite(target.yaw) ? target.yaw : yaw,
    pitch: Number.isFinite(target.pitch) ? target.pitch : pitch,
    zoomFactor: Number.isFinite(target.zoomFactor) ? target.zoomFactor : zoomFactor,
    panX: Number.isFinite(target.panX) ? target.panX : panX,
    panY: Number.isFinite(target.panY) ? target.panY : panY,
  };
  to.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, to.pitch));
  to.zoomFactor = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, to.zoomFactor));
  const limit = Math.max(0.5, modelHeight * 1.2);
  to.panX = Math.max(-limit, Math.min(limit, to.panX));
  to.panY = Math.max(-limit, Math.min(limit, to.panY));
  cameraTween = {
    start: performance.now(),
    duration,
    from: { yaw, pitch, zoomFactor, panX, panY },
    to,
  };
}

function updateCameraMotion(now) {
  const tween = cameraTween;
  if (!tween) return;
  const progress = Math.min(
    1,
    Math.max(0, (now - tween.start) / tween.duration)
  );
  const eased = progress * progress * (3 - 2 * progress);
  const mix = (from, to) => from + (to - from) * eased;
  yaw = mix(tween.from.yaw, tween.to.yaw);
  pitch = mix(tween.from.pitch, tween.to.pitch);
  zoomFactor = mix(tween.from.zoomFactor, tween.to.zoomFactor);
  panX = mix(tween.from.panX, tween.to.panX);
  panY = mix(tween.from.panY, tween.to.panY);
  distance = baseDistance * zoomFactor;
  if (progress >= 1) {
    cameraTween = null;
    saveView();
  }
}

function rememberBones() {
  if (!vrm || !vrm.humanoid) return;
  for (const name of MOTION_BONES) {
    const node = vrm.humanoid.getNormalizedBoneNode(name);
    if (node) {
      boneBase.set(name, {
        x: node.rotation.x,
        y: node.rotation.y,
        z: node.rotation.z,
      });
      bonePositionBase.set(name, {
        x: node.position.x,
        y: node.position.y,
        z: node.position.z,
      });
    }
  }

  // VRM files load in a T-pose. Relax the arms so the avatar looks natural.
  const leftArm = vrm.humanoid.getNormalizedBoneNode("leftUpperArm");
  const rightArm = vrm.humanoid.getNormalizedBoneNode("rightUpperArm");
  // Relaxed idle pose: upper arms rotated down and slightly out.
  const armZ = 1.12;
  const armY = -1.2;
  if (leftArm && boneBase.has("leftUpperArm")) {
    const b = boneBase.get("leftUpperArm");
    leftArm.rotation.set(b.x, b.y + armY, b.z + armZ);
  }
  if (rightArm && boneBase.has("rightUpperArm")) {
    const b = boneBase.get("rightUpperArm");
    rightArm.rotation.set(b.x, b.y - armY, b.z - armZ);
  }
  const leftForearm = vrm.humanoid.getNormalizedBoneNode("leftLowerArm");
  const rightForearm = vrm.humanoid.getNormalizedBoneNode("rightLowerArm");
  if (leftForearm && boneBase.has("leftLowerArm")) {
    leftForearm.rotation.y = boneBase.get("leftLowerArm").y - 0.16;
  }
  if (rightForearm && boneBase.has("rightLowerArm")) {
    rightForearm.rotation.y = boneBase.get("rightLowerArm").y + 0.16;
  }
}

const MOTION_BONES = [
  "hips",
  "spine",
  "chest",
  "upperChest",
  "neck",
  "head",
  "leftShoulder",
  "rightShoulder",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
  "leftHand",
  "rightHand",
  "leftUpperLeg",
  "rightUpperLeg",
  "leftLowerLeg",
  "rightLowerLeg",
  "leftFoot",
  "rightFoot",
  "leftToes",
  "rightToes",
];
// Fingers use the VRM 1.0 normalized names. They are added separately so a
// model without mapped finger bones is simply skipped instead of throwing.
const FINGER_BONES = [];
for (const side of ["left", "right"]) {
  FINGER_BONES.push(`${side}ThumbMetacarpal`, `${side}ThumbProximal`, `${side}ThumbDistal`);
  for (const digit of ["Index", "Middle", "Ring", "Little"]) {
    FINGER_BONES.push(
      `${side}${digit}Proximal`,
      `${side}${digit}Intermediate`,
      `${side}${digit}Distal`
    );
  }
}
for (const name of FINGER_BONES) MOTION_BONES.push(name);

// The relaxed standing pose derived from the T-pose base rotations.
function relaxedBase(name) {
  const base = boneBase.get(name);
  if (!base) return null;
  if (name === "leftUpperArm") return { x: base.x, y: base.y - 1.2, z: base.z + 1.12 };
  if (name === "rightUpperArm") return { x: base.x, y: base.y + 1.2, z: base.z - 1.12 };
  if (name === "leftLowerArm") return { x: base.x, y: base.y - 0.16, z: base.z };
  if (name === "rightLowerArm") return { x: base.x, y: base.y + 0.16, z: base.z };
  // A relaxed hand keeps the fingers softly curled instead of splayed. The
  // curl grows toward the fingertips so the pose still reads as natural on
  // rigs that map finger bones with a different bend axis.
  if (name.includes("Thumb")) {
    return { x: base.x + 0.10, y: base.y, z: base.z };
  }
  if (name.includes("Proximal")) return { x: base.x + 0.16, y: base.y, z: base.z };
  if (name.includes("Intermediate")) return { x: base.x + 0.24, y: base.y, z: base.z };
  if (name.includes("Distal")) return { x: base.x + 0.20, y: base.y, z: base.z };
  return { x: base.x, y: base.y, z: base.z };
}

let resetBlend = null;

function captureBonePose() {
  const rotations = {};
  const positions = {};
  if (!vrm?.humanoid) return { rotations, positions };
  for (const name of MOTION_BONES) {
    const node = vrm.humanoid.getNormalizedBoneNode(name);
    if (!node) continue;
    rotations[name] = {
      x: node.rotation.x,
      y: node.rotation.y,
      z: node.rotation.z,
    };
    positions[name] = {
      x: node.position.x,
      y: node.position.y,
      z: node.position.z,
    };
  }
  return { rotations, positions };
}

function resetMsForSpec(spec, fallback = 600) {
  const value = Number(spec?.resetMs ?? spec?.reset_ms);
  return Number.isFinite(value)
    ? Math.max(0, Math.min(5000, value))
    : fallback;
}

function beginPoseReset(durationMs, captured = null) {
  const duration = Math.max(1, Math.min(5000, Number(durationMs) || 0));
  resetBlend = {
    start: performance.now(),
    duration,
    pose: captured || captureBonePose(),
  };
}

const MOOD_EXPRESSIONS = ["happy", "sad", "angry", "surprised", "relaxed"];
const MOOD_EXPRESSION_WEIGHTS = {
  happy: { happy: 0.85, relaxed: 0.14 },
  sad: { sad: 0.82 },
  angry: { angry: 0.86 },
  surprised: { surprised: 0.88 },
  relaxed: { relaxed: 0.72 },
  neutral: {},
};
const moodValues = Object.fromEntries(MOOD_EXPRESSIONS.map((name) => [name, 0]));
let mood = "neutral";
let moodUntil = 0;
let blinkLeftOverride = 0;
let blinkRightOverride = 0;
let eyeYaw = 0;
let eyePitch = 0;
const eyeDirective = { yaw: 0, pitch: 0, until: 0 };
let pendingResponseMood = "";
const activeClips = [];
// The Movement library can nominate one entry as the default idle. When that
// is set, the animation loops while the avatar is otherwise idle. When it is
// unset the avatar simply holds its relaxed pose, with no idle animation.
let defaultIdleName = "";
let defaultIdleAction = null;
let defaultIdleLoading = false;
let defaultIdleFailedName = "";
let defaultIdleLoadToken = 0;

const MOOD_PATTERNS = [
  [/\b(happy|joy|joyful|cheerful|smile|smiles|smiling|grin|grins|grinning|delighted|excited|playful|giggle|giggles|giggling|laugh|laughs|laughing|chuckle|chuckles)\b/i, "happy"],
  [/\b(sad|downcast|upset|gloomy|tearful|cry|cries|crying|heartbroken|melancholy|frown|frowns|frowning)\b/i, "sad"],
  [/\b(angry|mad|annoyed|furious|irritated|scowl|scowls|glare|glares|pout|pouts|pouting)\b/i, "angry"],
  [/\b(surprised|shocked|amazed|astonished|startled|gasp|gasps|gasping)\b/i, "surprised"],
  [/\b(relaxed|calm|content|peaceful|sleepy|tired|dreamy|serene)\b/i, "relaxed"],
  [/\b(blush|blushes|blushing|shy|flirty|affectionate|embarrassed|loving|sheepish)\b/i, "happy"],
  [/\b(nervous|anxious|worried|uneasy|nervously)\b/i, "sad"],
];

function applyMood(name, durationMs = 14000) {
  const key = String(name || "").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(MOOD_EXPRESSION_WEIGHTS, key)) return;
  mood = key;
  moodUntil =
    key === "neutral" ? 0 : performance.now() + Math.max(0, Number(durationMs) || 0);
}

function detectMoodFromText(text) {
  const value = String(text || "");
  if (!value) return "";
  let best = "";
  let bestScore = 0;
  for (const [pattern, name] of MOOD_PATTERNS) {
    let flags = pattern.flags || "";
    if (!flags.includes("g")) flags += "g";
    let count = 0;
    try {
      const matches = value.match(new RegExp(pattern.source, flags));
      count = matches ? matches.length : 0;
    } catch {
      count = pattern.test(value) ? 1 : 0;
    }
    if (count > bestScore) {
      bestScore = count;
      best = name;
    }
  }
  return best;
}

function applyFaceDirective(segment) {
  const value = String(segment || "").toLowerCase();
  if (!value.trim()) return false;
  const words = value.split(/[^a-z]+/).filter(Boolean);
  let recognized = false;
  let explicitMood = "";
  for (const word of words) {
    if (["neutral", "none", "clear", "reset", "default", "normal"].includes(word)) {
      explicitMood = "neutral";
      recognized = true;
    } else if (["happy", "smile", "smiling", "grin", "joy", "joyful", "cheerful"].includes(word)) {
      explicitMood = "happy";
      recognized = true;
    } else if (["sad", "frown", "cry", "tearful", "sorrow", "gloomy"].includes(word)) {
      explicitMood = "sad";
      recognized = true;
    } else if (["angry", "mad", "annoyed", "furious", "glare", "scowl"].includes(word)) {
      explicitMood = "angry";
      recognized = true;
    } else if (["surprised", "surprise", "shocked", "amazed", "gasp"].includes(word)) {
      explicitMood = "surprised";
      recognized = true;
    } else if (["relaxed", "calm", "peaceful", "serene", "content"].includes(word)) {
      explicitMood = "relaxed";
      recognized = true;
    } else if (["blush", "blushing", "shy", "embarrassed", "flustered", "flirty"].includes(word)) {
      if (!explicitMood || explicitMood === "neutral") explicitMood = "happy";
      recognized = true;
    } else if (["wide", "widen"].includes(word)) {
      if (!explicitMood) explicitMood = "surprised";
      recognized = true;
    } else if (word === "wink") {
      recognized = true;
    } else if (word === "blink") {
      blinkStart = clock.elapsedTime;
      recognized = true;
    }
  }
  if (words.includes("wink")) {
    if (words.includes("left")) blinkLeftOverride = 1;
    else blinkRightOverride = 1;
    if (!explicitMood) explicitMood = "happy";
  }
  if (explicitMood) {
    applyMood(explicitMood, explicitMood === "neutral" ? 0 : 12000);
    if (explicitMood === "neutral") {
      blinkLeftOverride = 0;
      blinkRightOverride = 0;
      eyeDirective.yaw = 0;
      eyeDirective.pitch = 0;
      eyeDirective.until = 0;
    }
  }
  return recognized;
}

function applyEyesDirective(segment) {
  const value = String(segment || "").toLowerCase();
  if (!value.trim()) return;
  if (/(?:center|centre|forward|straight|neutral|front|me|viewer|camera)/.test(value)) {
    eyeDirective.yaw = 0;
    eyeDirective.pitch = 0;
    eyeDirective.until = performance.now() + 9000;
    return;
  }
  let yaw = 0;
  let pitch = 0;
  if (/\bleft\b/.test(value)) yaw -= 26;
  if (/\bright\b/.test(value)) yaw += 26;
  if (/\b(?:up|above|upward|sky)\b/.test(value)) pitch -= 20;
  if (/\b(?:down|below|downward|floor)\b/.test(value)) pitch += 18;
  if (/(?:roll|circle)/.test(value)) {
    yaw = 18;
    pitch = -8;
  } else if (/(?:avert|away|aside)/.test(value)) {
    yaw = yaw || -22;
    pitch = pitch || 6;
  }
  if (!yaw && !pitch) {
    if (/(?:reset|clear)/.test(value)) {
      eyeDirective.yaw = 0;
      eyeDirective.pitch = 0;
      eyeDirective.until = performance.now() + 9000;
    }
    return;
  }
  eyeDirective.yaw = Math.max(-32, Math.min(32, yaw));
  eyeDirective.pitch = Math.max(-24, Math.min(24, pitch));
  eyeDirective.until = performance.now() + 9000;
}

function applyPendingResponseMood() {
  if (!pendingResponseMood) return;
  const next = pendingResponseMood;
  pendingResponseMood = "";
  applyMood(next, 18000);
}

function updateEyeMovement(dt, t, now, activeMood) {
  if (!vrm?.lookAt) return;
  vrm.lookAt.autoUpdate = false;
  let yaw = lookX * 18 + Math.sin(t * 0.55) * 3.0 + Math.sin(t * 1.7) * 1.0;
  let pitch = lookY * 12 + Math.sin(t * 0.47) * 1.6;
  if (activeMood === "happy") {
    yaw += Math.sin(t * 0.9) * 2.0;
    pitch -= 1.5;
  } else if (activeMood === "sad") {
    yaw *= 0.65;
    yaw += Math.sin(t * 0.3) * 1.2;
    pitch += 8.5;
  } else if (activeMood === "angry") {
    yaw *= 1.08;
    pitch -= 0.5;
  } else if (activeMood === "surprised") {
    yaw += Math.sin(t * 1.4) * 2.2;
    pitch -= 5.0;
  } else if (activeMood === "relaxed") {
    yaw += Math.sin(t * 0.35) * 2.5;
    pitch += 1.2;
  }
  if (now < eyeDirective.until) {
    yaw = eyeDirective.yaw;
    pitch = eyeDirective.pitch;
  }
  yaw = Math.max(-32, Math.min(32, yaw));
  pitch = Math.max(-24, Math.min(24, pitch));
  const rate = Math.min(
    1,
    dt * (now < eyeDirective.until || activeMood === "surprised" ? 14 : 8)
  );
  eyeYaw += (yaw - eyeYaw) * rate;
  eyePitch += (pitch - eyePitch) * rate;
  vrm.lookAt.yaw = eyeYaw;
  vrm.lookAt.pitch = eyePitch;
}

// Each gesture writes small additive rotations (radians) into ``o`` keyed by
// normalized humanoid bone. The renderer adds these on top of the relaxed
// pose, then lerps toward the result, so poses ease in and out instead of
// snapping. ``p`` is 0..1 through the clip, ``t`` is wall time, ``env`` is the
// attack/release envelope, and ``lt`` is local time in seconds.
// Built-in procedural gestures (played only when a reply asks for them by
// name; nothing plays on its own between replies).
const IDLE_ACTIONS = {
  stretch: {
    duration: 2400,
    mood: "relaxed",
    apply(o, p, t, env) {
      o.spine.x -= 0.12 * env;
      o.chest.x -= 0.06 * env;
      o.head.x -= 0.08 * env;
      o.leftUpperArm.z -= 1.45 * env;
      o.rightUpperArm.z += 1.45 * env;
      o.leftUpperArm.y += 0.2 * env;
      o.rightUpperArm.y -= 0.2 * env;
      o.leftLowerArm.y -= 0.2 * env;
      o.rightLowerArm.y += 0.2 * env;
      o.leftHand.z += 0.3 * env;
      o.rightHand.z -= 0.3 * env;
    },
  },
  sigh: {
    duration: 1800,
    mood: "sad",
    apply(o, p, t, env, lt) {
      const breathe = Math.sin(lt * Math.PI * 1.4);
      o.spine.x += 0.12 * env + breathe * 0.03 * env;
      o.chest.x -= 0.08 * env - breathe * 0.02 * env;
      o.head.x += 0.08 * env;
      o.leftShoulder.z += 0.12 * env;
      o.rightShoulder.z -= 0.12 * env;
      o.leftUpperArm.z += 0.1 * env;
      o.rightUpperArm.z -= 0.1 * env;
    },
  },
  tilt: {
    duration: 1900,
    mood: "relaxed",
    apply(o, p, t, env) {
      o.head.z += 0.24 * env;
      o.neck.z += 0.08 * env;
    },
  },
  fidget: {
    duration: 2600,
    mood: "sad",
    apply(o, p, t, env, lt) {
      const f = Math.sin(lt * Math.PI * 7);
      o.leftHand.z += f * 0.22 * env;
      o.rightHand.z -= f * 0.22 * env;
      o.leftLowerArm.y -= 0.12 * env;
      o.rightLowerArm.y += 0.12 * env;
      o.spine.z += Math.sin(lt * 3.1) * 0.02 * env;
      o.head.y += f * 0.03 * env;
    },
  },
  sway: {
    duration: 3000,
    mood: "relaxed",
    apply(o, p, t, env, lt) {
      const s = Math.sin(lt * Math.PI * 1.3);
      o.hips.z += s * 0.08 * env;
      o.spine.z -= s * 0.05 * env;
      o.chest.z -= s * 0.02 * env;
      o.head.z += s * 0.03 * env;
      o.leftUpperLeg.z += s * 0.03 * env;
      o.rightUpperLeg.z += s * 0.03 * env;
    },
  },
  twiddle: {
    duration: 2600,
    mood: "relaxed",
    apply(o, p, t, env, lt) {
      const n = Math.sin(lt * Math.PI * 4);
      o.rightLowerArm.y += 0.5 * env;
      o.rightUpperArm.z += 0.35 * env;
      o.rightHand.x += n * 0.12 * env;
      o.rightIndexProximal.x += (0.35 + n * 0.3) * env;
      o.rightIndexIntermediate.x += (0.4 + n * 0.3) * env;
      o.rightIndexDistal.x += (0.3 + n * 0.25) * env;
      o.rightMiddleProximal.x += (0.3 - n * 0.2) * env;
      o.head.z += Math.sin(lt * 1.7) * 0.05 * env;
    },
  },
  "tap-fingers": {
    duration: 2200,
    mood: "relaxed",
    apply(o, p, t, env, lt) {
      const n = Math.max(0, Math.sin(lt * Math.PI * 8));
      o.rightLowerArm.y += 0.45 * env;
      o.rightHand.x += 0.12 * env;
      o.rightIndexProximal.x += n * 0.4 * env;
      o.rightIndexIntermediate.x += n * 0.35 * env;
      o.rightIndexDistal.x += n * 0.3 * env;
      o.rightMiddleProximal.x += n * 0.22 * env;
      o.rightMiddleIntermediate.x += n * 0.2 * env;
      o.rightMiddleDistal.x += n * 0.18 * env;
    },
  },
  "shift-weight": {
    duration: 3000,
    mood: "relaxed",
    apply(o, p, t, env, lt) {
      const s = Math.sin(lt * Math.PI * 1.1);
      o.hips.z += s * 0.1 * env;
      o.hips.x += s * 0.02 * env;
      o.spine.z -= s * 0.06 * env;
      o.leftUpperLeg.z += s * 0.05 * env;
      o.rightUpperLeg.z += s * 0.05 * env;
      o.leftFoot.z -= s * 0.03 * env;
      o.rightFoot.z -= s * 0.03 * env;
      o.leftToes.x += Math.max(0, s) * 0.05 * env;
      o.rightToes.x += Math.max(0, -s) * 0.05 * env;
      o.head.z += s * 0.04 * env;
    },
  },
};

// Filled by registerCustomActions() from the Movement library.
const ACTION_LIBRARY = {};

const CUSTOM_ACTION_NAMES = new Set();
const CUSTOM_ACTION_PATTERNS = [];

// Camera and lighting are directed by the model in the same way as body
// language. Explicit [[camera:...]] / [[light:...]] directives are preferred,
// but natural action phrases such as **leans closer to the camera** work too.
const CAMERA_PATTERNS = [
  [/\b(?:aim|frame|focus|target|centre|center)\b[^.!?]*\b(?:face|head|eyes)\b/i, "aim face"],
  [/\b(?:aim|frame|focus|target|centre|center)\b[^.!?]*\b(?:chest|shoulders|torso)\b/i, "aim chest"],
  [/\b(?:aim|frame|focus|target|centre|center)\b[^.!?]*\b(?:hips|waist)\b/i, "aim hips"],
  [/\b(?:aim|frame|focus|target|centre|center)\b[^.!?]*\b(?:feet|foot|legs)\b/i, "aim feet"],
  [/\b(?:aim|frame|focus|target|centre|center)\b[^.!?]*\b(?:hands?|fingers?)\b/i, "aim hands"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:pan|shift|move)\b[^.!?]*\bleft\b/i, "pan-left"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:pan|shift|move)\b[^.!?]*\bright\b/i, "pan-right"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:pan|shift|move)\b[^.!?]*\bup\b/i, "pan-up"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:pan|shift|move)\b[^.!?]*\bdown\b/i, "pan-down"],
  [/\b(?:camera|view|shot|frame)\b[^.!?]*\b(?:reset|default|wide|full body|head to toe)\b/i, "full-body"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:close[- ]?up|portrait|headshot|face)\b/i, "close-up"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:orbit|circle)\b[^.!?]*\bup\b/i, "orbit-up"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:orbit|circle)\b[^.!?]*\bdown\b/i, "orbit-down"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:orbit|circle|pan)\b[^.!?]*\bleft\b/i, "orbit-left"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:orbit|circle|pan)\b[^.!?]*\bright\b/i, "orbit-right"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:orbit|circle)\b/i, "orbit-left"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:tilt|look)\b[^.!?]*\bup\b/i, "look-up"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:tilt|look)\b[^.!?]*\bdown\b/i, "look-down"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:push|zoom)\b[^.!?]*\bin\b/i, "push-in"],
  [/\b(?:camera|view|shot)\b[^.!?]*\b(?:pull|zoom)\b[^.!?]*\bout\b/i, "pull-back"],
  [/\b(?:leans?|steps?|comes?|moves?)\s+(?:in|closer|forward|near)\b/i, "push-in"],
  [/\b(?:leans?|steps?|moves?)\s+(?:back|away)\b/i, "pull-back"],
  [/\b(?:pans?|turns?)\s+(?:to\s+)?(?:the\s+)?left\b/i, "orbit-left"],
  [/\b(?:pans?|turns?)\s+(?:to\s+)?(?:the\s+)?right\b/i, "orbit-right"],
  [/\b(?:profile|side view|over[- ]?the[- ]?shoulder)\b/i, "profile"],
];

const LIGHT_PATTERNS = [
  [/\b(?:warm|golden|amber|sunset|sunrise|sunlit)\b[^.!?]*\b(?:light|lighting|glow|ambience)\b|\b(?:light|lighting|glow)\b[^.!?]*\b(?:warm|golden|amber|sunset|sunrise)\b/i, "warm"],
  [/\b(?:cool|blue|icy|moonlit|moonlight)\b[^.!?]*\b(?:light|lighting|glow|ambience)\b|\b(?:light|lighting|glow)\b[^.!?]*\b(?:cool|blue|icy|moonlit|moonlight)\b/i, "cool"],
  [/\b(?:candle|candlelight|fireplace|firelight|flickering)\b/i, "candle"],
  [/\b(?:neon|club|cyberpunk|synthwave)\b/i, "neon"],
  [/\b(?:studio|bright|clean|daylight)\b[^.!?]*\b(?:light|lighting)\b|\b(?:light|lighting)\b[^.!?]*\b(?:studio|bright|clean|daylight)\b/i, "studio"],
  [/\b(?:dim|dark|shadowy|moody|low[- ]?light)\b[^.!?]*\b(?:light|lighting|room|scene)\b/i, "dim"],
];

const CUSTOM_ACTION_ALIASES = new Map();

function normalizedActionName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function tagPattern(tag) {
  const escaped = String(tag || "")
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .split(/\s+/)
    .join("\\s+");
  if (!escaped) return null;
  try {
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, "i");
  } catch {
    return null;
  }
}

// Movements come from Rosark's Movement library. Each entry exposes the
// exact name and its tags as trigger aliases, both for **action** spans and
// for explicit [[movement:NAME]] directives.
function registerCustomActions(list) {
  for (const name of Array.from(CUSTOM_ACTION_NAMES)) {
    delete ACTION_LIBRARY[name];
  }
  CUSTOM_ACTION_NAMES.clear();
  CUSTOM_ACTION_PATTERNS.length = 0;
  CUSTOM_ACTION_ALIASES.clear();
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== "object") continue;
    const name = normalizedActionName(item.name);
    if (!name) continue;
    const bones = item.bones && typeof item.bones === "object" ? item.bones : {};
    const action = {
      duration: Math.max(400, Math.min(30000, Number(item.duration) || 1800)),
      mood: item.mood || null,
      name,
      resetMs: resetMsForSpec(item, 600),
    };
    const animation = String(item.animation || item.vrma || "").trim();
    if (animation) {
      action.animation = animation;
      action.loop = Boolean(item.loop);
      action.hold = Boolean(item.hold);
      const speed = Number(item.speed);
      action.speed = Number.isFinite(speed)
        ? Math.max(0.1, Math.min(4, speed))
        : 1;
      action.reverse = Boolean(item.reverse);
    } else if (item.reset) {
      action.reset = true;
    } else {
      action.apply = (offsets, _p, _t, env) => {
        for (const [bone, axis] of Object.entries(bones)) {
          if (!offsets[bone] || !axis || typeof axis !== "object") continue;
          for (const key of ["x", "y", "z"]) {
            const value = Number(axis[key]);
            if (Number.isFinite(value)) offsets[bone][key] += value * env;
          }
        }
      };
    }
    ACTION_LIBRARY[name] = action;
    CUSTOM_ACTION_ALIASES.set(name, name);
    const patterns =
      Array.isArray(item.patterns) && item.patterns.length ? item.patterns : [];
    for (const pattern of patterns) {
      try {
        CUSTOM_ACTION_PATTERNS.push([new RegExp(String(pattern), "i"), name]);
      } catch {
        /* ignore invalid custom regex */
      }
    }
    const tags = String(item.tags || "")
      .split(/[,;]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const tag of [name.replace(/-/g, " "), ...tags]) {
      const key = normalizedActionName(tag);
      if (key && !CUSTOM_ACTION_ALIASES.has(key)) {
        CUSTOM_ACTION_ALIASES.set(key, name);
      }
      const pattern = tagPattern(tag);
      if (pattern) CUSTOM_ACTION_PATTERNS.push([pattern, name]);
    }
    CUSTOM_ACTION_NAMES.add(name);
  }
  defaultIdleFailedName = "";
  defaultIdleLoadToken += 1;
  defaultIdleLoading = false;
}

const DIRECTION_SPAN_RE =
  /\*\*([^*\n]{1,180})\*\*|\*([^*\n]{1,180})\*|\[\[([^\]\n]{1,200})\]\]|\[([^\]\n]{1,180})\]/g;

function directionWordCount(text) {
  return cleanSpeech(text).split(/\s+/).filter(Boolean).length;
}

function planDirectionEvents(text) {
  const source = String(text || "");
  const events = [];
  let cursor = 0;
  let words = 0;
  for (const match of source.matchAll(DIRECTION_SPAN_RE)) {
    words += directionWordCount(source.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const explicit = (match[3] || "").trim();
    let segment = "";
    let directive = "";
    if (explicit) {
      // [[camera:push in]] and [[light:warm]] are app directives, not speech.
      const parts = explicit.match(/^([a-z]+)\s*:\s*(.+)$/i);
      if (!parts) continue;
      const kind = parts[1].toLowerCase();
      if (kind === "camera") directive = "camera";
      else if (kind === "light" || kind === "lighting") directive = "light";
      else if (kind === "movement" || kind === "action" || kind === "move")
        directive = "movement";
      else if (kind === "avatar") directive = "avatar";
      else if (kind === "face" || kind === "expression")
        directive = "expression";
      else if (kind === "eyes" || kind === "eye" || kind === "gaze")
        directive = "eyes";
      else continue;
      segment = parts[2].trim();
    } else {
      segment = (match[1] || match[2] || match[4] || "").trim();
      if (!segment) continue;
      // Skip markdown links and bare references; they are not roleplay actions.
      const tail = source.slice(cursor);
      if (match[4] && /^\s*\(/.test(tail)) continue;
      if (/^(?:https?:|www\.|#|\d+$)/i.test(segment)) continue;
    }
    if (segment) events.push({ wordIndex: words, segment, directive });
  }
  return {
    events,
    totalWords: words + directionWordCount(source.slice(cursor)),
  };
}

function stopVrmAnimation() {
  vrmaRequestToken += 1;
  if (vrmaMixer && activeVrmAnimationFinish) {
    vrmaMixer.removeEventListener("finished", activeVrmAnimationFinish);
  }
  activeVrmAnimationFinish = null;
  if (vrmaMixer) vrmaMixer.stopAllAction();
  const wasPlaying = Boolean(activeVrmAnimationAction);
  activeVrmAnimationAction = null;
  activeVrmAnimationSpec = null;
  activeVrmAnimationFile = "";
  defaultIdleAction = null;
  if (wasPlaying) playbackLast = null;
}

function movementData(buffer) {
  const head = new TextDecoder("ascii").decode(
    new Uint8Array(buffer, 0, Math.min(40, buffer.byteLength))
  );
  if (head.startsWith("Vocaloid Motion Data")) {
    const { glb, info } = convertVmdToVrma(buffer, { fps: 30 });
    console.info(
      `Converted MMD movement "${info.modelName || "vmd"}" ` +
        `(${info.duration.toFixed(1)}s, ${info.matched.length} bones)`
    );
    return { data: glb, kind: "VMD" };
  }
  if (isVpd(buffer)) {
    const { glb, info } = convertVmdToVrma(vpdToVmd(buffer), { fps: 30 });
    console.info(`Converted MMD pose "${info.modelName || "vpd"}"`);
    return { data: glb, kind: "VPD" };
  }
  return { data: buffer, kind: "VRMA" };
}

function loadVrmAnimation(url) {
  const value = String(url || "").trim();
  if (!value) return Promise.reject(new Error("No VRMA file specified"));
  const resolved = /^(?:file|https?):/i.test(value)
    ? value
    : new URL(value, document.baseURI).href;
  if (vrmaCache.has(resolved)) return vrmaCache.get(resolved);
  const promise = (async () => {
    const response = await fetch(resolved);
    if (!response.ok) {
      throw new Error(`Could not load movement (${response.status})`);
    }
    const buffer = await response.arrayBuffer();
    const { data } = movementData(buffer);
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
    const base = resolved.replace(/[^/]*$/, "");
    const gltf = await new Promise((resolve, reject) => {
      loader.parse(data, base, resolve, reject);
    });
    const animation = gltf.userData?.vrmAnimations?.[0];
    if (!animation) {
      throw new Error("File does not contain a VRM animation");
    }
    return animation;
  })();
  vrmaCache.set(resolved, promise);
  promise.catch(() => vrmaCache.delete(resolved));
  // Bound the cache so switching through many movements cannot retain every
  // parsed clip forever.
  while (vrmaCache.size > 32) {
    const oldest = vrmaCache.keys().next().value;
    if (oldest === resolved) break;
    vrmaCache.delete(oldest);
  }
  return promise;
}

function alignVrmAnimationClip(clip, name) {
  const hips = vrm?.humanoid?.getNormalizedBoneNode("hips");
  if (!hips) return;
  const tracks = clip.tracks.filter(
    (item) => item.name.endsWith(".position") && /hips/i.test(item.name)
  );
  if (!tracks.length) return;
  // The hips node lives in the same local space as the imported position
  // tracks, so its own position is the anchor for the first frame.
  const anchor = hips.position;
  if (!Number.isFinite(anchor.x)) return;
  const dance = /dance/i.test(name);
  // Imported clips often carry root travel (a walk or a lunge). Copying that
  // literally walks the avatar out of the camera frame, so keep the first
  // frame aligned and damp horizontal movement. Vertical motion is what
  // makes crouches and jumps read, so it stays intact.
  const sway = dance ? 0.45 : 0.15;
  const lift = dance ? 0.5 : 0.2;
  for (const track of tracks) {
    const values = track.values;
    if (values.length < 3) continue;
    const startX = values[0];
    const startY = values[1];
    const startZ = values[2];
    for (let i = 0; i + 2 < values.length; i += 3) {
      values[i] = anchor.x + (values[i] - startX) * sway;
      values[i + 1] = anchor.y + (values[i + 1] - startY) * lift;
      values[i + 2] = anchor.z + (values[i + 2] - startZ) * sway;
    }
  }
}

async function playVrmAnimation(file, spec = {}) {
  stopVrmAnimation();
  activeClips.length = 0;
  const token = vrmaRequestToken;
  const targetVrm = vrm;
  if (!targetVrm?.humanoid) return false;
  try {
    const animation = await loadVrmAnimation(file);
    if (token !== vrmaRequestToken || targetVrm !== vrm) return null;
    const clip = animation.createAnimationClip(targetVrm);
    alignVrmAnimationClip(clip, file);
    if (!vrmaMixer) vrmaMixer = new THREE.AnimationMixer(targetVrm.scene);
    const action = vrmaMixer.clipAction(clip);
    const loop = Boolean(spec.loop);
    // Reverse is negative playback rate: the mixer walks the clip backwards.
    const speed = Math.max(0.1, Math.min(4, Number(spec.speed) || 1));
    const reverse = Boolean(spec.reverse);
    action.reset();
    action.setEffectiveTimeScale(speed * (reverse ? -1 : 1));
    action.setEffectiveWeight(1);
    action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    action.clampWhenFinished = Boolean(spec.hold);
    if (reverse) {
      // A backwards clip starts at the end, because reset() parks it at 0.
      action.time = Math.max(0, clip.duration - 0.0001);
    }
    action.play();
    resetBlend = null;
    activeVrmAnimationAction = action;
    activeVrmAnimationSpec = { ...spec, loop, speed, reverse };
    activeVrmAnimationFile = String(spec.animation || file || "");
    lastVrmAnimationSpec = { ...activeVrmAnimationSpec };
    lastVrmAnimationFile = activeVrmAnimationFile;
    lastVrmAnimationDuration = Math.max(0, Number(clip.duration) || 0);
    lastVrmAnimationTime = reverse ? lastVrmAnimationDuration : 0;
    playbackLast = null;
    if (spec.mood) {
      mood = String(spec.mood);
      moodUntil = performance.now() + 14000;
    }
    if (!loop && !spec.hold) {
      const finished = (event) => {
        if (event.action !== action) return;
        vrmaMixer?.removeEventListener("finished", finished);
        const pose = captureBonePose();
        const clipDuration = Math.max(0, Number(action.getClip()?.duration) || 0);
        lastVrmAnimationDuration = clipDuration;
        lastVrmAnimationTime = reverse ? 0 : clipDuration;
        if (activeVrmAnimationAction === action) {
          action.stop();
          activeVrmAnimationAction = null;
        }
        activeVrmAnimationSpec = null;
        activeVrmAnimationFinish = null;
        beginPoseReset(resetMsForSpec(spec, 600), pose);
        reportPlayback(performance.now(), true);
      };
      activeVrmAnimationFinish = finished;
      vrmaMixer.addEventListener("finished", finished);
    }
    return action;
  } catch (error) {
    console.warn(`Could not play VRMA movement ${file}:`, error);
    return token === vrmaRequestToken ? false : null;
  }
}

// The Movement library preview shows a transport bar (play/pause, restart and
// a scrub slider). The GTK host draws it, so preview instances stream the clip
// clock over the frame socket and accept transport commands on the same socket.
// The chat stage sends the same status frames; its host ignores them.
function playbackState() {
  const action = activeVrmAnimationAction;
  const clip = action ? action.getClip() : null;
  const spec = activeVrmAnimationSpec || lastVrmAnimationSpec;
  if (action && clip) {
    return {
      type: "playback",
      playing: true,
      paused: Boolean(action.paused),
      name: String(spec?.name || ""),
      time: Math.max(0, Math.min(clip.duration, action.time)),
      duration: Math.max(0, Number(clip.duration) || 0),
      // timeScale keeps the configured rate while paused (the effective scale
      // drops to zero when paused), and is negative for reversed clips.
      speed: Math.abs(Number(action.timeScale) || 1),
      reverse: Boolean(spec?.reverse),
    };
  }
  return {
    type: "playback",
    playing: false,
    paused: false,
    name: String(spec?.name || ""),
    time: Math.max(0, Math.min(lastVrmAnimationDuration, lastVrmAnimationTime)),
    duration: Math.max(0, lastVrmAnimationDuration),
    speed: Number.isFinite(Number(spec?.speed))
      ? Math.max(0.1, Math.min(4, Number(spec.speed)))
      : 1,
    reverse: Boolean(spec?.reverse),
  };
}

function reportPlayback(now = performance.now(), force = false) {
  const state = playbackState();
  const signature = [
    state.playing,
    state.paused,
    state.name,
    state.duration,
    state.speed,
    state.reverse,
  ].join("|");
  const changed = !playbackLast || playbackLast !== signature;
  if (!force && !changed && (!state.playing || state.paused || now < playbackNextAt)) return;
  playbackNextAt = now + 100;
  if (changed) playbackLast = signature;
  window.avatarAPI?.sendPlayback?.(state);
}

function handlePlaybackCommand(message) {
  if (!message || typeof message !== "object") return;
  const command = String(message.command || "");
  const action = activeVrmAnimationAction;
  if (!action) {
    // A finished or reset clip can still be replayed or scrubbed using the
    // last complete spec (speed, reverse, loop, hold and reset timing).
    const file = lastVrmAnimationFile || activeVrmAnimationFile;
    if ((command === "restart" || command === "resume" || command === "seek") && file) {
      const spec = { ...(lastVrmAnimationSpec || activeVrmAnimationSpec || {}) };
      void playVrmAnimation(file, spec).then((played) => {
        if (!played) return;
        if (command === "seek") {
          const duration = played.getClip().duration;
          const time = Number(message.time);
          if (Number.isFinite(time)) {
            played.time = Math.max(0, Math.min(duration - 0.0001, time));
          }
        }
        reportPlayback(performance.now(), true);
      });
    }
    return;
  }
  const clip = action.getClip();
  const duration = Math.max(0, Number(clip.duration) || 0);
  if (command === "pause") {
    action.paused = true;
  } else if (command === "resume") {
    action.paused = false;
  } else if (command === "seek") {
    const time = Number(message.time);
    if (Number.isFinite(time)) {
      resetBlend = null;
      action.time = Math.max(0, Math.min(duration - 0.0001, time));
    }
  } else if (command === "restart") {
    resetBlend = null;
    action.reset();
    action.paused = false;
    action.enabled = true;
    action.setEffectiveWeight(1);
    action.time = activeVrmAnimationSpec?.reverse
      ? Math.max(0, duration - 0.0001)
      : 0;
    action.play();
  }
  reportPlayback(performance.now(), true);
}

// The Movement library may star one entry as the default idle. Loop it while
// the avatar stands idle; stop it when a movement or speech takes over, and
// pick it back up afterwards. With no starred entry the avatar stays still.
function maybePlayDefaultIdle() {
  // Library previews only play what the user asks for, so the transport bar
  // always tracks the selected movement instead of a background idle loop.
  if (PREVIEW) return;
  const spec = defaultIdleName ? ACTION_LIBRARY[defaultIdleName] : null;
  if (!spec || !spec.animation) return;
  const idlePlaying = Boolean(defaultIdleAction) && activeVrmAnimationAction === defaultIdleAction;
  if (idlePlaying) {
    if (speechIsActive()) {
      const pose = captureBonePose();
      stopVrmAnimation();
      beginPoseReset(resetMsForSpec(spec, 600), pose);
    }
    return;
  }
  if (defaultIdleLoading) return;
  // A failed idle clip should not be re-fetched every animation frame; wait
  // until the default idle setting changes or the library is re-registered.
  if (defaultIdleFailedName === defaultIdleName) return;
  if (activeVrmAnimationAction || activeClips.length) return;
  if (speechIsActive() || !vrm?.humanoid) return;
  defaultIdleLoading = true;
  const wantedName = defaultIdleName;
  const loadToken = ++defaultIdleLoadToken;
  playVrmAnimation(spec.animation, {
    loop: true,
    mood: spec.mood || null,
    speed: spec.speed,
    reverse: spec.reverse,
    resetMs: spec.resetMs,
    name: wantedName,
  })
    .then((action) => {
      if (loadToken !== defaultIdleLoadToken || wantedName !== defaultIdleName) {
        return;
      }
      defaultIdleLoading = false;
      if (action) {
        if (activeVrmAnimationAction === action) {
          defaultIdleAction = action;
        }
        defaultIdleFailedName = "";
      } else if (action === false) {
        defaultIdleFailedName = wantedName;
      }
    })
    .catch(() => {
      if (loadToken !== defaultIdleLoadToken) return;
      defaultIdleLoading = false;
      defaultIdleFailedName = wantedName;
    });
}

function pushClip(name, now) {
  const spec = ACTION_LIBRARY[name] || IDLE_ACTIONS[name];
  if (!spec) return;
  if (spec.reset) {
    const pose = captureBonePose();
    stopVrmAnimation();
    activeClips.length = 0;
    beginPoseReset(resetMsForSpec(spec, 600), pose);
    if (spec.mood) {
      mood = String(spec.mood);
      moodUntil = now + 14000;
    }
    return;
  }
  if (spec.animation) {
    const fallback = {
      name,
      start: now,
      duration: spec.duration || 1800,
      mood: spec.mood || null,
    };
    void playVrmAnimation(spec.animation, spec).then((played) => {
      if (played === false && typeof spec.apply === "function") {
        activeClips.push(fallback);
        if (activeClips.length > 6) {
          activeClips.splice(0, activeClips.length - 6);
        }
      }
    });
    return;
  }
  stopVrmAnimation();
  activeClips.push({
    name,
    start: now,
    duration: spec.duration || 1800,
    mood: spec.mood || null,
  });
  if (activeClips.length > 6) activeClips.splice(0, activeClips.length - 6);
}

function lightPresetFor(text) {
  const value = String(text || "").toLowerCase();
  if (!value || /\b(?:auto|reset|default|background)\b/.test(value)) return "";
  for (const [pattern, name] of LIGHT_PATTERNS) {
    if (name && pattern.test(value)) return name;
  }
  if (/\b(?:warm|golden|amber|sunset|sunrise)\b/.test(value)) return "warm";
  if (/\b(?:cool|blue|icy|moonlit|moonlight)\b/.test(value)) return "cool";
  if (/\b(?:candle|candlelight|fireplace|firelight)\b/.test(value)) return "candle";
  if (/\b(?:neon|cyberpunk|synthwave)\b/.test(value)) return "neon";
  if (/\b(?:studio|daylight|bright)\b/.test(value)) return "studio";
  return "";
}

function cameraMoveFor(text) {
  const value = String(text || "").toLowerCase().trim();
  if (!value) return "";
  if (/^(?:reset|default|auto)$/.test(value)) return "reset";
  if (AIM_TARGETS[value] || value === "left-hand" || value === "right-hand") {
    return "aim " + value;
  }
  // Explicit aim: "aim face", "frame at the hands", "focus on chest".
  const aim = value.match(
    /\b(?:aim|frame|focus|target|center|centre)(?:\s+(?:at|on|in|the|my|her|his|their))*\s+(face|head|eyes|chest|shoulders|torso|body|hips|waist|legs|feet|foot|hands|left hand|right hand)\b/
  );
  if (aim) {
    return "aim " + aim[1].replace(/\s+/g, "-");
  }
  if (/\b(?:face|head|eyes)\b/.test(value) && /\b(?:show|see|look at|framing)\b/.test(value)) {
    return "aim face";
  }
  if (/\b(?:close[- ]?up|portrait|headshot)\b/.test(value)) return "close-up";
  if (/\b(?:full[- ]?body|head to toe|whole body|wide)\b/.test(value)) {
    return "full-body";
  }
  if (/\b(?:orbit|circle|around)\b/.test(value)) {
    if (/\b(?:up|overhead|above)\b/.test(value)) return "orbit-up";
    if (/\b(?:down|below|underneath)\b/.test(value)) return "orbit-down";
    return /\b(?:right|clockwise)\b/.test(value) ? "orbit-right" : "orbit-left";
  }
  if (/\b(?:pan|move|shift)\b/.test(value)) {
    if (/\bleft\b/.test(value)) return "pan-left";
    if (/\bright\b/.test(value)) return "pan-right";
    if (/\bup\b/.test(value)) return "pan-up";
    if (/\bdown\b/.test(value)) return "pan-down";
  }
  if (/\b(?:tilt|look|aim)\b/.test(value)) {
    return /\bdown\b/.test(value) ? "look-down" : "look-up";
  }
  if (/\b(?:pull|back|out|wider|away)\b/.test(value)) return "pull-back";
  if (/\b(?:push|zoom|in|closer|forward|near)\b/.test(value)) return "push-in";
  if (/\b(?:profile|side view|shoulder)\b/.test(value)) return "profile";
  return "";
}

function applyDirectionSegment(event, meta = {}) {
  const segment = String((event && event.segment) || "").trim();
  if (!segment) return;
  const directive = String((event && event.directive) || "");
  const now = performance.now();
  if (directive === "avatar") {
    // Avatar changes execute only when the spoken reply reaches this trigger.
    triggerCommand({
      kind: "avatar",
      label: segment,
      messageId: String(meta?.messageId || activeSpeechMessageId || ""),
    });
    return;
  }
  if (directive === "camera") {
    startCameraMove(cameraMoveFor(segment));
    return;
  }
  if (directive === "light") {
    applyLightingPreset(lightPresetFor(segment));
    return;
  }
  if (directive === "expression") {
    applyFaceDirective(segment);
    return;
  }
  if (directive === "eyes") {
    applyEyesDirective(segment);
    return;
  }
  for (const [pattern, name] of MOOD_PATTERNS) {
    if (pattern.test(segment)) {
      applyMood(name, 14000);
      break;
    }
  }
  let matchedMovement = false;
  for (const [pattern, name] of CUSTOM_ACTION_PATTERNS) {
    if (pattern.test(segment)) {
      pushClip(name, now);
      matchedMovement = true;
      break;
    }
  }
  if (!matchedMovement && (directive === "movement" || directive === "action")) {
    const key = CUSTOM_ACTION_ALIASES.get(normalizedActionName(segment));
    if (key && ACTION_LIBRARY[key]) pushClip(key, now);
  }
  for (const [pattern, name] of CAMERA_PATTERNS) {
    if (pattern.test(segment)) {
      startCameraMove(name);
      break;
    }
  }
  for (const [pattern, name] of LIGHT_PATTERNS) {
    if (name && pattern.test(segment)) {
      applyLightingPreset(name);
      break;
    }
  }
}

let pendingDirectionPlan = null;
let directionTimeline = null;
let directionRaf = 0;
let directionFallbackTimer = null;

function cancelDirectionFallback() {
  if (directionFallbackTimer) {
    clearTimeout(directionFallbackTimer);
    directionFallbackTimer = null;
  }
}

function queueAvatarDirections(text, timed = true, meta = {}) {
  const responseMood = detectMoodFromText(text);
  if (timed) {
    pendingResponseMood = responseMood;
  } else {
    pendingResponseMood = "";
    if (responseMood) applyMood(responseMood, 18000);
  }
  const plan = planDirectionEvents(text);
  plan.meta = meta && typeof meta === "object" ? { ...meta } : {};
  if (!plan.events.length) {
    if (timed) pendingDirectionPlan = null;
    return;
  }
  if (!timed) {
    for (const event of plan.events) applyDirectionSegment(event, plan.meta);
    return;
  }
  pendingDirectionPlan = plan;
}

function startDirectionTimeline(starts, durationMs) {
  cancelDirectionFallback();
  const plan = pendingDirectionPlan;
  pendingDirectionPlan = null;
  directionTimeline = null;
  if (!plan || !plan.events.length) return;
  const timed = (Array.isArray(starts) ? starts : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));
  const total = Math.max(1, plan.totalWords || 1);
  const duration = Number(durationMs) || 0;
  const events = plan.events
    .map((event) => {
      const word = Math.max(0, Math.min(total - 1, (event.wordIndex || 0) - 1));
      let at = 0;
      if (timed.length) {
        at = timed[Math.min(timed.length - 1, word)] || 0;
      } else if (duration > 0) {
        at = (word / Math.max(1, total - 1)) * duration;
      } else {
        at = word * 260;
      }
      return { ...event, at };
    })
    .sort((a, b) => a.at - b.at);
  const meta = plan.meta && typeof plan.meta === "object" ? plan.meta : {};
  directionTimeline = {
    events,
    cursor: 0,
    startedAt: performance.now(),
    durationMs: duration,
    audio: speechAudio,
    meta,
  };
  if (!directionRaf) directionRaf = requestAnimationFrame(tickDirectionTimeline);
}

function tickDirectionTimeline() {
  const timeline = directionTimeline;
  if (!timeline) {
    directionRaf = 0;
    return;
  }
  const elapsed =
    timeline.audio && !timeline.audio.paused
      ? timeline.audio.currentTime * 1000
      : performance.now() - timeline.startedAt;
  while (
    timeline.cursor < timeline.events.length &&
    timeline.events[timeline.cursor].at <= elapsed + 40
  ) {
    applyDirectionSegment(timeline.events[timeline.cursor], timeline.meta);
    timeline.cursor += 1;
  }
  const lastAt = timeline.events.length
    ? timeline.events[timeline.events.length - 1].at
    : 0;
  const endAt = Math.max(timeline.durationMs, lastAt) + 500;
  if (timeline.cursor < timeline.events.length && elapsed < endAt) {
    directionRaf = requestAnimationFrame(tickDirectionTimeline);
  } else {
    directionTimeline = null;
    directionRaf = 0;
  }
}

function setExpression(name, value) {
  if (!vrm || !vrm.expressionManager) return;
  try {
    vrm.expressionManager.setValue(name, value);
  } catch {
    /* expression not present */
  }
}

function animate() {
  requestAnimationFrame(animate);
  if (contextLost) return;
  try {
    animateFrame();
  } catch (error) {
    // A bad model/gesture must not stop the loop or spam the console into a
    // CPU spin; keep rendering what we can and report at a low rate.
    reportViewerError(error);
  }
}

function animateFrame() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  const now = performance.now();

  // Idle render throttling: skip the expensive GPU draw when nothing is
  // changing so the viewer stops burning cycles on a static avatar. Speech,
  // gestures, camera changes, blinks, expression changes and pointer gaze all
  // count as activity and restore the full frame rate immediately.
  const pointerMoved =
    Math.abs(lookX - lastIdleLookX) > 0.001 || Math.abs(lookY - lastIdleLookY) > 0.001;
  if (pointerMoved) {
    lastIdleLookX = lookX;
    lastIdleLookY = lookY;
    lastLookChangeAt = now;
  }
  // Direct camera input (wheel/keys/drag/reset) mutates yaw/pitch/zoom/pan
  // without a cameraTween; track it so the new view renders right away.
  const camKey = `${yaw.toFixed(4)},${pitch.toFixed(4)},${zoomFactor.toFixed(4)},${panX.toFixed(1)},${panY.toFixed(1)}`;
  if (camKey !== lastCameraKey) {
    lastCameraKey = camKey;
    cameraChangedAt = now;
  }
  // Gaze/head easing continues for a short time after the pointer stops.
  const gazeSettling = now - lastLookChangeAt < 800;
  const cameraSettling = now - cameraChangedAt < 250;
  // Lighting and any light/theme change blend for a few hundred ms; keep the
  // transition smooth instead of tripping the idle skip mid-blend.
  const lightingMoving =
    now - lightingChangedAt < 800 ||
    Math.abs(lightingCurrent.hemiIntensity - lightingTarget.hemiIntensity) > 0.002 ||
    Math.abs(lightingCurrent.exposure - lightingTarget.exposure) > 0.002;
  // A mood that has expired still has to blend back to neutral, so treat any
  // lingering expression weight as activity until it has settled.
  const moodSettled = Object.keys(moodValues).every(
    (key) => Math.abs(moodValues[key]) < 0.005
  );
  const vrmaMoving =
    activeVrmAnimationAction && activeVrmAnimationAction.paused !== true;
  const isIdle =
    !speechIsActive() &&
    activeClips.length === 0 &&
    !vrmaMoving &&
    !cameraTween &&
    !resetBlend &&
    !directionRaf &&
    !gazeSettling &&
    !cameraSettling &&
    !lightingMoving &&
    // Keep rendering while a blink runs or is about to start.
    blinkStart === null &&
    t < nextBlink - 0.35 &&
    !(now < moodUntil) &&
    !(now < eyeDirective.until) &&
    moodSettled &&
    blinkLeftOverride <= 0 &&
    blinkRightOverride <= 0 &&
    Math.abs(mouthOpen) < 0.005;
  // The animation logic above always runs so blinks and lip-sync keep their
  // timing. Only the actual GPU draw is throttled, and only while nothing at
  // all is happening; eye drift pauses while skipped so it doesn't jump.
  let skipRender = false;
  if (isIdle) {
    idleFrameSkip = (idleFrameSkip + 1) % (IDLE_FRAME_SKIP_MAX + 1);
    // Draw at most once every IDLE_RENDER_INTERVAL_MS while idle.
    const sinceLast = now - lastRenderTime;
    skipRender = idleFrameSkip !== 0 && sinceLast < IDLE_RENDER_INTERVAL_MS;
    if (!skipRender) lastRenderTime = now;
    nextActiveRenderAt = 0;
  } else {
    idleFrameSkip = 0;
    if (!nextActiveRenderAt) nextActiveRenderAt = now;
    if (now + ACTIVE_RENDER_EARLY_MS < nextActiveRenderAt) {
      skipRender = true;
    } else {
      lastRenderTime = now;
      nextActiveRenderAt += ACTIVE_RENDER_INTERVAL_MS;
      if (nextActiveRenderAt <= now) {
        nextActiveRenderAt = now + ACTIVE_RENDER_INTERVAL_MS;
      }
    }
  }

  updateLighting(dt);
  updateCameraMotion(now);

  // Advance every active gesture. Offsets are additive so a wave can combine
  // with a lean, and the envelope makes each gesture ease in and out.
  const offsets = {};
  for (const name of MOTION_BONES) offsets[name] = { x: 0, y: 0, z: 0 };
  let rootY = 0;
  for (let index = activeClips.length - 1; index >= 0; index -= 1) {
    const clip = activeClips[index];
    const spec = ACTION_LIBRARY[clip.name] || IDLE_ACTIONS[clip.name];
    const phase = (now - clip.start) / clip.duration;
    if (!spec || phase >= 1) {
      activeClips.splice(index, 1);
      continue;
    }
    const env = Math.sin(Math.PI * Math.min(1, Math.max(0, phase)));
    const local = (now - clip.start) / 1000;
    if (typeof spec.apply === "function") {
      spec.apply(offsets, phase, t, env, local);
    }
    if (typeof spec.rootY === "function") {
      rootY += spec.rootY(phase, t, env);
    }
  }
  if (modelRoot) {
    if (rootY !== 0 || Math.abs(modelRoot.position.y) > 0.0008) {
      modelRoot.position.y += (rootY - modelRoot.position.y) * Math.min(1, dt * 12);
    } else if (modelRoot.position.y !== 0) {
      modelRoot.position.y = 0;
    }
  }

  // Loop the movement starred as the default idle, if any. Nothing plays on
  // its own otherwise, so the avatar stands still until a movement is asked
  // for.
  maybePlayDefaultIdle();

  if (vrm) {
    if (vrm.humanoid) {
      // No automatic idle motion: the avatar holds its relaxed pose. Only the
      // head and neck follow the pointer so the gaze still feels responsive.
      const gaze = {
        head: { x: lookY * 0.16, y: lookX * 0.22, z: 0 },
        neck: { x: 0, y: lookX * 0.08, z: 0 },
      };
      const smooth = Math.min(1, dt * 11);
      const zero = { x: 0, y: 0, z: 0 };
      let resetProgress = 1;
      if (resetBlend) {
        resetProgress = Math.min(
          1,
          Math.max(0, (now - resetBlend.start) / resetBlend.duration)
        );
      }
      const resetEase = resetProgress * resetProgress * (3 - 2 * resetProgress);
      for (const name of MOTION_BONES) {
        const node = vrm.humanoid.getNormalizedBoneNode(name);
        if (!node) continue;
        const base = relaxedBase(name);
        if (!base) continue;
        const idleOffset = gaze[name] || zero;
        const gesture = offsets[name] || zero;
        const tx = base.x + idleOffset.x + gesture.x;
        const ty = base.y + idleOffset.y + gesture.y;
        const tz = base.z + idleOffset.z + gesture.z;
        const from = resetBlend?.pose?.rotations?.[name];
        if (from) {
          node.rotation.x = from.x + (tx - from.x) * resetEase;
          node.rotation.y = from.y + (ty - from.y) * resetEase;
          node.rotation.z = from.z + (tz - from.z) * resetEase;
        } else {
          node.rotation.x += (tx - node.rotation.x) * smooth;
          node.rotation.y += (ty - node.rotation.y) * smooth;
          node.rotation.z += (tz - node.rotation.z) * smooth;
        }
        const basePos = bonePositionBase.get(name);
        const fromPos = resetBlend?.pose?.positions?.[name];
        if (fromPos && basePos) {
          node.position.x = fromPos.x + (basePos.x - fromPos.x) * resetEase;
          node.position.y = fromPos.y + (basePos.y - fromPos.y) * resetEase;
          node.position.z = fromPos.z + (basePos.z - fromPos.z) * resetEase;
        }
      }
      if (resetBlend && resetProgress >= 1) resetBlend = null;
    }

    // Play full VRMA clips after procedural poses, so imported animation tracks
    // own the bones until the clip finishes or another movement replaces it.
    vrmaMixer?.update(dt);

    const activeMood =
      now < moodUntil && MOOD_EXPRESSION_WEIGHTS[mood] ? mood : "neutral";
    if (vrm.expressionManager) {
      const weights = MOOD_EXPRESSION_WEIGHTS[activeMood] || {};
      for (const name of MOOD_EXPRESSIONS) {
        const target = Number(weights[name] || 0);
        moodValues[name] += (target - moodValues[name]) * Math.min(1, dt * 5);
        setExpression(name, Math.max(0, Math.min(1, moodValues[name])));
      }
      if (blinkLeftOverride > 0) {
        setExpression("blinkLeft", blinkLeftOverride);
        blinkLeftOverride = Math.max(0, blinkLeftOverride - dt * 2.2);
      } else {
        setExpression("blinkLeft", 0);
      }
      if (blinkRightOverride > 0) {
        setExpression("blinkRight", blinkRightOverride);
        blinkRightOverride = Math.max(0, blinkRightOverride - dt * 2.2);
      } else {
        setExpression("blinkRight", 0);
      }
      if (t > nextBlink) {
        blinkStart = t;
        const slowBlink = activeMood === "sad" || activeMood === "relaxed";
        const rareBlink = activeMood === "surprised";
        nextBlink =
          t +
          (rareBlink ? 4.8 : slowBlink ? 3.8 : 2.6) +
          Math.random() * (slowBlink ? 3.8 : 3.4);
      }
      if (blinkStart !== null) {
        const p = (t - blinkStart) / (activeMood === "relaxed" ? 0.22 : 0.16);
        let value = 0;
        if (p < 0.5) value = p * 2;
        else if (p < 1) value = (1 - p) * 2;
        const override = Math.max(blinkLeftOverride, blinkRightOverride);
        setExpression("blink", Math.max(0, Math.min(1, value * (1 - override))));
        if (p >= 1) {
          blinkStart = null;
          setExpression("blink", 0);
        }
      }

      // Lip-sync: drive the VRM vowel blendshapes from the real audio level
      // when a WAV is playing, so pauses close the mouth. The synthetic wave
      // is only a fallback for when no analyser is available.
      let target = 0;
      if (speechIsActive()) {
        if (speechAudio) {
          const amplitude = speechAmplitude();
          target = Math.max(0, Math.min(0.92, (amplitude - 0.012) * 6.5));
        } else {
          const wave = Math.abs(Math.sin(t * 9.2));
          const flutter = 0.55 + 0.45 * Math.abs(Math.sin(t * 2.7));
          target = 0.12 + wave * 0.55 * flutter;
        }
      }
      mouthOpen += (target - mouthOpen) * Math.min(1, dt * 22);
      if (target === 0 && mouthOpen < 0.01) mouthOpen = 0;
      setExpression("aa", mouthOpen);
      setExpression("ih", mouthOpen * 0.35);
      setExpression("ou", Math.max(0, mouthOpen - 0.25) * 0.4);
    }

    if (!skipRender) {
      updateEyeMovement(dt, t, now, activeMood);
    }
    vrm.update(dt);
  }

  reportPlayback(now);
  updateCamera();
  if (!skipRender) {
    renderer.render(scene, camera);
    tickFps(now);
  }
}

let fpsFrames = 0;
let fpsWindowStart = 0;
let fpsValue = 0;

function syncDebugOverlay() {
  const show = Boolean(debugMode && debugShowFps && !PREVIEW);
  if (!fpsCounter) return;
  if (show) {
    if (fpsCounter.hidden) {
      fpsFrames = 0;
      fpsWindowStart = performance.now();
      fpsValue = 0;
      fpsCounter.textContent = "— FPS";
    }
    fpsCounter.hidden = false;
  } else {
    fpsCounter.hidden = true;
    fpsCounter.textContent = "";
    fpsFrames = 0;
    fpsWindowStart = 0;
    fpsValue = 0;
  }
}

function tickFps(now) {
  if (!debugMode || !debugShowFps || PREVIEW || !fpsCounter || fpsCounter.hidden) {
    return;
  }
  if (!fpsWindowStart) {
    fpsWindowStart = now;
    fpsFrames = 0;
  }
  fpsFrames += 1;
  const elapsed = now - fpsWindowStart;
  if (elapsed >= 500) {
    fpsValue = Math.round((fpsFrames * 1000) / elapsed);
    fpsFrames = 0;
    fpsWindowStart = now;
    fpsCounter.textContent = `${fpsValue} FPS`;
  }
}

function collectViewerDiagnostics() {
  const rectOf = (element) => {
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  };
  let webglRenderer = "";
  let webglVendor = "";
  try {
    const gl = renderer.getContext();
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    webglRenderer = String(
      info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
    );
    webglVendor = String(
      info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
    );
  } catch {
    /* ignore unavailable context info */
  }
  let savedChatHeight = 0;
  try {
    savedChatHeight = parseInt(localStorage.getItem(CHAT_HEIGHT_KEY) || "", 10) || 0;
  } catch {
    savedChatHeight = 0;
  }
  return {
    mode: MODE,
    preview: PREVIEW,
    ready: Boolean(vrm),
    model: MODEL,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    devicePixelRatio: window.devicePixelRatio,
    fps: fpsValue,
    webglRenderer,
    webglVendor,
    debugMode,
    debugShowFps,
    echoMode,
    ttsEnabled,
    chatTtsEnabled,
    ttsSpeaking: Boolean(speechAudio && !speechAudio.paused),
    chromeInsetBottom,
    chromeInsetTop,
    chatHidden,
    chatExpanded,
    savedChatHeight,
    programMinimized: document.body.classList.contains("program-minimized"),
    composerHover: composerHoverEnabled,
    showThinking,
    loadingVisible: Boolean(loading && !loading.hidden),
    error: errorBox && !errorBox.hidden ? errorBox.textContent : "",
    rects: {
      chatbar: rectOf(chatbar),
      chatlog: rectOf(chatlog),
      chatform: rectOf(chatform),
      chatbarTop: rectOf(document.getElementById("chatbar-top")),
    },
  };
}

function sendViewerDiagnostics() {
  try {
    window.avatarAPI?.sendDiagnostics?.(collectViewerDiagnostics());
  } catch {
    /* diagnostics are best effort */
  }
}

window.avatarAPI?.onRequestDiagnostics?.(() => sendViewerDiagnostics());

function disposeObject(root) {
  if (!root) return;
  root.traverse((object) => {
    if (object.geometry) {
      try {
        object.geometry.dispose();
      } catch {
        /* ignore */
      }
    }
    const material = object.material;
    if (material) {
      for (const item of Array.isArray(material) ? material : [material]) {
        if (!item) continue;
        for (const key of Object.keys(item)) {
          const value = item[key];
          if (value && value.isTexture) {
            try {
              value.dispose();
            } catch {
              /* ignore */
            }
          }
        }
        try {
          item.dispose();
        } catch {
          /* ignore */
        }
      }
    }
  });
}

function disposeModelRoot(root) {
  if (!root) return;
  scene.remove(root);
  disposeObject(root);
}

function applyLoadedVrm(gltf) {
  stopVrmAnimation();
  resetBlend = null;
  vrmaMixer = null;
  disposeModelRoot(modelRoot);
  cameraChangedAt = performance.now();
  lightingChangedAt = performance.now();
  lastRenderTime = 0;
  nextActiveRenderAt = 0;
  modelRoot = gltf.userData.vrm ? gltf.userData.vrm.scene : gltf.scene;
  vrm = gltf.userData.vrm || null;
  if (vrm) vrmaMixer = new THREE.AnimationMixer(vrm.scene);

  if (vrm) {
    mood = "neutral";
    moodUntil = 0;
    pendingResponseMood = "";
    eyeYaw = 0;
    eyePitch = 0;
    eyeDirective.yaw = 0;
    eyeDirective.pitch = 0;
    eyeDirective.until = 0;
    activeClips.length = 0;
    blinkLeftOverride = 0;
    blinkRightOverride = 0;
    for (const name of MOOD_EXPRESSIONS) moodValues[name] = 0;
    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = false;
      vrm.lookAt.yaw = 0;
      vrm.lookAt.pitch = 0;
    }
    try {
      VRMUtils.removeUnnecessaryVertices(modelRoot);
    } catch {
      /* optional optimisation */
    }
    try {
      VRMUtils.combineSkeletons(modelRoot);
    } catch {
      /* optional optimisation */
    }
    // VRM 0.x models face -Z; VRM 1.0 faces +Z.
    baseYaw = vrm.meta && vrm.meta.metaVersion === "0" ? Math.PI : 0;
    modelRoot.rotation.y = baseYaw;
    rememberBones();
  }

  modelRoot.traverse((object) => {
    object.frustumCulled = false;
    if (object.isMesh) {
      object.castShadow = true;
      object.receiveShadow = true;
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material];
      for (const material of materials) {
        if (!material) continue;
        // Render both sides of every mesh so inner-facing clothing and hair
        // pieces never vanish when the avatar is viewed from another angle.
        material.side = THREE.DoubleSide;
        if ("shadowSide" in material) material.shadowSide = THREE.DoubleSide;
        material.needsUpdate = true;
      }
    }
  });

  scene.add(modelRoot);
  // Start with a consistent portrait frame that includes the head and chest.
  yaw = 0;
  pitch = 0.02;
  zoomFactor = AIM_TARGETS["head-chest"].zoom;
  distance = baseDistance * zoomFactor;
  panX = 0;
  panY = 0;
  panMode = false;
  document.body.classList.remove("pan-mode");
  frameModel();
  // Ensure the humanoid bones have up-to-date world transforms before using
  // them to find the head.
  try {
    modelRoot.updateMatrixWorld(true);
    vrm?.scene?.updateMatrixWorld?.(true);
  } catch {
    /* ignore */
  }
  const defaultView = defaultCameraTarget();
  yaw = defaultView.yaw;
  pitch = defaultView.pitch;
  zoomFactor = defaultView.zoomFactor;
  panX = defaultView.panX;
  panY = defaultView.panY;
  distance = baseDistance * zoomFactor;
  updateCamera();
  loading.hidden = true;
  window.avatarAPI?.ready();
  // A preview window may have asked for a movement while the model loaded.
  flushPendingAction();
  // Publish a mirror-style selfie so the vision model can verify the outfit.
  scheduleSelfieCapture(650);
}

function scheduleSelfieCapture(delay) {
  if (selfieTimer) clearTimeout(selfieTimer);
  const token = modelLoadToken;
  selfieTimer = setTimeout(() => {
    selfieTimer = null;
    if (token !== modelLoadToken) return;
    captureSelfie();
  }, delay);
}

function captureSelfie() {
  try {
    renderer.render(scene, camera);
    const dataUrl = canvas.toDataURL("image/png");
    window.avatarAPI?.selfie?.(dataUrl);
  } catch {
    /* ignore capture failures */
  }
}

let modelLoadToken = 0;

async function loadModelFromUrl(url) {
  const token = ++modelLoadToken;
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  loading.hidden = false;
  errorBox.hidden = true;
  try {
    const gltf = await new Promise((resolve, reject) => {
      loader.load(
        url,
        (result) => resolve(result),
        (event) => {
          if (token !== modelLoadToken) return;
          if (event.total) {
            loading.textContent = `Loading avatar… ${Math.round(
              (event.loaded / event.total) * 100
            )}%`;
          }
        },
        (error) => reject(error)
      );
    });
    // A newer avatar may have been chosen while this one was downloading.
    if (token !== modelLoadToken) {
      disposeObject(gltf?.userData?.vrm?.scene || gltf?.scene || null);
      return;
    }
    applyLoadedVrm(gltf);
  } catch (error) {
    if (token !== modelLoadToken) return;
    showError(`Could not load avatar:\n${error?.message || error}`);
  }
}

function loadModel() {
  if (!MODEL) {
    showError("No avatar selected.\nChoose a .vrm file in Rosark → Avatar.");
    return;
  }
  loadModelFromUrl(MODEL);
}

// ── interaction ─────────────────────────────────────────────────────────────
function sendActiveLightPosition(force = false) {
  const item = activeLightItem();
  if (!item) return;
  const now = performance.now();
  if (!force && now - lastLightSendAt < 45) return;
  lastLightSendAt = now;
  try {
    window.avatarAPI?.updateLightPosition?.({
      id: item.id,
      azimuth: item.azimuth,
      elevation: item.elevation,
    });
  } catch {
    /* ignore */
  }
}

function moveActiveLightBy(dx, dy) {
  const item = activeLightItem();
  if (!item) return;
  item.azimuth = normalizeAzimuth(Number(item.azimuth || 0) + dx * 0.35);
  item.elevation =
    Math.round(
      clampNumber(Number(item.elevation ?? 30) - dy * 0.35, 0, 90, 30) * 10
    ) / 10;
  refreshLightingTarget();
  sendActiveLightPosition(false);
}

function startAvatarDrag(event) {
  if (event.button !== 0 && event.button !== 1 && event.button !== 2) {
    return false;
  }
  cancelCameraMotion();
  // Hide the conversation grip for the whole drag so orbiting/panning the
  // avatar never makes its hold line flash or get in the way.
  document.body.classList.add("avatar-dragging");
  if (event.button === 2 && activeLightItem()) {
    lightDragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      /* capture is optional; window-level tracking still applies */
    }
    event.preventDefault();
    return true;
  }
  const wantsPan =
    event.button === 1 ||
    event.button === 2 ||
    event.shiftKey ||
    panMode;
  if (wantsPan) {
    panning = true;
  } else {
    dragging = true;
  }
  lastX = event.clientX;
  lastY = event.clientY;
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch {
    /* capture is optional; window-level tracking still applies */
  }
  event.preventDefault();
  return true;
}

canvas.addEventListener("pointerdown", (event) => {
  startAvatarDrag(event);
});

canvas.addEventListener("pointermove", (event) => {
  const rect = canvas.getBoundingClientRect();
  const nx = (event.clientX - rect.left) / Math.max(1, rect.width);
  const ny = (event.clientY - rect.top) / Math.max(1, rect.height);
  lookX = Math.max(-1, Math.min(1, (nx - 0.5) * 2));
  lookY = Math.max(-1, Math.min(1, (ny - 0.45) * 2));

  if (lightDragging) {
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    moveActiveLightBy(dx, dy);
    return;
  }

  if (panning) {
    const scale = Math.max(
      0.0008,
      (distance * 1.2) / Math.max(1, canvas.clientHeight)
    );
    panX -= (event.clientX - lastX) * scale;
    panY += (event.clientY - lastY) * scale;
    lastX = event.clientX;
    lastY = event.clientY;
    updateCamera();
    return;
  }

  if (!dragging) return;
  yaw -= (event.clientX - lastX) * 0.008;
  pitch = Math.max(
    PITCH_MIN,
    Math.min(PITCH_MAX, pitch + (event.clientY - lastY) * 0.005)
  );
  lastX = event.clientX;
  lastY = event.clientY;
});

function endDrag(event) {
  const movedLight = lightDragging;
  dragging = false;
  panning = false;
  lightDragging = false;
  document.body.classList.remove("avatar-dragging");
  if (movedLight) sendActiveLightPosition(true);
  else saveView();
  try {
    canvas.releasePointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
}

canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);
canvas.addEventListener("contextmenu", (event) => event.preventDefault());

// GTK only reports motion inside the avatar slot, so a drag that leaves the
// slot (or the window loses focus) would otherwise leave the grip suppressed.
window.avatarAPI?.onPointerLeave?.(() => {
  if (lightDragging) sendActiveLightPosition(true);
  dragging = false;
  panning = false;
  lightDragging = false;
  clearChatScrollHover();
  document.body.classList.remove("avatar-dragging");
});
window.addEventListener("blur", () => {
  if (lightDragging) sendActiveLightPosition(true);
  dragging = false;
  panning = false;
  lightDragging = false;
  clearChatScrollHover();
  document.body.classList.remove("avatar-dragging");
});

canvas.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    // Wheel up zooms out and wheel down zooms in, matching the reversed
    // scrolling the desktop app uses for the avatar.
    setZoom(zoomFactor * Math.exp(-event.deltaY * 0.0012));
  },
  { passive: false }
);

// ── orbit controls ──────────────────────────────────────────────────────────
// Wheel and drag work directly on the canvas, but the extra buttons make the
// full vertical range and zoom discoverable in both the chat stage and the
// floating avatar window.
function setZoom(value) {
  cancelCameraMotion();
  zoomFactor = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, value));
  distance = baseDistance * zoomFactor;
  saveView();
}

function nudgeZoom(step) {
  setZoom(zoomFactor * step);
}

function nudgePitch(step) {
  cancelCameraMotion();
  pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, pitch + step));
  updateCamera();
  saveView();
}

function resetView() {
  cancelCameraMotion();
  const target = defaultCameraTarget();
  yaw = target.yaw;
  pitch = target.pitch;
  zoomFactor = target.zoomFactor;
  distance = baseDistance * zoomFactor;
  panX = target.panX;
  panY = target.panY;
  panMode = false;
  document.body.classList.remove("pan-mode");
  updateCamera();
  saveView();
}

function nudgePan(dx, dy) {
  cancelCameraMotion();
  panX += dx;
  panY += dy;
  updateCamera();
  saveView();
}

const chatResetButton = document.getElementById("chatreset");
chatResetButton?.addEventListener("pointerdown", (event) =>
  event.stopPropagation()
);
chatResetButton?.addEventListener("click", () => resetView());

window.addEventListener("keydown", (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable)
  ) {
    return;
  }
  const key = event.key;
  const panStep = Math.max(0.02, modelHeight * 0.05);
  if (key === "+" || key === "=") {
    nudgeZoom(1.18);
  } else if (key === "-" || key === "_") {
    nudgeZoom(1 / 1.18);
  } else if (key === "ArrowUp") {
    if (event.shiftKey) nudgePan(0, -panStep);
    else nudgePitch(-0.12);
  } else if (key === "ArrowDown") {
    if (event.shiftKey) nudgePan(0, panStep);
    else nudgePitch(0.12);
  } else if (key === "ArrowLeft") {
    if (event.shiftKey) {
      nudgePan(-panStep, 0);
    } else {
      yaw += 0.12;
      updateCamera();
      saveView();
    }
  } else if (key === "ArrowRight") {
    if (event.shiftKey) {
      nudgePan(panStep, 0);
    } else {
      yaw -= 0.12;
      updateCamera();
      saveView();
    }
  } else if (key === "0") {
    resetView();
  } else if (key === "m" || key === "M") {
    panMode = !panMode;
    document.body.classList.toggle("pan-mode", panMode);
  } else {
    return;
  }
  event.preventDefault();
});

// ── window chrome ───────────────────────────────────────────────────────────
const pinButton = document.getElementById("pin");
const closeButton = document.getElementById("close");
const grip = document.getElementById("grip");

let pinned = params.get("pinned") !== "0";

pinButton?.classList.toggle("active", pinned);

pinButton?.addEventListener("click", () => {
  pinned = !pinned;
  pinButton.classList.toggle("active", pinned);
  window.avatarAPI?.pin(pinned);
});

closeButton?.addEventListener("click", () => {
  window.avatarAPI?.close();
});

// ── shared chat settings ────────────────────────────────────────────────────
function colorLuminance(hex) {
  const text = String(hex || "").replace("#", "");
  if (text.length !== 6) return 0;
  const r = parseInt(text.slice(0, 2), 16) / 255;
  const g = parseInt(text.slice(2, 4), 16) / 255;
  const b = parseInt(text.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function setBubbleColor(variable, foreground, value, alpha = 100, textColor = "") {
  const root = document.documentElement;
  const match = /^#([0-9a-fA-F]{6})$/.exec(String(value || ""));
  if (match) {
    const r = parseInt(match[1].slice(0, 2), 16);
    const g = parseInt(match[1].slice(2, 4), 16);
    const b = parseInt(match[1].slice(4, 6), 16);
    const opacity = Math.max(0, Math.min(100, Number(alpha))) / 100;
    root.style.setProperty(variable, `rgba(${r}, ${g}, ${b}, ${opacity})`);
    if (/^#[0-9a-fA-F]{6}$/.test(textColor)) {
      root.style.setProperty(foreground, textColor);
    } else {
      root.style.setProperty(
        foreground,
        colorLuminance(value) > 0.55 ? "#111111" : "#ffffff"
      );
    }
  } else {
    root.style.removeProperty(variable);
    if (/^#[0-9a-fA-F]{6}$/.test(textColor)) {
      root.style.setProperty(foreground, textColor);
    } else {
      root.style.removeProperty(foreground);
    }
  }
}

function setBubbleHoverColor(value, alpha = 100) {
  const styleRoot = document.documentElement;
  const match = /^#([0-9a-fA-F]{6})$/.exec(String(value || ""));
  if (!match) {
    styleRoot.style.removeProperty("--bubble-user-hover");
    return;
  }
  const r = parseInt(match[1].slice(0, 2), 16);
  const g = parseInt(match[1].slice(2, 4), 16);
  const b = parseInt(match[1].slice(4, 6), 16);
  const opacity = Math.max(0, Math.min(100, Number(alpha))) / 100;
  const hover = Math.min(1, opacity + 0.15);
  styleRoot.style.setProperty(
    "--bubble-user-hover",
    `rgba(${r}, ${g}, ${b}, ${hover})`
  );
}

function applyChatSettings(settings) {
  if (!settings || typeof settings !== "object") return;
  if ("showThinking" in settings) {
    showThinking = Boolean(settings.showThinking);
    for (const element of document.querySelectorAll(".chatthinking")) {
      element.hidden = !showThinking;
    }
    if (!showThinking && liveThinking) {
      liveThinking.remove();
      liveThinking = null;
    }
  }
  if ("themeDark" in settings) {
    const themeRoot = document.documentElement;
    if (settings.themeDark) {
      themeRoot.style.setProperty("--chat-button-bg", "rgba(28, 28, 34, 0.72)");
      themeRoot.style.setProperty("--chat-button-fg", "#f4f4f7");
      themeRoot.style.setProperty(
        "--chat-button-bg-hover",
        "rgba(60, 60, 72, 0.9)"
      );
      themeRoot.style.setProperty(
        "--chat-button-bg-active",
        "rgba(53, 132, 228, 0.9)"
      );
    } else {
      themeRoot.style.setProperty(
        "--chat-button-bg",
        "rgba(250, 250, 252, 0.82)"
      );
      themeRoot.style.setProperty("--chat-button-fg", "#1c1c22");
      themeRoot.style.setProperty(
        "--chat-button-bg-hover",
        "rgba(226, 226, 232, 0.96)"
      );
      themeRoot.style.setProperty(
        "--chat-button-bg-active",
        "rgba(53, 132, 228, 0.9)"
      );
    }
  }
  if ("composerCard" in settings || "composerAlpha" in settings) {
    const themeRoot = document.documentElement;
    const mapping = {
      composerBorder: "--composer-border",
      composerFg: "--composer-fg",
      composerMuted: "--composer-muted",
      composerAccent: "--composer-accent",
      composerAccentFg: "--composer-accent-fg",
    };
    for (const [key, cssVar] of Object.entries(mapping)) {
      const value = String(settings[key] || "").trim();
      if (/^#[0-9a-fA-F]{6}$/.test(value)) themeRoot.style.setProperty(cssVar, value);
    }
    const card = String(settings.composerCard || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(card)) {
      const alpha = Math.max(
        0,
        Math.min(100, Number(settings.composerAlpha ?? 100))
      ) / 100;
      const r = parseInt(card.slice(1, 3), 16);
      const g = parseInt(card.slice(3, 5), 16);
      const b = parseInt(card.slice(5, 7), 16);
      themeRoot.style.setProperty(
        "--composer-card",
        `rgba(${r}, ${g}, ${b}, ${alpha})`
      );
    }
  }
  if ("composerRadius" in settings) {
    const value = Number(settings.composerRadius);
    if (Number.isFinite(value)) {
      document.documentElement.style.setProperty(
        "--composer-radius",
        `${Math.max(0, Math.min(64, Math.round(value)))}px`
      );
    }
  }
  if ("composerHover" in settings) {
    setComposerHoverEnabled(Boolean(settings.composerHover));
  }
  const textColor = String(settings.textColor || "");
  if ("bubbleUser" in settings) {
    setBubbleColor(
      "--bubble-user",
      "--bubble-user-fg",
      settings.bubbleUser,
      settings.bubbleUserAlpha,
      textColor
    );
    setBubbleHoverColor(settings.bubbleUser, settings.bubbleUserAlpha);
  }
  if ("bubbleAssistant" in settings) {
    setBubbleColor(
      "--bubble-assistant",
      "--bubble-assistant-fg",
      settings.bubbleAssistant,
      settings.bubbleAssistantAlpha,
      textColor
    );
  }
  if (
    "bubbleThinking" in settings ||
    "bubbleThinkingAlpha" in settings ||
    "accent" in settings
  ) {
    const thinkingColor =
      /^#[0-9a-fA-F]{6}$/.test(String(settings.bubbleThinking || ""))
        ? settings.bubbleThinking
        : settings.accent || settings.bubbleUser || "#3584e4";
    setBubbleColor(
      "--bubble-thinking",
      "--bubble-thinking-fg",
      thinkingColor,
      Number.isFinite(Number(settings.bubbleThinkingAlpha))
        ? Number(settings.bubbleThinkingAlpha)
        : 30,
      ""
    );
  }
  const root = document.documentElement;
  const holdLineColor = String(settings.holdLineColor || "");
  if (/^#[0-9a-fA-F]{6}$/.test(holdLineColor)) {
    root.style.setProperty("--hold-line-color", holdLineColor);
  } else {
    root.style.removeProperty("--hold-line-color");
  }
  if (/^#[0-9a-fA-F]{6}$/.test(textColor)) {
    root.style.setProperty("--chat-fg", textColor);
  } else {
    root.style.removeProperty("--chat-fg");
  }
  const size = Number(settings.textSize);
  if (Number.isFinite(size) && size >= 9 && size <= 40) {
    root.style.setProperty("--chat-font-size", `${Math.round(size)}px`);
  } else {
    root.style.removeProperty("--chat-font-size");
  }
  const font = String(settings.fontFamily || "").trim();
  if (font) {
    root.style.setProperty("--chat-font-family", `"${font}", "Cantarell", sans-serif`);
  } else {
    root.style.removeProperty("--chat-font-family");
  }
  const fontUser = String(settings.fontUser ?? font ?? "").trim();
  if (fontUser) {
    root.style.setProperty(
      "--chat-font-user",
      `"${fontUser}", "Cantarell", sans-serif`
    );
  } else {
    root.style.setProperty(
      "--chat-font-user",
      '"Cantarell", "Noto Sans", sans-serif'
    );
  }
  const fontAssistant = String(settings.fontAssistant ?? font ?? "").trim();
  if (fontAssistant) {
    root.style.setProperty(
      "--chat-font-assistant",
      `"${fontAssistant}", "Cantarell", sans-serif`
    );
  } else {
    root.style.setProperty(
      "--chat-font-assistant",
      '"Cantarell", "Noto Sans", sans-serif'
    );
  }
  if ("buildMode" in settings) {
    setBuildMode(Boolean(settings.buildMode));
  }
  if ("chatHidden" in settings) {
    setChatHidden(Boolean(settings.chatHidden));
  }
  if ("tts" in settings) {
    ttsEnabled = Boolean(settings.tts);
    if (!ttsEnabled && !chatTtsEnabled) stopSpeech();
  }
  if ("chatTts" in settings) {
    chatTtsEnabled = Boolean(settings.chatTts);
    if (!ttsEnabled && !chatTtsEnabled) stopSpeech();
  }
  if (typeof settings.ttsVoice === "string") {
    ttsVoice = settings.ttsVoice;
  }
  if (Array.isArray(settings.customActions)) {
    registerCustomActions(settings.customActions);
    flushPendingAction();
  }
  if ("defaultMovement" in settings) {
    const next = normalizedActionName(settings.defaultMovement);
    if (next !== defaultIdleName) {
      const previousIdleSpec = ACTION_LIBRARY[defaultIdleName];
      defaultIdleName = next;
      defaultIdleFailedName = "";
      defaultIdleLoadToken += 1;
      defaultIdleLoading = false;
      // Stop the old idle loop right away; the frame loop starts the new one.
      if (defaultIdleAction) {
        const pose = captureBonePose();
        stopVrmAnimation();
        beginPoseReset(resetMsForSpec(previousIdleSpec, 600), pose);
      }
    }
  }
  let lightingChanged = false;
  if (Array.isArray(settings.lights)) {
    const next = normalizeViewerLights(settings.lights);
    if (JSON.stringify(next) !== JSON.stringify(lightingSettings.lights)) {
      lightingSettings.lights = next;
      lightingChanged = true;
    }
  }
  if (typeof settings.activeLight === "string") {
    const active = String(settings.activeLight || "").trim();
    if (active !== lightingSettings.activeLight) {
      lightingSettings.activeLight = active;
    }
  }
  if ("lightingAdaptive" in settings) {
    const value = Boolean(settings.lightingAdaptive);
    if (value !== lightingSettings.adaptive) {
      lightingSettings.adaptive = value;
      lightingChanged = true;
    }
  }
  if (lightingChanged) refreshLightingTarget();
  if ("programMinimized" in settings) {
    document.body.classList.toggle(
      "program-minimized",
      Boolean(settings.programMinimized)
    );
    if (!chatExpanded) applySavedChatHeight();
    notifyChatboxVisibility();
  }
  if ("defaultView" in settings) {
    defaultViewSettings = normalizeDefaultViewSettings(settings.defaultView);
  }
  if ("debugMode" in settings) {
    debugMode = Boolean(settings.debugMode);
    if (!debugMode) echoMode = false;
    syncDebugOverlay();
  }
  if ("echoMode" in settings) {
    echoMode = Boolean(settings.echoMode) && debugMode && !PREVIEW;
  }
  if ("debugShowFps" in settings) {
    debugShowFps = Boolean(settings.debugShowFps);
    syncDebugOverlay();
  }
  notifyChatboxVisibility();
}

// Library previews can request a movement before the VRM and the Movement
// library have finished loading. Keep the newest request and play it once
// both are ready instead of silently dropping it.
let pendingAction = null;

function flushPendingAction() {
  const key = pendingAction;
  if (!key || !vrm?.humanoid) return;
  if (!ACTION_LIBRARY[key] && !IDLE_ACTIONS[key]) return;
  pendingAction = null;
  pushClip(key, performance.now());
}

window.avatarAPI?.onSettings?.(applyChatSettings);
window.avatarAPI?.onAction?.((name) => {
  const key = String(name || "").trim();
  if (!key || (!ACTION_LIBRARY[key] && !IDLE_ACTIONS[key])) {
    pendingAction = null;
    return;
  }
  pendingAction = key;
  flushPendingAction();
});
window.avatarAPI?.onPlaybackCommand?.((message) =>
  handlePlaybackCommand(message)
);
window.avatarAPI?.onModelSwitch?.((url) => {
  loadModelFromUrl(url);
});
window.avatarAPI?.onRequestSelfie?.(() => {
  scheduleSelfieCapture(150);
});
window.avatarAPI?.onRequestView?.(() => {
  const height = Math.max(0.2, modelHeight);
  window.avatarAPI?.sendCurrentView?.({
    yaw,
    pitch,
    zoom: zoomFactor,
    pan_x: panX / height,
    pan_y: panY / height,
  });
});
window.avatarAPI?.onResetView?.((view) => {
  if (view) {
    const next = normalizeDefaultViewSettings(view);
    if (next) defaultViewSettings = next;
  } else {
    defaultViewSettings = null;
  }
  resetView();
});
window.avatarAPI?.onThinking?.((payload) => {
  updateLiveThinking(payload?.text, payload?.active);
});

const SPEECH_ACTION_VERBS =
  "(?:smiles?|smirks?|giggles?|laughs?|chuckles?|sighs?|gasps?|blushes?|" +
  "pouts?|grins?|whispers?|murmurs?|purrs?|moans?|groans?|bites?|licks?|" +
  "kisses?|winks?|nods?|shakes?|tilts?|leans?|steps?|walks?|struts?|" +
  "turns?|twirls?|spins?|dances?|sways?|curtsies?|bows?|poses?|stretches?|" +
  "reaches?|grabs?|hugs?|pulls?|pushes?|slips?|hooks?|adjusts?|" +
  "unzips?|unbuttons?|removes?|strips?|undresses?|dresses?|wears?|" +
  "slides?|peels?|lifts?|trails?|brushes?|strokes?|" +
  "pats?|taps?|pokes?|tickles?|squeezes?|clenches?|shivers?|trembles?|" +
  "kneels?|crouches?|bends?|arches?|rolls?|glances?|stares?|" +
  "peeks?|watches?|stands?|sits?|lies?|lays?|crawls?|" +
  "climbs?)\\b";
const SPEECH_ACTION_ADVERBS =
  "(?:slowly|gently|softly|quietly|playfully|flirtatiously|seductively|" +
  "teasingly|shyly|carefully|deliberately|smoothly|eagerly|nervously|" +
  "bashfully|wickedly|hungrily|lovingly|tenderly|quickly|suddenly|" +
  "gracefully|sensually|cheekily|sheepishly|casually|dramatically)\\b";
const SPEECH_THIRD_ACTION_RE = new RegExp(
  `(?:^|(?<=[.!?]\\s))\\s*(?:(?:she|he|they|the\\s+(?:avatar|girl|woman|boy|man|model|character))` +
    `\\s+(?:${SPEECH_ACTION_ADVERBS}\\s+)?${SPEECH_ACTION_VERBS}[^.!?\\n]*(?:[.!?]+|$))`,
  "gis"
);
const SPEECH_NAMED_ACTION_RE = new RegExp(
  `(?:^|(?<=[.!?]\\s))\\s*` +
    `(?!(?:The|This|That|These|Those|There|Here|It|Its|A|An)\\b)` +
    `[A-Z][a-z]+(?:\\s+[A-Z][a-z]+)?\\s+` +
    `(?:${SPEECH_ACTION_ADVERBS}\\s+)?${SPEECH_ACTION_VERBS}[^.!?\\n]*(?:[.!?]+|$)`,
  "gm"
);
const SPEECH_LOWERCASE_ACTION_RE = new RegExp(
  `(?:^|(?<=\\n))\\s*(?:${SPEECH_ACTION_ADVERBS}\\s+)?${SPEECH_ACTION_VERBS}[^\\n]*(?:\\n|$)`,
  "gm"
);

function stripSpokenActionNarration(text) {
  let value = String(text || "");
  if (!value) return "";
  value = value.replace(SPEECH_THIRD_ACTION_RE, " ");
  value = value.replace(SPEECH_NAMED_ACTION_RE, (match) =>
    /["“”]/.test(match) ? match : " "
  );
  value = value.replace(SPEECH_LOWERCASE_ACTION_RE, (match) => {
    const trimmed = match.trim();
    if (trimmed.startsWith("I ") || trimmed.startsWith('"')) return match;
    return " ";
  });
  return value;
}

const SPEECH_REASONING_BLOCK_RE =
  /<\s*(?:think|thinking|reasoning|analysis|thought)\b[^>]*>[\s\S]*?(?:<\s*\/\s*(?:think|thinking|reasoning|analysis|thought)\s*>|$)/gi;

function stripReasoningBlocks(text) {
  return String(text || "").replace(SPEECH_REASONING_BLOCK_RE, " ");
}

function cleanSpeech(text) {
  // Spoken text omits roleplay/action spans written as **...**, *...* or
  // [...], plus unmarked third-person action narration, so the TTS never
  // reads out what the model is doing in third person.
  let value = stripReasoningBlocks(text || "")
    .replace(/\[\[(?:appearance|theme|scene|scenery|place|display|avatar|movement|action|move):[^\]]*\]\]/gi, " ")
    .replace(/\[\[\s*tool\s*:[^\]]*\]\]/gis, " ")
    .replace(/```[\s\S]*?```/g, " code block ")
    .replace(/`[^`]*`/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[\[[^\]]*\]\]/g, " ")
    .replace(/\*\*[\s\S]*?\*\*/g, " ")
    .replace(/(?<!\*)\*(?!\*)[^*\n]*\*(?!\*)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    // Emoji and ASCII emoticons must never be read aloud.
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D]+/gu, " ")
    .replace(
      /(?<!\w)(?:[:;=8xX][-^']?[)(\]\[dDpP/\\|*oO3<>]|<3+|\^_\^|:3)(?!\w)/g,
      " "
    )
    .replace(/[*_#>~|–—]+/g, " ")
    // A dash is a pause, not a word, and must not be read aloud.
    .replace(/-+/g, " ");
  value = stripSpokenActionNarration(value);
  return value.replace(/\s+/g, " ").trim();
}

// ── speech playback and real amplitude lip-sync ─────────────────────────────
// The main process synthesises a WAV (Pocket TTS or pico2wave) and hands it to
// the renderer. Playing it through WebAudio lets us read the actual signal level,
// so the mouth follows the voice instead of a guessed duration and closes as
// soon as the audio really stops.
let speechAudio = null;
let speechAudioCtx = null;
let speechAnalyser = null;
let speechAnalyserData = null;
let speechSource = null;
let speechPendingBubble = null;
let speechPendingText = "";
let speechReveal = null;
let speechReported = false;
let activeSpeechMessageId = "";
let speechCompletionReported = false;

function triggerCommand(payload) {
  try {
    window.avatarAPI?.triggerCommand?.(payload || {});
  } catch {
    /* ignore */
  }
}

function reportSpeechEndTrigger() {
  if (speechCompletionReported) return;
  speechCompletionReported = true;
  const messageId = activeSpeechMessageId;
  activeSpeechMessageId = "";
  triggerCommand({ kind: "speech-end", messageId });
}

function resetSpeechTracking() {
  activeSpeechMessageId = "";
  speechCompletionReported = false;
}

function reportSpeechState(speaking) {
  const next = Boolean(speaking);
  if (speechReported === next) return;
  speechReported = next;
  window.avatarAPI?.sendSpeechState?.(next);
}

function bubbleTextTarget(bubble) {
  if (!bubble) return null;
  return bubble.querySelector(".chattext") || bubble;
}

function setBubbleText(bubble, text) {
  const target = bubbleTextTarget(bubble);
  if (target) target.textContent = String(text || "");
}

function bubbleImageSource(value) {
  const src = String(value || "").trim();
  if (!src) return "";
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|svg\+xml|x-icon|tiff);base64,/i.test(src)) {
    return src;
  }
  // Shared transcript images are stored as absolute file paths; the viewer
  // renders them over file:// (webSecurity is off for the local viewer).
  if (src.startsWith("/") || /^[A-Za-z]:[\\/]/.test(src)) {
    return encodeURI("file://" + src.replace(/\\/g, "/"));
  }
  return "";
}

function appendBubbleImages(bubble, images) {
  if (!bubble || !Array.isArray(images) || !images.length) return;
  const list = images.map(bubbleImageSource).filter(Boolean);
  if (!list.length) return;
  let holder = bubble.querySelector(".chatimages");
  if (!holder) {
    holder = document.createElement("div");
    holder.className = "chatimages";
    bubble.appendChild(holder);
  }
  for (const src of list.slice(0, 8)) {
    const img = document.createElement("img");
    img.className = "chatimg";
    img.alt = "Image";
    img.src = src;
    holder.appendChild(img);
  }
}

function finishBubbleReveal() {
  if (!speechReveal) return;
  try {
    setBubbleText(speechReveal.bubble, speechReveal.text);
  } catch {
    /* bubble went away */
  }
  speechReveal = null;
}

function startBubbleReveal(bubble, text, starts, durationMs) {
  finishBubbleReveal();
  if (!bubble || !text) {
    if (bubble) setBubbleText(bubble, text || "");
    return;
  }
  const words = String(text).split(/\s+/).filter(Boolean);
  if (!words.length) {
    setBubbleText(bubble, text);
    return;
  }
  let times = null;
  if (Array.isArray(starts) && starts.length) {
    canUseStarts: {
      const timed = starts.filter((value) => Number.isFinite(Number(value)));
      if (!timed.length) break canUseStarts;
      times = words.map((_, index) => {
        const mapped = Math.min(
          timed.length - 1,
          Math.floor((index * timed.length) / words.length)
        );
        return Number(timed[mapped]);
      });
    }
  }
  if (!times && Number(durationMs) > 0) {
    times = words.map(
      (_, index) => (index / words.length) * Number(durationMs)
    );
  }
  speechReveal = {
    bubble,
    words,
    times,
    index: 0,
    text: String(text),
    startedAt: performance.now(),
  };
  setBubbleText(bubble, "");
  revealStep();
}

function revealStep() {
  const reveal = speechReveal;
  if (!reveal) return;
  // Advance on wall-clock time rather than relying on audio currentTime:
  // the bubble must finish revealing even when playback is delayed, muted,
  // or unavailable (e.g. no audio device in an offscreen viewer).
  const elapsed = performance.now() - reveal.startedAt;
  while (
    reveal.index < reveal.words.length &&
    (!reveal.times || elapsed >= reveal.times[reveal.index])
  ) {
    reveal.index += 1;
  }
  setBubbleText(reveal.bubble, reveal.words.slice(0, reveal.index).join(" "));
  if (chatlog) chatlog.scrollTop = chatlog.scrollHeight;
  if (reveal.index < reveal.words.length) {
    requestAnimationFrame(revealStep);
  }
}

function speechIsActive() {
  return Boolean(speechAudio && !speechAudio.paused && !speechAudio.ended);
}

function speechAmplitude() {
  if (!speechAnalyser || !speechAnalyserData) return 0;
  speechAnalyser.getByteTimeDomainData(speechAnalyserData);
  let sum = 0;
  for (let index = 0; index < speechAnalyserData.length; index += 1) {
    const value = (speechAnalyserData[index] - 128) / 128;
    sum += value * value;
  }
  return Math.sqrt(sum / speechAnalyserData.length);
}

function resetMouth() {
  mouthOpen = 0;
  if (vrm && vrm.expressionManager) {
    try {
      setExpression("aa", 0);
      setExpression("ih", 0);
      setExpression("ou", 0);
    } catch {
      /* ignore */
    }
  }
}

function stopSpeechAudio() {
  if (speechAudio) {
    try {
      speechAudio.pause();
    } catch {
      /* ignore */
    }
    speechAudio.onended = null;
    speechAudio.onerror = null;
    speechAudio.src = "";
    speechAudio = null;
  }
  if (speechSource) {
    try {
      speechSource.disconnect();
    } catch {
      /* ignore */
    }
    speechSource = null;
  }
  if (speechAnalyser) {
    try {
      speechAnalyser.disconnect();
    } catch {
      /* ignore */
    }
    speechAnalyser = null;
  }
  speechAnalyserData = null;
}

function endSpeech(notifyMain = false, completed = false) {
  speechPendingBubble = null;
  speechPendingText = "";
  directionTimeline = null;
  stopSpeechAudio();
  finishBubbleReveal();
  resetMouth();
  reportSpeechState(false);
  if (completed) {
    reportSpeechEndTrigger();
  } else if (notifyMain) {
    resetSpeechTracking();
  }
  if (notifyMain) window.avatarAPI?.stopSpeaking?.();
}

function stopSpeech() {
  cancelDirectionFallback();
  pendingDirectionPlan = null;
  pendingResponseMood = "";
  directionTimeline = null;
  resetSpeechTracking();
  endSpeech(true);
}

function ensureAudioContext() {
  if (!speechAudioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    speechAudioCtx = new Ctx();
  }
  if (speechAudioCtx.state === "suspended") {
    speechAudioCtx.resume().catch(() => {});
  }
  return speechAudioCtx;
}

async function playSpeechAudio(payload) {
  if (!payload || !payload.data) return;
  const revealBubble = speechPendingBubble;
  const revealText = speechPendingText;
  // Only replace local audio here; telling the main process to stop would
  // cancel the very clip that just arrived. endSpeech() also clears the
  // pending reveal references, so they were captured above.
  endSpeech(false);
  const ctx = ensureAudioContext();
  if (!ctx) {
    // No WebAudio: still reveal the text/actions instead of leaving the
    // reply bubble blank.
    cancelDirectionFallback();
    const waiting = pendingDirectionPlan;
    pendingDirectionPlan = null;
    applyPendingResponseMood();
    if (waiting) {
      for (const event of waiting.events) {
        applyDirectionSegment(event, waiting.meta || {});
      }
    }
    if (revealBubble) animateBubble(revealBubble, revealText);
    reportSpeechEndTrigger();
    return;
  }
  try {
    await ctx.resume();
  } catch {
    /* ignore */
  }
  const audio = new Audio(`data:audio/wav;base64,${payload.data}`);
  audio.preload = "auto";
  speechAudio = audio;
  if (revealBubble) {
    startBubbleReveal(
      revealBubble,
      revealText,
      payload.words,
      payload.durationMs
    );
  }
  try {
    speechSource = ctx.createMediaElementSource(audio);
    speechAnalyser = ctx.createAnalyser();
    speechAnalyser.fftSize = 1024;
    speechAnalyser.smoothingTimeConstant = 0.3;
    speechAnalyserData = new Uint8Array(speechAnalyser.fftSize);
    speechSource.connect(speechAnalyser);
    speechAnalyser.connect(ctx.destination);
  } catch {
    // Without WebAudio analysis we can still hear the reply.
    audio.onended = () => endSpeech(false, true);
    audio.onerror = () => endSpeech(false, true);
    try {
      await audio.play();
      reportSpeechState(true);
      applyPendingResponseMood();
      startDirectionTimeline(payload.words, payload.durationMs);
    } catch {
      endSpeech(false, true);
    }
    return;
  }
  audio.onended = () => endSpeech(false, true);
  audio.onerror = () => endSpeech(false, true);
  try {
    await audio.play();
  } catch {
    if (revealBubble) animateBubble(revealBubble, revealText);
    endSpeech(false);
    return;
  }
  reportSpeechState(true);
  applyPendingResponseMood();
  // Only start the schedule once the WAV is actually playing so a slow decode
  // does not fire actions ahead of the voice.
  startDirectionTimeline(payload.words, payload.durationMs);
}

// The avatar drops its mouth blendshapes as soon as speech actually ends.
window.avatarAPI?.onAudioStop?.(() => endSpeech(false));
window.avatarAPI?.onStopSpeech?.(() => stopSpeech());
window.avatarAPI?.onPlayAudio?.((payload) => playSpeechAudio(payload));

function canSpeakOwnMessages() {
  // The viewer's own composer bubbles should be spoken when either the
  // avatar voice or the Chat voice is enabled. Mirrored Chat bubbles still
  // use ttsEnabled only, so the two surfaces never speak over each other.
  return ttsEnabled || chatTtsEnabled;
}

function speakText(text, bubble = null, meta = {}) {
  if (PREVIEW || !canSpeakOwnMessages()) return;
  const clean = cleanSpeech(text);
  const messageId = String(meta?.messageId || "");
  if (!clean) {
    // The reply may contain only action text. Apply its triggers now because
    // there is no spoken wording to pass first.
    const plan = pendingDirectionPlan;
    pendingDirectionPlan = null;
    activeSpeechMessageId = messageId;
    speechCompletionReported = false;
    applyPendingResponseMood();
    if (plan) {
      for (const event of plan.events) {
        applyDirectionSegment(event, plan.meta || meta || {});
      }
    }
    if (bubble) setBubbleText(bubble, visibleChatText(text) || String(text || ""));
    reportSpeechEndTrigger();
    return;
  }
  // Stop the previous clip without dropping the direction plan that was just
  // queued for this reply.
  directionTimeline = null;
  cancelDirectionFallback();
  endSpeech(true);
  activeSpeechMessageId = messageId;
  speechCompletionReported = false;
  // The visible text may differ from the spoken text (Markdown markers and
  // avatar directives are removed for speech). Reveal the visible words as
  // the audio advances so the caption follows the voice.
  if (bubble) {
    speechPendingBubble = bubble;
    speechPendingText = visibleChatText(text) || String(text || "");
  } else {
    speechPendingBubble = null;
    speechPendingText = "";
  }
  // Synthesis and playback live in the main process so the same engine,
  // voice and mouth data are used in every avatar mode.
  window.avatarAPI?.speak?.(clean);
  // If no WAV arrives (engine missing, synthesis failed or the backend was
  // slow), still show the reply text and play its body language instead of
  // leaving the finished bubble blank behind the thinking bubble.
  cancelDirectionFallback();
  const waiting = pendingDirectionPlan;
  if (bubble || waiting) {
    directionFallbackTimer = setTimeout(() => {
      directionFallbackTimer = null;
      if (waiting && pendingDirectionPlan !== waiting) return;
      if (waiting) pendingDirectionPlan = null;
      const pendingBubble = speechPendingBubble;
      const pendingText = speechPendingText;
      speechPendingBubble = null;
      speechPendingText = "";
      applyPendingResponseMood();
      if (waiting) {
        for (const event of waiting.events) {
          applyDirectionSegment(event, waiting.meta || meta || {});
        }
      }
      if (pendingBubble) animateBubble(pendingBubble, pendingText);
      reportSpeechEndTrigger();
    }, 2500);
  }
}

// ── shared chat bar and conversation-grip interactions ─────────────────────
const chatbar = document.getElementById("chatbar");
const chatform = document.getElementById("chatform");
const chatinput = document.getElementById("chatinput");
const chatsend = document.getElementById("chatsend");
const chatlog = document.getElementById("chatlog");
const chatbuild = document.getElementById("chatbuild");
const chatfile = document.getElementById("chatfile");
const chattokens = document.getElementById("chattokens");
const chatgrip = document.getElementById("chatgrip");
const chatHide = document.getElementById("chathide");
const chatExpand = document.getElementById("chatexpand");
const chatClear = document.getElementById("chatclear");
const chatEmpty = document.getElementById("chatempty");
document.addEventListener("visibilitychange", () => {
  notifyChatboxVisibility(true);
  if (!document.hidden) refreshChatHistory();
});
chatbar?.addEventListener("transitionend", () => notifyChatboxVisibility());
notifyChatboxVisibility(true);
let chatboxVisibilityTimer = setInterval(() => {
  if (!document.hidden) notifyChatboxVisibility();
}, 1000);
const chatHistory = [];
const shownChatIds = new Set();
let chatBusy = false;
let chatInitialized = false;
let buildMode = false;
let pendingFiles = [];
let chatTokensUsed = 0;
let chatResizeState = null;
let chatHoldTimer = null;
let chatExpanded = false;
const CHAT_HEIGHT_KEY = "rosark-chatbox-height";
const CHAT_HIDDEN_KEY = "rosark-chatbox-hidden";

function updateChatTokenDisplay() {
  if (!chattokens) return;
  const count = Math.max(0, Math.round(Number(chatTokensUsed) || 0));
  chattokens.textContent = `Tokens used: ${count.toLocaleString()}`;
}

function addChatTokens(usage) {
  if (!usage || typeof usage !== "object") return;
  let total = Math.max(0, Number(usage.total_tokens || 0) || 0);
  if (!total) {
    total =
      Math.max(0, Number(usage.prompt_tokens || 0) || 0) +
      Math.max(0, Number(usage.completion_tokens || 0) || 0);
  }
  if (!total) return;
  chatTokensUsed += total;
  updateChatTokenDisplay();
}

function updateChatFileButton() {
  if (!chatfile) return;
  const count = pendingFiles.length;
  const names = pendingFiles.map((path) => String(path).split(/[\\/]/).pop());
  if (count) {
    chatfile.classList.add("has-files");
    chatfile.dataset.count = String(count);
    chatfile.title = `Attached (${count}): ${names.join(", ")}`;
    chatfile.setAttribute("aria-label", `Attached files (${count})`);
  } else {
    chatfile.classList.remove("has-files");
    delete chatfile.dataset.count;
    chatfile.title = "Attach images or files to your next message";
    chatfile.setAttribute("aria-label", "Add file");
  }
}

function setChatSendMode(stopping) {
  if (!chatsend) return;
  const icon = chatsend.querySelector("use");
  const href = stopping ? "#icon-stop" : "#icon-send";
  if (icon) icon.setAttribute("href", href);
  chatsend.classList.toggle("stop", stopping);
  chatsend.title = stopping
    ? "Stop generating"
    : "Send the message (Ctrl+Enter)";
  chatsend.setAttribute("aria-label", stopping ? "Stop generating" : "Send");
}

chatfile?.addEventListener("click", async (event) => {
  event.preventDefault();
  event.stopPropagation();
  try {
    const result = await window.avatarAPI?.pickFiles?.();
    const paths = Array.isArray(result?.paths) ? result.paths : [];
    for (const raw of paths) {
      const path = String(raw || "").trim();
      if (!path || pendingFiles.includes(path)) continue;
      pendingFiles.push(path);
      if (pendingFiles.length >= 8) break;
    }
    pendingFiles = pendingFiles.slice(0, 8);
    updateChatFileButton();
    updateComposerHover();
  } catch (error) {
    if (chatfile) chatfile.title = String(error?.message || error);
  }
});

function setBuildMode(enabled) {
  buildMode = Boolean(enabled);
  if (chatbuild) {
    chatbuild.classList.toggle("active", buildMode);
    chatbuild.setAttribute("aria-pressed", buildMode ? "true" : "false");
    const use = chatbuild.querySelector("use");
    if (use) {
      use.setAttribute(
        "href",
        buildMode ? "#icon-conversation" : "#icon-build"
      );
    }
    chatbuild.title = buildMode
      ? "Chat mode — click to disable build mode and return to regular chat"
      : "Build mode — plan, edit and run tools in this conversation";
  }
  syncChatInputPlaceholder();
}

function syncChatInputPlaceholder() {
  if (!chatinput) return;
  const narrow = Math.max(0, Number(window.innerWidth) || 0) < 360;
  if (narrow) {
    chatinput.placeholder = buildMode
      ? "Describe changes…"
      : "Ask anything…";
    return;
  }
  chatinput.placeholder = buildMode
    ? "Describe what to build or fix…   Ctrl+Enter to send"
    : "Ask anything…   Ctrl+Enter to send";
}

chatbuild?.addEventListener("click", async () => {
  const next = !buildMode;
  setBuildMode(next);
  try {
    const result = await window.avatarAPI?.setBuildMode?.(next);
    if (result && result.ok === false) setBuildMode(!next);
  } catch {
    setBuildMode(!next);
  }
});

function computeChatboxVisibility() {
  if (PREVIEW || MODE === "offscreen" || document.hidden) return false;
  if (!chatbar) return false;
  const barStyle = getComputedStyle(chatbar);
  if (
    barStyle.display === "none" ||
    barStyle.visibility === "hidden" ||
    Number(barStyle.opacity) < 0.05
  ) {
    return false;
  }
  const logVisible = Boolean(chatlog && !chatlog.hidden);
  let formVisible = false;
  if (chatform) {
    const formStyle = getComputedStyle(chatform);
    const rect = chatform.getBoundingClientRect();
    formVisible =
      formStyle.display !== "none" &&
      formStyle.visibility !== "hidden" &&
      Number(formStyle.opacity) >= 0.05 &&
      rect.width > 0 &&
      rect.height > 0;
  }
  return Boolean(logVisible || formVisible);
}

function notifyChatboxVisibility(force = false) {
  const visible = computeChatboxVisibility();
  if (!force && visible === lastChatboxVisibleSent) return;
  lastChatboxVisibleSent = visible;
  try {
    window.avatarAPI?.setChatboxVisible?.(visible);
  } catch {
    /* visibility reporting is best effort */
  }
}

function composerShouldStayVisible() {
  if (!composerHoverEnabled) return true;
  if (chatBusy) return true;
  if (document.activeElement === chatinput) return true;
  if (String(chatinput?.value || "").trim()) return true;
  return false;
}

function updateComposerHover(x = composerPointer?.x, y = composerPointer?.y) {
  if (x === undefined || y === undefined) {
    composerPointer = null;
  } else {
    composerPointer = { x, y };
  }
  if (!composerHoverEnabled || MODE !== "window") return;
  let inside = false;
  if (chatform && x !== undefined && y !== undefined) {
    const rects = [chatform.getBoundingClientRect()];
    const tools = document.getElementById("chattools");
    if (tools && getComputedStyle(tools).display !== "none") {
      rects.push(tools.getBoundingClientRect());
    }
    inside = rects.some(
      (rect) =>
        rect.width > 0 &&
        rect.height > 0 &&
        x >= rect.left &&
        x <= rect.right &&
        y >= rect.top &&
        y <= rect.bottom
    );
  }
  composerVisible = inside || composerShouldStayVisible();
  document.body.classList.toggle("composer-visible", composerVisible);
  notifyChatboxVisibility();
}

function setComposerHoverEnabled(enabled) {
  composerHoverEnabled = Boolean(enabled) && MODE === "window";
  document.body.classList.toggle("composer-hover", composerHoverEnabled);
  if (!composerHoverEnabled) {
    composerVisible = true;
    document.body.classList.remove("composer-visible");
  } else {
    updateComposerHover();
  }
  notifyChatboxVisibility();
}

function isGripRevealTarget(target) {
  // In-chat the hold line is deliberately hover-only: transcript hovering or
  // keyboard focus should not reveal it.
  return target instanceof Element && Boolean(target.closest("#chatgrip"));
}

chatbar?.addEventListener("pointerover", (event) => {
  // Orbiting the avatar must never reveal the hold line, even when the
  // pointer crosses the grip band while the button is held down. A hidden
  // conversation has no hold line at all.
  if (
    chatHidden ||
    document.body.classList.contains("avatar-dragging") ||
    event.buttons
  ) {
    return;
  }
  if (isGripRevealTarget(event.target)) {
    chatbar.classList.add("chatgrip-visible");
  }
});
chatbar?.addEventListener("pointerout", (event) => {
  if (!chatResizeState && !isGripRevealTarget(event.relatedTarget)) {
    chatbar.classList.remove("chatgrip-visible");
  }
});
chatbar?.addEventListener("pointerleave", () => {
  if (!chatResizeState) chatbar.classList.remove("chatgrip-visible");
});

// Only the scrollbar strip of the transcript is a pointer target. Empty
// transcript space, the gaps between bubbles and invisible message rows stay
// click-through so the avatar can still be orbited or panned there in the
// separate window and in the GTK in-chat stage. Bubbles themselves opt back
// in through .chatmsg/.chatthinking so their text stays selectable.
function chatScrollbarHit(x, y) {
  if (!chatlog || chatlog.hidden) return false;
  const rect = chatlog.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
    return false;
  }
  if (chatlog.scrollHeight <= chatlog.clientHeight + 1) return false;
  const measured = Math.round(chatlog.offsetWidth - chatlog.clientWidth);
  const cssWidth = parseFloat(
    getComputedStyle(chatlog).getPropertyValue("--chat-scrollbar-width")
  );
  const width = Math.max(
    8,
    Number.isFinite(measured) && measured > 0 ? measured : 0,
    Number.isFinite(cssWidth) ? cssWidth : 0,
    10
  );
  return x >= rect.right - width;
}

function updateChatScrollHover(x, y, buttons = 0) {
  if (!chatlog) return;
  const rect = chatlog.getBoundingClientRect();
  const within =
    !chatlog.hidden &&
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.left &&
    x <= rect.right &&
    y >= rect.top &&
    y <= rect.bottom;
  // Keep the scrollbar interactive while its thumb is being dragged, even if
  // the pointer briefly leaves the narrow strip.
  const holding =
    within &&
    Boolean(buttons) &&
    chatlog.classList.contains("scroll-active");
  chatlog.classList.toggle(
    "scroll-active",
    Boolean(within && (chatScrollbarHit(x, y) || holding))
  );
}

function clearChatScrollHover() {
  chatlog?.classList.remove("scroll-active");
}

window.addEventListener(
  "pointermove",
  (event) => {
    updateChatScrollHover(event.clientX, event.clientY, event.buttons);
    updateComposerHover(event.clientX, event.clientY);
  },
  true
);
window.addEventListener(
  "pointerup",
  (event) => updateChatScrollHover(event.clientX, event.clientY, 0),
  true
);
window.addEventListener(
  "pointercancel",
  (event) => updateChatScrollHover(event.clientX, event.clientY, 0),
  true
);
// Leaving the document clears hover-only controls immediately. Electron
// delivers leave notifications to the document root rather than Window.
document.documentElement.addEventListener("pointerleave", () => {
  clearChatScrollHover();
  updateComposerHover(-1, -1);
});
document.addEventListener("mouseleave", () => {
  updateComposerHover(-1, -1);
});
window.addEventListener("pointerleave", () => {
  clearChatScrollHover();
  updateComposerHover(-1, -1);
});
window.addEventListener("blur", () => {
  clearChatScrollHover();
  updateComposerHover(-1, -1);
});
window.addEventListener("resize", () => {
  applySavedChatHeight();
  updateComposerHover();
});

chatinput?.addEventListener("focus", () => updateComposerHover());
chatinput?.addEventListener("blur", () => updateComposerHover());
chatinput?.addEventListener("input", () => updateComposerHover());
chatform?.addEventListener("focusin", () => updateComposerHover());
chatform?.addEventListener("focusout", () => updateComposerHover());

// Match the GTK composer shortcut so Ctrl+Enter sends from the viewer chat
// box in the separate avatar window as the placeholder promises.
chatinput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    chatform?.requestSubmit();
  }
});

function syncChatLayoutMetrics() {
  if (!chatform) return;
  if (MODE === "embed" || MODE === "offscreen") return;
  const height = Math.round(chatform.getBoundingClientRect().height || 0);
  const tools = document.getElementById("chattools");
  const toolsInsideForm = Boolean(tools && chatform.contains(tools));
  const toolsHeight =
    tools && !toolsInsideForm && getComputedStyle(tools).display !== "none"
      ? Math.round(tools.getBoundingClientRect().height || 0)
      : 0;
  if (height > 0) {
    document.documentElement.style.setProperty(
      "--chatbox-space",
      `${height + toolsHeight + 12}px`
    );
  } else {
    document.documentElement.style.removeProperty("--chatbox-space");
  }
}

function maxChatLogHeight() {
  const viewportHeight = Math.max(0, Math.floor(window.innerHeight || 0));
  if (!viewportHeight) return 0;
  const embedded = MODE === "embed" || MODE === "offscreen";
  const style = chatbar ? getComputedStyle(chatbar) : null;
  let bottom = style ? parseFloat(style.bottom) : NaN;
  if (!Number.isFinite(bottom)) bottom = embedded ? 54 : 12;
  let gap = style ? parseFloat(style.rowGap || style.gap || "") : NaN;
  if (!Number.isFinite(gap)) gap = 8;
  const topRow = chatbar?.querySelector(".chatbar-top") || null;
  const measuredToolbar = topRow
    ? topRow.getBoundingClientRect().height || 0
    : 0;
  const toolbarHeight = measuredToolbar > 0 ? measuredToolbar : 24;
  const safeTop = embedded ? Math.max(0, chromeInsetTop) : 0;
  // bottom is the real CSS anchor (including the GTK composer inset in-chat);
  // the transcript is a border-box so its padding for the chat box is included.
  const cap =
    viewportHeight - bottom - safeTop - toolbarHeight - gap - 8;
  return Math.max(0, Math.floor(cap));
}

function applySavedChatHeight() {
  if (!chatlog || chatExpanded) return;
  syncChatLayoutMetrics();
  let savedHeight = 0;
  try {
    savedHeight = parseInt(localStorage.getItem(CHAT_HEIGHT_KEY) || "", 10) || 0;
  } catch {
    savedHeight = 0;
  }
  const cap = maxChatLogHeight();
  if (cap <= 0) {
    chatlog.style.height = "";
    chatlog.style.maxHeight = "0px";
    return;
  }
  if (savedHeight > 0) {
    const minHeight = Math.min(64, cap);
    const clamped = Math.max(minHeight, Math.min(savedHeight, cap));
    chatlog.style.height = `${clamped}px`;
    chatlog.style.maxHeight = `${clamped}px`;
    return;
  }
  // No saved drag height: keep the stock conversational footprint (34vh, or
  // 44vh when embedded / minimized) but never taller than the viewport minus
  // the floating header, toolbar and composer leaves available.
  const embedded = MODE === "embed" || MODE === "offscreen";
  const fraction =
    embedded || document.body.classList.contains("program-minimized")
      ? 0.44
      : 0.34;
  const preferred = Math.floor(
    Math.max(0, window.innerHeight || 0) * fraction
  );
  chatlog.style.height = "";
  chatlog.style.maxHeight = `${Math.max(0, Math.min(cap, preferred))}px`;
}

function setToolbarIcon(button, iconId) {
  const use = button?.querySelector("use");
  if (use) use.setAttribute("href", `#${iconId}`);
}

function setChatExpanded(expanded) {
  chatExpanded = Boolean(expanded);
  document.body.classList.toggle("chat-expanded", chatExpanded);
  if (chatExpand) {
    setToolbarIcon(chatExpand, chatExpanded ? "icon-collapse" : "icon-expand");
    chatExpand.title = chatExpanded
      ? "Restore the normal conversation size"
      : "Expand conversation to fill the stage";
    chatExpand.setAttribute(
      "aria-label",
      chatExpanded ? "Restore conversation" : "Expand conversation"
    );
  }
  notifyChatboxVisibility();
  if (!chatlog) return;
  if (chatExpanded) {
    if (chatHidden) setChatHidden(false);
    chatlog.style.height = "";
    chatlog.style.maxHeight = "none";
    chatlog.scrollTop = chatlog.scrollHeight;
    return;
  }
  applySavedChatHeight();
}

function setChatHidden(hidden) {
  chatHidden = Boolean(hidden);
  if (chatlog) chatlog.hidden = chatHidden;
  document.body.classList.toggle("chat-hidden", chatHidden);
  syncChatLayoutMetrics();
  applySavedChatHeight();
  if (chatHidden) {
    if (chatHoldTimer) {
      clearTimeout(chatHoldTimer);
      chatHoldTimer = null;
    }
    chatResizeState = null;
    chatbar?.classList.remove("chatgrip-visible");
  }
  updateComposerHover();
  if (chatHide) {
    setToolbarIcon(chatHide, chatHidden ? "icon-show" : "icon-hide");
    chatHide.title = chatHidden ? "Show conversation" : "Hide conversation";
    chatHide.setAttribute(
      "aria-label",
      chatHidden ? "Show conversation" : "Hide conversation"
    );
  }
  try {
    localStorage.setItem(CHAT_HIDDEN_KEY, chatHidden ? "1" : "0");
  } catch {
    /* storage may be unavailable */
  }
  window.avatarAPI?.setChatHidden?.(chatHidden);
  notifyChatboxVisibility();
}

function resetChatLayout() {
  try {
    localStorage.removeItem(CHAT_HEIGHT_KEY);
  } catch {
    /* storage may be unavailable */
  }
  if (chatExpanded) setChatExpanded(false);
  if (chatlog) {
    chatlog.style.height = "";
    chatlog.scrollTop = chatlog.scrollHeight;
  }
  applySavedChatHeight();
}

window.avatarAPI?.onResetLayout?.(() => resetChatLayout());

try {
  const savedHidden = localStorage.getItem(CHAT_HIDDEN_KEY);
  if (savedHidden === "1") chatHidden = true;
  if (chatlog && chatHidden) chatlog.hidden = true;
  document.body.classList.toggle("chat-hidden", chatHidden);
  applySavedChatHeight();
} catch {
  /* storage may be unavailable */
}

if (chatHide) {
  setToolbarIcon(chatHide, chatHidden ? "icon-show" : "icon-hide");
  chatHide.title = chatHidden ? "Show conversation" : "Hide conversation";
  chatHide.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setChatHidden(!chatHidden);
  });
}

chatClear?.addEventListener("pointerdown", (event) =>
  event.stopPropagation()
);
chatClear?.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  clearChatConversation();
});

chatExpand?.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  setChatExpanded(!chatExpanded);
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && chatExpanded) {
    setChatExpanded(false);
    event.preventDefault();
  }
});

function beginChatResize(event) {
  if (!chatgrip || !chatlog || event.button !== 0 || chatHidden) return false;
  const rect = chatgrip.getBoundingClientRect();
  const withinGrip =
    event.target === chatgrip || chatgrip.contains(event.target) ||
    (event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top - 3 && event.clientY <= rect.bottom + 3);
  if (!withinGrip) return false;

  event.preventDefault();
  event.stopPropagation();
  chatbar?.classList.add("chatgrip-visible");
  chatResizeState = {
    startY: event.clientY,
    startHeight: chatlog.getBoundingClientRect().height,
  };
  if (chatHoldTimer) clearTimeout(chatHoldTimer);
  chatHoldTimer = setTimeout(() => {
    chatHoldTimer = null;
    // Press and hold the grip to toggle between the normal transcript height
    // and a full-stage / full-window conversation. Moving the pointer first
    // cancels this timer and resizes the transcript instead.
    setChatExpanded(!chatExpanded);
  }, 450);
  // Native-window pointer capture works reliably. In embedded mode the mouse
  // is synthesized by GTK, so capture can cancel the drag when GTK sends its
  // next move; use the window-level tracking installed below instead.
  if (!document.body.classList.contains("embed-mode")) {
    try {
      chatgrip.setPointerCapture(event.pointerId);
    } catch {
      /* window-level pointer tracking remains active if capture is unavailable */
    }
  }
  return true;
}

function gripShown() {
  if (chatHidden) return false;
  return (
    Boolean(chatbar?.classList.contains("chatgrip-visible")) ||
    Boolean(chatgrip?.matches(":hover"))
  );
}

function gripPress(event) {
  if (event.button === 0 && gripShown()) {
    beginChatResize(event);
    return;
  }
  // The line is invisible, or the press came from the middle/right button.
  // Never capture it: start an avatar orbit/pan instead.
  startAvatarDrag(event);
}

chatgrip?.addEventListener("pointerdown", gripPress);
// Some GTK/Electron offscreen combinations retarget injected pointer-downs to
// the canvas. Catch presses on the grip's actual bounds before avatar controls
// can interpret them as an orbit gesture.
window.addEventListener("pointerdown", (event) => {
  if (chatHidden || event.target === chatgrip || chatgrip?.contains(event.target)) return;
  // In embedded mode GTK may retarget the injected press at the canvas. Hit
  // test the real element so only a visible grip starts a resize and an
  // avatar drag nearby is left alone.
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  if (hit === chatgrip || chatgrip?.contains(hit)) {
    gripPress(event);
  }
}, true);

chatgrip?.addEventListener("dblclick", (event) => {
  event.preventDefault();
  setChatExpanded(!chatExpanded);
});

function moveChatResize(event) {
  if (!chatResizeState) return;
  event.preventDefault();
  event.stopPropagation();
  if (chatHoldTimer) {
    clearTimeout(chatHoldTimer);
    chatHoldTimer = null;
  }
  if (!chatlog) return;
  if (chatExpanded) setChatExpanded(false);
  const cap = Math.max(0, maxChatLogHeight());
  const floor = Math.min(64, cap);
  const next = Math.max(
    floor,
    Math.min(
      cap,
      chatResizeState.startHeight + (chatResizeState.startY - event.clientY)
    )
  );
  const height = `${Math.round(next)}px`;
  chatlog.style.height = height;
  chatlog.style.maxHeight = height;
  chatlog.scrollTop = chatlog.scrollHeight;
}

// Track the drag at window level as well as through pointer capture. Embedded
// mouse events are synthesized by GTK, and capture can be lost when the
// pointer leaves the six-pixel grip while the user is dragging it.

function endChatResize(event) {
  if (chatResizeState) {
    event.preventDefault();
    event.stopPropagation();
  }
  if (chatHoldTimer) {
    clearTimeout(chatHoldTimer);
    chatHoldTimer = null;
  }
  if (!chatResizeState) return;
  chatResizeState = null;
  if (!isGripRevealTarget(document.elementFromPoint(event.clientX, event.clientY))) {
    chatbar?.classList.remove("chatgrip-visible");
  }
  if (chatlog) {
    try {
      localStorage.setItem(
        CHAT_HEIGHT_KEY,
        String(Math.round(chatlog.getBoundingClientRect().height))
      );
    } catch {
      /* ignore */
    }
  }
  try {
    chatgrip?.releasePointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
}

window.addEventListener("pointermove", moveChatResize, true);
window.addEventListener("pointerup", endChatResize, true);
window.addEventListener("pointercancel", endChatResize, true);

const VIEWER_TOOL_NAMES =
  "run|read|write|edit|list|glob|grep|web_fetch|read_image|sessions_list|" +
  "session_read|session_prompt|model_status|avatar_look|" +
  "mcp__[A-Za-z0-9_]+";
const VIEWER_TOOL_ALIAS_NAMES =
  VIEWER_TOOL_NAMES +
  "|run_command|run_cmd|run_shell|exec|execute|bash|shell|terminal|cmd|" +
  "command|read_file|open_file|cat|write_file|edit_file|list_dir|ls|" +
  "search|find|fetch|status|look";
const VIEWER_TOOL_SET = new Set(VIEWER_TOOL_ALIAS_NAMES.split("|"));
const VIEWER_TOOL_XML_RE =
  /<\s*(?:tool_call|tool-call|function_call|function-call)\b[^>]*>[\s\S]*?<\s*\/\s*(?:tool_call|tool-call|function_call|function-call)\s*>/gi;
const VIEWER_TOOL_FENCE_RE =
  /```(?:tool|tool[_-]?call|function)\s*\n[\s\S]*?```/gi;
const VIEWER_TOOL_JSON_FENCE_RE = /```json\s*\n([\s\S]*?)```/gi;
const VIEWER_TOOL_CALL_LINE_RE = new RegExp(
  `^[ \\t]*(?:(?:tool|function|call)(?:\\s+call)?\\s*:\\s*)?(?:functions?\\.)?(?:${VIEWER_TOOL_ALIAS_NAMES})\\s*\\([^\\n]*\\)[ \\t]*$`,
  "gim"
);
const VIEWER_FUNCTION_CALL_RE = new RegExp(
  `\\bfunctions?\\.(?:${VIEWER_TOOL_ALIAS_NAMES})\\s*\\([^\\n]*?\\)(?=\\s|$)`,
  "gi"
);
const VIEWER_LABELED_CALL_RE = new RegExp(
  `\\b(?:tool|function|call)(?:\\s+call)?\\s*:\\s*(?:functions?\\.)?(?:${VIEWER_TOOL_ALIAS_NAMES})\\s*\\([^)\\n]*\\)`,
  "gi"
);
const VIEWER_TOOL_MARKER_RE =
  /\[\/?TOOL_CALLS\]|<\|python_tag\|>|<\|tool_calls?(?:_begin|_end)?\|>|<\|eom_id\|>/gi;
const VIEWER_TOOL_MISTRAL_RE =
  /^\[TOOL_CALLS\]\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:\[CALL_ID\]\s*[A-Za-z0-9_-]*\s*)?\[ARGS\]\s*/i;
const VIEWER_TOOL_ALIASES = {
  run_command: "run",
  run_cmd: "run",
  run_shell: "run",
  exec: "run",
  execute: "run",
  bash: "run",
  shell: "run",
  terminal: "run",
  cmd: "run",
  command: "run",
  read_file: "read",
  open_file: "read",
  cat: "read",
  write_file: "write",
  edit_file: "edit",
  list_dir: "list",
  ls: "list",
  search: "grep",
  find: "glob",
  fetch: "web_fetch",
  status: "model_status",
  look: "avatar_look",
};
const VIEWER_TOOL_SET_CANONICAL = new Set(VIEWER_TOOL_NAMES.split("|"));
const VIEWER_TOOL_NO_ARG = new Set(["model_status", "avatar_look", "sessions_list"]);
const VIEWER_TOOL_CALL_KEYS = new Set([
  "name",
  "tool",
  "function",
  "args",
  "arguments",
  "parameters",
  "input",
  "id",
  "type",
  "index",
  "call_id",
  "tool_call_id",
]);

function viewerAgentToolName(name) {
  let key = String(name || "").trim().toLowerCase().replace(/-/g, "_");
  for (const prefix of ["functions.", "function.", "tools.", "tool."]) {
    if (key.startsWith(prefix)) {
      key = key.slice(prefix.length);
      break;
    }
  }
  if (Object.prototype.hasOwnProperty.call(VIEWER_TOOL_ALIASES, key)) {
    key = VIEWER_TOOL_ALIASES[key];
  }
  if (/^mcp__[a-z0-9_]+$/.test(key)) return key;
  return VIEWER_TOOL_SET_CANONICAL.has(key) ? key : "";
}

function viewerStrictCalls(value) {
  let items = value;
  if (
    items &&
    !Array.isArray(items) &&
    typeof items === "object" &&
    Array.isArray(items.tool_calls) &&
    Object.keys(items).every((key) => ["tool_calls", "content", "role"].includes(key))
  ) {
    items = items.tool_calls;
  }
  if (!Array.isArray(items)) items = [items];
  if (!items.length || items.length > 8) return [];
  const calls = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    if (!Object.keys(item).every((key) => VIEWER_TOOL_CALL_KEYS.has(key))) return [];
    let source = item;
    let rawName;
    if (item.function && typeof item.function === "object") {
      source = item.function;
      rawName = item.function.name;
    } else {
      rawName = item.name || item.tool || item.function;
    }
    if (typeof rawName !== "string") return [];
    const name = viewerAgentToolName(rawName);
    if (!name) return [];
    const argKey = ["arguments", "args", "parameters", "input"].find((key) =>
      Object.prototype.hasOwnProperty.call(source, key)
    );
    let args = {};
    if (argKey === undefined) {
      if (!VIEWER_TOOL_NO_ARG.has(rawName.trim().toLowerCase())) return [];
    } else {
      args = source[argKey];
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          return [];
        }
      }
      if (args === null || args === undefined) args = {};
      if (typeof args !== "object" || Array.isArray(args)) return [];
    }
    calls.push([name, args]);
  }
  return calls;
}

function viewerJsonEnd(text, start) {
  if (text[start] !== "{" && text[start] !== "[") return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return index + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function viewerFenceMask(text) {
  const value = String(text || "");
  const lines = value.match(/[^\n]*\n|[^\n]+$/g) || [];
  const mask = [];
  const ranges = [];
  const openRe = /^ {0,3}(`{3,})[ \t]*([^\n`]*)\r?\n?$/;
  let index = 0;
  let offset = 0;
  while (index < lines.length) {
    const line = lines[index];
    const match = line.match(openRe);
    if (!match) {
      mask.push(line);
      offset += line.length;
      index += 1;
      continue;
    }
    const ticks = match[1].length;
    const closeRe = new RegExp(`^ {0,3}\`{${ticks},}[ \\t]*\\r?\\n?$`);
    const start = offset;
    let cursor = index + 1;
    let end = offset + line.length;
    while (cursor < lines.length) {
      end += lines[cursor].length;
      if (closeRe.test(lines[cursor])) {
        cursor += 1;
        break;
      }
      cursor += 1;
    }
    const fenceText = value.slice(start, end);
    ranges.push({ start, end });
    mask.push(fenceText.replace(/[^\n]/g, " "));
    offset = end;
    index = cursor;
  }
  return { masked: mask.join(""), ranges };
}

function viewerLooseSpans(text) {
  const value = String(text || "");
  const spans = [];
  let index = 0;
  while (index < value.length) {
    const char = value[index];
    if (char === "[" && value.startsWith("[TOOL_CALLS]", index)) {
      const mistral = value.slice(index).match(VIEWER_TOOL_MISTRAL_RE);
      if (mistral) {
        const name = viewerAgentToolName(mistral[1]);
        let end = index + mistral[0].length;
        if (value[end] === "{") {
          const jsonEnd = viewerJsonEnd(value, end);
          if (jsonEnd > 0) end = jsonEnd;
        }
        if (name) {
          spans.push({ start: index, end });
          index = end;
          continue;
        }
      }
    }
    if (char === "{" || char === "[") {
      const end = viewerJsonEnd(value, index);
      if (end < 0) {
        index += 1;
        continue;
      }
      let data = null;
      try {
        data = JSON.parse(value.slice(index, end));
      } catch {
        data = null;
      }
      if (data !== null && viewerStrictCalls(data).length) {
        spans.push({ start: index, end });
      }
      index = end;
      continue;
    }
    index += 1;
  }
  return spans;
}

function viewerBracketSpans(text) {
  const value = String(text || "");
  const spans = [];
  const regex = /\[\s*tool\s+name\s*=\s*["']?[A-Za-z_][A-Za-z0-9_]*["']?[^\]\n]*\]/gi;
  let match;
  while ((match = regex.exec(value))) {
    let end = match.index + match[0].length;
    let cursor = end;
    while (cursor < value.length && /\s/.test(value[cursor])) cursor += 1;
    if (value[cursor] === "{") {
      const jsonEnd = viewerJsonEnd(value, cursor);
      if (jsonEnd > 0) {
        try {
          const data = JSON.parse(value.slice(cursor, jsonEnd));
          if (data && typeof data === "object" && !Array.isArray(data)) end = jsonEnd;
        } catch {
          /* not JSON after the tag */
        }
      }
    } else {
      const closeRegex = /\[\s*\/\s*tool\s*\]/i;
      const tail = value.slice(match.index + match[0].length);
      const close = tail.match(closeRegex);
      if (close && close.index <= 4000 && !tail.slice(0, close.index).toLowerCase().includes("[tool")) {
        end = match.index + match[0].length + close.index + close[0].length;
      }
    }
    const closer = value.slice(end).match(/^\s*\[\s*\/\s*tool\s*\]/i);
    if (closer) end += closer[0].length;
    spans.push({ start: match.index, end });
  }
  return spans;
}

function viewerCutSpans(value, spans) {
  if (!spans.length) return value;
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  let result = "";
  let cursor = 0;
  for (const span of ordered) {
    if (span.start < cursor) continue;
    result += value.slice(cursor, span.start) + " ";
    cursor = span.end;
  }
  return result + value.slice(cursor);
}

function viewerMaskInlineCode(text) {
  return String(text || "").replace(/`[^`\n]+`/g, (match) => " ".repeat(match.length));
}

function stripToolCallText(raw) {
  let value = String(raw || "");
  if (!value) return "";
  // Loose/bare JSON calls and bracket tool tags are found outside code
  // fences first, so code the reply is showing to the user stays intact.
  const { masked } = viewerFenceMask(value);
  const scanMask = viewerMaskInlineCode(masked);
  const loose = [...viewerLooseSpans(scanMask), ...viewerBracketSpans(scanMask)];
  value = viewerCutSpans(value, loose);
  value = value.replace(VIEWER_TOOL_XML_RE, " ");
  value = value.replace(VIEWER_TOOL_FENCE_RE, " ");
  value = value.replace(VIEWER_TOOL_JSON_FENCE_RE, (match, body) => {
    let calls = 0;
    const trimmed = String(body || "").trim();
    try {
      calls = viewerStrictCalls(JSON.parse(trimmed)).length;
    } catch {
      calls = 0;
    }
    if (!calls) {
      try {
        calls = trimmed
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/,$/, ""))
          .filter(Boolean)
          .reduce((total, line) => total + viewerStrictCalls(JSON.parse(line)).length, 0);
      } catch {
        calls = 0;
      }
    }
    return calls ? " " : match;
  });
  value = value.replace(/\[\[\s*tool\s*:\s*\{[\s\S]*?\}\s*\]\]/gi, " ");
  value = value.replace(
    /\[\[\s*tool\s*:\s*([a-z_]+)\s*\]\]/gi,
    (match, name) => (VIEWER_TOOL_SET.has(String(name).toLowerCase()) ? " " : match)
  );
  value = value.replace(
    /\[\[\s*([a-z_][a-z0-9_]*)\s*:\s*[^\]\n]*\s*\]\]/gi,
    (match, name) => (viewerAgentToolName(name) ? " " : match)
  );
  value = value.replace(/\[\s*tool[_ ]?call\s*:[\s\S]*?\](?=\s|$)/gi, " ");
  value = value.replace(
    /\[\s*tool\s+name\s*=\s*["']?[A-Za-z_][A-Za-z0-9_]*["']?[^\]\n]*\]/gi,
    " "
  );
  value = value.replace(VIEWER_TOOL_CALL_LINE_RE, " ");
  value = value.replace(VIEWER_FUNCTION_CALL_RE, " ");
  value = value.replace(VIEWER_LABELED_CALL_RE, " ");
  value = value.replace(VIEWER_TOOL_MARKER_RE, " ");
  value = value.replace(/^[ \t]*\[\s*tool[_ ]?call\s*:.*$/gim, " ");
  value = value.replace(/^[ \t]*```(?:tool|tool[_-]?call|function)\b.*$/gim, " ");
  return value
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function visibleChatText(text) {
  return stripReasoningBlocks(stripToolCallText(String(text || "")))
    .replace(/\[\[\s*(?:appearance|theme|scene|scenery|place|display|avatar|movement|action|move|face|expression|eyes|eye|gaze)\s*:[^\]]*\]\]/gi, "")
    .replace(/\[\[\s*(?:camera|light|lighting)\s*:[^\]]*\]\]/gi, "")
    // **...** (and single-asterisk roleplay actions) drive avatar actions and
    // mood, but the markers themselves are not shown in the transcript.
    .replace(/\*\*([^*\n]{1,180})\*\*/g, "$1")
    .replace(/\*([^*\n]{1,180})\*/g, "$1")
    .replace(/\*\*/g, "")
    .trim();
}

const EMPTY_REPLY_NOTICE =
  "The model returned no text. Check that a model is loaded, then try again.";

function isNoticeMessage(message) {
  return (
    message?.role === "assistant" &&
    String(message?.content || "").trim() === EMPTY_REPLY_NOTICE
  );
}

function createThinkingElement(thinking, live = false) {
  const value = String(thinking || "").trim();
  if (!value) return null;
  const box = document.createElement("details");
  box.className = `chatthinking${live ? " live" : ""}`;
  const summary = document.createElement("summary");
  summary.textContent = live ? "Thinking…" : "Thinking";
  const body = document.createElement("div");
  body.className = "chatthinking-body";
  body.textContent = value;
  box.append(summary, body);
  box.open = false;
  box.hidden = !showThinking;
  return box;
}

function isNearBottom(element, margin = 26) {
  if (!element) return true;
  return element.scrollHeight - element.scrollTop - element.clientHeight <= margin;
}

function updateLiveThinking(text, active) {
  if (PREVIEW || !chatlog) return;
  const value = String(text || "").trim();
  if (!active || !value || !showThinking) {
    if (liveThinking) {
      liveThinking.remove();
      liveThinking = null;
    }
    return;
  }
  const chatAtBottom = isNearBottom(chatlog);
  if (!liveThinking || !liveThinking.isConnected) {
    liveThinking = createThinkingElement(value, true);
    if (!liveThinking) return;
    chatlog.hidden = chatHidden;
    chatlog.appendChild(liveThinking);
  } else {
    const body = liveThinking.querySelector(".chatthinking-body");
    if (body) {
      const bodyAtBottom = isNearBottom(body);
      body.textContent = value;
      if (bodyAtBottom) body.scrollTop = body.scrollHeight;
    }
  }
  if (chatAtBottom) chatlog.scrollTop = chatlog.scrollHeight;
}

function appendChatMessage(
  role,
  text,
  thinking = "",
  messageId = "",
  images = []
) {
  if (!chatlog) return null;
  const bubble = document.createElement("div");
  bubble.className = `chatmsg ${role}`;
  if (messageId) bubble.dataset.messageId = String(messageId);
  const textSpan = document.createElement("span");
  textSpan.className = "chattext";
  textSpan.textContent = visibleChatText(text);
  bubble.appendChild(textSpan);
  appendBubbleImages(bubble, images);
  if (role === "user") {
    const rewind = document.createElement("button");
    rewind.type = "button";
    rewind.className = "chat-rewind";
    rewind.title = "Rewind to this prompt and put it back in the chat box";
    rewind.setAttribute("aria-label", "Rewind to this prompt");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "chat-rewind-icon");
    icon.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#icon-rewind");
    icon.appendChild(use);
    rewind.appendChild(icon);
    rewind.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      rewindToPrompt(text, bubble.dataset.messageId || "", bubble);
    });
    bubble.appendChild(rewind);
  }
  chatlog.hidden = chatHidden;
  if (role === "assistant") {
    const think = createThinkingElement(thinking);
    if (think) chatlog.appendChild(think);
  }
  chatlog.appendChild(bubble);
  chatlog.scrollTop = chatlog.scrollHeight;
  updateChatEmptyState();
  return bubble;
}

async function rewindToPrompt(text, messageId = "", bubble = null) {
  if (chatBusy || !chatlog) return;
  if (speechIsActive() || speechReveal) stopSpeech();
  const content = String(text || "");
  let index = messageId
    ? chatHistory.findIndex((item) => String(item.id || "") === String(messageId))
    : -1;
  if (index < 0) {
    for (let i = chatHistory.length - 1; i >= 0; i -= 1) {
      if (chatHistory[i].role === "user" && chatHistory[i].content === content) {
        index = i;
        break;
      }
    }
  }
  const priorTurn = index >= 0 ? chatHistory[index] : null;
  if (index >= 0) {
    for (const item of chatHistory.slice(index)) {
      if (item.id) shownChatIds.delete(String(item.id));
    }
    chatHistory.splice(index);
  }

  let start = bubble?.isConnected ? bubble : null;
  if (!start && messageId) {
    start = chatlog.querySelector(
      `.chatmsg.user[data-message-id="${CSS.escape(String(messageId))}"]`
    );
  }
  if (!start) {
    const want = visibleChatText(content).trim();
    const bubbles = Array.from(chatlog.querySelectorAll(".chatmsg.user"));
    for (let i = bubbles.length - 1; i >= 0; i -= 1) {
      if (bubbles[i].textContent.trim() === want) {
        start = bubbles[i];
        break;
      }
    }
  }
  // Rewind removes the clicked prompt and every turn after it from the
  // transcript; the prompt text itself goes back to the chat box instead.
  let node = start;
  while (node) {
    const next = node.nextElementSibling;
    if (node.dataset?.messageId) {
      shownChatIds.delete(String(node.dataset.messageId));
    }
    node.remove();
    node = next;
  }
  if (chatlog) chatlog.scrollTop = chatlog.scrollHeight;

  if (window.avatarAPI?.rewind) {
    try {
      await window.avatarAPI.rewind({
        id: String(priorTurn?.id || messageId || ""),
        text: content,
      });
    } catch {
      /* still return the prompt to the local chat box below */
    }
  }
  // The embedded in-chat stage uses the GTK composer as its chat box; the
  // host receives the rewind status and fills that input. The floating window
  // has its own input here.
  if (MODE !== "embed" && MODE !== "offscreen" && chatinput) {
    chatinput.value = content;
    try {
      chatinput.setSelectionRange(content.length, content.length);
    } catch {
      /* ignore */
    }
    chatinput.focus();
  }
}

function animateBubble(bubble, text) {
  const words = String(text || "").split(/\s+/).filter(Boolean).length;
  startBubbleReveal(bubble, text, null, Math.max(220, words * 45));
}

function clearChatlog() {
  if (!chatlog) return;
  for (const child of Array.from(chatlog.children)) {
    if (child.id === "chatgrip") continue;
    child.remove();
  }
  updateChatEmptyState();
}

function updateChatEmptyState() {
  if (!chatEmpty) return;
  // The brand empty state and conversation chrome belong to interactive
  // stages only. They must never appear in previews, the desktop avatar
  // window's Spout2 output, or Spout2/PipeWire frames (the same renderer
  // feeds Spout2 when its output is active).
  const inChat =
    !PREVIEW &&
    !NATIVE_CHAT &&
    !spout2OutputActive &&
    (MODE === "embed" || MODE === "offscreen");
  const hasMessages = Boolean(
    chatlog && chatlog.querySelector(".chatmsg, .chatthinking")
  );
  chatEmpty.hidden = !(inChat && !chatHidden && !hasMessages);
}

async function clearChatConversation() {
  stopSpeech();
  try {
    window.avatarAPI?.stopChat?.();
  } catch {
    /* ignore */
  }
  chatBusy = false;
  updateComposerHover();
  if (chatsend) {
    chatsend.disabled = false;
    setChatSendMode(false);
  }
  chatHistory.length = 0;
  shownChatIds.clear();
  chatInitialized = true;
  chatTokensUsed = 0;
  updateChatTokenDisplay();
  clearChatlog();
  if (chatlog) {
    chatlog.hidden = chatHidden;
    chatlog.scrollTop = 0;
  }
  try {
    await window.avatarAPI?.clearChat?.();
  } catch {
    /* ignore */
  }
}

async function refreshChatHistory() {
  // Library preview instances must never render or speak the shared chat.
  // Hidden/minimized windows resume immediately on visibilitychange.
  if (
    PREVIEW ||
    chatBusy ||
    document.hidden ||
    !chatlog ||
    !window.avatarAPI?.history
  ) {
    return;
  }
  let items = [];
  try {
    items = await window.avatarAPI.history();
  } catch {
    return;
  }
  if (!Array.isArray(items) || !items.length) {
    if (shownChatIds.size) {
      clearChatlog();
      chatlog.hidden = true;
      shownChatIds.clear();
      chatHistory.length = 0;
    }
    chatInitialized = true;
    updateChatEmptyState();
    return;
  }
  // If another surface (the GTK chat) rewound the shared transcript, rebuild
  // the overlay transcript instead of keeping the removed bubbles.
  const sharedIds = new Set(
    items.map((message) => String(message?.id || "")).filter(Boolean)
  );
  const trimmed = Array.from(shownChatIds).some(
    (id) => !sharedIds.has(String(id))
  );
  if (trimmed) {
    clearChatlog();
    shownChatIds.clear();
    chatHistory.length = 0;
  }
  const firstPass = !chatInitialized;
  const bubblesById = new Map();
  for (const message of items.slice(-20)) {
    if (!message || !message.id || shownChatIds.has(message.id)) continue;
    if (
      message.role !== "user" &&
      message.role !== "assistant" &&
      message.role !== "notice"
    ) {
      continue;
    }
    if (message.role === "notice") {
      // Background status/tool notes have no place in the conversation and
      // are never rendered, spoken or fed back to the model. Mark them seen
      // so older stores do not re-check them every sync.
      shownChatIds.add(message.id);
      continue;
    }
    shownChatIds.add(message.id);
    if (!firstPass && message.role === "user" && (speechIsActive() || speechReveal)) {
      // A new prompt arrived from another chat surface (e.g. the GTK window);
      // stop the spoken reply and its caption reveal at once.
      stopSpeech();
    }
    if (message.role === "assistant" && liveThinking) {
      if (String(message.thinking || "").trim()) {
        // The final message carries its own persistent thinking bubble; swap
        // the live one in the same frame so it never appears to vanish.
        liveThinking.remove();
        liveThinking = null;
      } else {
        // Keep the streamed thinking bubble if the final store did not carry
        // a separate thinking field.
        const summary = liveThinking.querySelector("summary");
        if (summary) summary.textContent = "Thinking";
        liveThinking.classList.remove("live");
        liveThinking = null;
      }
    }
    const images = Array.isArray(message.images) ? message.images : [];
    if (!String(message.content || "").trim() && !images.length) continue;
    const bubble = appendChatMessage(
      message.role,
      message.content,
      message.thinking || "",
      message.id,
      images
    );
    bubblesById.set(message.id, bubble);
    const historyText = visibleChatText(message.content);
    if (historyText) {
      chatHistory.push({
        role: message.role,
        content: historyText,
        id: String(message.id),
        echo: Boolean(message.echo),
      });
    }
    if (!firstPass && !trimmed && message.role === "assistant") {
      const meta = { messageId: String(message.id || "") };
      if (isNoticeMessage(message)) {
        if (bubble) setBubbleText(bubble, String(message.content || "").trim());
        triggerCommand({ kind: "speech-end", messageId: meta.messageId });
      } else if (ttsEnabled) {
        // Body, camera, lighting and avatar triggers are scheduled against the
        // word timings of the spoken WAV, not fired all at once. Echo turns
        // are only spoken and revealed, never treated as avatar directions.
        if (!message.echo) queueAvatarDirections(message.content, true, meta);
        speakText(message.content, bubble, meta);
      } else {
        if (!message.echo) queueAvatarDirections(message.content, false, meta);
        if (bubble) {
          animateBubble(bubble, visibleChatText(message.content));
        }
        triggerCommand({ kind: "speech-end", messageId: meta.messageId });
      }
    }
  }
  // When the viewer starts just after a reply arrived, speak that fresh
  // message on the first pass as well, so switching into an avatar does not
  // silently swallow the response that is already on screen.
  if (firstPass && ttsEnabled) {
    const newest = items[items.length - 1];
    if (
      newest &&
      newest.role === "assistant" &&
      !newest.echo &&
      !isNoticeMessage(newest) &&
      Date.now() - Number(newest.ts || 0) < 20_000
    ) {
      const meta = { messageId: String(newest.id || "") };
      queueAvatarDirections(newest.content, true, meta);
      speakText(newest.content, bubblesById.get(newest.id) || null, meta);
    }
  }
  // Keep the transcript bookkeeping bounded for long-running windows.
  if (chatHistory.length > 24) {
    chatHistory.splice(0, chatHistory.length - 24);
  }
  for (const seenId of Array.from(shownChatIds)) {
    if (!sharedIds.has(seenId)) shownChatIds.delete(seenId);
  }
  chatInitialized = true;
  updateChatEmptyState();
}

chatform?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const rawText = (chatinput?.value || "").trim();
  const files = pendingFiles.slice(0, 8);
  if (!rawText && !files.length) return;
  const text = rawText || "Attached files";
  const attachmentNames = files
    .map((path) => String(path).split(/[\\/]/).pop())
    .join(", ");
  const displayText = text + (attachmentNames ? `\n\nAttached: ${attachmentNames}` : "");
  if (debugMode && echoMode && !PREVIEW) {
    // Debug Echo mode never sends a prompt to the model, but its user and
    // assistant bubbles and speech reveal look exactly like a normal turn.
    // Echo turns are marked in the shared store so future model requests skip
    // them, and this branch is inert whenever Debug mode is off.
    if (speechIsActive() || speechReveal) stopSpeech();
    chatinput.value = "";
    pendingFiles = [];
    updateChatFileButton();
    updateComposerHover();
    let ids = [];
    try {
      ids = (await window.avatarAPI?.echoChat?.(text))?.ids || [];
    } catch {
      ids = [];
    }
    const [userId = "", assistantId = ""] = ids;
    const userBubble = appendChatMessage("user", displayText, "", userId);
    const assistantBubble = appendChatMessage("assistant", "", "", assistantId);
    if (userId) shownChatIds.add(String(userId));
    if (assistantId) shownChatIds.add(String(assistantId));
    chatHistory.push({
      role: "user",
      content: text,
      id: String(userId || ""),
      echo: true,
    });
    chatHistory.push({
      role: "assistant",
      content: text,
      id: String(assistantId || ""),
      echo: true,
    });
    const meta = { messageId: String(assistantId || "") };
    if (canSpeakOwnMessages()) {
      speakText(text, assistantBubble, meta);
    } else {
      if (assistantBubble) animateBubble(assistantBubble, visibleChatText(text) || text);
      triggerCommand({ kind: "speech-end", messageId: meta.messageId });
    }
    chatinput?.focus();
    return;
  }
  if (chatBusy || !window.avatarAPI?.chat) return;
  if (speechIsActive() || speechReveal) stopSpeech();
  chatinput.value = "";
  pendingFiles = [];
  updateChatFileButton();
  const userBubble = appendChatMessage("user", displayText);
  const userTurn = { role: "user", content: text };
  if (files.length) userTurn.files = files;
  chatHistory.push(userTurn);

  chatBusy = true;
  updateComposerHover();
  if (chatsend) {
    chatsend.disabled = false;
    setChatSendMode(true);
  }
  const pending = appendChatMessage("assistant", "Thinking…");
  pending?.classList.add("pending");

  try {
    // Strip avatar directives (camera/light/movement/face/eyes/avatar) from the
    // history sent back to the model so it never wastes tokens re-reading
    // hidden trigger markup it already acted on.
    const stripDirective = (text) =>
      String(text || "").replace(
        /\[\[\s*(?:appearance|theme|scene|scenery|place|display|avatar|movement|action|move|camera|light|lighting|face|expression|eyes|eye|gaze)\s*:[^\]]*\]\]/gi,
        ""
      );
    const outgoing = chatHistory
      .filter((item) => !item.echo)
      .map((item) => {
        const entry = {
          role: item.role,
          content: stripDirective(item.content || ""),
        };
        if (Array.isArray(item.files) && item.files.length) {
          entry.files = item.files;
        }
        return entry;
      })
      .filter((item) => String(item.content || "").trim() || item.files?.length)
      .slice(-20);
    const result = await window.avatarAPI.chat(outgoing);
    if (Array.isArray(result?.userImages) && result.userImages.length) {
      appendBubbleImages(userBubble, result.userImages);
    }
    if (Array.isArray(result?.ids)) {
      for (const id of result.ids) shownChatIds.add(id);
      if (result.ids[0]) {
        userTurn.id = String(result.ids[0]);
        if (userBubble) userBubble.dataset.messageId = userTurn.id;
      }
      if (result.ids[1] && pending) {
        pending.dataset.messageId = String(result.ids[1]);
      }
    }
    if (pending) {
      pending.classList.remove("pending");
      const resultImages = Array.isArray(result?.images) ? result.images : [];
      if (result?.aborted) {
        setBubbleText(pending, "Stopped.");
        pending.classList.add("error");
        chatHistory.pop();
      } else if (result?.ok && (result.text || resultImages.length)) {
        addChatTokens(result.usage);
        if (pending && String(result.thinking || "").trim()) {
          const think = createThinkingElement(result.thinking);
          if (think && pending.parentNode) {
            pending.parentNode.insertBefore(think, pending);
          }
        }
        const visible = visibleChatText(result.text || "");
        if (visible) {
          chatHistory.push({
            role: "assistant",
            content: visible,
            id: String(result.ids?.[1] || ""),
          });
        }
        appendBubbleImages(pending, resultImages);
        const assistantId = String(result.ids?.[1] || "");
        const meta = { messageId: assistantId };
        if (canSpeakOwnMessages() && visible) {
          // Speak the full reply so cleanSpeech can strip action spans and
          // directives; the display-only text keeps their contents. Triggers
          // fire on the word just before each command is spoken. The bubble
          // stays empty until the matching word is spoken.
          setBubbleText(pending, "");
          queueAvatarDirections(result.text, true, meta);
          speakText(result.text, pending, meta);
        } else if (visible) {
          queueAvatarDirections(result.text, false, meta);
          animateBubble(pending, visible);
          triggerCommand({ kind: "speech-end", messageId: assistantId });
        } else {
          setBubbleText(pending, "");
          triggerCommand({ kind: "speech-end", messageId: assistantId });
        }
      } else {
        setBubbleText(pending, result?.error || "No response from the model.");
        pending.classList.add("error");
        chatHistory.pop();
      }
    }
  } catch (error) {
    if (pending) {
      pending.classList.remove("pending");
      setBubbleText(pending, String(error?.message || error));
      pending.classList.add("error");
    }
    chatHistory.pop();
  } finally {
    chatBusy = false;
    updateComposerHover();
    if (chatsend) {
      chatsend.disabled = false;
      setChatSendMode(false);
    }
    chatinput?.focus();
    if (chatlog) chatlog.scrollTop = chatlog.scrollHeight;
  }
});

// The send button doubles as a stop button while a reply is streaming.
chatsend?.addEventListener("click", (event) => {
  if (!chatBusy) return;
  event.preventDefault();
  event.stopPropagation();
  if (chatsend) chatsend.disabled = true;
  window.avatarAPI?.stopChat?.();
});

// Keep the canvas from stealing drag gestures once the chat bar has focus.
for (const element of [chatform, chatinput]) {
  element?.addEventListener("pointerdown", (event) => event.stopPropagation());
}

let resizeStart = null;
let pendingResizeFrame = 0;
let pendingResizeSize = null;

function queueAvatarResize(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return;
  pendingResizeSize = { width, height };
  if (pendingResizeFrame) return;
  pendingResizeFrame = requestAnimationFrame(() => {
    pendingResizeFrame = 0;
    const next = pendingResizeSize;
    pendingResizeSize = null;
    if (next) window.avatarAPI?.resize(next.width, next.height);
  });
}

function flushAvatarResize() {
  if (pendingResizeFrame) {
    cancelAnimationFrame(pendingResizeFrame);
    pendingResizeFrame = 0;
  }
  const next = pendingResizeSize;
  pendingResizeSize = null;
  if (next) window.avatarAPI?.resize(next.width, next.height);
}

grip?.addEventListener("pointerdown", (event) => {
  resizeStart = {
    x: event.screenX,
    y: event.screenY,
    w: window.innerWidth,
    h: window.innerHeight,
  };
  grip.setPointerCapture(event.pointerId);
});

grip?.addEventListener("pointermove", (event) => {
  if (!resizeStart) return;
  const width = resizeStart.w + (event.screenX - resizeStart.x);
  const height = resizeStart.h + (event.screenY - resizeStart.y);
  queueAvatarResize(width, height);
});

function endGripResize(event) {
  if (!resizeStart) return;
  resizeStart = null;
  flushAvatarResize();
  try {
    grip.releasePointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
}

grip?.addEventListener("pointerup", endGripResize);
grip?.addEventListener("pointercancel", endGripResize);
grip?.addEventListener("lostpointercapture", () => {
  if (!resizeStart) return;
  resizeStart = null;
  flushAvatarResize();
});

window.addEventListener("resize", () => {
  scheduleRendererResize();
  syncChatInputPlaceholder();
  applySavedChatHeight();
});

// ── go ──────────────────────────────────────────────────────────────────────
window.avatarAPI?.onRefreshChat?.(() => {
  refreshChatHistory();
});
window.avatarAPI?.onAvatarNote?.((message) => {
  const text = String(message || "").trim();
  if (!text || !chatlog) return;
  appendChatMessage("notice", text);
  chatlog.scrollTop = chatlog.scrollHeight;
});
refreshChatHistory();
updateChatEmptyState();
const refreshChatHistoryTimer = setInterval(refreshChatHistory, 1500);
resizeRenderer();
updateCamera();
loadModel();
animate();


// Cleanup intervals, timers and GPU resources on page unload
window.addEventListener("beforeunload", () => {
  if (rendererResizeTimer) {
    clearTimeout(rendererResizeTimer);
    rendererResizeTimer = null;
  }
  if (chatboxVisibilityTimer) clearInterval(chatboxVisibilityTimer);
  if (refreshChatHistoryTimer) clearInterval(refreshChatHistoryTimer);
  if (directionFallbackTimer) clearTimeout(directionFallbackTimer);
  if (chatHoldTimer) clearTimeout(chatHoldTimer);
  if (selfieTimer) {
    clearTimeout(selfieTimer);
    selfieTimer = null;
  }
  if (directionRaf) {
    cancelAnimationFrame(directionRaf);
    directionRaf = 0;
  }
  finishBubbleReveal();
  stopVrmAnimation();
  try {
    stopSpeechAudio();
  } catch {
    /* ignore */
  }
  try {
    speechAudioCtx?.close?.();
  } catch {
    /* ignore */
  }
  try {
    renderer.dispose();
  } catch {
    /* ignore */
  }
});
