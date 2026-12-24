/**
 * Studio Galt — SLERP Dictionary Combiner Engine (MIT)
 *
 * Supports two playback styles (selectable live):
 *   1. 'keypose_slerp' (Blender Script Mode — exact 1:1 port of slerp_fill_between):
 *        SLERPs directly from keypose P1 -> P2 -> ... -> Pn using each sign's F_ frame
 *        budgets, and SLERPs seamlessly from Sign A's last keypose directly into
 *        Sign B's first keypose with zero warm-up/cooldown dip.
 *   2. 'mocap' (Full Mocap + SLERP Transitions):
 *        Plays full frame-by-frame motion inside each sign (trimmed by Cut Mode)
 *        and blends smoothly between signs via SLERP Bridge, Overlap Crossfade, or Hold+Bridge.
 *
 * Also includes synthesizeFingerspellingClip() for automatic A-Z (with animated J/Z) & 0-9
 * fingerspelling fallback when a typed word isn't in the dictionary (like sign_attempt).
 */

import * as THREE from 'three';

const _qA = new THREE.Quaternion();
const _qB = new THREE.Quaternion();
const _sq0 = new THREE.Quaternion();
const _sq1 = new THREE.Quaternion();
const _qPrev = new THREE.Quaternion();
const _qNext = new THREE.Quaternion();
const _qTmp = new THREE.Quaternion();
const _qS0 = new THREE.Quaternion();
const _qS1 = new THREE.Quaternion();
const _qSL1 = new THREE.Quaternion();
const _qSL2 = new THREE.Quaternion();
const _qOut = new THREE.Quaternion();
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _sv0 = new THREE.Vector3();
const _sv1 = new THREE.Vector3();
const _vOut = new THREE.Vector3();

// ------------------------------------------------------------------ Quaternion log/exp & SQUAD (Blender-style C1 Bezier spline on SO(3))

function quatLog(q) {
  const w = Math.max(-1, Math.min(1, q.w));
  const vLen = Math.hypot(q.x, q.y, q.z);
  if (vLen < 1e-7) return [0, 0, 0];
  const theta = Math.acos(w);
  const scale = theta / vLen;
  return [q.x * scale, q.y * scale, q.z * scale];
}

function quatExp(vx, vy, vz, out) {
  const theta = Math.hypot(vx, vy, vz);
  if (theta < 1e-7) {
    return out.set(0, 0, 0, 1);
  }
  const s = Math.sin(theta) / theta;
  return out.set(vx * s, vy * s, vz * s, Math.cos(theta)).normalize();
}

