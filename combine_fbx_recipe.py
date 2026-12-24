"""Native Blender FBX Combiner driven by Studio Galt SLERP Combiner .txt recipes (or CLI sign lists).

Combines native FBX files directly on the target rig (MetaHuman A/T-Pose, Mixamo T-Pose,
Galtis Full Mesh, Manny, or Quinn) using the exact same rules as the web SLERP Combiner:
  - First sign:  keeps frames before first keypose through last keypose (0 -> P_last)
  - Middle signs: keeps ONLY frames between first and last keypose (P1 -> P_last)
  - Last sign:   keeps frames from first keypose through end cooldown (P1 -> f_end)
  - Transitions: velocity-matched C1 SQUAD SLERP (or smoothstep/cubic/linear) + clamped cubic Hermite translation

Never modifies source FBX or .blend files.

Examples:
    H:\\blender.exe -b --python "H:\\Galt Workspace\\Scripts\\SLERP Combiner\\combine_fbx_recipe.py" -- ^
        --signs "A.M. Fingerspelling, Elaborate, Elastic" --rig metahuman --out "combined_metahuman.fbx"

    H:\\blender.exe -b --python "H:\\Galt Workspace\\Scripts\\SLERP Combiner\\combine_fbx_recipe.py" -- ^
        --recipe "SG_ASL_Sequence.txt" --rig mixamo --out "combined_mixamo.fbx"
"""

from __future__ import annotations

import argparse
import math
import re
import sys
import time
from pathlib import Path

import bpy
from mathutils import Quaternion, Vector

DEFAULT_SOURCES = [
    Path(r"H:\Galt Workspace"),
    Path(r"H:\New Github\Sign-Language-Mocap-Archive\SG ASL Dictionary"),
]

STAMP_RE = re.compile(r"^SG\s+ASL\s+(.+?)\s+(\d{4}-\d{1,2}-\d{1,2})(?:\s+Upload)?$", re.I)
DATE_RE = re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})")

RIG_SPECS = {
    "galtis": {
        "globs": ["* Mesh.fbx"],
        "exclude": ["no mesh", "mixamo", "metahuman", "manny", "quinn", "rigify", "pmx", "soma"],
        "prefer_dirs": ("full", "game ready", "fbx files"),
    },
    "metahuman": {
        "globs": ["*MetaHuman APose.fbx"],
        "exclude": [],
        "prefer_dirs": ("unreal_engine",),
    },
    "metahuman_t": {
        "globs": ["*MetaHuman TPose.fbx"],
        "exclude": [],
        "prefer_dirs": ("unreal_engine",),
    },
    "mixamo": {
        "globs": ["*Mixamo TPose.fbx", "*Mixamo.fbx"],
        "exclude": ["no mesh"],
        "prefer_dirs": ("mixamo",),
    },
    "manny": {
        "globs": ["*Manny APose.fbx"],
        "exclude": [],
        "prefer_dirs": ("unreal_engine",),
    },
    "quinn": {
        "globs": ["*Quinn APose.fbx"],
        "exclude": [],
        "prefer_dirs": ("unreal_engine",),
    },
}


def slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", text.strip().lower()).strip("_") or "sign"


def label_from_stamp(stamp: str) -> str:
    s = stamp.strip()
    if s.lower().endswith(" upload"):
        s = s[:-7].strip()
    m = STAMP_RE.match(s)
    return m.group(1).strip() if m else s


def date_tuple_from_stamp(stamp: str) -> tuple[int, int, int]:
    m = DATE_RE.search(stamp)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else (0, 0, 0)


def parse_recipe_txt(path: Path) -> tuple[dict, list[str]]:
    settings: dict[str, str] = {}
    signs: list[str] = []
    in_signs = False
    for raw in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("//"):
            continue
        if re.match(r"^\[signs\]$", line, re.I):
            in_signs = True
            continue
        if line.startswith("[") and line.endswith("]"):
            in_signs = False
            continue
        if in_signs:
            signs.append(line)
            continue
        if ":" in line:
            k, v = line.split(":", 1)
            settings[k.strip().lower()] = v.strip()
        else:
            signs.append(line)
    return settings, signs


