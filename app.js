// 顔に画像を重ねる WebAR（MediaPipe Face Landmarker を使用）
// 素材と配置は items.json で設定します。詳しくは README.md を参照。

const MP_VERSION = "0.10.14";
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

// 画像を貼り付ける基準点（MediaPipe の顔ランドマーク番号）。複数指定は平均。
const ANCHORS = {
  forehead: [10],      // おでこの上
  brow: [9],           // 眉間の少し上
  eyes: [33, 263],     // 両目の中間
  nose: [1],           // 鼻先
  mouth: [13, 14],     // 口の中央
  chin: [152],         // あご先
  center: [234, 454],  // 顔の中心（両ほほの中間）
};
const FACE_LEFT = 234;   // 顔の幅・傾きを測るための両端
const FACE_RIGHT = 454;
const SMOOTHING = 0.55;  // 0〜1。大きいほど動きに素早く追従（小さいほどなめらか）

const $ = (id) => document.getElementById(id);
const video = $("video");
const canvas = $("stage");
const ctx = canvas.getContext("2d");
const params = new URLSearchParams(location.search);
const DEBUG = params.has("debug");

const state = {
  config: null,
  images: new Map(),
  current: null,          // 選択中アイテム（null = なし）
  variant: 0,             // 切り替えボタンを押した回数（variants の何番目を出すか）
  landmarker: null,
  stream: null,
  facing: "user",
  running: false,
  lastVideoTime: -1,
  faces: [],
  smoothed: [],           // 顔ごとのなめらか化済み座標
  neededIdx: [],
  fit: { dx: 0, dy: 0, dw: 1, dh: 1 },
};

// ---------- 設定読み込み ----------
async function loadConfig() {
  const res = await fetch("items.json", { cache: "no-cache" });
  if (!res.ok) throw new Error("items.json を読み込めませんでした");
  const config = await res.json();
  config.items = (config.items || []).map((item, i) => ({
    id: item.id || `item${i}`,
    ...item,
    layers: (item.layers || []).map((l) => {
      const layer = { anchor: "forehead", width: 1, offsetX: 0, offsetY: 0, rotate: 0, ...l };
      // variants: 切り替えボタンで入れ替わる候補（例：マスク A → マスク B）
      if (Array.isArray(l.variants) && l.variants.length) {
        // 大きさ・位置は親レイヤーの値を引き継ぎ、候補ごとに上書きできる
        const { variants, src, ...base } = layer;
        layer.variants = l.variants.map((v) => ({ ...base, ...v }));
      }
      return layer;
    }),
  }));
  return config;
}

function applyTexts(config) {
  const t = config.texts || {};
  if (t.title) { $("title").textContent = t.title; document.title = t.title; }
  if (config.logo) { $("logo").src = config.logo; $("logo").hidden = false; }
  $("description").replaceChildren(
    ...(t.description || []).map((line) => {
      const p = document.createElement("p");
      p.textContent = line;
      return p;
    })
  );
  $("warning").textContent = t.warning || "";
  if (t.start) $("startLabel").textContent = t.start;
  $("copyright").textContent = t.copyright || "";
}

function loadImage(src) {
  if (state.images.has(src)) return state.images.get(src);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => { console.warn("画像を読み込めません:", src); resolve(null); };
    img.src = src;
  });
  state.images.set(src, p);
  return p;
}

async function preloadImages(config) {
  const srcs = new Set();
  for (const item of config.items) for (const l of allLayers(item)) srcs.add(l.src);
  const loaded = await Promise.all([...srcs].map(async (s) => [s, await loadImage(s)]));
  state.images = new Map(loaded);
  // 必要なランドマーク番号を集めておく
  const idx = new Set([FACE_LEFT, FACE_RIGHT]);
  for (const item of config.items) {
    for (const l of allLayers(item)) (ANCHORS[l.anchor] || []).forEach((n) => idx.add(n));
  }
  if (DEBUG) Object.values(ANCHORS).flat().forEach((n) => idx.add(n));
  state.neededIdx = [...idx];
}