function alignQuat(q, ref) {
  if (q.dot(ref) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  return q;
}

/**
 * Shoemake inner quadrangle control point S_i for smooth C1 quaternion spline through (qPrev, qCur, qNext).
 * Matches Blender's Auto-Clamped Bezier in-between behavior without gimbal lock or start-stop pauses.
 */
function squadControlPoint(qPrev, qCur, qNext, out) {
  const inv = _qSL1.copy(qCur).invert();
  const dNext = _qSL2.copy(inv).multiply(alignQuat(_qNext.copy(qNext), qCur));
  const dPrev = _qPrev.copy(inv).multiply(alignQuat(_qTmp.copy(qPrev), qCur));
  const lNext = quatLog(dNext);
  const lPrev = quatLog(dPrev);
  const expQ = quatExp(
    -(lNext[0] + lPrev[0]) * 0.25,
    -(lNext[1] + lPrev[1]) * 0.25,
    -(lNext[2] + lPrev[2]) * 0.25,
    _qSL2,
  );
  return out.copy(qCur).multiply(expQ).normalize();
}

function squadEval(q0, q1, s0, s1, t, out) {
  const a = _qSL1.slerpQuaternions(q0, q1, t).normalize();
  const b = _qSL2.slerpQuaternions(s0, s1, t).normalize();
  alignQuat(b, a);
  return out.slerpQuaternions(a, b, 2 * t * (1 - t)).normalize();
}

const TRAVEL_BONES = [
  'upperarm_r', 'lowerarm_r', 'hand_r', 'upperarm_l', 'lowerarm_l', 'hand_l',
  'mixamorig:RightArm', 'mixamorig:RightForeArm', 'mixamorig:RightHand',
  'mixamorig:LeftArm', 'mixamorig:LeftForeArm', 'mixamorig:LeftHand',
];

const MM_COST_BONES = [
  ['clavicle_r', 0.6], ['clavicle_l', 0.6],
  ['upperarm_r', 1.5], ['upperarm_l', 1.5],
  ['lowerarm_r', 1.5], ['lowerarm_l', 1.5],
  ['hand_r', 1.2], ['hand_l', 1.2],
  ['spine_03', 0.45], ['spine_05', 0.45], ['head', 0.35],
  ['mixamorig:RightShoulder', 0.6], ['mixamorig:LeftShoulder', 0.6],
  ['mixamorig:RightArm', 1.5], ['mixamorig:LeftArm', 1.5],
  ['mixamorig:RightForeArm', 1.5], ['mixamorig:LeftForeArm', 1.5],
  ['mixamorig:RightHand', 1.2], ['mixamorig:LeftHand', 1.2],
  ['mixamorig:Spine2', 0.45], ['mixamorig:Head', 0.35],
];

function isFingerBone(bn) {
  return /(?:thumb|index|middle|ring|pinky)/i.test(bn);
}

/**
 * Compute angular velocity log vector (half-angle rad/frame) of bone `bn` at frame `f` in `clip`.
 */
function sampleAngVelLog(clip, bn, f, dir = 0) {
  const maxIdx = Math.max(0, clip.frameCount - 1);
  let f0, f1;
  if (dir < 0) {
    f1 = Math.max(0, Math.min(maxIdx, f));
    f0 = Math.max(0, f1 - 2);
  } else if (dir > 0) {
    f0 = Math.max(0, Math.min(maxIdx, f));
    f1 = Math.min(maxIdx, f0 + 2);
  } else {
    f0 = Math.max(0, Math.min(maxIdx, f - 1));
    f1 = Math.max(0, Math.min(maxIdx, f + 1));
  }
  const dt = f1 - f0;
  if (dt <= 1e-4) return [0, 0, 0];
  if (!sampleClipQuat(clip, bn, f0, _qPrev) || !sampleClipQuat(clip, bn, f1, _qNext)) {
    return [0, 0, 0];
  }
  alignQuat(_qNext, _qPrev);
  const logV = quatLog(_qTmp.copy(_qPrev).invert().multiply(_qNext));
  return [logV[0] / dt, logV[1] / dt, logV[2] / dt];
}

/**
 * Motion Matching seam search between Sign A's exit window [nomExitA .. nomExitA + maxExit]
 * and Sign B's real recorded approach window [nomEntryB - T .. nomEntryB].
 * Preserves 100% of both signs' keyposes while minimizing pose + angular-velocity jump.
 */
function findMotionMatchedSeam(clipA, nomExitA, clipB, nomEntryB, baseBlendFrames, autoBlend) {
  const lastIdxA = Math.max(1, clipA.frameCount - 1);
  const nomDeg = measureArmTravelDeg(clipA, nomExitA, clipB, nomEntryB);

  // Target blend duration (distance-scaled when autoBlend is on, or baseBlendFrames)
  let targetT = Math.max(4, Math.round(baseBlendFrames || 12));
  if (autoBlend) {
    const factor = Math.max(0.65, Math.min(1.65, nomDeg / 65));
    targetT = Math.max(6, Math.min(24, Math.round(targetT * factor)));
  }

  // Filter MM_COST_BONES to those present in both clips
  const activeCostBones = [];
  for (const [bn, w] of MM_COST_BONES) {
    if (clipA.rotations[bn] && clipB.rotations[bn]) activeCostBones.push([bn, w]);
  }
  if (!activeCostBones.length) {
    const toStart = Math.max(0, nomEntryB - targetT);
    return {
      exitA: nomExitA,
      toStartB: toStart,
      toEndB: nomEntryB,
      blendSpan: targetT,
      nomSeamDeg: nomDeg,
      matchedSeamDeg: nomDeg,
      exitPadUsed: 0,
    };
  }

  const maxExitPad = clipA.isFingerspelling ? 0 : Math.min(8, Math.max(0, lastIdxA - nomExitA));
  const minT = Math.max(5, targetT - 3);
  const maxT = Math.min(26, targetT + 3);

  let bestCost = Infinity;
  let best = null;

  for (let padA = 0; padA <= maxExitPad; padA++) {
    const fA = nomExitA + padA;
    for (let T = minT; T <= maxT; T++) {
      const fB = Math.max(0, nomEntryB - T);
      let poseCost = 0;
      let velCost = 0;
      let wSum = 0;
      let maxArmDeg = 0;

      for (let k = 0; k < activeCostBones.length; k++) {
        const bn = activeCostBones[k][0];
        const w = activeCostBones[k][1];
        if (!sampleClipQuat(clipA, bn, fA, _qA) || !sampleClipQuat(clipB, bn, fB, _qB)) continue;
        const dot = Math.min(1, Math.abs(_qA.dot(_qB)));
        const angleRad = 2 * Math.acos(dot);
        poseCost += w * angleRad;
        wSum += w;
        if (w >= 1.2) {
          const deg = angleRad * (180 / Math.PI);
          if (deg > maxArmDeg) maxArmDeg = deg;
        }
        const wA = sampleAngVelLog(clipA, bn, fA, -1);
        const wB = sampleAngVelLog(clipB, bn, fB, +1);
        const dv = Math.hypot(wA[0] - wB[0], wA[1] - wB[1], wA[2] - wB[2]) * 2.0; // full rad/frame
        velCost += w * dv;
      }

      if (wSum <= 0) continue;
      const normPose = poseCost / wSum;
      const normVel = velCost / wSum;
      // Gentle parsimony penalty so we only extend past last keypose when real exit motion genuinely helps
      const padPenalty = 0.028 * padA;
      const durPenalty = 0.012 * Math.abs(T - targetT);
      // Slight bonus when Sign B has full 1:1 recorded approach frames available (nomEntryB >= T)
      const approachShortfall = Math.max(0, T - nomEntryB) * 0.015;
      const totalCost = normPose + 1.8 * normVel + padPenalty + durPenalty + approachShortfall;

      if (totalCost < bestCost) {
        bestCost = totalCost;
        best = {
          exitA: fA,
          toStartB: fB,
          toEndB: nomEntryB,
          blendSpan: T,
          nomSeamDeg: nomDeg,
          matchedSeamDeg: maxArmDeg || nomDeg,
          exitPadUsed: padA,
        };
      }
    }
  }

  return best || {
    exitA: nomExitA,
    toStartB: Math.max(0, nomEntryB - targetT),
    toEndB: nomEntryB,
    blendSpan: targetT,
    nomSeamDeg: nomDeg,
    matchedSeamDeg: nomDeg,
    exitPadUsed: 0,
  };
}

export function applyEase(t, mode = 'squad') {
  const x = Math.max(0, Math.min(1, t));
  if (mode === 'linear' || mode === 'squad') return x;
  if (mode === 'smoothstep') return x * x * (3 - 2 * x); // Blender script's ease_in_out
  if (mode === 'cubic') {
    // Blender script's ease_in_out_cubic
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }
  if (mode === 'easeout') return 1 - Math.pow(1 - x, 3);
  // Ken Perlin smootherstep
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/**
 * Sample a bone quaternion at fractional frame `f` inside a single clip using SLERP.
 */
export function sampleClipQuat(clip, boneName, frameFloat, outQuat) {
  const arr = clip.rotations[boneName];
  if (!arr || arr.length < 4) return false;
  const maxIdx = Math.floor(arr.length / 4) - 1;
  const clamped = Math.max(0, Math.min(maxIdx, frameFloat));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(maxIdx, i0 + 1);
  const alpha = clamped - i0;

  const o0 = i0 * 4;
  _sq0.set(arr[o0], arr[o0 + 1], arr[o0 + 2], arr[o0 + 3]).normalize();
  if (i0 === i1 || alpha <= 1e-6) {
    outQuat.copy(_sq0);
    return true;
  }
  const o1 = i1 * 4;
  _sq1.set(arr[o1], arr[o1 + 1], arr[o1 + 2], arr[o1 + 3]).normalize();
  if (_sq0.dot(_sq1) < 0) _sq1.set(-_sq1.x, -_sq1.y, -_sq1.z, -_sq1.w);
  outQuat.slerpQuaternions(_sq0, _sq1, alpha).normalize();
  return true;
}

/**
 * Sample bone translation at fractional frame `f` inside a clip, falling back to the bone's bindPosition.
 */
export function sampleClipTrans(clip, boneName, frameFloat, outVec, bone = null) {
  const arr = clip.translations && clip.translations[boneName];
  if (!arr || arr.length < 3) {
    if (bone && bone.userData && bone.userData.bindPosition) {
      outVec.copy(bone.userData.bindPosition);
      return true;
    }
    return false;
  }
  const maxIdx = Math.floor(arr.length / 3) - 1;
  const clamped = Math.max(0, Math.min(maxIdx, frameFloat));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(maxIdx, i0 + 1);
  const alpha = clamped - i0;

  const o0 = i0 * 3;
  _sv0.set(arr[o0], arr[o0 + 1], arr[o0 + 2]);
  if (i0 === i1 || alpha <= 1e-6) {
    outVec.copy(_sv0);
    return true;
  }
  const o1 = i1 * 3;
  _sv1.set(arr[o1], arr[o1 + 1], arr[o1 + 2]);
  outVec.lerpVectors(_sv0, _sv1, alpha);
  return true;
}

/**
 * Synthesize a virtual fingerspelling clip from fingerspelling.json for any word
 * (handles A-Z including multi-stage J_1..J_3 and Z_1..Z_4, plus 0-9).
 * Uses pose-to-pose SLERP at 30fps matching FingerSpeller.animate_text().
 */
export function synthesizeFingerspellingClip(word, fsData, options = {}) {
  const fps = 30;
  const holdPerLetter = Math.max(2, Math.round(options.letterHold ?? 6));
  const transPerLetter = Math.max(2, Math.round(options.letterTransition ?? 7));
  const easeMode = options.easeMode || 'smoothstep';

  const clean = (word || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean || !fsData || !fsData.poses) return null;

  // Build ordered list of pose keys (expanding J -> J_1,J_2,J_3 and Z -> Z_1..Z_4)
  const seqKeys = [];
  for (const ch of clean) {
    if (ch === 'J' && fsData.poses.J_1) {
      seqKeys.push({ key: 'J_1', hold: 2 }, { key: 'J_2', hold: 2 }, { key: 'J_3', hold: holdPerLetter });
    } else if (ch === 'Z' && fsData.poses.Z_1) {
      seqKeys.push({ key: 'Z_1', hold: 2 }, { key: 'Z_2', hold: 2 }, { key: 'Z_3', hold: 2 }, { key: 'Z_4', hold: holdPerLetter });
    } else if (fsData.poses[ch]) {
      seqKeys.push({ key: ch, hold: holdPerLetter });
    }
  }
  if (!seqKeys.length) return null;

  const bones = fsData.bones || [];
  const rotFrames = {};
  for (const bn of bones) rotFrames[bn] = [];
  const pelvisFrames = [];
  const keyposes = [];

  function pushPose(poseObj) {
    for (const bn of bones) {
      const q = poseObj.rotations[bn] || [0, 0, 0, 1];
      rotFrames[bn].push(q[0], q[1], q[2], q[3]);
    }
    const t = (poseObj.translations && poseObj.translations.pelvis) || [0, 115.47, 2.38];
    pelvisFrames.push(t[0], t[1], t[2]);
  }

  function pushSlerp(poseA, poseB, steps) {
    for (let s = 1; s < steps; s++) {
      const a = applyEase(s / steps, easeMode);
      for (const bn of bones) {
        const qa = poseA.rotations[bn] || [0, 0, 0, 1];
        const qb = poseB.rotations[bn] || [0, 0, 0, 1];
        _qA.set(qa[0], qa[1], qa[2], qa[3]).normalize();
        _qB.set(qb[0], qb[1], qb[2], qb[3]).normalize();
        if (_qA.dot(_qB) < 0) _qB.set(-_qB.x, -_qB.y, -_qB.z, -_qB.w);
        _qOut.slerpQuaternions(_qA, _qB, a).normalize();
        rotFrames[bn].push(_qOut.x, _qOut.y, _qOut.z, _qOut.w);
      }
      const ta = (poseA.translations && poseA.translations.pelvis) || [0, 115.47, 2.38];
      const tb = (poseB.translations && poseB.translations.pelvis) || [0, 115.47, 2.38];
      pelvisFrames.push(
        ta[0] + (tb[0] - ta[0]) * a,
        ta[1] + (tb[1] - ta[1]) * a,
        ta[2] + (tb[2] - ta[2]) * a,
      );
    }
  }

  let frameCursor = 0;
  for (let i = 0; i < seqKeys.length; i++) {
    const item = seqKeys[i];
    const pose = fsData.poses[item.key];
    if (i > 0) {
      const prevPose = fsData.poses[seqKeys[i - 1].key];
      const steps = Math.max(2, transPerLetter);
      pushSlerp(prevPose, pose, steps);
      frameCursor += steps - 1;
    }
    keyposes.push(frameCursor);
    for (let h = 0; h < item.hold; h++) {
      pushPose(pose);
      frameCursor++;
    }
  }

  return {
    id: `fs:${clean.toLowerCase()}`,
    name: `${clean} (FS)`,
    isFingerspelling: true,
    fps,
    frameCount: frameCursor,
    duration: Number(((frameCursor - 1) / fps).toFixed(3)),
    leadInFrames: 0,
    leadOutFrames: 0,
    keyposes,
    bones,
    rotations: rotFrames,
    translations: { pelvis: pelvisFrames },
  };
}

function measureArmTravelDeg(clipA, fA, clipB, fB) {
  let maxDeg = 0;
  for (const bn of TRAVEL_BONES) {
    if (sampleClipQuat(clipA, bn, fA, _qA) && sampleClipQuat(clipB, bn, fB, _qB)) {
      const dot = Math.min(1, Math.abs(_qA.dot(_qB)));
      const deg = 2 * Math.acos(dot) * (180 / Math.PI);
      if (deg > maxDeg) maxDeg = deg;
    }
  }
  return maxDeg || 50;
}

function computeClipBounds(clip, isFirst, isLast, opts) {
  const lastIdx = Math.max(1, clip.frameCount - 1);
  if (clip.isFingerspelling) return { startFrame: 0, endFrame: lastIdx };

  const { cutMode, keepOuterNeutral, trimLeadIn, trimLeadOut, keyposePad } = opts;
  let startFrame = 0;
  let endFrame = lastIdx;
  if (cutMode === 'none') return { startFrame, endFrame };

  const kps = (clip.keyposes || []).filter((f) => f >= 0 && f <= lastIdx).sort((a, b) => a - b);
  if (cutMode === 'keypose' && kps.length > 0) {
    if (!isFirst || !keepOuterNeutral) startFrame = Math.max(0, kps[0] - keyposePad);
    if (!isLast || !keepOuterNeutral) endFrame = Math.min(lastIdx, kps[kps.length - 1] + keyposePad);
  } else {
    const maxTrim = Math.max(0, Math.floor((clip.frameCount - 4) / 2));
    if (!isFirst || !keepOuterNeutral) startFrame = Math.min(trimLeadIn, maxTrim);
    if (!isLast || !keepOuterNeutral) endFrame = Math.max(startFrame + 1, lastIdx - Math.min(trimLeadOut, maxTrim));
  }

  if (endFrame <= startFrame) {
    endFrame = Math.min(lastIdx, startFrame + 1);
    startFrame = Math.max(0, endFrame - 1);
  }
  return { startFrame, endFrame };
}

/**
 * Build a pure Keypose-to-Keypose SLERP sequence — exact 1:1 port of the user's Blender script:
 *   - Inside each sign: SLERPs directly P1 -> P2 -> ... -> Pn using each clip's keypose frame spacing.
 *   - Between signs: SLERPs directly Sign A's P_last -> Sign B's P1 over `blendFrames`!
 *   - If keepOuterNeutral is true: SLERPs from frame 0 (neutral) -> Sign 0's P1 at start, and
 *     from Last Sign's P_last -> last frame (neutral) at end.
 */
function buildKeyposeSlerpSequence(clips, opts) {
  const segments = [];
  const keyposes = [];
  const allBones = new Set();
  const allTransBones = new Set();
  const fps = clips.length > 0 ? (clips[0].fps || 30) : 30;
  for (const c of clips) {
    for (const bn of c.bones) allBones.add(bn);
    if (c.translations) for (const bn of Object.keys(c.translations)) allTransBones.add(bn);
  }

  let cursor = 0;
  let prevClip = null;
  let prevPoseFrame = 0;
  let prevLabel = '';

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const lastIdx = Math.max(1, clip.frameCount - 1);
    const isFirst = i === 0;
    const isLast = i === clips.length - 1;

    // For synthesized fingerspelling clips, play their already-SLERPed frames directly
    let kps = (clip.keyposes || []).filter((f) => f >= 0 && f <= lastIdx).sort((a, b) => a - b);
    if (!kps.length) kps = [Math.round(lastIdx * 0.25), Math.round(lastIdx * 0.75)];

    const entryFrame = clip.isFingerspelling ? 0 : kps[0];
    const exitFrame = clip.isFingerspelling ? lastIdx : kps[kps.length - 1];

    // Transition from previous sign's P_last -> this sign's P1
    if (i > 0) {
      let bFrames = opts.transitionStyle === 'cut' ? 0 : opts.blendFrames;
      if (opts.autoBlend && bFrames > 0) {
        const deg = measureArmTravelDeg(prevClip, prevPoseFrame, clip, entryFrame);
        bFrames = Math.max(8, Math.min(28, Math.round(bFrames * Math.max(0.75, Math.min(1.65, deg / 70)))));
      }

      if (opts.transitionStyle === 'hold' && opts.holdFrames > 0) {
        segments.push({
          kind: 'hold',
          label: `Hold ${prevLabel}`,
          timelineStart: cursor,
          timelineEnd: cursor + opts.holdFrames,
          clip: prevClip,
          holdFrame: prevPoseFrame,
          index: i - 1,
        });
        cursor += opts.holdFrames;
      }

      if (bFrames > 0) {
        segments.push({
          kind: 'blend',
          label: `${prevLabel} → ${clip.name}`,
          timelineStart: cursor,
          timelineEnd: cursor + bFrames,
          fromClip: prevClip,
          fromFrame: prevPoseFrame,
          toClip: clip,
          toFrame: entryFrame,
          easeMode: opts.easeMode,
        });
        cursor += bFrames;
      }
    } else if (isFirst && opts.keepOuterNeutral && !clip.isFingerspelling && entryFrame > 0) {
      // Smooth neutral lead-in from frame 0 -> P1
      const leadLen = Math.min(12, entryFrame);
      segments.push({
        kind: 'pose_slerp',
        index: i,
        label: clip.name,
        clip,
        fromFrame: 0,
        toFrame: entryFrame,
        easeMode: opts.easeMode,
        timelineStart: cursor,
        timelineEnd: cursor + leadLen,
      });
      cursor += leadLen;
    }

    if (clip.isFingerspelling) {
      const span = Math.max(1, lastIdx);
      for (const kp of kps) {
        keyposes.push({ timelineFrame: cursor + kp, clipName: clip.name, clipFrame: kp });
      }
      segments.push({
        kind: 'clip',
        index: i,
        label: clip.name,
        clip,
        startFrame: 0,
        endFrame: lastIdx,
        timelineStart: cursor,
        timelineEnd: cursor + span,
      });
      cursor += span;
    } else {
      // Pure pose-to-pose SLERP between each consecutive keypose P_k -> P_{k+1}
      keyposes.push({ timelineFrame: cursor, clipName: clip.name, clipFrame: kps[0] });
      if (kps.length === 1) {
        const holdOne = Math.max(6, opts.holdFrames || 6);
        segments.push({
          kind: 'hold',
          index: i,
          label: clip.name,
          clip,
          holdFrame: kps[0],
          timelineStart: cursor,
          timelineEnd: cursor + holdOne,
        });
        cursor += holdOne;
      } else {
        for (let k = 0; k < kps.length - 1; k++) {
          const f0 = kps[k];
          const f1 = kps[k + 1];
          const budget = Math.max(3, f1 - f0);
          segments.push({
            kind: 'pose_slerp',
            index: i,
            label: clip.name,
            clip,
            fromFrame: f0,
            toFrame: f1,
            easeMode: opts.easeMode,
            timelineStart: cursor,
            timelineEnd: cursor + budget,
          });
          cursor += budget;
          keyposes.push({ timelineFrame: cursor, clipName: clip.name, clipFrame: f1 });
        }
      }

      if (isLast && opts.keepOuterNeutral && exitFrame < lastIdx) {
        const tailLen = Math.min(12, lastIdx - exitFrame);
        segments.push({
          kind: 'pose_slerp',
          index: i,
          label: clip.name,
          clip,
          fromFrame: exitFrame,
          toFrame: lastIdx,
          easeMode: opts.easeMode,
          timelineStart: cursor,
          timelineEnd: cursor + tailLen,
        });
        cursor += tailLen;
      }
    }

    prevClip = clip;
    prevPoseFrame = exitFrame;
    prevLabel = clip.name;
  }

  // Attach neighbor pose references (prevNode / nextNode) across the entire sentence so
  // SQUAD (Blender Auto-Spline) generates continuous C1 curved in-betweens through every keypose!
  const poseSegs = segments.filter((s) => s.kind === 'pose_slerp' || s.kind === 'blend');
  for (let idx = 0; idx < poseSegs.length; idx++) {
    const s = poseSegs[idx];
    const fromClip = s.kind === 'blend' ? s.fromClip : s.clip;
    const toClip = s.kind === 'blend' ? s.toClip : s.clip;
    const prevS = idx > 0 ? poseSegs[idx - 1] : null;
    const nextS = idx < poseSegs.length - 1 ? poseSegs[idx + 1] : null;
    s.prevClip = prevS ? (prevS.kind === 'blend' ? prevS.fromClip : prevS.clip) : fromClip;
    s.prevFrame = prevS ? prevS.fromFrame : s.fromFrame;
    s.nextClip = nextS ? (nextS.kind === 'blend' ? nextS.toClip : nextS.clip) : toClip;
    s.nextFrame = nextS ? nextS.toFrame : s.toFrame;
  }

  // Merge adjacent pose_slerp segments belonging to the same clip for clean timeline display
  const displaySegments = [];
  for (const s of segments) {
    const prev = displaySegments[displaySegments.length - 1];
    if (s.kind === 'pose_slerp' && prev && prev.kind === 'clip' && prev.index === s.index) {
      prev.timelineEnd = s.timelineEnd;
    } else if (s.kind === 'pose_slerp') {
      displaySegments.push({
        kind: 'clip',
        index: s.index,
        label: s.label,
        clip: s.clip,
        startFrame: s.fromFrame,
        endFrame: s.toFrame,
        timelineStart: s.timelineStart,
        timelineEnd: s.timelineEnd,
      });
    } else {
      displaySegments.push(s);
    }
  }

  return {
    fps,
    totalFrames: Math.max(1, cursor),
    duration: cursor / fps,
    segments,
    displaySegments,
    keyposes,
    bones: Array.from(allBones),
    transBones: Array.from(allTransBones),
    options: opts,
  };
}

/**
 * Build a combined timeline from an ordered array of loaded clip objects.
 */
export function buildSequence(clips, options = {}) {
  const opts = {
    playbackMode: options.playbackMode || 'mocap',         // 'mocap' | 'keypose_slerp'
    cutMode: options.cutMode || 'keypose',                 // 'keypose' | 'fixed' | 'none'
    transitionStyle: options.transitionStyle || 'bridge',  // 'bridge' | 'overlap' | 'hold' | 'cut'
    easeMode: options.easeMode || 'squad',                 // 'squad' | 'smoothstep' | 'cubic' | 'smootherstep' | 'easeout' | 'linear'
    blendFrames: Math.max(0, Math.round(options.blendFrames ?? 12)),
    autoBlend: options.autoBlend === true,
    holdFrames: Math.max(0, Math.round(options.holdFrames ?? 4)),
    keyposePad: Math.max(0, Math.round(options.keyposePad ?? 0)),
    trimLeadIn: Math.max(0, Math.round(options.trimLeadIn ?? 10)),
    trimLeadOut: Math.max(0, Math.round(options.trimLeadOut ?? 10)),
    keepOuterNeutral: options.keepOuterNeutral !== false,
  };

  if (!clips.length) {
    return { fps: 30, totalFrames: 0, duration: 0, segments: [], displaySegments: [], keyposes: [], bones: [], transBones: [], options: opts };
  }

  if (opts.playbackMode === 'keypose_slerp') {
    return buildKeyposeSlerpSequence(clips, opts);
  }

  // Full Mocap + SLERP transitions mode
  const segments = [];
  const keyposes = [];
  const allBones = new Set();
  const allTransBones = new Set();
  const fps = clips[0].fps || 30;

  const bounds = clips.map((clip, i) => {
    for (const bn of clip.bones) allBones.add(bn);
    if (clip.translations) for (const bn of Object.keys(clip.translations)) allTransBones.add(bn);
    return computeClipBounds(clip, i === 0, i === clips.length - 1, opts);
  });

  // Precompute Motion-Matched seams when using 'inertialize' so Sign A's exit can extend naturally
  const mmSeams = [];
  if (opts.transitionStyle === 'inertialize' && opts.blendFrames > 0) {
    for (let i = 1; i < clips.length; i++) {
      const seam = findMotionMatchedSeam(
        clips[i - 1],
        bounds[i - 1].endFrame,
        clips[i],
        bounds[i].startFrame,
        opts.blendFrames,
        opts.autoBlend,
      );
      mmSeams[i] = seam;
      bounds[i - 1].endFrame = seam.exitA;
    }
  }

  function resolveBlendFrames(i) {
    if (opts.transitionStyle === 'cut' || opts.blendFrames <= 0) return 0;
    if (opts.transitionStyle === 'inertialize' && mmSeams[i]) return mmSeams[i].blendSpan;
    if (!opts.autoBlend) return opts.blendFrames;
    const deg = measureArmTravelDeg(clips[i - 1], bounds[i - 1].endFrame, clips[i], bounds[i].startFrame);
    const factor = Math.max(0.75, Math.min(1.65, deg / 70));
    return Math.max(8, Math.min(28, Math.round(opts.blendFrames * factor)));
  }

  let cursor = 0;

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const { startFrame, endFrame } = bounds[i];

    let overlapIn = 0;
    if (i > 0 && opts.transitionStyle === 'overlap' && opts.blendFrames > 0) {
      const prevSeg = segments[segments.length - 1];
      if (prevSeg && prevSeg.kind === 'overlap') {
        overlapIn = prevSeg.toEndFrame - startFrame;
      }
    }

    if (i > 0 && opts.transitionStyle === 'inertialize' && opts.blendFrames > 0) {
      const prevSeg = segments[segments.length - 1];
      const seam = mmSeams[i];
      const bFrames = seam ? seam.blendSpan : resolveBlendFrames(i);
      if (bFrames > 0) {
        const fromVelWin = Math.min(2, Math.max(0, prevSeg.endFrame - prevSeg.startFrame));
        const toStart = seam ? seam.toStartB : Math.max(0, startFrame - bFrames);
        const toEnd = seam ? seam.toEndB : startFrame;
        segments.push({
          kind: 'inertialize',
          label: `${prevSeg.label} ⇒ ${clip.name}`,
          timelineStart: cursor,
          timelineEnd: cursor + bFrames,
          fromClip: prevSeg.clip,
          fromFrame: prevSeg.endFrame,
          fromPrevFrame: prevSeg.endFrame - fromVelWin,
          fromVelDt: fromVelWin,
          toClip: clip,
          toStartFrame: toStart,
          toEndFrame: toEnd,
          spanFrames: bFrames,
          nomSeamDeg: seam ? seam.nomSeamDeg : 0,
          matchedSeamDeg: seam ? seam.matchedSeamDeg : 0,
          exitPadUsed: seam ? seam.exitPadUsed : 0,
          easeMode: 'inertialize',
        });
        cursor += bFrames;
      }
    } else if (i > 0 && (opts.transitionStyle === 'bridge' || opts.transitionStyle === 'hold')) {
      const prevSeg = segments[segments.length - 1];
      const bFrames = resolveBlendFrames(i);

      if (opts.transitionStyle === 'hold' && opts.holdFrames > 0) {
        segments.push({
          kind: 'hold',
          label: `Hold ${prevSeg.label}`,
          timelineStart: cursor,
          timelineEnd: cursor + opts.holdFrames,
          clip: prevSeg.clip,
          holdFrame: prevSeg.endFrame,
          index: prevSeg.index,
        });
        cursor += opts.holdFrames;
      }

      if (bFrames > 0) {
        const isHeldBefore = opts.transitionStyle === 'hold' && opts.holdFrames > 0;
        const fromVelWin = isHeldBefore ? 0 : Math.min(2, Math.max(0, prevSeg.endFrame - prevSeg.startFrame));
        const toVelWin = Math.min(2, Math.max(0, endFrame - startFrame));
        segments.push({
          kind: 'blend',
          label: `${prevSeg.label} → ${clip.name}`,
          timelineStart: cursor,
          timelineEnd: cursor + bFrames,
          fromClip: prevSeg.clip,
          fromFrame: prevSeg.endFrame,
          fromPrevFrame: prevSeg.endFrame - fromVelWin,
          fromVelDt: fromVelWin,
          toClip: clip,
          toFrame: startFrame,
          toNextFrame: startFrame + toVelWin,
          toVelDt: toVelWin,
          spanFrames: bFrames,
          velocityBridge: true,
          easeMode: opts.easeMode,
        });
        cursor += bFrames;
      }
    }

    let overlapOut = 0;
    let nextOverlapFrames = 0;
    if (i < clips.length - 1 && opts.transitionStyle === 'overlap' && opts.blendFrames > 0) {
      const desired = resolveBlendFrames(i + 1);
      nextOverlapFrames = Math.min(desired, Math.max(4, Math.min(
        (clip.frameCount - 1) - (startFrame + overlapIn),
        bounds[i + 1].endFrame - Math.max(0, bounds[i + 1].startFrame - Math.floor(desired / 2))
      )));
      overlapOut = Math.min(Math.floor(nextOverlapFrames / 2), Math.max(0, (endFrame - (startFrame + overlapIn)) - 2));
    }

    const pureStart = Math.min(endFrame - 1, startFrame + overlapIn);
    const pureEnd = Math.max(pureStart + 1, endFrame - overlapOut);
    const pureSpan = Math.max(1, pureEnd - pureStart);

    segments.push({
      kind: 'clip',
      index: i,
      label: clip.name,
      clip,
      startFrame: pureStart,
      endFrame: pureEnd,
      timelineStart: cursor,
      timelineEnd: cursor + pureSpan,
    });

    for (const kp of (clip.keyposes || [])) {
      if (kp >= pureStart && kp <= pureEnd) {
        keyposes.push({
          timelineFrame: cursor + (kp - pureStart),
          clipName: clip.name,
          clipFrame: kp,
        });
      }
    }
    cursor += pureSpan;

    if (i < clips.length - 1 && opts.transitionStyle === 'overlap' && nextOverlapFrames > 0) {
      const nextClip = clips[i + 1];
      const nextBounds = bounds[i + 1];
      const fromStart = pureEnd;
      const fromEnd = Math.min(clip.frameCount - 1, fromStart + nextOverlapFrames);
      const actualSpan = Math.max(4, fromEnd - fromStart);
      const toEnd = Math.min(nextBounds.endFrame, nextBounds.startFrame + Math.ceil(actualSpan / 2));
      const toStart = Math.max(0, toEnd - actualSpan);

      segments.push({
        kind: 'overlap',
        label: `${clip.name} ⇄ ${nextClip.name}`,
        timelineStart: cursor,
        timelineEnd: cursor + actualSpan,
        fromClip: clip,
        fromStartFrame: fromStart,
        fromEndFrame: fromEnd,
        toClip: nextClip,
        toStartFrame: toStart,
        toEndFrame: toEnd,
        easeMode: opts.easeMode,
      });
      cursor += actualSpan;
    }
  }

  return {
    fps,
    totalFrames: Math.max(1, cursor),
    duration: cursor / fps,
    segments,
    displaySegments: segments,
    keyposes,
    bones: Array.from(allBones),
    transBones: Array.from(allTransBones),
    options: opts,
  };
}