def _find_upload_dir(fbx: Path, root: Path) -> Path:
    cur = fbx.parent
    for _ in range(4):
        if cur == root or cur == cur.parent:
            break
        if cur.name.lower().endswith(" upload") or (cur / "Documentation").is_dir() or (cur / "Poses").is_dir():
            return cur
        cur = cur.parent
    return fbx.parent


def read_keyposes_for_sign(sign_root: Path, upload_dir: Path, stamp: str) -> list[int]:
    sp_dir = sign_root / "Scriptable Poses"
    if sp_dir.is_dir():
        pat = re.compile(rf"^{re.escape(stamp)} P(\d+)\.txt$", re.I)
        hits = []
        for p in sp_dir.iterdir():
            m = pat.match(p.name)
            if m:
                hits.append((int(m.group(1)), p))
        if hits:
            hits.sort(key=lambda x: x[0])
            frames = []
            for _, p in hits:
                mf = re.search(r"Current Frame:\s*(\d+)", p.read_text(encoding="utf-8", errors="ignore"))
                if mf:
                    frames.append(int(mf.group(1)))
            if frames:
                return sorted(set(frames))

    csv_dir = upload_dir / "Poses" / "CSV"
    if csv_dir.is_dir():
        csv_hits = []
        for p in csv_dir.glob("*.csv"):
            m = re.search(r"\bP(\d+)\.csv$", p.name, re.I)
            if m and not any(k in p.name.lower() for k in ("manny", "quinn", "mixamo", "metahuman", "metarig", "reze", "soma")):
                csv_hits.append((int(m.group(1)), p))
        if csv_hits:
            csv_hits.sort(key=lambda x: x[0])
            frames = []
            for _, p in csv_hits:
                mf = re.search(r"current_frame\s*,\s*(\d+)", p.read_text(encoding="utf-8", errors="ignore")[:512], re.I)
                if mf:
                    frames.append(int(mf.group(1)))
            if frames:
                return sorted(set(frames))

    for rdir in (upload_dir / "Documentation", upload_dir):
        if rdir.is_dir():
            for p in rdir.glob("*ReadMe.txt"):
                text = p.read_text(encoding="utf-8", errors="ignore")
                frames = [int(m.group(1)) for m in re.finditer(r"KeyPose\s+\d+\s*:\s*\r?\n\s*Frame\s*:\s*(\d+)", text, re.I)]
                if frames:
                    return sorted(set(frames))
    return []


def index_fbx_for_rig(source_dirs: list[Path], rig_kind: str) -> dict[str, dict]:
    spec = RIG_SPECS[rig_kind]
    by_id: dict[str, dict] = {}
    for root in source_dirs:
        if not root.is_dir():
            continue
        for pat in spec["globs"]:
            for fbx in root.rglob(pat):
                low_name = fbx.name.lower()
                if not low_name.startswith("sg asl "):
                    continue
                if any(ex in low_name for ex in spec["exclude"]):
                    continue
                upload_dir = _find_upload_dir(fbx, root)
                sign_root = upload_dir.parent if (upload_dir.parent / "Scriptable Poses").is_dir() else upload_dir
                stamp = upload_dir.name[:-7].strip() if upload_dir.name.lower().endswith(" upload") else upload_dir.name
                dt = date_tuple_from_stamp(stamp)
                if rig_kind == "galtis" and 0 < dt[0] < 2024:
                    continue
                cid = slugify(label_from_stamp(stamp))
                pdir = fbx.parent.name.lower()
                prio = (len(spec["prefer_dirs"]) - spec["prefer_dirs"].index(pdir)) if pdir in spec["prefer_dirs"] else 0
                if low_name.endswith("mixamo tpose.fbx"):
                    prio += 10
                mt = fbx.stat().st_mtime
                prev = by_id.get(cid)
                if prev is None or (dt, prio, mt) > (prev["date"], prev["prio"], prev["mtime"]):
                    by_id[cid] = {
                        "id": cid,
                        "name": label_from_stamp(stamp),
                        "stamp": stamp,
                        "fbx": fbx,
                        "upload_dir": upload_dir,
                        "sign_root": sign_root,
                        "date": dt,
                        "prio": prio,
                        "mtime": mt,
                    }
    return by_id


