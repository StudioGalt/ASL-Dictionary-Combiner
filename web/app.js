import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import {
  buildSequence,
  evaluateSequence,
  synthesizeFingerspellingClip,
  mapPhaseLockedFrame,
  computeSequenceMetrics,
} from './slerp-engine.js?v=16';
import {
  downloadBlob,
  buildBaseFilename,
  serializeProjectTxt,
  parseProjectTxt,
  exportGLB,
  exportBakedJSON,
  exportBVH,
  exportVideoWebM,
} from './exporters.js?v=16';

const ASSETS_BASE = './assets';
const GITHUB_ISSUES_URL = 'https://github.com/StudioGalt/ASL-Dictionary-Combiner/issues/new';

// ------------------------------------------------------------------ state
const state = {
  manifest: null,
  fingerspelling: null, // loaded fingerspelling.json (A-Z, 0-9, NEUTRAL)
  clipCache: new Map(), // id -> clip JSON
  queueIds: [],         // ordered list of clip IDs (or 'fs:<word>')
  sequence: null,
  playing: true,
  loop: true,
  speed: 1.0,
  timelineFrame: 0,
  playbackMode: 'mocap',
  cutMode: 'keypose',
  transitionStyle: 'bridge',
  easeMode: 'squad',
  blendFrames: 12,
  autoBlend: false,
  holdFrames: 4,
  keyposePad: 0,
  trimLeadIn: 10,
  trimLeadOut: 10,
  keepOuterNeutral: true,
  antiClipMode: 'transitions',
  clearanceCm: 3.5,
  boneMap: {},
  avatarRoot: null,
  skeletonHelper: null,
  compareMode: false,
  compareAvatarRoot: null,
  compareBoneMap: {},
  compareSkeletonHelper: null,
  compareSeqA: null,
  compareSeqB: null,
  loadedClips: [],
  exportRig: 'galtis',     // 'galtis' | 'mixamo' | 'metahuman'
  rigPacks: {},            // rigProfile -> { manifest, byId, clipCache, rigRoot, boneMap }
};

// ------------------------------------------------------------------ DOM refs
const els = {
  canvasHost: document.getElementById('canvas-host'),
  loadingOverlay: document.getElementById('loading-overlay'),
  loadingText: document.getElementById('loading-text'),
  hudDot: document.getElementById('hud-dot'),
  hudLabel: document.getElementById('hud-label'),
  hudSub: document.getElementById('hud-sub'),
  dictList: document.getElementById('dict-list'),
  dictCount: document.getElementById('dict-count'),
  dictSearch: document.getElementById('dict-search'),
  seqList: document.getElementById('sequence-list'),
  seqCount: document.getElementById('seq-count'),
  glossInput: document.getElementById('gloss-input'),
  btnApplyGloss: document.getElementById('btn-apply-gloss'),
  btnClearSeq: document.getElementById('btn-clear-seq'),
  btnDemo: document.getElementById('btn-demo'),
  btnLoadTxt: document.getElementById('btn-load-txt'),
  fileLoadTxt: document.getElementById('file-load-txt'),
  btnSkeleton: document.getElementById('btn-skeleton'),
  btnCompare: document.getElementById('btn-compare'),
  btnFeedback: document.getElementById('btn-feedback'),
  feedbackModal: document.getElementById('feedback-modal'),
  btnFeedbackClose: document.getElementById('btn-feedback-close'),
  btnFeedbackCancel: document.getElementById('btn-feedback-cancel'),
  btnFeedbackCopy: document.getElementById('btn-feedback-copy'),
  btnFeedbackSubmit: document.getElementById('btn-feedback-submit'),
  fbSignGroup: document.getElementById('fb-sign-group'),
  fbSignSelect: document.getElementById('fb-sign-select'),
  fbSignCustom: document.getElementById('fb-sign-custom'),
  fbCategory: document.getElementById('fb-category'),
  fbDetails: document.getElementById('fb-details'),
  fbIncludeCtx: document.getElementById('fb-include-ctx'),
  compareHud: document.getElementById('compare-hud'),
  compareMetrics: document.getElementById('compare-metrics'),
  btnExportMenu: document.getElementById('btn-export-menu'),
  exportMenu: document.getElementById('export-menu'),
  selExportRig: document.getElementById('sel-export-rig'),
  exportRigStatus: document.getElementById('export-rig-status'),
  btnExportGlbFull: document.querySelector('#export-menu button[data-export="glb_full"]'),
  toast: document.getElementById('toast'),
  btnPlay: document.getElementById('btn-play'),
  btnStepBack: document.getElementById('btn-step-back'),
  btnStepFwd: document.getElementById('btn-step-fwd'),
  btnRestart: document.getElementById('btn-restart'),
  timecode: document.getElementById('timecode'),
  selPlaybackMode: document.getElementById('sel-playback-mode'),
  ctrlCutMode: document.getElementById('ctrl-cut-mode'),
  selCutMode: document.getElementById('sel-cut-mode'),
  selTransStyle: document.getElementById('sel-trans-style'),
  selEaseMode: document.getElementById('sel-ease-mode'),
  ctrlBlend: document.getElementById('ctrl-blend'),
  ctrlAutoBlend: document.getElementById('ctrl-auto-blend'),
  ctrlHold: document.getElementById('ctrl-hold'),
  ctrlKpPad: document.getElementById('ctrl-kp-pad'),
  ctrlTrimIn: document.getElementById('ctrl-trim-in'),
  ctrlTrimOut: document.getElementById('ctrl-trim-out'),
  slBlend: document.getElementById('sl-blend'),
  valBlend: document.getElementById('val-blend'),
  chkAutoBlend: document.getElementById('chk-auto-blend'),
  slHold: document.getElementById('sl-hold'),
  valHold: document.getElementById('val-hold'),
  slKpPad: document.getElementById('sl-kp-pad'),
  valKpPad: document.getElementById('val-kp-pad'),
  slTrimIn: document.getElementById('sl-trim-in'),
  valTrimIn: document.getElementById('val-trim-in'),
  slTrimOut: document.getElementById('sl-trim-out'),
  valTrimOut: document.getElementById('val-trim-out'),
  selAntiClip: document.getElementById('sel-anticlip'),
  ctrlClearance: document.getElementById('ctrl-clearance'),
  slClearance: document.getElementById('sl-clearance'),
  valClearance: document.getElementById('val-clearance'),
  slSpeed: document.getElementById('sl-speed'),
  valSpeed: document.getElementById('val-speed'),
  chkOuterNeutral: document.getElementById('chk-outer-neutral'),
  chkLoop: document.getElementById('chk-loop'),
  trackContainer: document.getElementById('track-container'),
  trackSegments: document.getElementById('track-segments'),
  trackKeyposes: document.getElementById('track-keyposes'),
  playhead: document.getElementById('playhead'),
};

// ------------------------------------------------------------------ Three.js scene
const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(36, 1, 0.05, 50);
camera.position.set(0, 1.48, 2.35);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
els.canvasHost.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.target.set(0, 1.42, 0);
controls.minDistance = 0.45;
controls.maxDistance = 6.0;
controls.update();

// Studio 3-point lighting for clear finger readability
const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 1.1);
scene.add(hemi);

const keyLight = new THREE.DirectionalLight(0xffffff, 1.8);
keyLight.position.set(1.8, 2.8, 2.5);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.75);
fillLight.position.set(-2.2, 1.6, 1.8);
scene.add(fillLight);

const rimLight = new THREE.DirectionalLight(0xfde68a, 0.65);
rimLight.position.set(0.2, 2.2, -2.5);
scene.add(rimLight);

const grid = new THREE.GridHelper(4, 16, 0x334155, 0x1e293b);
scene.add(grid);

