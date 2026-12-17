/**
 * Studio Galt — Client-Side Export & Project (.txt) Serializer (MIT)
 *
 * Formats supported (100% in-browser, zero backend):
 *   1. Project Recipe (.txt) — human-readable, editable, re-uploadable to recreate the animation
 *   2. Video (.webm)         — deterministic full-pass canvas recording via MediaRecorder
 *   3. Full GLB (.glb)       — Galtis 8 mesh + orange hair + 116-bone baked AnimationClip
 *   4. Anim-Only GLB (.glb)  — lightweight 116-bone skeleton + baked AnimationClip (~200-350 KB)
 *   5. Mocap BVH (.bvh)      — standard HIERARCHY + MOTION export (ZXY Euler degrees, cm units)
 *   6. Baked JSON (.json)    — full frame-by-frame baked quaternions + pelvis translation
 */

import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { evaluateSequence, bakeSequenceToAnimationClip } from './slerp-engine.js?v=13';

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const mo = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  return {
    readable: `${y}-${mo}-${d} ${h}:${mi}:${s}`,
    fileTag: `${y}${mo}${d}_${h}${mi}${s}`,
  };
}

export function buildBaseFilename(queueIds, now = new Date()) {
  const slug = (queueIds || [])
    .map((id) => id.replace(/^fs:/, 'FS_').replace(/[^a-z0-9]+/gi, '_'))
    .join('_')
    .slice(0, 56);
  const { fileTag } = formatLocalTimestamp(now);
  return `SG_ASL_${slug || 'Sequence'}_${fileTag}`;
}

// ------------------------------------------------------------------ 1. Project Recipe (.txt) Save & Parse

export function serializeProjectTxt(state, now = new Date()) {
  const byId = new Map((state.manifest?.clips || []).map((c) => [c.id, c]));
  const signLines = (state.queueIds || []).map((id) => {
    if (id.startsWith('fs:')) return `FS:${id.slice(3).toUpperCase()}`;
    const c = byId.get(id);
    return c ? c.name : id;
  });
  const { readable } = formatLocalTimestamp(now);

  const lines = [
    '# Studio Galt SLERP Combiner Project v1',
    '# Upload this .txt file back into the SLERP Combiner (Load .txt or drag-and-drop) to recreate the animation.',
    '# You can also edit settings or sign names directly in any text editor.',
    '',
    `Created: ${readable}`,
    `Rig: ${state.manifest?.rig || 'Galtis 8'}`,
    `Mode: ${state.playbackMode}`,
    `Cut: ${state.cutMode}`,
    `Transition: ${state.transitionStyle}`,
    `Curve: ${state.easeMode}`,
    `Blend: ${state.blendFrames}`,
    `AutoBlend: ${state.autoBlend ? 'true' : 'false'}`,
    `Hold: ${state.holdFrames}`,
    `KeyposePad: ${state.keyposePad}`,
    `TrimIn: ${state.trimLeadIn}`,
    `TrimOut: ${state.trimLeadOut}`,
    `OuterNeutral: ${state.keepOuterNeutral ? 'true' : 'false'}`,
    `AntiClip: ${state.antiClipMode}`,
    `ClearanceCm: ${state.clearanceCm}`,
    `Speed: ${state.speed.toFixed(2)}`,
    '',
    '[Signs]',
    ...signLines,
    '',
  ];
  return lines.join('\n');
}