function applyBlendedPose(bones, transBones, boneMap, clipA, frameA, clipB, frameB, alpha) {
  for (let i = 0; i < bones.length; i++) {
    const bn = bones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const hasA = sampleClipQuat(clipA, bn, frameA, _qA);
    const hasB = sampleClipQuat(clipB, bn, frameB, _qB);
    if (hasA && hasB) {
      if (_qA.dot(_qB) < 0) _qB.set(-_qB.x, -_qB.y, -_qB.z, -_qB.w);
      bone.quaternion.slerpQuaternions(_qA, _qB, alpha).normalize();
    } else if (hasA) {
      bone.quaternion.copy(_qA);
    } else if (hasB) {
      bone.quaternion.copy(_qB);
    }
  }
  for (let i = 0; i < transBones.length; i++) {
    const bn = transBones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const hasTA = sampleClipTrans(clipA, bn, frameA, _vA, bone);
    const hasTB = sampleClipTrans(clipB, bn, frameB, _vB, bone);
    if (hasTA && hasTB) {
      bone.position.lerpVectors(_vA, _vB, alpha);
    } else if (hasTA) {
      bone.position.copy(_vA);
    } else if (hasTB) {
      bone.position.copy(_vB);
    }
  }
}

function applySquadPose(bones, transBones, boneMap, seg, t) {
  const fromClip = seg.kind === 'blend' ? seg.fromClip : seg.clip;
  const toClip = seg.kind === 'blend' ? seg.toClip : seg.clip;
  const prevClip = seg.prevClip || fromClip;
  const nextClip = seg.nextClip || toClip;
  const prevFrame = seg.prevFrame ?? seg.fromFrame;
  const nextFrame = seg.nextFrame ?? seg.toFrame;

  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion();
  const qP = new THREE.Quaternion();
  const qN = new THREE.Quaternion();

  for (let i = 0; i < bones.length; i++) {
    const bn = bones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const has0 = sampleClipQuat(fromClip, bn, seg.fromFrame, q0);
    const has1 = sampleClipQuat(toClip, bn, seg.toFrame, q1);
    if (has0 && has1) {
      alignQuat(q1, q0);
      const hasP = sampleClipQuat(prevClip, bn, prevFrame, qP);
      const hasN = sampleClipQuat(nextClip, bn, nextFrame, qN);
      if (!hasP) qP.copy(q0); else alignQuat(qP, q0);
      if (!hasN) qN.copy(q1); else alignQuat(qN, q1);
      squadControlPoint(qP, q0, q1, _qS0);
      squadControlPoint(q0, q1, qN, _qS1);
      squadEval(q0, q1, _qS0, _qS1, t, bone.quaternion);
    } else if (has0) {
      bone.quaternion.copy(q0);
    } else if (has1) {
      bone.quaternion.copy(q1);
    }
  }
  const tSmooth = t * t * (3 - 2 * t);
  for (let i = 0; i < transBones.length; i++) {
    const bn = transBones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const hasTA = sampleClipTrans(fromClip, bn, seg.fromFrame, _vA, bone);
    const hasTB = sampleClipTrans(toClip, bn, seg.toFrame, _vB, bone);
    if (hasTA && hasTB) {
      bone.position.lerpVectors(_vA, _vB, tSmooth);
    } else if (hasTA) {
      bone.position.copy(_vA);
    } else if (hasTB) {
      bone.position.copy(_vB);
    }
  }
}