function setCameraPreset(preset) {
  const zMult = state.compareMode ? 1.32 : 1.0;
  if (preset === 'front') {
    camera.position.set(0, 1.48, 2.25 * zMult);
    controls.target.set(0, 1.42, 0);
  } else if (preset === 'threequarter') {
    camera.position.set(1.15 * zMult, 1.54, 1.95 * zMult);
    controls.target.set(0, 1.42, 0);
  } else if (preset === 'hands') {
    camera.position.set(0, 1.42, 1.15 * zMult);
    controls.target.set(0, 1.38, 0.12);
  } else if (preset === 'side') {
    camera.position.set(2.15 * zMult, 1.48, 0.1);
    controls.target.set(0, 1.42, 0);
  }
  controls.update();
}

document.querySelectorAll('.hud-cams button').forEach((btn) => {
  btn.addEventListener('click', () => setCameraPreset(btn.dataset.cam));
});

function resizeRenderer() {
  const rect = els.canvasHost.getBoundingClientRect();
  const w = Math.max(1, rect.width);
  const h = Math.max(1, rect.height);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
}
window.addEventListener('resize', resizeRenderer);
resizeRenderer();

// ------------------------------------------------------------------ SGB1 compact binary clip decoder
const _textDecoder = new TextDecoder('utf-8');

function decodeSgb1Clip(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  if (
    dv.byteLength < 12 ||
    dv.getUint8(0) !== 0x53 || // S
    dv.getUint8(1) !== 0x47 || // G
    dv.getUint8(2) !== 0x42 || // B
    dv.getUint8(3) !== 0x31    // 1
  ) {
    throw new Error('Invalid SGB1 binary clip header');
  }
  const headerLen = dv.getUint32(4, true);
  const headerBytes = new Uint8Array(arrayBuffer, 12, headerLen);
  const hdr = JSON.parse(_textDecoder.decode(headerBytes));

  const nFrames = hdr.frameCount;
  const animBones = hdr.animBones || [];
  const staticRot = hdr.staticRot || {};
  const animTransBones = hdr.animTransBones || [];
  const staticTrans = hdr.staticTrans || {};
  const transScale = hdr.transScale || 0.01;

  const payloadOffset = 12 + headerLen;
  const i16 = new Int16Array(arrayBuffer, payloadOffset);
  let cursor = 0;

  const rotations = {};
  const invQ = 1 / 32767;
  const rotStride = nFrames * 4;
  for (let b = 0; b < animBones.length; b++) {
    const out = new Float32Array(rotStride);
    for (let k = 0; k < rotStride; k++) {
      out[k] = i16[cursor++] * invQ;
    }
    rotations[animBones[b]] = out;
  }
  for (const [bn, q] of Object.entries(staticRot)) {
    rotations[bn] = new Float32Array(q);
  }

  const translations = {};
  const transStride = nFrames * 3;
  for (let b = 0; b < animTransBones.length; b++) {
    const out = new Float32Array(transStride);
    for (let k = 0; k < transStride; k++) {
      out[k] = i16[cursor++] * transScale;
    }
    translations[animTransBones[b]] = out;
  }
  for (const [bn, t] of Object.entries(staticTrans)) {
    translations[bn] = new Float32Array(t);
  }

  return {
    id: hdr.id,
    name: hdr.name,
    stamp: hdr.stamp,
    source: hdr.source,
    fps: hdr.fps,
    frameCount: nFrames,
    duration: hdr.duration,
    leadInFrames: hdr.leadInFrames ?? 10,
    leadOutFrames: hdr.leadOutFrames ?? 10,
    keyposes: hdr.keyposes || [],
    bones: Object.keys(rotations).sort(),
    rotations,
    translations,
  };
}

// ------------------------------------------------------------------ loading assets
async function loadClip(id) {
  if (id.startsWith('fs:')) {
    const word = id.slice(3);
    return synthesizeFingerspellingClip(word, state.fingerspelling, { easeMode: state.easeMode });
  }
  if (state.clipCache.has(id)) return state.clipCache.get(id);
  const entry = state.manifest.clips.find((c) => c.id === id);
  if (!entry) throw new Error(`Unknown clip id: ${id}`);
  const res = await fetch(`${ASSETS_BASE}/${entry.file}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to fetch ${entry.file}: HTTP ${res.status}`);
  const data = entry.file.endsWith('.bin')
    ? decodeSgb1Clip(await res.arrayBuffer())
    : await res.json();
  state.clipCache.set(id, data);
  return data;
}

async function initApp() {
  try {
    els.loadingText.textContent = 'Loading manifest.json…';
    const mRes = await fetch(`${ASSETS_BASE}/manifest.json`, { cache: 'no-store' });
    if (!mRes.ok) throw new Error(`Failed to load manifest.json (HTTP ${mRes.status})`);
    state.manifest = await mRes.json();

    if (state.manifest.fingerspelling && state.manifest.fingerspelling.file) {
      try {
        const fsRes = await fetch(`${ASSETS_BASE}/${state.manifest.fingerspelling.file}`, { cache: 'no-store' });
        if (fsRes.ok) state.fingerspelling = await fsRes.json();
      } catch (e) {
        console.warn('Fingerspelling load skipped:', e);
      }
    }

    els.loadingText.textContent = `Loading ${state.manifest.avatar.file}…`;
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync(`${ASSETS_BASE}/${state.manifest.avatar.file}?v=6`);
    const root = gltf.scene;
    const unitScale = state.manifest.unitScale ?? 0.01;
    root.scale.setScalar(unitScale);
    scene.add(root);
    state.avatarRoot = root;

    // Collect every THREE.Bone by name for instant O(1) SLERP updates + preserve bind-pose positions
    let boneCount = 0;
    root.traverse((obj) => {
      if (obj.isBone) {
        obj.userData.bindPosition = obj.position.clone();
        state.boneMap[obj.name] = obj;
        boneCount++;
      }
      if (obj.isSkinnedMesh) {
        obj.frustumCulled = false;
      }
    });

    state.skeletonHelper = new THREE.SkeletonHelper(root);
    state.skeletonHelper.visible = false;
    scene.add(state.skeletonHelper);

    const fsTag = state.fingerspelling ? ' · A–Z Fingerspelling' : '';
    els.hudSub.textContent = `${state.manifest.rig || 'Galtis 8'} · ${boneCount} bones · ${state.manifest.clips.length} signs${fsTag}`;

    syncAllControlsFromState();
    renderDictionary();

    // Optional URL query presets (?signs=...&compare=1&transition=inertialize)
    const params = new URLSearchParams(window.location.search);
    const urlTrans = params.get('transition');
    if (urlTrans && ['bridge', 'inertialize', 'overlap', 'hold', 'cut'].includes(urlTrans)) {
      state.transitionStyle = urlTrans;
      syncAllControlsFromState();
    }
    const urlSigns = params.get('signs');
    if (urlSigns) {
      els.glossInput.value = urlSigns;
      await applyGlossString();
    } else {
      await loadDemoSequence();
    }
    if (params.get('compare') === '1') {
      setCompareMode(true);
    }
    els.loadingOverlay.classList.add('hidden');
  } catch (err) {
    console.error(err);
    els.loadingText.textContent = `Error: ${err.message}`;
  }
}

// ------------------------------------------------------------------ dictionary & sequence UI (scalable for 2,600+ signs)
let _dictFilter = '';
let _dictRenderLimit = 80;