// ---------- アイテム選択 UI ----------
function buildItemMenu(config) {
  const grid = $("itemGrid");
  const tiles = [];
  const makeTile = (item) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "item-tile";
    if (item) {
      const img = document.createElement("img");
      img.src = item.thumb || item.layers[0]?.src || "";
      img.alt = item.name || item.id;
      btn.append(img);
      btn.setAttribute("aria-label", item.name || item.id);
    } else {
      const span = document.createElement("span");
      span.className = "none-label";
      span.textContent = config.texts?.none || "なし";
      btn.append(span);
    }
    btn.addEventListener("click", () => {
      selectItem(item);
      toggleMenu(false);
    });
    tiles.push([btn, item]);
    return btn;
  };
  grid.replaceChildren(...config.items.map(makeTile), ...(config.showNone === false ? [] : [makeTile(null)]));
  state.tiles = tiles;
}

// variants を持つレイヤーは、その中身もすべて含めて列挙
function allLayers(item) {
  return item.layers.flatMap((l) => (l.variants ? l.variants : [l]));
}

// 今の切り替え状態で表示するレイヤーを返す
function resolveLayer(l) {
  if (!l.variants) return l;
  const n = l.variants.length;
  return l.variants[((state.variant % n) + n) % n];
}

function switchVariant() {
  state.variant++;
}

// ---------- 撮影モード（ボタンを隠す） ----------
let toastTimer = null;
function showToast(msg, ms = 1800) {
  const t = $("toast");
  clearTimeout(toastTimer);
  t.textContent = msg;
  t.classList.remove("fade");
  t.hidden = false;
  toastTimer = setTimeout(() => {
    t.classList.add("fade");
    toastTimer = setTimeout(() => { t.hidden = true; }, 400);
  }, ms);
}

function setClean(on) {
  state.clean = on;
  $("controls").hidden = on;
  $("cleanLayer").hidden = !on;
  if (on) {
    toggleMenu(false);
    const canSwitch = !!state.current && state.current.layers.some((l) => l.variants);
    showToast(canSwitch ? "画面タップで変面\n長押しでボタンを戻す" : "長押しでボタンを戻す");
  } else {
    showToast("ボタンを表示しました", 900);
  }
}

function setupCleanLayer() {
  const layer = $("cleanLayer");
  const LONG_MS = 800;
  let timer = null;
  let switched = false;
  layer.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (!e.isPrimary) return;
    // 押した瞬間に変面（長押しで戻るときは取り消す）
    switched = !!state.current && state.current.layers.some((l) => l.variants);
    if (switched) switchVariant();
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (switched) state.variant--;
      setClean(false);
    }, LONG_MS);
  });
  const cancel = () => { clearTimeout(timer); timer = null; };
  layer.addEventListener("pointerup", cancel);
  layer.addEventListener("pointercancel", cancel);
  layer.addEventListener("contextmenu", (e) => e.preventDefault());
}

function selectItem(item) {
  state.current = item;
  state.variant = 0;
  const canSwitch = !!item && item.layers.some((l) => l.variants);
  $("switchBtn").hidden = !canSwitch;
  $("switchLabel").textContent = item?.switchLabel || "変面";
  for (const [btn, it] of state.tiles || []) btn.setAttribute("aria-pressed", String(it === item));
}

function toggleMenu(open) {
  const menu = $("itemMenu");
  const show = open ?? menu.hidden;
  menu.hidden = !show;
  $("itemBtn").setAttribute("aria-expanded", String(show));
}

// ---------- カメラ ----------
async function startCamera(facing) {
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  state.stream = stream;
  state.facing = facing;
  video.srcObject = stream;
  await video.play();
  state.lastVideoTime = -1;
  state.smoothed = [];
}

async function createLandmarker(numFaces) {
  const { FaceLandmarker, FilesetResolver } = await import(`${MP_BASE}/vision_bundle.mjs`);
  const fileset = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: "VIDEO",
    numFaces,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  try {
    return await FaceLandmarker.createFromOptions(fileset, options("GPU"));
  } catch (e) {
    console.warn("GPU が使えないため CPU で実行します", e);
    return await FaceLandmarker.createFromOptions(fileset, options("CPU"));
  }
}