function clampVec3(v, maxLen) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= maxLen || len < 1e-8) return v;
  const s = maxLen / len;
  return [v[0] * s, v[1] * s, v[2] * s];
}

/**
 * Velocity-matched C1 SQUAD SLERP bridge for Full Mocap mode:
 * Reads each sign's real exiting/entering angular velocity (over 1-2 frames) and solves exact
 * Shoemake inner control points s0, s1 with anti-overshoot clamping so motion flows smoothly
 * across the seam without braking to zero or whipping.
 */
function applyVelocitySquadBridge(bones, transBones, boneMap, seg, t) {
  const T = Math.max(1, seg.spanFrames || (seg.timelineEnd - seg.timelineStart));
  const fromDt = seg.fromVelDt || 0;
  const toDt = seg.toVelDt || 0;
  const velDamp = 0.7;

  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion();
  const qPrev = new THREE.Quaternion();
  const qNext = new THREE.Quaternion();

  for (let i = 0; i < bones.length; i++) {
    const bn = bones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const has0 = sampleClipQuat(seg.fromClip, bn, seg.fromFrame, q0);
    const has1 = sampleClipQuat(seg.toClip, bn, seg.toFrame, q1);
    if (has0 && has1) {
      alignQuat(q1, q0);
      // Chord d = log(q0^-1 * q1)
      const q0Inv = _qSL1.copy(q0).invert();
      const d = quatLog(_qSL2.copy(q0Inv).multiply(q1));
      const dLen = Math.hypot(d[0], d[1], d[2]);
      const maxTang = Math.min(0.45, Math.max(0.08, dLen * 0.95));

      let v0 = [0, 0, 0];
      if (fromDt > 0 && sampleClipQuat(seg.fromClip, bn, seg.fromPrevFrame, qPrev)) {
        alignQuat(qPrev, q0);
        // Outgoing angular velocity in quatLog units per frame: log(qPrev^-1 * q0) / fromDt
        const w0 = quatLog(_qTmp.copy(qPrev).invert().multiply(q0));
        const scale0 = (velDamp * T) / fromDt;
        v0 = clampVec3([w0[0] * scale0, w0[1] * scale0, w0[2] * scale0], maxTang);
      }

      let v1 = [0, 0, 0];
      if (toDt > 0 && sampleClipQuat(seg.toClip, bn, seg.toNextFrame, qNext)) {
        alignQuat(qNext, q1);
        // Incoming angular velocity into Sign B: log(q1^-1 * qNext) / toDt
        const w1 = quatLog(_qTmp.copy(q1).invert().multiply(qNext));
        const scale1 = (velDamp * T) / toDt;
        v1 = clampVec3([w1[0] * scale1, w1[1] * scale1, w1[2] * scale1], maxTang);
      }

      // Clamped Lie-algebra Cubic Hermite spline on SO(3):
      //   phi(t) = h01(t)*d + h10(t)*v0 + h11(t)*v1,  Q(t) = q0 * exp(phi(t))
      // Matches exact C1 boundary velocities like SQUAD without >90-deg antipodal s0/s1 flips.
      const t2 = t * t;
      const t3 = t2 * t;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      quatExp(
        h01 * d[0] + h10 * v0[0] + h11 * v1[0],
        h01 * d[1] + h10 * v0[1] + h11 * v1[1],
        h01 * d[2] + h10 * v0[2] + h11 * v1[2],
        _qTmp,
      );
      bone.quaternion.copy(q0).multiply(_qTmp).normalize();
    } else if (has0) {
      bone.quaternion.copy(q0);
    } else if (has1) {
      bone.quaternion.copy(q1);
    }
  }

  // Clamped cubic Hermite interpolation for bone translations
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;

  const vP = new THREE.Vector3();
  const vN = new THREE.Vector3();
  for (let i = 0; i < transBones.length; i++) {
    const bn = transBones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const hasTA = sampleClipTrans(seg.fromClip, bn, seg.fromFrame, _vA, bone);
    const hasTB = sampleClipTrans(seg.toClip, bn, seg.toFrame, _vB, bone);
    if (hasTA && hasTB) {
      const chordLen = _vA.distanceTo(_vB);
      const maxM = Math.max(0.5, chordLen * 0.9);
      let m0 = [0, 0, 0];
      if (fromDt > 0 && sampleClipTrans(seg.fromClip, bn, seg.fromPrevFrame, vP, bone)) {
        const s0 = (velDamp * T) / fromDt;
        m0 = clampVec3([(_vA.x - vP.x) * s0, (_vA.y - vP.y) * s0, (_vA.z - vP.z) * s0], maxM);
      }
      let m1 = [0, 0, 0];
      if (toDt > 0 && sampleClipTrans(seg.toClip, bn, seg.toNextFrame, vN, bone)) {
        const s1 = (velDamp * T) / toDt;
        m1 = clampVec3([(vN.x - _vB.x) * s1, (vN.y - _vB.y) * s1, (vN.z - _vB.z) * s1], maxM);
      }
      bone.position.set(
        h00 * _vA.x + h10 * m0[0] + h01 * _vB.x + h11 * m1[0],
        h00 * _vA.y + h10 * m0[1] + h01 * _vB.y + h11 * m1[1],
        h00 * _vA.z + h10 * m0[2] + h01 * _vB.z + h11 * m1[2],
      );
    } else if (hasTA) {
      bone.position.copy(_vA);
    } else if (hasTB) {
      bone.position.copy(_vB);
    }
  }
}