function renderDictionary(filter = _dictFilter, resetLimit = true) {
  _dictFilter = filter;
  if (resetLimit) _dictRenderLimit = 80;
  const q = filter.trim().toLowerCase();
  const allClips = state.manifest?.clips || [];
  let clips;
  if (!q) {
    clips = allClips;
  } else {
    // Prioritize exact & prefix matches before substring matches
    const exact = [];
    const prefix = [];
    const contains = [];
    for (const c of allClips) {
      const low = c.name.toLowerCase();
      if (low === q || c.id === q) exact.push(c);
      else if (low.startsWith(q)) prefix.push(c);
      else if (low.includes(q) || c.id.includes(q)) contains.push(c);
    }
    clips = exact.concat(prefix, contains);
  }
  els.dictCount.textContent = q ? `${clips.length} / ${allClips.length}` : `${allClips.length}`;
  els.dictList.innerHTML = '';

  const slice = clips.slice(0, _dictRenderLimit);
  const frag = document.createDocumentFragment();
  for (const c of slice) {
    const card = document.createElement('div');
    card.className = 'dict-card';
    card.innerHTML = `
      <div>
        <div class="dict-card-name">${c.name}</div>
        <div class="dict-card-meta">${c.duration.toFixed(2)}s · ${c.frameCount}f @ ${c.fps}fps · ${c.keyposes.length} keyposes</div>
      </div>
      <span class="dict-card-add">+</span>
    `;
    card.addEventListener('click', () => appendClipToQueue(c.id));
    frag.appendChild(card);
  }
  if (clips.length > slice.length) {
    const more = document.createElement('button');
    more.className = 'ghost';
    more.style.cssText = 'width:100%;margin-top:6px;padding:7px;font-size:12px;';
    const rem = clips.length - slice.length;
    more.textContent = `Show ${Math.min(100, rem)} more (${slice.length} of ${clips.length} shown)`;
    more.addEventListener('click', () => {
      _dictRenderLimit += 100;
      renderDictionary(_dictFilter, false);
    });
    frag.appendChild(more);
  }
  els.dictList.appendChild(frag);
}

async function appendClipToQueue(id) {
  state.queueIds.push(id);
  await rebuildSequence(true);
}

async function loadDemoSequence() {
  const available = state.manifest?.clips || [];
  if (!available.length) return;
  const count = Math.min(3, available.length);
  state.queueIds = available.slice(0, count).map((c) => c.id);
  await rebuildSequence(false);
  state.timelineFrame = 0;
  state.playing = true;
  syncPlayButton();
}

async function rebuildSequence(keepFrame = false) {
  const clips = [];
  for (const id of state.queueIds) {
    const clip = await loadClip(id);
    if (clip) clips.push(clip);
  }
  state.loadedClips = clips;
  const baseOpts = {
    playbackMode: state.playbackMode,
    cutMode: state.cutMode,
    transitionStyle: state.transitionStyle,
    easeMode: state.easeMode,
    blendFrames: state.blendFrames,
    autoBlend: state.autoBlend,
    holdFrames: state.holdFrames,
    keyposePad: state.keyposePad,
    trimLeadIn: state.trimLeadIn,
    trimLeadOut: state.trimLeadOut,
    keepOuterNeutral: state.keepOuterNeutral,
  };
  state.sequence = buildSequence(clips, baseOpts);

  if (state.compareMode) {
    state.compareSeqA = buildSequence(clips, {
      ...baseOpts,
      playbackMode: 'mocap',
      transitionStyle: 'bridge',
      easeMode: 'squad',
      autoBlend: false,
    });
    state.compareSeqB = buildSequence(clips, {
      ...baseOpts,
      playbackMode: 'mocap',
      transitionStyle: 'inertialize',
      easeMode: 'inertialize',
      autoBlend: true,
    });
    renderCompareMetrics();
  }

  syncControlVisibility();
  const activeSeq = state.compareMode && state.compareSeqA ? state.compareSeqA : state.sequence;
  if (!keepFrame || state.timelineFrame > activeSeq.totalFrames) {
    state.timelineFrame = 0;
  }
  renderSequenceList();
  renderTimelineTrack();
  applyFrame(state.timelineFrame);
}

function ensureCompareAvatar() {
  if (state.compareAvatarRoot || !state.avatarRoot) return;
  const clone = SkeletonUtils.clone(state.avatarRoot);
  const unitScale = state.manifest?.unitScale ?? 0.01;
  clone.scale.setScalar(unitScale);
  clone.position.set(0.52, 0, 0);
  clone.visible = false;
  scene.add(clone);

  const bMap = {};
  clone.traverse((obj) => {
    if (obj.isBone) {
      obj.userData.bindPosition = obj.position.clone();
      bMap[obj.name] = obj;
    }
    if (obj.isSkinnedMesh) {
      obj.frustumCulled = false;
    }
  });
  state.compareAvatarRoot = clone;
  state.compareBoneMap = bMap;
  state.compareSkeletonHelper = new THREE.SkeletonHelper(clone);
  state.compareSkeletonHelper.visible = false;
  scene.add(state.compareSkeletonHelper);
}

function renderCompareMetrics() {
  if (!els.compareMetrics) return;
  if (!state.compareMode || !state.compareSeqA || !state.compareSeqB) {
    els.compareMetrics.innerHTML = '';
    return;
  }
  const mA = computeSequenceMetrics(state.compareSeqA);
  const mB = computeSequenceMetrics(state.compareSeqB);
  const fmtList = (arr) => (arr.length ? arr.map((n) => `${n}f`).join(', ') : '—');
  const winSeamB = mB.avgSeamDeg < mA.avgSeamDeg - 0.5;
  const winSeamA = mA.avgSeamDeg < mB.avgSeamDeg - 0.5;
  const winAccelB = mB.rmsAccelDegS2 < mA.rmsAccelDegS2;
  const winAccelA = mA.rmsAccelDegS2 < mB.rmsAccelDegS2;
  const winVelB = mB.peakAngVelDegS < mA.peakAngVelDegS;
  const winVelA = mA.peakAngVelDegS < mB.peakAngVelDegS;

  els.compareMetrics.innerHTML = `
    <span class="cm-hdr">Transition Metric</span>
    <span class="cm-hdr a">A · SLERP (SQUAD)</span>
    <span class="cm-hdr b">B · MM Inertialize (WIP)</span>
    <span class="cm-lbl">Seam Pose Jump (avg)</span>
    <span class="cm-val ${winSeamA ? 'cm-win' : ''}">${mA.avgSeamDeg}°</span>
    <span class="cm-val ${winSeamB ? 'cm-win' : ''}">${mB.avgSeamDeg}°</span>
    <span class="cm-lbl">Blend Durations</span>
    <span class="cm-val">${fmtList(mA.transitionFrames)}</span>
    <span class="cm-val">${fmtList(mB.transitionFrames)}</span>
    <span class="cm-lbl">Peak Arm Speed</span>
    <span class="cm-val ${winVelA ? 'cm-win' : ''}">${mA.peakAngVelDegS}°/s</span>
    <span class="cm-val ${winVelB ? 'cm-win' : ''}">${mB.peakAngVelDegS}°/s</span>
    <span class="cm-lbl">RMS Seam Accel (lower=smoother)</span>
    <span class="cm-val ${winAccelA ? 'cm-win' : ''}">${mA.rmsAccelDegS2}°/s²</span>
    <span class="cm-val ${winAccelB ? 'cm-win' : ''}">${mB.rmsAccelDegS2}°/s²</span>
    <span class="cm-lbl">Total Length</span>
    <span class="cm-val">${mA.durationSec.toFixed(2)}s (${mA.totalFrames}f)</span>
    <span class="cm-val">${mB.durationSec.toFixed(2)}s (${mB.totalFrames}f)</span>
  `;
}

function setCompareMode(enabled) {
  state.compareMode = Boolean(enabled);
  els.btnCompare?.classList.toggle('active-toggle', state.compareMode);
  els.compareHud?.classList.toggle('hidden', !state.compareMode);

  if (state.compareMode) {
    ensureCompareAvatar();
    if (state.avatarRoot) state.avatarRoot.position.set(-0.52, 0, 0);
    if (state.compareAvatarRoot) state.compareAvatarRoot.visible = true;
    if (state.compareSkeletonHelper && state.skeletonHelper) {
      state.compareSkeletonHelper.visible = state.skeletonHelper.visible;
    }
    setCameraPreset('front');
  } else {
    if (state.avatarRoot) state.avatarRoot.position.set(0, 0, 0);
    if (state.compareAvatarRoot) state.compareAvatarRoot.visible = false;
    if (state.compareSkeletonHelper) state.compareSkeletonHelper.visible = false;
    setCameraPreset('front');
  }
  rebuildSequence(true);
}