def resolve_sign(token: str, index: dict[str, dict]) -> dict | None:
    tok = token.strip()
    if not tok:
        return None
    sl = slugify(tok)
    if sl in index:
        return index[sl]
    low = tok.lower()
    for it in index.values():
        if it["name"].lower() == low:
            return it
    for it in sorted(index.values(), key=lambda x: len(x["name"])):
        if it["name"].lower().startswith(low):
            return it
    for it in sorted(index.values(), key=lambda x: len(x["name"])):
        if low in it["name"].lower():
            return it
    return None


# ------------------------------------------------------------------ Quaternion SQUAD & Hermite math

def quat_log(q: Quaternion) -> Vector:
    w = max(-1.0, min(1.0, q.w))
    v = Vector((q.x, q.y, q.z))
    vlen = v.length
    if vlen < 1e-7:
        return Vector((0.0, 0.0, 0.0))
    return v * (math.acos(w) / vlen)


def quat_exp(v: Vector) -> Quaternion:
    theta = v.length
    if theta < 1e-7:
        return Quaternion((1.0, 0.0, 0.0, 0.0))
    s = math.sin(theta) / theta
    return Quaternion((math.cos(theta), v.x * s, v.y * s, v.z * s)).normalized()


def align_quat(q: Quaternion, ref: Quaternion) -> Quaternion:
    return -q if q.dot(ref) < 0.0 else q.copy()


def clamp_vec(v: Vector, max_len: float) -> Vector:
    L = v.length
    if L <= max_len or L < 1e-8:
        return v.copy()
    return v * (max_len / L)


def squad_eval(q0: Quaternion, q1: Quaternion, s0: Quaternion, s1: Quaternion, t: float) -> Quaternion:
    a = q0.slerp(q1, t).normalized()
    b = s0.slerp(align_quat(s1, s0), t).normalized()
    b = align_quat(b, a)
    return a.slerp(b, 2.0 * t * (1.0 - t)).normalized()


def apply_ease(t: float, mode: str) -> float:
    x = max(0.0, min(1.0, t))
    if mode in ("linear", "squad"):
        return x
    if mode == "smoothstep":
        return x * x * (3.0 - 2.0 * x)
    if mode == "cubic":
        return 4.0 * x * x * x if x < 0.5 else 1.0 - ((-2.0 * x + 2.0) ** 3) / 2.0
    if mode == "easeout":
        return 1.0 - ((1.0 - x) ** 3)
    return x * x * x * (x * (x * 6.0 - 15.0) + 10.0)