/**
 * Evaluate Bollo (GDC 2018) C2 Quintic Inertialization decay for a 3D vector offset `r0`
 * with initial velocity `v0` (units/frame) at elapsed time `t` in [0..t1].
 *   r(u) = (1 - u)^4 * (r0 * (1 + 4u) + v0 * t1 * u)
 * Guarantees exact r(0)=r0, r'(0)=v0, r(t1)=r'(t1)=r''(t1)=0 and zero overshoot.
 */
function evalInertializeVec3(r0, v0, t, t1) {
  if (t >= t1 || t1 <= 1e-5) return [0, 0, 0];
  const rLen = Math.hypot(r0[0], r0[1], r0[2]);
  if (rLen < 1e-7) {
    // Pure velocity decay when initial pose offset is ~0
    const u = Math.max(0, Math.min(1, t / t1));
    const k = Math.pow(1 - u, 4) * u * t1;
    const vc = clampVec3(v0, 0.08 / Math.max(1, t1));
    return [vc[0] * k, vc[1] * k, vc[2] * k];
  }

  // Decompose v0 into parallel (along r0) and perpendicular components
  const rx = r0[0] / rLen;
  const ry = r0[1] / rLen;
  const rz = r0[2] / rLen;
  let vPar = v0[0] * rx + v0[1] * ry + v0[2] * rz;
  const vPerpRaw = [v0[0] - vPar * rx, v0[1] - vPar * ry, v0[2] - vPar * rz];

  // Zero-overshoot duration adjustment when already moving rapidly toward target (vPar < 0)
  let tEff = t1;
  if (vPar < 0) {
    const maxSafeT = (-4.8 * rLen) / vPar;
    if (maxSafeT < tEff) tEff = Math.max(1.5, maxSafeT);
  } else {
    // Gentle momentum carry when moving slightly away from target (max ~4% overshoot, zero whip)
    vPar = Math.min(vPar, (0.35 * rLen) / tEff);
  }

  if (t >= tEff) return [0, 0, 0];

  const vPerp = clampVec3(vPerpRaw, (0.55 * Math.max(rLen, 0.12)) / tEff);
  const vAdj = [
    vPar * rx + vPerp[0],
    vPar * ry + vPerp[1],
    vPar * rz + vPerp[2],
  ];

  const u = Math.max(0, Math.min(1, t / tEff));
  const om = 1 - u;
  const om4 = om * om * om * om;
  const c0 = om4 * (1 + 4 * u);
  const c1 = om4 * u * tEff;
  return [
    r0[0] * c0 + vAdj[0] * c1,
    r0[1] * c0 + vAdj[1] * c1,
    r0[2] * c0 + vAdj[2] * c1,
  ];
}