function renderSequenceList(activeClipIndex = -1) {
  els.seqCount.textContent = `${state.queueIds.length}`;
  if (!state.queueIds.length) {
    els.seqList.innerHTML = '<div class="seq-empty">Click signs below or type a gloss sequence above.</div>';
    return;
  }
  const byId = new Map((state.manifest?.clips || []).map((c) => [c.id, c]));
  els.seqList.innerHTML = '';
  state.queueIds.forEach((id, idx) => {
    const c = byId.get(id);
    const displayName = id.startsWith('fs:') ? `${id.slice(3).toUpperCase()} (Fingerspell)` : (c ? c.name : id);
    const row = document.createElement('div');
    row.className = 'seq-item' + (idx === activeClipIndex ? ' playing' : '');
    row.dataset.seqIndex = String(idx);
    row.innerHTML = `
      <div class="seq-item-name"><span class="seq-item-idx">${idx + 1}.</span>${displayName}</div>
      <div class="seq-item-controls">
        <button data-act="up" title="Move earlier">↑</button>
        <button data-act="down" title="Move later">↓</button>
        <button data-act="del" class="remove" title="Remove">×</button>
      </div>
    `;
    row.querySelector('[data-act="up"]').addEventListener('click', async () => {
      if (idx === 0) return;
      [state.queueIds[idx - 1], state.queueIds[idx]] = [state.queueIds[idx], state.queueIds[idx - 1]];
      await rebuildSequence(false);
    });
    row.querySelector('[data-act="down"]').addEventListener('click', async () => {
      if (idx >= state.queueIds.length - 1) return;
      [state.queueIds[idx + 1], state.queueIds[idx]] = [state.queueIds[idx], state.queueIds[idx + 1]];
      await rebuildSequence(false);
    });
    row.querySelector('[data-act="del"]').addEventListener('click', async () => {
      state.queueIds.splice(idx, 1);
      await rebuildSequence(false);
    });
    els.seqList.appendChild(row);
  });
}

function renderTimelineTrack() {
  els.trackSegments.innerHTML = '';
  els.trackKeyposes.innerHTML = '';
  const seq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
  if (!seq || !seq.segments.length) return;

  const disp = seq.displaySegments || seq.segments;
  let clipToggle = 0;
  for (const seg of disp) {
    const widthPct = ((seg.timelineEnd - seg.timelineStart) / seq.totalFrames) * 100;
    const durF = Math.round(seg.timelineEnd - seg.timelineStart);
    const div = document.createElement('div');
    if (seg.kind === 'clip') {
      div.className = 'track-seg clip' + (clipToggle++ % 2 === 1 ? ' alt' : '');
      div.textContent = seg.label;
      div.title = `${seg.label} (kept clip frames ${seg.startFrame}–${seg.endFrame} of ${seg.clip.frameCount - 1})`;
    } else if (seg.kind === 'inertialize') {
      div.className = 'track-seg inertialize';
      div.textContent = `MM ${durF}f`;
      div.title = `Motion-Matched Inertialization: ${seg.label} (${durF}f, seam ${seg.matchedSeamDeg?.toFixed?.(1) ?? '?'}° vs ${seg.nomSeamDeg?.toFixed?.(1) ?? '?'}°)`;
    } else if (seg.kind === 'overlap') {
      div.className = 'track-seg overlap';
      div.textContent = `XF ${durF}f`;
      div.title = `Overlap Crossfade: ${seg.label} (${durF}f)`;
    } else if (seg.kind === 'hold') {
      div.className = 'track-seg hold';
      div.textContent = `H ${durF}f`;
      div.title = `${seg.label} (${durF}f)`;
    } else {
      div.className = 'track-seg blend';
      div.textContent = `${durF}f`;
      div.title = `SLERP Bridge: ${seg.label} (${durF}f)`;
    }
    div.style.width = `${widthPct}%`;
    els.trackSegments.appendChild(div);
  }

  for (const kp of seq.keyposes) {
    const marker = document.createElement('div');
    marker.className = 'track-kp';
    marker.style.left = `${(kp.timelineFrame / seq.totalFrames) * 100}%`;
    els.trackKeyposes.appendChild(marker);
  }
}

// ------------------------------------------------------------------ evaluation & HUD
let _lastActiveSeqIdx = -1;

function applyFrame(tFrame) {
  const seq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
  if (!seq || !seq.segments.length) {
    els.hudLabel.textContent = 'No signs in sequence';
    els.hudDot.classList.remove('blend', 'overlap', 'hold', 'inertialize');
    els.timecode.textContent = '0.00s / 0.00s (f 0 / 0)';
    els.playhead.style.left = '0%';
    return;
  }

  const antiClipOpts = { mode: state.antiClipMode, clearanceCm: state.clearanceCm };
  const info = evaluateSequence(seq, tFrame, state.boneMap, state.avatarRoot, antiClipOpts);
  if (state.compareMode && state.compareSeqB && state.compareAvatarRoot) {
    const frameB = mapPhaseLockedFrame(seq, tFrame, state.compareSeqB);
    evaluateSequence(state.compareSeqB, frameB, state.compareBoneMap, state.compareAvatarRoot, antiClipOpts);
  }
  const pct = (tFrame / Math.max(1, seq.totalFrames)) * 100;
  els.playhead.style.left = `${Math.max(0, Math.min(100, pct))}%`;

  const sec = tFrame / seq.fps;
  els.timecode.textContent = `${sec.toFixed(2)}s / ${seq.duration.toFixed(2)}s (f ${Math.round(tFrame)} / ${seq.totalFrames})`;

  if (info) {
    const acTag = info.antiClipped ? ' · anti-clip' : '';
    els.hudDot.classList.remove('blend', 'overlap', 'hold', 'inertialize');
    if (state.compareMode && (info.kind === 'blend' || info.kind === 'inertialize')) {
      els.hudLabel.textContent = `Compare Transition: ${info.label} (${Math.round(info.alpha * 100)}%)${acTag}`;
      els.hudDot.classList.add('inertialize');
      updatePlayingHighlight(-1);
    } else if (info.kind === 'inertialize') {
      els.hudLabel.textContent = `MM Inertialize (WIP): ${info.label} (${Math.round(info.alpha * 100)}%)${acTag}`;
      els.hudDot.classList.add('inertialize');
      updatePlayingHighlight(-1);
    } else if (info.kind === 'blend') {
      els.hudLabel.textContent = `SLERP Bridge: ${info.label} (${Math.round(info.alpha * 100)}%)${acTag}`;
      els.hudDot.classList.add('blend');
      updatePlayingHighlight(-1);
    } else if (info.kind === 'overlap') {
      els.hudLabel.textContent = `Crossfade: ${info.label} (${Math.round(info.alpha * 100)}%)${acTag}`;
      els.hudDot.classList.add('overlap');
      updatePlayingHighlight(-1);
    } else if (info.kind === 'hold') {
      els.hudLabel.textContent = `${info.label}${acTag}`;
      els.hudDot.classList.add('hold');
      updatePlayingHighlight(info.segment.index);
    } else {
      els.hudLabel.textContent = `${info.label}${acTag}`;
      updatePlayingHighlight(info.segment.index);
    }
  }
}