export function parseProjectTxt(text) {
  const settings = {};
  const signs = [];
  let inSigns = false;

  for (const rawLine of (text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    if (/^\[signs\]$/i.test(line)) {
      inSigns = true;
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      inSigns = false;
      continue;
    }
    if (inSigns) {
      signs.push(line);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      settings[key] = val;
    } else {
      // Allow simple plain-list .txt files (one sign per line) too!
      signs.push(line);
    }
  }

  return { settings, signs };
}

// ------------------------------------------------------------------ 2. Full GLB & Animation-Only GLB

export async function exportGLB(state, { animationOnly = false, rigTag = '' } = {}) {
  if (!state.sequence || !state.avatarRoot) {
    throw new Error('No sequence loaded to export.');
  }
  const base = buildBaseFilename(state.queueIds) + (rigTag ? `_${rigTag}` : '');
  const antiClipOpts = state.isSkeletonOnly
    ? { mode: 'off', clearanceCm: 0 }
    : { mode: state.antiClipMode, clearanceCm: state.clearanceCm };
  const animClip = bakeSequenceToAnimationClip(
    state.sequence,
    state.boneMap,
    base,
    state.avatarRoot,
    antiClipOpts,
  );

  // Build export root: full avatarRoot, OR clean skeleton-only clone + tiny 1-tri skin marker
  // (glTF 2.0 requires a `skins` block so Blender/Unreal import the joints as an Armature, not Empties)
  let exportTarget = state.avatarRoot;
  if (animationOnly && !state.isSkeletonOnly) {
    const clonedBones = [];
    const cloneBoneTree = (node) => {
      const copy = node.isBone ? new THREE.Bone() : new THREE.Object3D();
      copy.name = node.name;
      copy.position.copy(node.position);
      copy.quaternion.copy(node.quaternion);
      copy.scale.copy(node.scale);
      if (copy.isBone) clonedBones.push(copy);
      for (const ch of node.children) {
        if (ch.isMesh || ch.isSkinnedMesh) continue;
        let hasBone = ch.isBone;
        if (!hasBone) ch.traverse((sub) => { if (sub.isBone) hasBone = true; });
        if (hasBone) copy.add(cloneBoneTree(ch));
      }
      return copy;
    };
    exportTarget = cloneBoneTree(state.avatarRoot);
    exportTarget.updateMatrixWorld(true);
    if (clonedBones.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.001, 0, 0, 0, 0.001, 0], 3));
      geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 4));
      geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
      const dummy = new THREE.SkinnedMesh(geo, new THREE.MeshBasicMaterial());
      dummy.name = 'RigSkinMarker';
      const skel = new THREE.Skeleton(clonedBones);
      dummy.bind(skel);
      exportTarget.add(dummy);
    }
  }

  const exporter = new GLTFExporter();
  const buffer = await new Promise((resolve, reject) => {
    exporter.parse(
      exportTarget,
      (res) => resolve(res),
      (err) => reject(err),
      { binary: true, animations: [animClip] },
    );
  });

  const suffix = animationOnly ? '_AnimOnly.glb' : '.glb';
  const blob = new Blob([buffer], { type: 'model/gltf-binary' });
  downloadBlob(blob, `${base}${suffix}`);
  return { filename: `${base}${suffix}`, sizeKB: Math.round(blob.size / 1024) };
}

// ------------------------------------------------------------------ 3. Baked Quaternion JSON

export function exportBakedJSON(state, { rigTag = '' } = {}) {
  if (!state.sequence) throw new Error('No sequence loaded.');
  const fps = state.sequence.fps || 30;
  const total = Math.max(1, Math.round(state.sequence.totalFrames));
  const antiClipOpts = state.isSkeletonOnly
    ? { mode: 'off', clearanceCm: 0 }
    : { mode: state.antiClipMode, clearanceCm: state.clearanceCm };

  const rotations = {};
  const translations = {};
  const transBones = state.sequence.transBones || [];
  for (const bn of state.sequence.bones) {
    if (state.boneMap[bn]) rotations[bn] = [];
  }
  for (const bn of transBones) {
    if (state.boneMap[bn]) translations[bn] = [];
  }

  for (let f = 0; f <= total; f++) {
    evaluateSequence(state.sequence, f, state.boneMap, state.avatarRoot, antiClipOpts);
    for (const bn of Object.keys(rotations)) {
      const q = state.boneMap[bn].quaternion;
      rotations[bn].push(
        Number(q.x.toFixed(4)),
        Number(q.y.toFixed(4)),
        Number(q.z.toFixed(4)),
        Number(q.w.toFixed(4)),
      );
    }
    for (const bn of Object.keys(translations)) {
      const p = state.boneMap[bn].position;
      translations[bn].push(
        Number(p.x.toFixed(4)),
        Number(p.y.toFixed(4)),
        Number(p.z.toFixed(4)),
      );
    }
  }

  const base = buildBaseFilename(state.queueIds) + (rigTag ? `_${rigTag}` : '');
  const payload = {
    version: 2,
    baked: true,
    rig: state.manifest?.rig || 'Galtis 8',
    rigProfile: state.manifest?.rigProfile || 'galtis',
    rootBone: state.manifest?.rootBone || 'pelvis',
    fps,
    frameCount: total + 1,
    duration: Number((total / fps).toFixed(3)),
    signs: state.queueIds,
    settings: {
      mode: state.playbackMode,
      cutMode: state.cutMode,
      transitionStyle: state.transitionStyle,
      easeMode: state.easeMode,
      blendFrames: state.blendFrames,
      keyposePad: state.keyposePad,
      keepOuterNeutral: state.keepOuterNeutral,
      antiClipMode: state.antiClipMode,
      clearanceCm: state.clearanceCm,
    },
    bones: Object.keys(rotations),
    rotations,
    translations,
  };
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  downloadBlob(blob, `${base}_baked.json`);
  return { filename: `${base}_baked.json`, sizeKB: Math.round(blob.size / 1024) };
}

// ------------------------------------------------------------------ 4. Mocap BVH (.bvh)

function resolveRootBone(state) {
  const preferred = state.manifest?.rootBone;
  if (preferred && state.boneMap[preferred]) return state.boneMap[preferred];
  if (state.boneMap.pelvis) return state.boneMap.pelvis;
  if (state.boneMap['mixamorig:Hips']) return state.boneMap['mixamorig:Hips'];
  return Object.values(state.boneMap).find((b) => !b.parent || !b.parent.isBone) || null;
}