def sample_fbx_clip(item: dict, step: int = 1) -> dict:
    """Import native FBX (read-only) and sample every pose bone's local (loc, quat, scale) at `step`."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.fps = 60
    bpy.ops.import_scene.fbx(filepath=str(item["fbx"]), anim_offset=0.0)

    rig = bpy.data.objects.get("root") or next((o for o in bpy.data.objects if o.type == "ARMATURE"), None)
    if rig is None or not (rig.animation_data and rig.animation_data.action):
        raise RuntimeError(f"No animated armature in {item['fbx']}")

    act = rig.animation_data.action
    f_start = int(round(act.frame_range[0]))
    f_end = int(round(act.frame_range[1]))
    kps_src = [f for f in read_keyposes_for_sign(item["sign_root"], item["upload_dir"], item["stamp"]) if f_start <= f <= f_end]

    bone_names = [pb.name for pb in rig.pose.bones]
    frames = []
    src_frames = list(range(f_start, f_end + 1, step))
    for sf in src_frames:
        scene.frame_set(sf)
        bpy.context.view_layer.update()
        snap = {}
        for bn in bone_names:
            pb = rig.pose.bones[bn]
            if pb.rotation_mode == "QUATERNION":
                q = pb.rotation_quaternion.copy().normalized()
            elif pb.rotation_mode == "AXIS_ANGLE":
                q = Quaternion(Vector(pb.rotation_axis_angle[1:]), pb.rotation_axis_angle[0]).normalized()
            else:
                q = pb.rotation_euler.to_quaternion().normalized()
            snap[bn] = (pb.location.copy(), q, pb.scale.copy())
        frames.append(snap)

    kps_local = [max(0, min(len(frames) - 1, int(round((f - f_start) / step)))) for f in kps_src]
    return {
        "item": item,
        "bones": bone_names,
        "frames": frames,
        "keyposes": sorted(set(kps_local)),
        "src_range": (f_start, f_end),
    }


def compute_bounds(clip: dict, is_first: bool, is_last: bool, cut_mode: str, keep_outer: bool, kp_pad: int, trim_in: int, trim_out: int) -> tuple[int, int]:
    last_idx = max(1, len(clip["frames"]) - 1)
    if cut_mode == "none":
        return 0, last_idx
    s_f, e_f = 0, last_idx
    kps = clip["keyposes"]
    if cut_mode == "keypose" and kps:
        if not is_first or not keep_outer:
            s_f = max(0, kps[0] - kp_pad)
        if not is_last or not keep_outer:
            e_f = min(last_idx, kps[-1] + kp_pad)
    else:
        max_trim = max(0, (len(clip["frames"]) - 4) // 2)
        if not is_first or not keep_outer:
            s_f = min(trim_in, max_trim)
        if not is_last or not keep_outer:
            e_f = max(s_f + 1, last_idx - min(trim_out, max_trim))
    if e_f <= s_f:
        e_f = min(last_idx, s_f + 1)
        s_f = max(0, e_f - 1)
    return s_f, e_f


def build_velocity_bridge_frames(
    clip_a: dict, end_a: int, start_a: int,
    clip_b: dict, start_b: int, end_b: int,
    blend_frames: int, ease_mode: str, is_held_before: bool,
    common_bones: list[str],
) -> list[dict]:
    """Generate `blend_frames - 1` strictly interior bridge frames (excluding endpoints already in clips)."""
    if blend_frames <= 1:
        return []
    T = float(blend_frames)
    vel_damp = 0.7
    from_dt = 0 if is_held_before else min(2, max(0, end_a - start_a))
    to_dt = min(2, max(0, end_b - start_b))

    snap0 = clip_a["frames"][end_a]
    snap1 = clip_b["frames"][start_b]
    snap_p = clip_a["frames"][end_a - from_dt] if from_dt > 0 else snap0
    snap_n = clip_b["frames"][start_b + to_dt] if to_dt > 0 else snap1

    out_frames = []
    for k in range(1, blend_frames):
        raw_t = k / T
        t_ease = apply_ease(raw_t, ease_mode)
        t2 = raw_t * raw_t
        t3 = t2 * raw_t
        h00 = 2.0 * t3 - 3.0 * t2 + 1.0
        h10 = t3 - 2.0 * t2 + raw_t
        h01 = -2.0 * t3 + 3.0 * t2
        h11 = t3 - t2

        snap = {}
        for bn in common_bones:
            loc0, q0, scl0 = snap0[bn]
            loc1, q1, scl1 = snap1[bn]
            q1a = align_quat(q1, q0)

            if ease_mode == "squad":
                d = quat_log(q0.inverted() @ q1a)
                max_tang = min(0.45, max(0.08, d.length * 0.95))

                v0 = Vector((0.0, 0.0, 0.0))
                if from_dt > 0:
                    qp = align_quat(snap_p[bn][1], q0)
                    w0 = quat_log(qp.inverted() @ q0)
                    v0 = clamp_vec(w0 * ((vel_damp * T) / from_dt), max_tang)

                v1 = Vector((0.0, 0.0, 0.0))
                if to_dt > 0:
                    qn = align_quat(snap_n[bn][1], q1a)
                    w1 = quat_log(q1a.inverted() @ qn)
                    v1 = clamp_vec(w1 * ((vel_damp * T) / to_dt), max_tang)

                # Clamped Lie-algebra Cubic Hermite spline on SO(3) (avoids >90-deg antipodal s0/s1 wrist flips)
                phi = d * h01 + v0 * h10 + v1 * h11
                q_out = (q0 @ quat_exp(phi)).normalized()

                chord_len = (loc1 - loc0).length
                max_m = max(0.5, chord_len * 0.9)
                m0 = clamp_vec((loc0 - snap_p[bn][0]) * ((vel_damp * T) / from_dt), max_m) if from_dt > 0 else Vector((0.0, 0.0, 0.0))
                m1 = clamp_vec((snap_n[bn][0] - loc1) * ((vel_damp * T) / to_dt), max_m) if to_dt > 0 else Vector((0.0, 0.0, 0.0))
                loc_out = loc0 * h00 + m0 * h10 + loc1 * h01 + m1 * h11
            else:
                q_out = q0.slerp(q1a, t_ease).normalized()
                loc_out = loc0.lerp(loc1, t_ease)

            scl_out = scl0.lerp(scl1, raw_t)
            snap[bn] = (loc_out, q_out, scl_out)
        out_frames.append(snap)
    return out_frames


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser(description="Combine native Mixamo/MetaHuman/Galtis FBX animations from a SLERP Combiner recipe")
    ap.add_argument("--recipe", type=Path, default=None, help="Saved .txt project file from the web SLERP Combiner")
    ap.add_argument("--signs", default="", help="Comma-separated sign names (if not using --recipe)")
    ap.add_argument("--rig", choices=tuple(RIG_SPECS.keys()), default="metahuman")
    ap.add_argument("--out", type=Path, required=True, help="Output combined .fbx path")
    ap.add_argument("--save-blend", type=Path, default=None, help="Optional .blend copy for inspection")
    ap.add_argument("--fps", type=int, default=60, choices=(30, 60), help="Output FPS (60 = full native, 30 = web rate)")
    ap.add_argument("--blend", type=int, default=None, help="Override SLERP bridge frames (in 30fps units; auto-scaled to --fps)")
    ap.add_argument("--curve", choices=("squad", "smoothstep", "cubic", "smootherstep", "easeout", "linear"), default=None)
    ap.add_argument("--workspace", type=Path, action="append", default=[])
    ns = ap.parse_args(argv)

    t0 = time.time()
    settings: dict[str, str] = {}
    sign_tokens: list[str] = []
    if ns.recipe:
        settings, sign_tokens = parse_recipe_txt(ns.recipe)
    if ns.signs:
        sign_tokens = [s.strip() for s in re.split(r"[,;]+", ns.signs) if s.strip()]
    if not sign_tokens:
        raise SystemExit("Provide --recipe <.txt> or --signs 'Sign1, Sign2, ...'")

    fps = ns.fps
    step = 1 if fps == 60 else 2
    fps_mul = fps / 30.0

    cut_mode = settings.get("cut", "keypose").lower()
    trans_style = settings.get("transition", "bridge").lower()
    ease_mode = (ns.curve or settings.get("curve", "squad")).lower()
    blend_30 = ns.blend if ns.blend is not None else int(round(float(settings.get("blend", "12"))))
    blend_frames = max(0, int(round(blend_30 * fps_mul))) if trans_style != "cut" else 0
    hold_frames = max(0, int(round(float(settings.get("hold", "4")) * fps_mul))) if trans_style == "hold" else 0
    kp_pad = max(0, int(round(float(settings.get("keyposepad", "0")) * fps_mul)))
    trim_in = max(0, int(round(float(settings.get("trimin", "10")) * fps_mul)))
    trim_out = max(0, int(round(float(settings.get("trimout", "10")) * fps_mul)))
    keep_outer = settings.get("outerneutral", "true").lower() in ("true", "1", "yes", "on")

    sources = ns.workspace if ns.workspace else DEFAULT_SOURCES
    print(f"Indexing native '{ns.rig}' FBX files across {len(sources)} root(s)...", flush=True)
    idx = index_fbx_for_rig(sources, ns.rig)
    print(f"  Indexed {len(idx)} native '{ns.rig}' sign(s).", flush=True)

    resolved = []
    for tok in sign_tokens:
        if tok.lower().startswith("fs:"):
            raise SystemExit(f"Fingerspelling token '{tok}' has no native FBX — replace with dictionary signs or export via Galtis web GLB.")
        hit = resolve_sign(tok, idx)
        if hit is None:
            raise SystemExit(f"Sign '{tok}' not found in native '{ns.rig}' FBX index ({len(idx)} signs available).")
        resolved.append(hit)
        print(f"  Matched '{tok}' -> {hit['name']} ({hit['fbx'].name})", flush=True)

    clips = [sample_fbx_clip(it, step=step) for it in resolved]
    common_bones = list(clips[0]["bones"])
    bone_set = set(common_bones)
    for c in clips[1:]:
        bone_set &= set(c["bones"])
    common_bones = [bn for bn in common_bones if bn in bone_set]
    print(f"Common skeleton bones: {len(common_bones)} | fps={fps} | blend={blend_frames}f ({ease_mode})", flush=True)

    # Assemble combined timeline
    timeline: list[dict] = []
    markers: list[tuple[int, str]] = []
    bounds = [
        compute_bounds(c, i == 0, i == len(clips) - 1, cut_mode, keep_outer, kp_pad, trim_in, trim_out)
        for i, c in enumerate(clips)
    ]

    for i, c in enumerate(clips):
        s_f, e_f = bounds[i]
        if i > 0:
            prev_c = clips[i - 1]
            prev_s, prev_e = bounds[i - 1]
            if hold_frames > 0:
                hold_snap = prev_c["frames"][prev_e]
                for _ in range(hold_frames):
                    timeline.append(hold_snap)
            if blend_frames > 0:
                markers.append((len(timeline) + 1, f"SLERP_{prev_c['item']['name']}_to_{c['item']['name']}"))
                bridge = build_velocity_bridge_frames(
                    prev_c, prev_e, prev_s, c, s_f, e_f,
                    blend_frames, ease_mode, hold_frames > 0, common_bones,
                )
                timeline.extend(bridge)

        seg_start_tl = len(timeline) + 1
        markers.append((seg_start_tl, f"Sign_{c['item']['name']}"))
        print(f"  [{i+1}] {c['item']['name']:24s}: kept frames {s_f:3d}..{e_f:3d} of {len(c['frames'])-1} (kps={c['keyposes']}) @ tl {seg_start_tl}", flush=True)
        for f in range(s_f, e_f + 1):
            timeline.append(c["frames"][f])

    # Load first sign's FBX as clean template rig and bake combined timeline onto it
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.fps = fps
    scene.render.fps_base = 1.0
    bpy.ops.import_scene.fbx(filepath=str(resolved[0]["fbx"]), anim_offset=0.0)

    rig = bpy.data.objects.get("root") or next((o for o in bpy.data.objects if o.type == "ARMATURE"), None)
    if rig.animation_data:
        rig.animation_data.action = None
        for tr in list(rig.animation_data.nla_tracks):
            rig.animation_data.nla_tracks.remove(tr)
    rig.animation_data_create()
    act_name = f"SG_ASL_Combined_{ns.rig}"
    act = bpy.data.actions.new(act_name)
    rig.animation_data.action = act

    prev_q: dict[str, Quaternion] = {}
    for frame_idx, snap in enumerate(timeline, start=1):
        scene.frame_set(frame_idx)
        for bn in common_bones:
            pb = rig.pose.bones.get(bn)
            if pb is None:
                continue
            loc, q, scl = snap[bn]
            pq = prev_q.get(bn)
            if pq is not None and pq.dot(q) < 0.0:
                q = -q
            prev_q[bn] = q.copy()
            pb.rotation_mode = "QUATERNION"
            pb.location = loc
            pb.rotation_quaternion = q
            pb.scale = scl
            pb.keyframe_insert(data_path="rotation_quaternion", frame=frame_idx)
            if loc.length > 1e-6 or bn in ("pelvis", "mixamorig:Hips"):
                pb.keyframe_insert(data_path="location", frame=frame_idx)

    scene.frame_start = 1
    scene.frame_end = len(timeline)
    scene.frame_current = 1
    scene.timeline_markers.clear()
    for mf, mname in markers:
        scene.timeline_markers.new(mname, frame=mf)

    ns.out.parent.mkdir(parents=True, exist_ok=True)
    for o in bpy.data.objects:
        o.select_set(o == rig or o.type == "MESH")
    bpy.context.view_layer.objects.active = rig
    bpy.ops.export_scene.fbx(
        filepath=str(ns.out),
        use_selection=True,
        bake_anim=True,
        bake_anim_use_all_bones=True,
        bake_anim_use_nla_strips=False,
        bake_anim_use_all_actions=False,
        bake_anim_force_startend_keying=True,
        bake_anim_step=1.0,
        bake_anim_simplify_factor=0.0,
        add_leaf_bones=False,
    )
    out_kb = ns.out.stat().st_size / 1024.0
    print(f"Exported native {ns.rig} FBX: {ns.out} ({len(timeline)}f @ {fps}fps, {out_kb:.1f} KB, {time.time()-t0:.1f}s)", flush=True)

    if ns.save_blend:
        ns.save_blend.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(ns.save_blend))
        print(f"Saved inspection .blend: {ns.save_blend}", flush=True)


if __name__ == "__main__":
    main()