function syncControlVisibility() {
  const isMocap = state.playbackMode === 'mocap';
  const isKp = isMocap && state.cutMode === 'keypose';
  const isFixed = isMocap && state.cutMode === 'fixed';
  const isCut = state.transitionStyle === 'cut';
  const isHold = state.transitionStyle === 'hold';
  els.ctrlCutMode.classList.toggle('hidden-ctrl', !isMocap);
  els.ctrlKpPad.classList.toggle('hidden-ctrl', !isKp);
  els.ctrlTrimIn.classList.toggle('hidden-ctrl', !isFixed);
  els.ctrlTrimOut.classList.toggle('hidden-ctrl', !isFixed);
  els.ctrlBlend.classList.toggle('hidden-ctrl', isCut);
  els.ctrlAutoBlend.classList.toggle('hidden-ctrl', isCut);
  els.ctrlHold.classList.toggle('hidden-ctrl', !isHold);
  els.ctrlClearance.classList.toggle('hidden-ctrl', state.antiClipMode === 'off');
  // Overlap Crossfade and Motion-Matched Inertialization only apply in Full Mocap mode
  const optOverlap = els.selTransStyle.querySelector('option[value="overlap"]');
  if (optOverlap) optOverlap.disabled = !isMocap;
  const optInert = els.selTransStyle.querySelector('option[value="inertialize"]');
  if (optInert) optInert.disabled = !isMocap;
  if (!isMocap && (state.transitionStyle === 'overlap' || state.transitionStyle === 'inertialize')) {
    state.transitionStyle = 'bridge';
    els.selTransStyle.value = 'bridge';
  }
}

function updatePlayingHighlight(activeIdx) {
  if (activeIdx === _lastActiveSeqIdx) return;
  _lastActiveSeqIdx = activeIdx;
  els.seqList.querySelectorAll('.seq-item').forEach((el) => {
    el.classList.toggle('playing', Number(el.dataset.seqIndex) === activeIdx);
  });
}

function syncPlayButton() {
  els.btnPlay.textContent = state.playing ? 'Pause' : 'Play';
}

// ------------------------------------------------------------------ toast & project (.txt) import
let _toastTimer = null;
function showToast(msg, ms = 3200) {
  if (!els.toast) return;
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
}

function resolveSignTokens(tokens) {
  const clips = state.manifest?.clips || [];
  const matched = [];
  for (const rawTok of tokens) {
    const token = rawTok.trim();
    if (!token) continue;
    // Explicit FS:<word> forces fingerspelling
    if (/^fs:/i.test(token)) {
      const clean = token.slice(3).replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (clean && state.fingerspelling) matched.push(`fs:${clean}`);
      continue;
    }
    const low = token.toLowerCase();
    const hit =
      clips.find((c) => c.name.toLowerCase() === low || c.id === low) ||
      clips.find((c) => c.name.toLowerCase().startsWith(low)) ||
      clips.find((c) => c.name.toLowerCase().includes(low));
    if (hit) {
      matched.push(hit.id);
    } else if (state.fingerspelling && /[a-z0-9]/i.test(token)) {
      matched.push(`fs:${token.replace(/[^a-z0-9]/gi, '').toLowerCase()}`);
    }
  }
  return matched;
}

function syncAllControlsFromState() {
  els.selPlaybackMode.value = state.playbackMode;
  els.selCutMode.value = state.cutMode;
  els.selTransStyle.value = state.transitionStyle;
  els.selEaseMode.value = state.easeMode;
  els.slBlend.value = String(state.blendFrames);
  els.valBlend.textContent = `${state.blendFrames}f`;
  els.chkAutoBlend.checked = state.autoBlend;
  els.slHold.value = String(state.holdFrames);
  els.valHold.textContent = `${state.holdFrames}f`;
  els.slKpPad.value = String(state.keyposePad);
  els.valKpPad.textContent = `${state.keyposePad}f`;
  els.slTrimIn.value = String(state.trimLeadIn);
  els.valTrimIn.textContent = `${state.trimLeadIn}f`;
  els.slTrimOut.value = String(state.trimLeadOut);
  els.valTrimOut.textContent = `${state.trimLeadOut}f`;
  els.chkOuterNeutral.checked = state.keepOuterNeutral;
  els.selAntiClip.value = state.antiClipMode;
  els.slClearance.value = String(state.clearanceCm);
  els.valClearance.textContent = `${state.clearanceCm.toFixed(1)}cm`;
  els.slSpeed.value = String(state.speed);
  els.valSpeed.textContent = `${state.speed.toFixed(2)}×`;
  syncControlVisibility();
}

async function loadProjectTxtString(text, filename = 'project.txt') {
  const { settings: s, signs } = parseProjectTxt(text);
  const asBool = (v, fb) => (v == null ? fb : /^(true|1|yes|on)$/i.test(v));
  const asNum = (v, fb, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
  };
  if (s.mode && ['keypose_slerp', 'mocap'].includes(s.mode)) state.playbackMode = s.mode;
  if (s.cut && ['keypose', 'fixed', 'none'].includes(s.cut)) state.cutMode = s.cut;
  if (s.transition && ['bridge', 'inertialize', 'overlap', 'hold', 'cut'].includes(s.transition)) state.transitionStyle = s.transition;
  if (s.curve && ['squad', 'smoothstep', 'cubic', 'smootherstep', 'easeout', 'linear'].includes(s.curve)) state.easeMode = s.curve;
  if (s.blend != null) state.blendFrames = Math.round(asNum(s.blend, state.blendFrames, 0, 30));
  if (s.autoblend != null) state.autoBlend = asBool(s.autoblend, state.autoBlend);
  if (s.hold != null) state.holdFrames = Math.round(asNum(s.hold, state.holdFrames, 1, 12));
  if (s.keyposepad != null) state.keyposePad = Math.round(asNum(s.keyposepad, state.keyposePad, 0, 12));
  if (s.trimin != null) state.trimLeadIn = Math.round(asNum(s.trimin, state.trimLeadIn, 0, 24));
  if (s.trimout != null) state.trimLeadOut = Math.round(asNum(s.trimout, state.trimLeadOut, 0, 24));
  if (s.outerneutral != null) state.keepOuterNeutral = asBool(s.outerneutral, state.keepOuterNeutral);
  if (s.anticlip && ['always', 'transitions', 'off'].includes(s.anticlip)) state.antiClipMode = s.anticlip;
  if (s.clearancecm != null) state.clearanceCm = asNum(s.clearancecm, state.clearanceCm, 0, 8);
  if (s.speed != null) state.speed = asNum(s.speed, state.speed, 0.25, 2.0);

  const ids = resolveSignTokens(signs);
  if (ids.length) state.queueIds = ids;
  syncAllControlsFromState();
  await rebuildSequence(false);
  state.timelineFrame = 0;
  state.playing = true;
  syncPlayButton();
  showToast(`Loaded ${filename}: ${ids.length} sign(s) restored`);
}

// ------------------------------------------------------------------ gloss parser
async function applyGlossString() {
  const raw = els.glossInput.value.trim();
  if (!raw || !state.manifest) return;
  const parts = raw.includes(',') || raw.includes(';')
    ? raw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean)
    : raw.split(/\s+/).filter(Boolean);

  const matched = resolveSignTokens(parts);
  if (matched.length) {
    state.queueIds = matched;
    await rebuildSequence(false);
    state.playing = true;
    syncPlayButton();
  }
}

// ------------------------------------------------------------------ events
let _searchDebounce = null;
els.dictSearch.addEventListener('input', (e) => {
  const val = e.target.value;
  if (_searchDebounce) clearTimeout(_searchDebounce);
  _searchDebounce = setTimeout(() => renderDictionary(val, true), 60);
});
els.btnApplyGloss.addEventListener('click', applyGlossString);
els.glossInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') applyGlossString();
});
els.btnClearSeq.addEventListener('click', async () => {
  state.queueIds = [];
  await rebuildSequence(false);
});
els.btnDemo.addEventListener('click', loadDemoSequence);