export function exportBVH(state, { rigTag = '' } = {}) {
  const rootBone = resolveRootBone(state);
  if (!state.sequence || !rootBone) {
    throw new Error('No sequence or root bone available for BVH export.');
  }
  const fps = state.sequence.fps || 30;
  const total = Math.max(1, Math.round(state.sequence.totalFrames));
  const antiClipOpts = state.isSkeletonOnly
    ? { mode: 'off', clearanceCm: 0 }
    : { mode: state.antiClipMode, clearanceCm: state.clearanceCm };

  // Build ordered bone list via DFS from root bone (standard single-root BVH skeleton)
  const orderedBones = [];
  const lines = ['HIERARCHY'];

  function writeJoint(bone, depth, isRoot) {
    const pad = '  '.repeat(depth);
    orderedBones.push({ bone, isRoot });
    const bvhName = bone.name.startsWith('mixamorig') && !bone.name.includes(':')
      ? bone.name.replace(/^mixamorig/, 'mixamorig:')
      : bone.name;
    lines.push(`${pad}${isRoot ? 'ROOT' : 'JOINT'} ${bvhName}`);
    lines.push(`${pad}{`);
    const bp = bone.userData?.bindPosition || bone.position;
    const ox = isRoot ? 0 : bp.x;
    const oy = isRoot ? 0 : bp.y;
    const oz = isRoot ? 0 : bp.z;
    lines.push(`${pad}  OFFSET ${ox.toFixed(4)} ${oy.toFixed(4)} ${oz.toFixed(4)}`);
    if (isRoot) {
      lines.push(`${pad}  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation`);
    } else {
      lines.push(`${pad}  CHANNELS 3 Zrotation Xrotation Yrotation`);
    }
    const childBones = bone.children.filter((c) => c.isBone);
    if (childBones.length === 0) {
      lines.push(`${pad}  End Site`);
      lines.push(`${pad}  {`);
      lines.push(`${pad}    OFFSET 0.0000 3.0000 0.0000`);
      lines.push(`${pad}  }`);
    } else {
      for (const ch of childBones) writeJoint(ch, depth + 1, false);
    }
    lines.push(`${pad}}`);
  }

  writeJoint(rootBone, 0, true);

  const euler = new THREE.Euler(0, 0, 0, 'ZXY');
  const RAD2DEG = 180 / Math.PI;

  lines.push('MOTION');
  lines.push(`Frames: ${total + 1}`);
  lines.push(`Frame Time: ${(1 / fps).toFixed(6)}`);

  for (let f = 0; f <= total; f++) {
    evaluateSequence(state.sequence, f, state.boneMap, state.avatarRoot, antiClipOpts);
    const vals = [];
    for (const { bone, isRoot } of orderedBones) {
      euler.setFromQuaternion(bone.quaternion, 'ZXY');
      if (isRoot) {
        vals.push(
          bone.position.x.toFixed(4),
          bone.position.y.toFixed(4),
          bone.position.z.toFixed(4),
        );
      }
      vals.push(
        (euler.z * RAD2DEG).toFixed(3),
        (euler.x * RAD2DEG).toFixed(3),
        (euler.y * RAD2DEG).toFixed(3),
      );
    }
    lines.push(vals.join(' '));
  }

  const base = buildBaseFilename(state.queueIds) + (rigTag ? `_${rigTag}` : '');
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
  downloadBlob(blob, `${base}.bvh`);
  return { filename: `${base}.bvh`, sizeKB: Math.round(blob.size / 1024), bones: orderedBones.length };
}

// ------------------------------------------------------------------ 5. Viewport Video (.webm)

export async function exportVideoWebM(state, { renderer, scene, camera, applyFrame, onProgress }) {
  if (!state.sequence) throw new Error('No sequence loaded.');
  const canvas = renderer.domElement;
  if (typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
    throw new Error('This browser does not support WebM canvas recording.');
  }

  const fps = state.sequence.fps || 30;
  const total = Math.max(1, Math.round(state.sequence.totalFrames));
  const mimeCandidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';

  const stream = canvas.captureStream(fps);
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: 6_000_000,
  });
  const chunks = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = (e) => reject(e.error || new Error('MediaRecorder error'));
  });

  recorder.start(100);
  const frameMs = 1000 / (fps * Math.max(0.25, state.speed || 1.0));
  const tStart = performance.now();

  for (let f = 0; f <= total; f++) {
    applyFrame(f);
    renderer.render(scene, camera);
    if (onProgress) onProgress(f, total);
    const targetTime = tStart + (f + 1) * frameMs;
    const wait = Math.max(4, targetTime - performance.now());
    await new Promise((r) => setTimeout(r, wait));
  }

  // Hold last frame briefly so MediaRecorder flushes cleanly
  await new Promise((r) => setTimeout(r, 120));
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((tr) => tr.stop());

  const base = buildBaseFilename(state.queueIds);
  const blob = new Blob(chunks, { type: mimeType });
  downloadBlob(blob, `${base}.webm`);
  return { filename: `${base}.webm`, sizeKB: Math.round(blob.size / 1024) };
}