// ---------- 描画 ----------
function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (state.recording) return; // 録画中はサイズを固定（途中で変わると動画が壊れる）
  // 動画のエンコーダは偶数サイズが必要なので偶数にそろえる
  const w = Math.round(canvas.clientWidth * dpr) & ~1;
  const h = Math.round(canvas.clientHeight * dpr) & ~1;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

function computeFit() {
  const cw = canvas.width, ch = canvas.height;
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.max(cw / vw, ch / vh); // 画面いっぱいに表示（はみ出しはカット）
  const dw = vw * s, dh = vh * s;
  state.fit = { dx: (cw - dw) / 2, dy: (ch - dh) / 2, dw, dh };
}

const mirrored = () => state.facing === "user";

function toCanvas(p) {
  const { dx, dy, dw, dh } = state.fit;
  const x = dx + p.x * dw;
  return { x: mirrored() ? canvas.width - x : x, y: dy + p.y * dh };
}

function smoothFaces(faces) {
  if (faces.length !== state.smoothed.length) state.smoothed = faces.map(() => null);
  return faces.map((lm, i) => {
    const prev = state.smoothed[i];
    const pts = {};
    for (const n of state.neededIdx) {
      const c = toCanvas(lm[n]);
      pts[n] = prev && prev[n]
        ? { x: prev[n].x + (c.x - prev[n].x) * SMOOTHING, y: prev[n].y + (c.y - prev[n].y) * SMOOTHING }
        : c;
    }
    state.smoothed[i] = pts;
    return pts;
  });
}

function faceFrame(pts) {
  let a = pts[FACE_LEFT], b = pts[FACE_RIGHT];
  if (a.x > b.x) [a, b] = [b, a]; // 画面上の左→右の向きにそろえる
  return {
    width: Math.hypot(b.x - a.x, b.y - a.y),
    angle: Math.atan2(b.y - a.y, b.x - a.x),
  };
}

function anchorPoint(pts, name) {
  const idx = ANCHORS[name] || ANCHORS.forehead;
  let x = 0, y = 0;
  for (const n of idx) { x += pts[n].x; y += pts[n].y; }
  return { x: x / idx.length, y: y / idx.length };
}

function drawFaceLayer(layer, pts, frame) {
  const img = state.images.get(layer.src);
  if (!img) return;
  const a = anchorPoint(pts, layer.anchor);
  const w = layer.width * frame.width;
  const h = w * (img.naturalHeight / img.naturalWidth);
  ctx.save();
  ctx.translate(a.x, a.y);
  ctx.rotate(frame.angle + (layer.rotate * Math.PI) / 180);
  ctx.drawImage(img, -w / 2 + layer.offsetX * frame.width, -h / 2 + layer.offsetY * frame.width, w, h);
  ctx.restore();
}

function drawScreenLayer(layer) {
  const img = state.images.get(layer.src);
  if (!img) return;
  const cw = canvas.width, ch = canvas.height;
  const w = (layer.width ?? 1) * cw;
  const h = w * (img.naturalHeight / img.naturalWidth);
  const x = (layer.x ?? 0.5) * cw - w / 2;
  const y = (layer.y ?? 0.5) * ch - h / 2;
  ctx.drawImage(img, x, y, w, h);
}

function drawDebug(pts) {
  ctx.save();
  ctx.font = `${Math.round(12 * (window.devicePixelRatio || 1))}px sans-serif`;
  for (const [name] of Object.entries(ANCHORS)) {
    const p = anchorPoint(pts, name);
    ctx.fillStyle = "#00e5ff";
    ctx.beginPath();
    ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.fillText(name, p.x + 8, p.y - 8);
  }
  ctx.restore();
}