els.btnSkeleton.addEventListener('click', () => {
  if (!state.skeletonHelper) return;
  state.skeletonHelper.visible = !state.skeletonHelper.visible;
  if (state.compareSkeletonHelper) {
    state.compareSkeletonHelper.visible = state.compareMode && state.skeletonHelper.visible;
  }
  els.btnSkeleton.classList.toggle('active-toggle', state.skeletonHelper.visible);
});

els.btnCompare?.addEventListener('click', () => {
  setCompareMode(!state.compareMode);
});

// Load .txt button & drag-and-drop anywhere onto the window
els.btnLoadTxt.addEventListener('click', () => els.fileLoadTxt.click());
els.fileLoadTxt.addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    await loadProjectTxtString(text, file.name);
  } catch (err) {
    console.error(err);
    showToast(`Load failed: ${err.message}`);
  } finally {
    els.fileLoadTxt.value = '';
  }
});

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drop-highlight');
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) document.body.classList.remove('drop-highlight');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('drop-highlight');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.txt')) {
    showToast('Drop a saved .txt project file to recreate an animation');
    return;
  }
  try {
    await loadProjectTxtString(await file.text(), file.name);
  } catch (err) {
    console.error(err);
    showToast(`Drop load failed: ${err.message}`);
  }
});

// ------------------------------------------------------------------ Native Multi-Rig Export Pack Loader (Mixamo / MetaHuman)
const RIG_MANIFEST_FILES = {
  mixamo: 'manifest_mixamo.json',
  metahuman: 'manifest_metahuman.json',
};

async function ensureRigPackManifest(rigProfile) {
  if (rigProfile === 'galtis') return null;
  if (state.rigPacks[rigProfile]?.manifest) return state.rigPacks[rigProfile];
  const file = RIG_MANIFEST_FILES[rigProfile];
  if (!file) throw new Error(`Unknown rig profile: ${rigProfile}`);
  const res = await fetch(`${ASSETS_BASE}/${file}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Native ${rigProfile} pack not exported yet (${file} HTTP ${res.status}).`);
  const manifest = await res.json();
  const byId = new Map((manifest.clips || []).map((c) => [c.id, c]));
  const pack = { manifest, byId, clipCache: new Map(), rigRoot: null, boneMap: null };
  state.rigPacks[rigProfile] = pack;
  return pack;
}

async function ensureRigPackSkeleton(rigProfile) {
  const pack = await ensureRigPackManifest(rigProfile);
  if (pack.rigRoot && pack.boneMap) return pack;
  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(`${ASSETS_BASE}/${pack.manifest.avatar.file}?v=12`);
  const root = gltf.scene;
  const boneMap = {};
  root.traverse((obj) => {
    if (obj.isBone) {
      obj.userData.bindPosition = obj.position.clone();
      boneMap[obj.name] = obj;
      // Three.js GLTFLoader sanitizes colons out of Mixamo bone names ('mixamorig:Hips' -> 'mixamorigHips')
      if (obj.name.startsWith('mixamorig') && !obj.name.includes(':')) {
        boneMap[obj.name.replace(/^mixamorig/, 'mixamorig:')] = obj;
      }
    }
  });
  pack.rigRoot = root;
  pack.boneMap = boneMap;
  return pack;
}