/**
 * Motion-Matched Inertialization transition:
 * Plays Sign B's real recorded approach frames [toStartFrame .. toEndFrame] while decaying
 * the residual pose + velocity offset from Sign A's matched exit pose to exact 0 at Sign B's
 * first keypose. Fingers pre-shape slightly earlier (0.78x duration) like real ASL co-articulation.
 */
function applyInertializedTransition(bones, transBones, boneMap, seg, rawAlpha) {
  const T = Math.max(1, seg.spanFrames || (seg.timelineEnd - seg.timelineStart));
  const t = Math.max(0, Math.min(T, rawAlpha * T));
  const approachSpan = seg.toEndFrame - seg.toStartFrame;
  const approachRate = approachSpan / T;
  const fBNow = seg.toStartFrame + rawAlpha * approachSpan;

  const qA0 = new THREE.Quaternion();
  const qB0 = new THREE.Quaternion();
  const qBNow = new THREE.Quaternion();
  const qAPrev = new THREE.Quaternion();
  const qBNext = new THREE.Quaternion();

  const fromDt = seg.fromVelDt || 0;
  const toVelDt = Math.min(2, Math.max(0, seg.toClip.frameCount - 1 - seg.toStartFrame));

  for (let i = 0; i < bones.length; i++) {
    const bn = bones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const hasA = sampleClipQuat(seg.fromClip, bn, seg.fromFrame, qA0);
    const hasB0 = sampleClipQuat(seg.toClip, bn, seg.toStartFrame, qB0);
    const hasBNow = sampleClipQuat(seg.toClip, bn, fBNow, qBNow);

    if (hasA && hasB0 && hasBNow) {
      alignQuat(qA0, qB0);
      // Initial residual rotation r0 = log(qB0^-1 * qA0)
      const r0 = quatLog(_qSL1.copy(qB0).invert().multiply(qA0));

      // Outgoing angular velocity of Sign A (log units/frame)
      let wA = [0, 0, 0];
      if (fromDt > 0 && sampleClipQuat(seg.fromClip, bn, seg.fromPrevFrame, qAPrev)) {
        alignQuat(qAPrev, qA0);
        const la = quatLog(_qTmp.copy(qAPrev).invert().multiply(qA0));
        wA = [la[0] / fromDt, la[1] / fromDt, la[2] / fromDt];
      }
      // Incoming angular velocity of Sign B along its approach trajectory (scaled by approachRate)
      let wB = [0, 0, 0];
      if (toVelDt > 0 && approachRate > 1e-4 && sampleClipQuat(seg.toClip, bn, seg.toStartFrame + toVelDt, qBNext)) {
        alignQuat(qBNext, qB0);
        const lb = quatLog(_qTmp.copy(qB0).invert().multiply(qBNext));
        wB = [(lb[0] / toVelDt) * approachRate, (lb[1] / toVelDt) * approachRate, (lb[2] / toVelDt) * approachRate];
      }
      const v0 = [wA[0] - wB[0], wA[1] - wB[1], wA[2] - wB[2]];

      // Fingers pre-shape slightly earlier (78% of arm duration) like human ASL signers
      const boneT1 = isFingerBone(bn) ? Math.max(3, T * 0.78) : T;
      const rT = evalInertializeVec3(r0, v0, t, boneT1);
      quatExp(rT[0], rT[1], rT[2], _qTmp);
      bone.quaternion.copy(qBNow).multiply(_qTmp).normalize();
    } else if (hasBNow) {
      bone.quaternion.copy(qBNow);
    } else if (hasA) {
      bone.quaternion.copy(qA0);
    }
  }

  const vA0 = new THREE.Vector3();
  const vB0 = new THREE.Vector3();
  const vBNow = new THREE.Vector3();
  const vAPrev = new THREE.Vector3();
  const vBNext = new THREE.Vector3();

  for (let i = 0; i < transBones.length; i++) {
    const bn = transBones[i];
    const bone = boneMap[bn];
    if (!bone) continue;
    const hasA = sampleClipTrans(seg.fromClip, bn, seg.fromFrame, vA0, bone);
    const hasB0 = sampleClipTrans(seg.toClip, bn, seg.toStartFrame, vB0, bone);
    const hasBNow = sampleClipTrans(seg.toClip, bn, fBNow, vBNow, bone);

    if (hasA && hasB0 && hasBNow) {
      const p0 = [vA0.x - vB0.x, vA0.y - vB0.y, vA0.z - vB0.z];
      let velA = [0, 0, 0];
      if (fromDt > 0 && sampleClipTrans(seg.fromClip, bn, seg.fromPrevFrame, vAPrev, bone)) {
        velA = [(vA0.x - vAPrev.x) / fromDt, (vA0.y - vAPrev.y) / fromDt, (vA0.z - vAPrev.z) / fromDt];
      }
      let velB = [0, 0, 0];
      if (toVelDt > 0 && approachRate > 1e-4 && sampleClipTrans(seg.toClip, bn, seg.toStartFrame + toVelDt, vBNext, bone)) {
        velB = [
          ((vBNext.x - vB0.x) / toVelDt) * approachRate,
          ((vBNext.y - vB0.y) / toVelDt) * approachRate,
          ((vBNext.z - vB0.z) / toVelDt) * approachRate,
        ];
      }
      const dv0 = [velA[0] - velB[0], velA[1] - velB[1], velA[2] - velB[2]];
      const pT = evalInertializeVec3(p0, dv0, t, T);
      bone.position.set(vBNow.x + pT[0], vBNow.y + pT[1], vBNow.z + pT[2]);
    } else if (hasBNow) {
      bone.position.copy(vBNow);
    } else if (hasA) {
      bone.position.copy(vA0);
    }
  }
}

/**
 * Phase-lock a slave sequence's timeline frame to a master sequence's frame segment-by-segment
 * so side-by-side A/B comparison avatars always enter and finish every sign & transition together.
 */
export function mapPhaseLockedFrame(seqMaster, masterFrame, seqSlave) {
  if (!seqMaster || !seqSlave || !seqMaster.segments.length || !seqSlave.segments.length) return 0;
  const f = Math.max(0, Math.min(seqMaster.totalFrames, masterFrame));
  const mSegs = seqMaster.displaySegments || seqMaster.segments;
  const sSegs = seqSlave.displaySegments || seqSlave.segments;
  if (mSegs.length === sSegs.length) {
    for (let i = 0; i < mSegs.length; i++) {
      const ms = mSegs[i];
      if (f <= ms.timelineEnd || i === mSegs.length - 1) {
        const spanM = Math.max(1e-6, ms.timelineEnd - ms.timelineStart);
        const u = Math.max(0, Math.min(1, (f - ms.timelineStart) / spanM));
        const ss = sSegs[i];
        return ss.timelineStart + u * (ss.timelineEnd - ss.timelineStart);
      }
    }
  }
  const u = f / Math.max(1e-6, seqMaster.totalFrames);
  return u * seqSlave.totalFrames;
}

/**
 * Compute quantitative transition smoothness & seam metrics for a built sequence
 * (no side effects on any live skeleton).
 */
export function computeSequenceMetrics(sequence) {
  if (!sequence || !sequence.segments.length) {
    return {
      totalFrames: 0,
      durationSec: 0,
      transitionCount: 0,
      transitionFrames: [],
      avgSeamDeg: 0,
      peakAngVelDegS: 0,
      rmsJerkDegS2: 0,
    };
  }

  const fps = sequence.fps || 30;
  const transKinds = new Set(['blend', 'overlap', 'inertialize']);
  const armBones = TRAVEL_BONES.filter((bn) => sequence.bones.includes(bn));
  const dummyMap = {};
  for (const bn of armBones) {
    dummyMap[bn] = {
      name: bn,
      quaternion: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      userData: { bindPosition: new THREE.Vector3() },
    };
  }

  const transFrames = [];
  const seamDegs = [];
  let peakVel = 0;
  let jerkSqSum = 0;
  let jerkCount = 0;

  for (const seg of sequence.segments) {
    if (!transKinds.has(seg.kind)) continue;
    const dur = Math.round(seg.timelineEnd - seg.timelineStart);
    transFrames.push(dur);

    if (seg.kind === 'inertialize') {
      seamDegs.push(seg.matchedSeamDeg ?? measureArmTravelDeg(seg.fromClip, seg.fromFrame, seg.toClip, seg.toStartFrame));
    } else if (seg.kind === 'blend') {
      seamDegs.push(measureArmTravelDeg(seg.fromClip, seg.fromFrame, seg.toClip, seg.toFrame));
    } else if (seg.kind === 'overlap') {
      seamDegs.push(measureArmTravelDeg(seg.fromClip, seg.fromStartFrame, seg.toClip, seg.toStartFrame));
    }

    // Sample 2 frames before seam through 2 frames after seam to capture real seam acceleration/jerk!
    const fStart = Math.max(0, Math.floor(seg.timelineStart) - 2);
    const fEnd = Math.min(Math.ceil(sequence.totalFrames), Math.ceil(seg.timelineEnd) + 2);
    const samples = [];
    for (let f = fStart; f <= fEnd; f++) {
      evaluateSequence(sequence, f, dummyMap, null, null);
      const snap = {};
      for (const bn of armBones) snap[bn] = dummyMap[bn].quaternion.clone();
      samples.push(snap);
    }

    // Compute per-step angular speed (deg/s) and angular acceleration/jerk (deg/s^2) across arm chain
    for (const bn of armBones) {
      const vels = [];
      for (let k = 1; k < samples.length; k++) {
        const dot = Math.min(1, Math.abs(samples[k - 1][bn].dot(samples[k][bn])));
        const degPerSec = (2 * Math.acos(dot) * (180 / Math.PI)) * fps;
        vels.push(degPerSec);
        if (degPerSec > peakVel) peakVel = degPerSec;
      }
      for (let k = 1; k < vels.length; k++) {
        const accel = (vels[k] - vels[k - 1]) * fps;
        jerkSqSum += accel * accel;
        jerkCount++;
      }
    }
  }

  return {
    totalFrames: Math.round(sequence.totalFrames),
    durationSec: Number((sequence.totalFrames / fps).toFixed(2)),
    transitionCount: transFrames.length,
    transitionFrames: transFrames,
    avgSeamDeg: seamDegs.length ? Number((seamDegs.reduce((a, b) => a + b, 0) / seamDegs.length).toFixed(1)) : 0,
    peakAngVelDegS: Math.round(peakVel),
    rmsAccelDegS2: jerkCount ? Math.round(Math.sqrt(jerkSqSum / jerkCount)) : 0,
  };
}