function render() {
  resizeCanvas();
  computeFit();
  const { dx, dy, dw, dh } = state.fit;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.save();
  if (mirrored()) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, dx, dy, dw, dh);
  ctx.restore();

  const faces = smoothFaces(state.faces);
  const item = state.current;
  if (item) {
    const layers = item.layers.map(resolveLayer);
    const faceLayers = layers.filter((l) => l.anchor !== "screen");
    for (const pts of faces) {
      const frame = faceFrame(pts);
      for (const l of faceLayers) drawFaceLayer(l, pts, frame);
    }
    for (const l of layers) if (l.anchor === "screen") drawScreenLayer(l);
  }
  if (DEBUG) faces.forEach(drawDebug);
}

function loop() {
  if (!state.running) return;
  requestAnimationFrame(loop);
  if (video.readyState < 2 || !video.videoWidth) return;
  if (video.currentTime !== state.lastVideoTime) {
    state.lastVideoTime = video.currentTime;
    try {
      const res = state.landmarker.detectForVideo(video, performance.now());
      state.faces = res.faceLandmarks || [];
    } catch (e) {
      console.error(e);
    }
  }
  render();
}

// ---------- 撮影 ----------
let lastBlob = null;
let lastUrl = null;

function showPreview(blob) {
  lastBlob = blob;
  if (lastUrl) URL.revokeObjectURL(lastUrl);
  lastUrl = URL.createObjectURL(blob);
  const isVideo = blob.type.startsWith("video/");
  const img = $("previewImg");
  const vid = $("previewVideo");
  img.hidden = isVideo;
  vid.hidden = !isVideo;
  if (isVideo) {
    img.removeAttribute("src");
    vid.src = lastUrl;
    vid.play().catch(() => {});
  } else {
    vid.removeAttribute("src");
    img.src = lastUrl;
  }
  $("previewHint").textContent = isVideo
    ? "「保存・共有」→「ビデオを保存」で写真アプリに保存できます"
    : "長押しでも保存できます";
  $("preview").hidden = false;
}

function closePreview() {
  const vid = $("previewVideo");
  vid.pause();
  $("preview").hidden = true;
}

function capture() {
  const flash = $("flash");
  flash.classList.add("on");
  requestAnimationFrame(() => requestAnimationFrame(() => flash.classList.remove("on")));
  render();
  canvas.toBlob((blob) => {
    if (blob) showPreview(blob);
  }, "image/png");
}

// ---------- 動画撮影 ----------
// canvas（カメラ映像＋マスク）だけを録画するので、ボタンや画面の表示は映らない
const rec = { recorder: null, chunks: [], mic: null, startedAt: 0, timer: null };

function pickMimeType() {
  const candidates = [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4;codecs=avc1",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  if (!window.MediaRecorder) return null;
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
}

function setMode(mode) {
  if (state.recording) return;
  state.mode = mode;
  for (const b of $("modeToggle").querySelectorAll("button")) {
    b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  }
  $("shutterBtn").classList.toggle("video", mode === "video");
  $("shutterBtn").setAttribute("aria-label", mode === "video" ? "録画開始" : "撮影");
}

async function getMic() {
  if (rec.mic && rec.mic.getAudioTracks().some((t) => t.readyState === "live")) return rec.mic;
  try {
    rec.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    console.warn("マイクを使えないので音声なしで録画します", e);
    rec.mic = null;
  }
  return rec.mic;
}

function updateRecTime() {
  const s = Math.floor((performance.now() - rec.startedAt) / 1000);
  $("recTime").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

async function startRecording() {
  const mimeType = pickMimeType();
  if (mimeType === null || !canvas.captureStream) {
    showToast("このブラウザでは動画撮影に対応していません", 2500);
    return;
  }
  const stream = canvas.captureStream(30);
  const mic = await getMic();
  if (mic) mic.getAudioTracks().forEach((t) => stream.addTrack(t));

  let recorder;
  try {
    recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 8_000_000 });
  } catch (e) {
    recorder = new MediaRecorder(stream);
  }
  rec.recorder = recorder;
  rec.chunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  recorder.onstop = () => {
    stream.getVideoTracks().forEach((t) => t.stop());
    const type = (recorder.mimeType || mimeType || "video/mp4").split(";")[0];
    const blob = new Blob(rec.chunks, { type });
    rec.chunks = [];
    if (blob.size) showPreview(blob);
    else showToast("録画に失敗しました", 2500);
  };
  recorder.start(1000);
  state.recording = true;
  rec.startedAt = performance.now();
  updateRecTime();
  rec.timer = setInterval(updateRecTime, 250);
  $("recIndicator").hidden = false;
  $("shutterBtn").classList.add("recording");
  $("shutterBtn").setAttribute("aria-label", "録画停止");
  $("modeToggle").classList.add("locked");
}