async function buildRigExportState(rigProfile) {
  if (rigProfile === 'galtis') return { exportState: state, rigTag: '' };
  const pack = await ensureRigPackSkeleton(rigProfile);
  const missing = [];
  const nativeClips = [];
  for (const id of state.queueIds) {
    if (id.startsWith('fs:')) {
      missing.push(`${id.slice(3).toUpperCase()} (Fingerspell)`);
      continue;
    }
    const entry = pack.byId.get(id);
    if (!entry) {
      const gEntry = state.manifest?.clips?.find((c) => c.id === id);
      missing.push(gEntry ? gEntry.name : id);
      continue;
    }
    let clip = pack.clipCache.get(id);
    if (!clip) {
      const res = await fetch(`${ASSETS_BASE}/${entry.file}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`Failed to fetch ${entry.file} (HTTP ${res.status})`);
      clip = entry.file.endsWith('.bin') ? decodeSgb1Clip(await res.arrayBuffer()) : await res.json();
      pack.clipCache.set(id, clip);
    }
    nativeClips.push(clip);
  }
  if (missing.length) {
    throw new Error(`Missing native ${rigProfile} clip(s): ${missing.join(', ')}`);
  }
  const sequence = buildSequence(nativeClips, {
    playbackMode: state.playbackMode,
    cutMode: state.cutMode,
    transitionStyle: state.transitionStyle,
    easeMode: state.easeMode,
    blendFrames: state.blendFrames,
    autoBlend: state.autoBlend,
    holdFrames: state.holdFrames,
    keyposePad: state.keyposePad,
    trimLeadIn: state.trimLeadIn,
    trimLeadOut: state.trimLeadOut,
    keepOuterNeutral: state.keepOuterNeutral,
  });
  const rigTag = rigProfile === 'mixamo' ? 'Mixamo' : 'MetaHuman';
  return {
    rigTag,
    exportState: {
      ...state,
      manifest: pack.manifest,
      sequence,
      avatarRoot: pack.rigRoot,
      boneMap: pack.boneMap,
      isSkeletonOnly: true,
    },
  };
}

async function updateExportRigStatus() {
  if (!els.exportRigStatus) return;
  const rig = state.exportRig;
  if (els.btnExportGlbFull) {
    els.btnExportGlbFull.disabled = rig !== 'galtis';
    els.btnExportGlbFull.style.opacity = rig !== 'galtis' ? '0.45' : '';
  }
  if (rig === 'galtis') {
    els.exportRigStatus.textContent = `✓ Native Galtis 8 UE5 (${state.manifest?.clips?.length || 0} signs)`;
    els.exportRigStatus.className = 'export-rig-status ok';
    return;
  }
  els.exportRigStatus.textContent = `Checking native ${rig} pack…`;
  els.exportRigStatus.className = 'export-rig-status';
  try {
    const pack = await ensureRigPackManifest(rig);
    const total = state.queueIds.length;
    const missing = [];
    for (const id of state.queueIds) {
      if (id.startsWith('fs:') || !pack.byId.has(id)) {
        const gEntry = state.manifest?.clips?.find((c) => c.id === id);
        missing.push(id.startsWith('fs:') ? `${id.slice(3).toUpperCase()} (FS)` : (gEntry ? gEntry.name : id));
      }
    }
    if (!total) {
      els.exportRigStatus.textContent = `Native ${rig} pack ready (${pack.byId.size} signs)`;
      els.exportRigStatus.className = 'export-rig-status ok';
    } else if (missing.length === 0) {
      els.exportRigStatus.textContent = `✓ All ${total}/${total} signs have native ${rig} clips (${pack.byId.size} total)`;
      els.exportRigStatus.className = 'export-rig-status ok';
    } else {
      els.exportRigStatus.textContent = `⚠ ${total - missing.length}/${total} native — missing: ${missing.slice(0, 3).join(', ')}`;
      els.exportRigStatus.className = 'export-rig-status warn';
    }
  } catch (err) {
    els.exportRigStatus.textContent = `⚠ ${err.message}`;
    els.exportRigStatus.className = 'export-rig-status warn';
  }
}

// Export dropdown menu
els.btnExportMenu.addEventListener('click', (e) => {
  e.stopPropagation();
  const willOpen = els.exportMenu.classList.contains('hidden');
  els.exportMenu.classList.toggle('hidden');
  if (willOpen) updateExportRigStatus();
});
window.addEventListener('click', () => els.exportMenu.classList.add('hidden'));
els.exportMenu.addEventListener('click', (e) => e.stopPropagation());
if (els.selExportRig) {
  els.selExportRig.addEventListener('change', (e) => {
    state.exportRig = e.target.value;
    updateExportRigStatus();
  });
}

async function runExport(kind) {
  els.exportMenu.classList.add('hidden');
  if (!state.sequence || !state.queueIds.length) {
    showToast('Add at least one sign before exporting.');
    return;
  }
  const prevBtn = els.btnExportMenu.textContent;
  const savedFrame = state.timelineFrame;
  const wasPlaying = state.playing;
  state.playing = false;
  syncPlayButton();
  els.btnExportMenu.disabled = true;

  try {
    if (kind === 'txt') {
      const now = new Date();
      const txt = serializeProjectTxt(state, now);
      const name = `${buildBaseFilename(state.queueIds, now)}.txt`;
      downloadBlob(new Blob([txt], { type: 'text/plain;charset=utf-8' }), name);
      showToast(`Saved ${name}`);
    } else if (kind === 'glb_full') {
      els.btnExportMenu.textContent = 'Baking GLB…';
      const res = await exportGLB(state, { animationOnly: false });
      showToast(`Exported ${res.filename} (${res.sizeKB} KB)`);
    } else if (kind === 'glb_anim') {
      els.btnExportMenu.textContent = `Baking ${state.exportRig} GLB…`;
      const { exportState, rigTag } = await buildRigExportState(state.exportRig);
      const res = await exportGLB(exportState, { animationOnly: true, rigTag });
      showToast(`Exported ${res.filename} (${res.sizeKB} KB)`);
    } else if (kind === 'bvh') {
      els.btnExportMenu.textContent = `Exporting ${state.exportRig} BVH…`;
      const { exportState, rigTag } = await buildRigExportState(state.exportRig);
      const res = exportBVH(exportState, { rigTag });
      showToast(`Exported ${res.filename} (${res.sizeKB} KB, ${res.bones} bones)`);
    } else if (kind === 'baked_json') {
      els.btnExportMenu.textContent = `Baking ${state.exportRig} JSON…`;
      const { exportState, rigTag } = await buildRigExportState(state.exportRig);
      const res = exportBakedJSON(exportState, { rigTag });
      showToast(`Exported ${res.filename} (${res.sizeKB} KB)`);
    } else if (kind === 'webm') {
      els.btnExportMenu.textContent = 'Recording 0%…';
      const res = await exportVideoWebM(state, {
        renderer,
        scene,
        camera,
        applyFrame,
        onProgress: (f, tot) => {
          els.btnExportMenu.textContent = `Recording ${Math.round((f / Math.max(1, tot)) * 100)}%…`;
        },
      });
      showToast(`Recorded ${res.filename} (${res.sizeKB} KB)`);
    }
  } catch (err) {
    console.error('Export failed:', err);
    showToast(`Export failed: ${err.message || err}`, 5000);
  } finally {
    applyFrame(savedFrame);
    els.btnExportMenu.textContent = prevBtn;
    els.btnExportMenu.disabled = false;
    state.playing = wasPlaying;
    syncPlayButton();
  }
}

els.exportMenu.querySelectorAll('button[data-export]').forEach((btn) => {
  btn.addEventListener('click', () => runExport(btn.dataset.export));
});

els.btnPlay.addEventListener('click', () => {
  state.playing = !state.playing;
  const activeSeq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
  if (state.playing && activeSeq && state.timelineFrame >= activeSeq.totalFrames) {
    state.timelineFrame = 0;
  }
  syncPlayButton();
});

els.btnRestart.addEventListener('click', () => {
  state.timelineFrame = 0;
  applyFrame(0);
});

els.btnStepBack.addEventListener('click', () => {
  state.playing = false;
  syncPlayButton();
  state.timelineFrame = Math.max(0, Math.round(state.timelineFrame) - 1);
  applyFrame(state.timelineFrame);
});

els.btnStepFwd.addEventListener('click', () => {
  state.playing = false;
  syncPlayButton();
  const activeSeq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
  const maxF = activeSeq ? activeSeq.totalFrames : 0;
  state.timelineFrame = Math.min(maxF, Math.round(state.timelineFrame) + 1);
  applyFrame(state.timelineFrame);
});

els.selPlaybackMode.addEventListener('change', async (e) => {
  state.playbackMode = e.target.value;
  if (state.playbackMode === 'keypose_slerp' && (state.transitionStyle === 'overlap' || state.transitionStyle === 'inertialize')) {
    state.transitionStyle = 'bridge';
    els.selTransStyle.value = 'bridge';
  }
  await rebuildSequence(true);
});

els.selCutMode.addEventListener('change', async (e) => {
  state.cutMode = e.target.value;
  await rebuildSequence(true);
});

els.selTransStyle.addEventListener('change', async (e) => {
  state.transitionStyle = e.target.value;
  await rebuildSequence(true);
});

els.selEaseMode.addEventListener('change', async (e) => {
  state.easeMode = e.target.value;
  await rebuildSequence(true);
});

els.slBlend.addEventListener('input', async (e) => {
  state.blendFrames = Number(e.target.value);
  els.valBlend.textContent = `${state.blendFrames}f`;
  await rebuildSequence(true);
});

els.chkAutoBlend.addEventListener('change', async (e) => {
  state.autoBlend = e.target.checked;
  await rebuildSequence(true);
});

els.slHold.addEventListener('input', async (e) => {
  state.holdFrames = Number(e.target.value);
  els.valHold.textContent = `${state.holdFrames}f`;
  await rebuildSequence(true);
});

els.slKpPad.addEventListener('input', async (e) => {
  state.keyposePad = Number(e.target.value);
  els.valKpPad.textContent = `${state.keyposePad}f`;
  await rebuildSequence(true);
});

els.slTrimIn.addEventListener('input', async (e) => {
  state.trimLeadIn = Number(e.target.value);
  els.valTrimIn.textContent = `${state.trimLeadIn}f`;
  await rebuildSequence(true);
});

els.slTrimOut.addEventListener('input', async (e) => {
  state.trimLeadOut = Number(e.target.value);
  els.valTrimOut.textContent = `${state.trimLeadOut}f`;
  await rebuildSequence(true);
});

els.slSpeed.addEventListener('input', (e) => {
  state.speed = Number(e.target.value);
  els.valSpeed.textContent = `${state.speed.toFixed(2)}×`;
});

els.chkOuterNeutral.addEventListener('change', async (e) => {
  state.keepOuterNeutral = e.target.checked;
  await rebuildSequence(true);
});

els.chkLoop.addEventListener('change', (e) => {
  state.loop = e.target.checked;
});

els.selAntiClip.addEventListener('change', (e) => {
  state.antiClipMode = e.target.value;
  syncControlVisibility();
  applyFrame(state.timelineFrame);
});

els.slClearance.addEventListener('input', (e) => {
  state.clearanceCm = Number(e.target.value);
  els.valClearance.textContent = `${state.clearanceCm.toFixed(1)}cm`;
  applyFrame(state.timelineFrame);
});

// Timeline scrubbing
let scrubbing = false;
function scrubFromEvent(e) {
  const activeSeq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
  if (!activeSeq) return;
  const rect = els.trackContainer.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
  state.timelineFrame = ratio * activeSeq.totalFrames;
  applyFrame(state.timelineFrame);
}

els.trackContainer.addEventListener('pointerdown', (e) => {
  scrubbing = true;
  state.playing = false;
  syncPlayButton();
  els.trackContainer.setPointerCapture(e.pointerId);
  scrubFromEvent(e);
});
els.trackContainer.addEventListener('pointermove', (e) => {
  if (scrubbing) scrubFromEvent(e);
});
els.trackContainer.addEventListener('pointerup', () => {
  scrubbing = false;
});

// ------------------------------------------------------------------ Submit Feedback Modal
const FB_CATEGORIES = {
  sign: [
    'Animation / Handshape Quality',
    'Transition / Blending Issue',
    'Body / Hand Clipping',
    'Wrong Sign or Timing',
    'Other Sign Issue',
  ],
  general: [
    'Feature Request / Suggestion',
    'Bug Report',
    'Export Issue (GLB / BVH / WebM / TXT)',
    'General Comment',
  ],
};

function getDisplaySignName(id) {
  if (id.startsWith('fs:')) return `${id.slice(3).toUpperCase()} (Fingerspell)`;
  const c = (state.manifest?.clips || []).find((m) => m.id === id);
  return c ? c.name : id;
}

function getFeedbackType() {
  const checked = els.feedbackModal?.querySelector('input[name="fb-type"]:checked');
  return checked ? checked.value : 'sign';
}

function syncFeedbackModalFields() {
  const fbType = getFeedbackType();
  const isSign = fbType === 'sign';
  els.fbSignGroup?.classList.toggle('hidden-ctrl', !isSign);

  if (els.fbCategory) {
    const opts = FB_CATEGORIES[fbType] || FB_CATEGORIES.general;
    els.fbCategory.innerHTML = '';
    for (const label of opts) {
      const o = document.createElement('option');
      o.value = label;
      o.textContent = label;
      els.fbCategory.appendChild(o);
    }
  }
}

function populateFeedbackSignList() {
  if (!els.fbSignSelect || !els.fbSignCustom) return;
  els.fbSignSelect.innerHTML = '';
  const ids = state.queueIds || [];

  if (!ids.length) {
    els.fbSignSelect.classList.add('hidden-ctrl');
    els.fbSignCustom.classList.remove('hidden-ctrl');
    els.fbSignCustom.value = '';
    return;
  }

  els.fbSignSelect.classList.remove('hidden-ctrl');
  els.fbSignCustom.classList.add('hidden-ctrl');

  const names = ids.map((id) => getDisplaySignName(id));
  names.forEach((name, idx) => {
    const o = document.createElement('option');
    o.value = name;
    o.textContent = `${idx + 1}. ${name}`;
    els.fbSignSelect.appendChild(o);
  });

  if (names.length >= 2) {
    const sep = document.createElement('optgroup');
    sep.label = 'Transitions in Active Sequence';
    for (let i = 0; i < names.length - 1; i++) {
      const o = document.createElement('option');
      o.value = `Transition: ${names[i]} -> ${names[i + 1]}`;
      o.textContent = `${names[i]} → ${names[i + 1]}`;
      sep.appendChild(o);
    }
    const allOpt = document.createElement('option');
    allOpt.value = `Entire sequence (${names.join(' -> ')})`;
    allOpt.textContent = 'All signs in active sequence';
    sep.appendChild(allOpt);
    els.fbSignSelect.appendChild(sep);
  }

  // Default to whichever sign is currently playing at the playhead
  if (_lastActiveSeqIdx >= 0 && _lastActiveSeqIdx < names.length) {
    els.fbSignSelect.selectedIndex = _lastActiveSeqIdx;
  }
}

function openFeedbackModal() {
  if (!els.feedbackModal) return;
  const signRadio = els.feedbackModal.querySelector('input[name="fb-type"][value="sign"]');
  if (signRadio) signRadio.checked = true;
  populateFeedbackSignList();
  syncFeedbackModalFields();
  els.feedbackModal.classList.remove('hidden');
  els.fbDetails?.focus();
}

function closeFeedbackModal() {
  els.feedbackModal?.classList.add('hidden');
}

function buildFeedbackPayload() {
  const fbType = getFeedbackType();
  const isSign = fbType === 'sign';
  const targetSign = isSign
    ? ((state.queueIds?.length ? els.fbSignSelect?.value : els.fbSignCustom?.value?.trim()) || 'Unspecified sign')
    : '';
  const category = els.fbCategory?.value || (isSign ? 'Sign Feedback' : 'General Feedback');
  const details = (els.fbDetails?.value || '').trim();

  const title = isSign
    ? `[Sign Feedback] ${targetSign} — ${category}`
    : `[Feedback] ${category}`;
  const labels = isSign ? 'sign-feedback' : 'feedback';

  const lines = [];
  if (isSign) {
    lines.push(`**Feedback Type:** Sign in Sequence`);
    lines.push(`**Sign / Transition:** ${targetSign}`);
  } else {
    lines.push(`**Feedback Type:** General Feedback`);
  }
  lines.push(`**Category:** ${category}`);
  lines.push('');
  lines.push('### Details');
  lines.push(details || '_(Add details here)_');

  if (els.fbIncludeCtx?.checked) {
    const seqNames = (state.queueIds || []).map((id) => getDisplaySignName(id));
    const activeSeq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
    lines.push('');
    lines.push('### Session Context');
    lines.push(`- **Active Sequence:** ${seqNames.length ? seqNames.join(' -> ') : '(empty)'}`);
    if (activeSeq) {
      lines.push(`- **Playhead:** frame ${Math.round(state.timelineFrame)} / ${activeSeq.totalFrames} (${(state.timelineFrame / activeSeq.fps).toFixed(2)}s)`);
    }
    lines.push(`- **Mode:** ${state.playbackMode} | **Cut:** ${state.cutMode} | **Transition:** ${state.transitionStyle} | **Curve:** ${state.easeMode}`);
    lines.push(`- **Blend:** ${state.blendFrames}f (auto=${state.autoBlend}) | **Anti-Clip:** ${state.antiClipMode} (${state.clearanceCm}cm) | **Compare A/B:** ${state.compareMode}`);
  }

  return { title, labels, body: lines.join('\n') };
}

els.btnFeedback?.addEventListener('click', openFeedbackModal);
els.btnFeedbackClose?.addEventListener('click', closeFeedbackModal);
els.btnFeedbackCancel?.addEventListener('click', closeFeedbackModal);
els.feedbackModal?.addEventListener('click', (e) => {
  if (e.target === els.feedbackModal) closeFeedbackModal();
});
els.feedbackModal?.querySelectorAll('input[name="fb-type"]').forEach((r) => {
  r.addEventListener('change', syncFeedbackModalFields);
});

els.btnFeedbackCopy?.addEventListener('click', async () => {
  const { title, body } = buildFeedbackPayload();
  const full = `${title}\n\n${body}`;
  try {
    await navigator.clipboard.writeText(full);
    showToast('Feedback copied to clipboard!');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = full;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast('Feedback copied to clipboard!');
  }
});

els.btnFeedbackSubmit?.addEventListener('click', () => {
  const { title, labels, body } = buildFeedbackPayload();
  const params = new URLSearchParams({ title, body, labels });
  window.open(`${GITHUB_ISSUES_URL}?${params.toString()}`, '_blank', 'noopener,noreferrer');
  if (els.fbDetails) els.fbDetails.value = '';
  closeFeedbackModal();
  showToast('Opened pre-filled GitHub feedback form in a new tab.');
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && els.feedbackModal && !els.feedbackModal.classList.contains('hidden')) {
    closeFeedbackModal();
    return;
  }
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.code === 'Space') {
    e.preventDefault();
    els.btnPlay.click();
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault();
    els.btnStepBack.click();
  } else if (e.code === 'ArrowRight') {
    e.preventDefault();
    els.btnStepFwd.click();
  }
});

// ------------------------------------------------------------------ render loop
let lastTs = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.1, (now - lastTs) / 1000);
  lastTs = now;

  const activeSeq = (state.compareMode && state.compareSeqA) ? state.compareSeqA : state.sequence;
  if (state.playing && activeSeq && activeSeq.totalFrames > 0) {
    state.timelineFrame += dt * activeSeq.fps * state.speed;
    if (state.timelineFrame >= activeSeq.totalFrames) {
      if (state.loop) {
        state.timelineFrame = state.timelineFrame % activeSeq.totalFrames;
      } else {
        state.timelineFrame = activeSeq.totalFrames;
        state.playing = false;
        syncPlayButton();
      }
    }
    applyFrame(state.timelineFrame);
  }

  controls.update();
  renderer.render(scene, camera);
}

requestAnimationFrame(animate);
initApp();