const _ikS = new THREE.Vector3();
const _ikE = new THREE.Vector3();
const _ikW = new THREE.Vector3();
const _ikM = new THREE.Vector3();
const _ikWNew = new THREE.Vector3();
const _ikENew = new THREE.Vector3();
const _ikU = new THREE.Vector3();
const _ikP = new THREE.Vector3();
const _ikDirOld = new THREE.Vector3();
const _ikDirNew = new THREE.Vector3();
const _ikTorsoA = new THREE.Vector3();
const _ikTorsoB = new THREE.Vector3();
const _ikHead = new THREE.Vector3();
const _ikClosest = new THREE.Vector3();
const _ikDelta = new THREE.Vector3();
const _ikBestPush = new THREE.Vector3();
const _ikQWorld = new THREE.Quaternion();
const _ikQParent = new THREE.Quaternion();
const _ikQHandWorld = new THREE.Quaternion();
const _ikQDelta = new THREE.Quaternion();
const _ikTorsoRight = new THREE.Vector3();
const _ikTorsoUp = new THREE.Vector3();
const _ikTorsoFwd = new THREE.Vector3();
const _ikShL = new THREE.Vector3();
const _ikShR = new THREE.Vector3();

/**
 * Compute outward push vector to keep point `pt` outside Galtis 8's torso elliptical capsule
 * (spine_01..spine_05) and head sphere. All coordinates in Three.js world space (meters).
 */
function computeBodyPushOut(pt, torsoA, torsoB, torsoRight, torsoUp, torsoFwd, headPos, marginM, outPush) {
  outPush.set(0, 0, 0);

  // 1. Torso elliptical capsule from pelvis/spine_01 -> spine_05
  const ab = _ikDirOld.subVectors(torsoB, torsoA);
  const abLenSq = Math.max(1e-6, ab.lengthSq());
  const ap = _ikDirNew.subVectors(pt, torsoA);
  const u = Math.max(0, Math.min(1, ap.dot(ab) / abLenSq));
  _ikClosest.copy(torsoA).addScaledVector(ab, u);
  // Shift capsule center slightly forward toward chest center (+0.035m along torsoFwd)
  _ikClosest.addScaledVector(torsoFwd, 0.035);

  _ikDelta.subVectors(pt, _ikClosest);
  const dx = _ikDelta.dot(torsoRight);
  const dy = _ikDelta.dot(torsoUp);
  const dz = _ikDelta.dot(torsoFwd);

  // Only push against torso if vertically within capsule bounds (+ hemispherical caps)
  const capPad = 0.08 + marginM;
  const rx = (0.165 + 0.025 * u) + marginM; // wider near upper chest/shoulders
  const rz = 0.135 + marginM;               // front-to-back depth (~17cm total front of spine)
  const ryCap = capPad;

  // Vertical distance outside segment [0..1]
  const segHalf = Math.sqrt(abLenSq) * 0.5;
  const midToPtY = dy; // already relative to closest point on segment
  const eSq = (dx * dx) / (rx * rx) + (dz * dz) / (rz * rz) + (midToPtY * midToPtY) / (ryCap * ryCap);
  if (eSq < 1.0 && eSq > 1e-8) {
    // Prefer pushing forward (+torsoFwd) when hand is near the front half of the chest
    let nx = dx / (rx * rx);
    let nz = dz / (rz * rz);
    if (dz >= -0.04) {
      nz = Math.max(nz, 1.0 / rz); // bias forward so crossing hands clear in front of chest
    }
    const nLen = Math.hypot(nx, nz) || 1.0;
    nx /= nLen;
    nz /= nLen;
    // Exact distance along (nx, nz) to reach ellipse boundary e = 1
    const aCoeff = (nx * nx) / (rx * rx) + (nz * nz) / (rz * rz);
    const bCoeff = 2 * ((dx * nx) / (rx * rx) + (dz * nz) / (rz * rz));
    const cCoeff = (dx * dx) / (rx * rx) + (dz * dz) / (rz * rz) - 1.0;
    const disc = Math.max(0, bCoeff * bCoeff - 4 * aCoeff * cCoeff);
    const step = Math.max(0, (-bCoeff + Math.sqrt(disc)) / (2 * Math.max(1e-6, aCoeff)));
    outPush.addScaledVector(torsoRight, nx * step);
    outPush.addScaledVector(torsoFwd, nz * step);
  }

  // 2. Head sphere (centered slightly above head bone)
  const hCenter = _ikClosest.copy(headPos).addScaledVector(torsoUp, 0.025);
  const hRad = 0.105 + marginM;
  _ikDelta.subVectors(pt, hCenter);
  const hDist = _ikDelta.length();
  if (hDist < hRad && hDist > 1e-5) {
    const pushAmt = hRad - hDist;
    // Bias slightly forward if near face
    if (_ikDelta.dot(torsoFwd) >= -0.02) {
      _ikDelta.addScaledVector(torsoFwd, 0.04).normalize();
    } else {
      _ikDelta.divideScalar(hDist);
    }
    outPush.addScaledVector(_ikDelta, pushAmt);
  }

  return outPush.lengthSq() > 1e-8;
}

function applyWorldDeltaToBone(bone, worldDeltaQuat) {
  bone.parent.getWorldQuaternion(_ikQParent);
  bone.getWorldQuaternion(_ikQWorld);
  _ikQWorld.premultiply(worldDeltaQuat).normalize();
  bone.quaternion.copy(_ikQParent).invert().multiply(_ikQWorld).normalize();
  bone.updateMatrixWorld(true);
}

/**
 * Analytical 2-bone arm IK solver: moves `hand` to `targetWristWorld` while preserving
 * the natural elbow pole plane and keeping the hand's exact world orientation intact.
 */
function solveTwoBoneArmIK(upperBone, lowerBone, handBone, targetWristWorld) {
  upperBone.getWorldPosition(_ikS);
  lowerBone.getWorldPosition(_ikE);
  handBone.getWorldPosition(_ikW);
  handBone.getWorldQuaternion(_ikQHandWorld);

  const l1 = _ikE.distanceTo(_ikS);
  const l2 = _ikW.distanceTo(_ikE);
  if (l1 < 1e-4 || l2 < 1e-4) return;

  _ikU.subVectors(targetWristWorld, _ikS);
  let d = _ikU.length();
  const maxReach = (l1 + l2) * 0.995;
  const minReach = Math.abs(l1 - l2) + 0.02;
  if (d < 1e-5) return;
  _ikU.divideScalar(d);
  d = Math.max(minReach, Math.min(maxReach, d));
  _ikWNew.copy(_ikS).addScaledVector(_ikU, d);

  // Original elbow pole perpendicular to new shoulder->wrist axis
  _ikP.subVectors(_ikE, _ikS);
  _ikP.addScaledVector(_ikU, -_ikP.dot(_ikU));
  if (_ikP.lengthSq() < 1e-6) {
    // Arm was nearly straight: fall back to downward/outward pole
    _ikP.set(0, -1, 0);
    _ikP.addScaledVector(_ikU, -_ikP.dot(_ikU));
  }
  _ikP.normalize();

  // Law of cosines for shoulder angle alpha
  const cosAlpha = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)));
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  _ikENew.copy(_ikS)
    .addScaledVector(_ikU, l1 * cosAlpha)
    .addScaledVector(_ikP, l1 * sinAlpha);

  // 1. Rotate upperarm so (E - S) aligns with (E_new - S)
  _ikDirOld.subVectors(_ikE, _ikS).normalize();
  _ikDirNew.subVectors(_ikENew, _ikS).normalize();
  _ikQDelta.setFromUnitVectors(_ikDirOld, _ikDirNew);
  applyWorldDeltaToBone(upperBone, _ikQDelta);

  // 2. Rotate lowerarm so (W_after_step1 - E_after_step1) aligns with (W_new - E_after_step1)
  lowerBone.getWorldPosition(_ikE);
  handBone.getWorldPosition(_ikW);
  _ikDirOld.subVectors(_ikW, _ikE).normalize();
  _ikDirNew.subVectors(_ikWNew, _ikE).normalize();
  _ikQDelta.setFromUnitVectors(_ikDirOld, _ikDirNew);
  applyWorldDeltaToBone(lowerBone, _ikQDelta);

  // 3. Restore exact original hand world orientation so ASL palm/finger facing never drifts
  handBone.parent.getWorldQuaternion(_ikQParent);
  handBone.quaternion.copy(_ikQParent).invert().multiply(_ikQHandWorld).normalize();
  handBone.updateMatrixWorld(true);
}

/**
 * Push clipping hands/palms cleanly outside Galtis's torso & head volume using 2-bone arm IK.
 * `weight` in [0..1] smoothly fades push-out strength (e.g. sin(pi*t) during transitions-only mode).
 */