function stopRecording() {
  if (!rec.recorder) return;
  clearInterval(rec.timer);
  if (rec.recorder.state !== "inactive") rec.recorder.stop();
  rec.recorder = null;
  state.recording = false;
  $("recIndicator").hidden = true;
  $("shutterBtn").classList.remove("recording");
  $("shutterBtn").setAttribute("aria-label", "録画開始");
  $("modeToggle").classList.remove("locked");
}

let recBusy = false;
async function onShutter() {
  if (state.mode !== "video") { capture(); return; }
  if (recBusy) return;
  recBusy = true;
  try {
    if (state.recording) stopRecording();
    else await startRecording();
  } catch (e) {
    console.error(e);
    showToast(`録画できませんでした：${e.message || e}`, 3000);
    stopRecording();
  } finally {
    recBusy = false;
  }
}

async function saveCapture() {
  if (!lastBlob) return;
  const ext = lastBlob.type.includes("mp4") ? "mp4" : lastBlob.type.includes("webm") ? "webm" : "png";
  const name = `face-ar-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
  const file = new File([lastBlob], name, { type: lastBlob.type || "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(lastBlob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- 起動 ----------
function setStatus(msg) { $("status").textContent = msg; }

async function start() {
  const btn = $("startBtn");
  btn.disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("このブラウザではカメラを使えません。\nSafari か Chrome で https のページを開いてください。");
    }
    setStatus("カメラを起動しています…");
    await startCamera("user");
    if (!state.landmarker) {
      setStatus("顔認識を準備しています…（初回は少し時間がかかります）");
      state.landmarker = await createLandmarker(state.config.numFaces || 2);
    }
    $("intro").hidden = true;
    $("controls").hidden = false;
    state.running = true;
    loop();
  } catch (e) {
    console.error(e);
    const denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
    setStatus(denied
      ? "カメラの使用が許可されていません。\n設定からカメラへのアクセスを許可して、もう一度お試しください。"
      : `起動できませんでした：${e.message || e}`);
    btn.disabled = false;
  }
}

async function init() {
  try {
    state.config = await loadConfig();
    applyTexts(state.config);
    await preloadImages(state.config);
    buildItemMenu(state.config);
    selectItem(state.config.items[0] || null);
  } catch (e) {
    console.error(e);
    setStatus(e.message || String(e));
  }

  $("startBtn").addEventListener("click", start);
  $("itemBtn").addEventListener("click", () => toggleMenu());
  $("shutterBtn").addEventListener("click", onShutter);
  for (const b of $("modeToggle").querySelectorAll("button")) {
    b.addEventListener("click", () => setMode(b.dataset.mode));
  }
  // アプリが裏に回ったら録画を止めて保存できるようにする
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state.recording) stopRecording();
  });
  $("saveBtn").addEventListener("click", saveCapture);
  $("closePreviewBtn").addEventListener("click", closePreview);
  // pointerdown で反応させて、押した瞬間に切り替わるようにする
  $("switchBtn").addEventListener("pointerdown", (e) => { e.preventDefault(); switchVariant(); });
  document.addEventListener("keydown", (e) => { if (e.code === "Space" && state.running) switchVariant(); });
  $("cleanBtn").addEventListener("click", () => setClean(true));
  setupCleanLayer();
  $("flipBtn").addEventListener("click", async () => {
    try {
      await startCamera(state.facing === "user" ? "environment" : "user");
    } catch (e) {
      console.error(e);
    }
  });

  // バックグラウンドから戻ったときにカメラが止まっていたら再開
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.running && video.paused) video.play().catch(() => {});
  });

  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW 登録失敗", e));
  }
}

init();