export function applyAntiClipping(avatarRoot, boneMap, options = {}, weight = 1.0) {
  if (!avatarRoot || weight <= 1e-4) return false;
  const s1 = boneMap.spine_01 || boneMap.pelvis;
  const s5 = boneMap.spine_05 || boneMap.spine_03;
  const head = boneMap.head;
  const shL = boneMap.upperarm_l;
  const shR = boneMap.upperarm_r;
  if (!s1 || !s5 || !head || !shL || !shR) return false;

  avatarRoot.updateMatrixWorld(true);
  s1.getWorldPosition(_ikTorsoA);
  s5.getWorldPosition(_ikTorsoB);
  head.getWorldPosition(_ikHead);
  shL.getWorldPosition(_ikShL);
  shR.getWorldPosition(_ikShR);

  // Build orthonormal torso frame from live shoulders & spine
  _ikTorsoUp.subVectors(_ikTorsoB, _ikTorsoA).normalize();
  _ikTorsoRight.subVectors(_ikShL, _ikShR).normalize(); // +X (avatar left / viewer right)
  _ikTorsoFwd.crossVectors(_ikTorsoUp, _ikTorsoRight).normalize(); // +Z (front of chest)
  if (_ikTorsoFwd.z < 0) _ikTorsoFwd.negate();
  _ikTorsoRight.crossVectors(_ikTorsoFwd, _ikTorsoUp).normalize();

  const marginM = Math.max(0, Number(options.clearanceCm ?? 3.5)) * 0.01;
  let moved = false;

  for (const s of ['r', 'l']) {
    const upper = boneMap[`upperarm_${s}`];
    const lower = boneMap[`lowerarm_${s}`];
    const hand = boneMap[`hand_${s}`];
    const mid = boneMap[`middle_02_${s}`] || boneMap[`middle_01_${s}`];
    if (!upper || !lower || !hand) continue;

    hand.getWorldPosition(_ikW);
    _ikBestPush.set(0, 0, 0);

    // Check wrist AND palm/knuckle midpoint; pick the larger push-out so fingers clear too
    const testPts = [_ikW];
    if (mid) {
      mid.getWorldPosition(_ikM);
      testPts.push(_ikM);
    }
    const tmpPush = new THREE.Vector3();
    for (const pt of testPts) {
      if (computeBodyPushOut(pt, _ikTorsoA, _ikTorsoB, _ikTorsoRight, _ikTorsoUp, _ikTorsoFwd, _ikHead, marginM, tmpPush)) {
        if (tmpPush.lengthSq() > _ikBestPush.lengthSq()) {
          _ikBestPush.copy(tmpPush);
        }
      }
    }

    if (_ikBestPush.lengthSq() > 1e-6) {
      // Clamp max push to 22cm so an extreme pose never explodes
      const len = _ikBestPush.length();
      if (len > 0.22) _ikBestPush.multiplyScalar(0.22 / len);
      _ikBestPush.multiplyScalar(weight);
      _ikWNew.copy(_ikW).add(_ikBestPush);
      solveTwoBoneArmIK(upper, lower, hand, _ikWNew);
      moved = true;
    }
  }
  return moved;
}

/**
 * Bake the entire sequence (with all auto-generated in-betweens) into a Three.js AnimationClip
 * so it can be exported directly to a playable .glb file via GLTFExporter!
 */
export function bakeSequenceToAnimationClip(sequence, boneMap, name = 'Combined_ASL_Sequence', avatarRoot = null, antiClipOpts = null) {
  const fps = sequence.fps || 30;
  const total = Math.max(1, Math.round(sequence.totalFrames));
  const times = new Float32Array(total + 1);
  for (let f = 0; f <= total; f++) times[f] = f / fps;

  const quatBuffers = {};
  const posBuffers = {};
  const transBones = sequence.transBones || ['pelvis'];

  for (const bn of sequence.bones) {
    if (boneMap[bn]) quatBuffers[bn] = new Float32Array((total + 1) * 4);
  }
  for (const bn of transBones) {
    if (boneMap[bn]) posBuffers[bn] = new Float32Array((total + 1) * 3);
  }

  for (let f = 0; f <= total; f++) {
    evaluateSequence(sequence, f, boneMap, avatarRoot, antiClipOpts);
    for (const bn of Object.keys(quatBuffers)) {
      const q = boneMap[bn].quaternion;
      const off = f * 4;
      quatBuffers[bn][off] = q.x;
      quatBuffers[bn][off + 1] = q.y;
      quatBuffers[bn][off + 2] = q.z;
      quatBuffers[bn][off + 3] = q.w;
    }
    for (const bn of Object.keys(posBuffers)) {
      const p = boneMap[bn].position;
      const off = f * 3;
      posBuffers[bn][off] = p.x;
      posBuffers[bn][off + 1] = p.y;
      posBuffers[bn][off + 2] = p.z;
    }
  }

  const tracks = [];
  for (const [bn, buf] of Object.entries(quatBuffers)) {
    const targetName = boneMap[bn]?.name || bn;
    tracks.push(new THREE.QuaternionKeyframeTrack(`${targetName}.quaternion`, times, buf));
  }
  for (const [bn, buf] of Object.entries(posBuffers)) {
    const targetName = boneMap[bn]?.name || bn;
    tracks.push(new THREE.VectorKeyframeTrack(`${targetName}.position`, times, buf));
  }
  return new THREE.AnimationClip(name, total / fps, tracks);
}

/**
 * Evaluate `sequence` at `timelineFrame` (float) and apply rotations/translations directly
 * to `boneMap` ({ boneName: THREE.Bone }), optionally applying torso/head anti-clipping IK.
 */
export function evaluateSequence(sequence, timelineFrame, boneMap, avatarRoot = null, antiClipOpts = null) {
  if (!sequence || !sequence.segments.length) return null;

  const tFrame = Math.max(0, Math.min(sequence.totalFrames, timelineFrame));
  let active = sequence.segments[sequence.segments.length - 1];
  for (let i = 0; i < sequence.segments.length; i++) {
    const s = sequence.segments[i];
    if (tFrame <= s.timelineEnd || i === sequence.segments.length - 1) {
      active = s;
      break;
    }
  }

  const transBones = sequence.transBones || ['pelvis'];
  let result;
  if (active.kind === 'clip' || active.kind === 'hold') {
    const localFrame = active.kind === 'hold'
      ? active.holdFrame
      : active.startFrame + (tFrame - active.timelineStart);
    const clip = active.clip;
    for (let i = 0; i < sequence.bones.length; i++) {
      const bn = sequence.bones[i];
      const bone = boneMap[bn];
      if (!bone) continue;
      if (sampleClipQuat(clip, bn, localFrame, _qOut)) {
        bone.quaternion.copy(_qOut);
      }
    }
    for (let i = 0; i < transBones.length; i++) {
      const bn = transBones[i];
      const bone = boneMap[bn];
      if (!bone) continue;
      if (sampleClipTrans(clip, bn, localFrame, _vOut, bone)) {
        bone.position.copy(_vOut);
      }
    }
    result = { kind: active.kind, label: active.label, localFrame, segment: active, alpha: 0 };
  } else {
    const span = Math.max(1e-6, active.timelineEnd - active.timelineStart);
    const rawAlpha = Math.max(0, Math.min(1, (tFrame - active.timelineStart) / span));
    const alpha = applyEase(rawAlpha, active.easeMode);

    if (active.kind === 'pose_slerp') {
      if (active.easeMode === 'squad') {
        applySquadPose(sequence.bones, transBones, boneMap, active, rawAlpha);
      } else {
        applyBlendedPose(sequence.bones, transBones, boneMap, active.clip, active.fromFrame, active.clip, active.toFrame, alpha);
      }
      result = { kind: 'clip', label: active.label, alpha: rawAlpha, segment: active };
    } else if (active.kind === 'inertialize') {
      applyInertializedTransition(sequence.bones, transBones, boneMap, active, rawAlpha);
      result = { kind: 'inertialize', label: active.label, alpha: rawAlpha, segment: active };
    } else if (active.kind === 'overlap') {
      const fA = active.fromStartFrame + rawAlpha * (active.fromEndFrame - active.fromStartFrame);
      const fB = active.toStartFrame + rawAlpha * (active.toEndFrame - active.toStartFrame);
      applyBlendedPose(sequence.bones, transBones, boneMap, active.fromClip, fA, active.toClip, fB, alpha);
      result = { kind: 'overlap', label: active.label, alpha, segment: active };
    } else {
      // Inter-sign SLERP bridge
      if (active.easeMode === 'squad' && active.velocityBridge) {
        applyVelocitySquadBridge(sequence.bones, transBones, boneMap, active, rawAlpha);
      } else if (active.easeMode === 'squad' && active.prevClip) {
        applySquadPose(sequence.bones, transBones, boneMap, active, rawAlpha);
      } else {
        applyBlendedPose(sequence.bones, transBones, boneMap, active.fromClip, active.fromFrame, active.toClip, active.toFrame, alpha);
      }
      result = { kind: 'blend', label: active.label, alpha: rawAlpha, segment: active };
    }
  }

  // Optional torso/head capsule anti-clipping push-out via 2-bone arm IK
  if (avatarRoot && antiClipOpts && antiClipOpts.mode && antiClipOpts.mode !== 'off') {
    let w = 0;
    if (antiClipOpts.mode === 'always') {
      w = 1.0;
    } else if (antiClipOpts.mode === 'transitions' && (result.kind === 'blend' || result.kind === 'overlap' || result.kind === 'inertialize')) {
      w = Math.sin(Math.PI * Math.max(0, Math.min(1, result.alpha)));
    }
    if (w > 1e-4) {
      result.antiClipped = applyAntiClipping(avatarRoot, boneMap, antiClipOpts, w);
    }
  }
  return result;
}
