"""Export Galtis 8 (116-bone Unreal Deform Rig) as a web-ready GLB and per-sign
animations as compact quantized binary (.bin, SGB1) or JSON clips for the Three.js SLERP Combiner.

Supports both:
  - Workspace folders:  H:\\Galt Workspace\\SG ASL * 2026-*
  - Full GitHub Archive: H:\\New Github\\Sign-Language-Mocap-Archive\\SG ASL Dictionary

Reads Full Mesh FBX (Upload/FBX Files/Full/* Mesh.fbx) with automatic keypose frame
discovery from Scriptable Poses (*.txt), Poses/CSV (*.csv), or Documentation/* ReadMe.txt,
preserving all 116 deform bone rotations and all varying deform bone translations.

Never modifies or saves over production .blend or archive files.

Usage:
    H:\\blender.exe -b --python "H:\\Galt Workspace\\Scripts\\SLERP Combiner\\export_slerp_assets.py" -- --clips-only --skip-fingerspelling --limit 25
    python "H:\\Galt Workspace\\Scripts\\SLERP Combiner\\export_parallel.py" --workers 4 --source-dir "H:\\New Github\\Sign-Language-Mocap-Archive\\SG ASL Dictionary"
"""

from __future__ import annotations

import argparse
import json
import math
import re
import struct
import sys
import tempfile
import time
from pathlib import Path

import bpy

DEFORM_COLLECTION = "Unreal (Deform Rig)"
DEFAULT_RIG = Path(r"H:\Galt Workspace\AvatarFolder\Galtis 8 20270101.blend")
DEFAULT_WORKSPACE = Path(r"H:\Galt Workspace")
DEFAULT_OUT = Path(__file__).resolve().parent / "web" / "assets"

STAMP_RE = re.compile(r"^SG\s+ASL\s+(.+?)\s+(\d{4}-\d{1,2}-\d{1,2})(?:\s+Upload)?$", re.I)
DATE_RE = re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})")


def slugify(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", text.strip().lower()).strip("_")
    return s or "sign"


def label_from_stamp(stamp: str) -> str:
    s = stamp.strip()
    if s.lower().endswith(" upload"):
        s = s[:-7].strip()
    m = STAMP_RE.match(s)
    return m.group(1).strip() if m else s


def date_tuple_from_stamp(stamp: str) -> tuple[int, int, int]:
    m = DATE_RE.search(stamp)
    if not m:
        return (0, 0, 0)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _parse_glb(glb_path: Path) -> tuple[dict, bytes]:
    data = glb_path.read_bytes()
    if data[:4] != b"glTF":
        raise RuntimeError(f"Invalid GLB header in {glb_path}")
    jlen = struct.unpack_from("<I", data, 12)[0]
    gltf = json.loads(data[20: 20 + jlen].decode("utf-8"))
    bin_off = 20 + jlen + 8
    bin_buf = data[bin_off:]
    return gltf, bin_buf


def _read_accessor(gltf: dict, bin_buf: bytes, idx: int) -> list:
    acc = gltf["accessors"][idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    ncomp = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]]
    ctype = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}[acc["componentType"]]
    stride = bv.get("byteStride")
    item_size = struct.calcsize("<" + ctype * ncomp)
    if stride and stride != item_size:
        out = []
        for i in range(acc["count"]):
            vals = struct.unpack_from("<" + ctype * ncomp, bin_buf, off + i * stride)
            out.append(vals[0] if ncomp == 1 else vals)
        return out
    vals = struct.unpack_from("<" + ctype * (acc["count"] * ncomp), bin_buf, off)
    if ncomp == 1:
        return list(vals)
    return [vals[i * ncomp: (i + 1) * ncomp] for i in range(acc["count"])]


def _set_deform_whitelist(rig) -> set[str]:
    col = rig.data.collections_all.get(DEFORM_COLLECTION)
    if col is None:
        raise RuntimeError(f"Armature '{rig.name}' missing collection '{DEFORM_COLLECTION}'")
    names = {b.name for b in col.bones}
    for b in rig.data.bones:
        b.use_deform = (b.name in names)
    return names


def _curves_to_mesh(src_obj, decimate_ratio: float = 0.08):
    """Evaluate a Geometry-Nodes CURVES hair object into a lightweight web-ready Mesh."""
    me_host = bpy.data.meshes.new("_tmp_hair_host")
    host = bpy.data.objects.new("_tmp_hair_host", me_host)
    bpy.context.scene.collection.objects.link(host)
    mod = host.modifiers.new("BakeHair", "NODES")
    ng = bpy.data.node_groups.new("_BakeHairGN", "GeometryNodeTree")
    ng.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    n_info = ng.nodes.new("GeometryNodeObjectInfo")
    n_info.transform_space = "ORIGINAL"
    n_info.inputs[0].default_value = src_obj
    n_real = ng.nodes.new("GeometryNodeRealizeInstances")
    n_out = ng.nodes.new("NodeGroupOutput")
    ng.links.new(n_info.outputs["Geometry"], n_real.inputs["Geometry"])
    ng.links.new(n_real.outputs["Geometry"], n_out.inputs["Geometry"])
    mod.node_group = ng
    if 0.0 < decimate_ratio < 0.99:
        dec = host.modifiers.new("DecimateHair", "DECIMATE")
        dec.ratio = decimate_ratio
    deps = bpy.context.evaluated_depsgraph_get()
    eval_host = host.evaluated_get(deps)
    me = bpy.data.meshes.new_from_object(eval_host, preserve_all_data_layers=False, depsgraph=deps)
    bpy.data.objects.remove(host, do_unlink=True)
    bpy.data.meshes.remove(me_host)
    bpy.data.node_groups.remove(ng)
    return me


def export_avatar_glb(rig_blend: Path, out_glb: Path) -> dict:
    """Export Galtis 8 static skinned mesh + hair + 116-bone Unreal (Deform Rig) to GLB."""
    t0 = time.time()
    bpy.ops.wm.open_mainfile(filepath=str(rig_blend))
    scene = bpy.context.scene
    rig = bpy.data.objects.get("root")
    if rig is None or rig.type != "ARMATURE":
        raise RuntimeError(f"No armature 'root' in {rig_blend}")

    if bpy.context.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    if rig.animation_data:
        rig.animation_data.action = None
        for tr in list(rig.animation_data.nla_tracks):
            rig.animation_data.nla_tracks.remove(tr)
    for pb in rig.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.rotation_euler = (0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)
    bpy.context.view_layer.update()

    deform_names = _set_deform_whitelist(rig)

    export_objs = [rig]
    for o in list(bpy.data.objects):
        low = o.name.lower()
        if any(k in low for k in ("reference", "background")):
            continue
        if o.type == "MESH" and not o.hide_render:
            if any(m.type == "ARMATURE" and m.object == rig for m in o.modifiers):
                export_objs.append(o)

    hair_meshes = []
    for o in list(bpy.data.objects):
        if o.type == "CURVES" and not o.hide_render and o.parent == rig:
            try:
                me = _curves_to_mesh(o, decimate_ratio=0.07)
            except RuntimeError:
                continue
            if len(me.vertices) == 0:
                bpy.data.meshes.remove(me)
                continue
            hm = bpy.data.objects.new(f"Hair_{o.name}", me)
            scene.collection.objects.link(hm)
            me.transform(o.matrix_world)
            bone_name = o.parent_bone or "head"
            vg = hm.vertex_groups.new(name=bone_name)
            vg.add(list(range(len(me.vertices))), 1.0, "REPLACE")
            arm_mod = hm.modifiers.new("Armature", "ARMATURE")
            arm_mod.object = rig
            hair_meshes.append(hm)
            export_objs.append(hm)

    for o in bpy.data.objects:
        o.select_set(o in export_objs)
    bpy.context.view_layer.objects.active = rig

    out_glb.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(out_glb),
        export_format="GLB",
        use_selection=True,
        export_def_bones=True,
        export_animations=False,
        export_morph=False,
        export_materials="EXPORT",
        export_texcoords=True,
        export_normals=True,
        export_yup=True,
        export_skins=True,
    )

    size_kb = round(out_glb.stat().st_size / 1024.0, 1)
    gltf, _ = _parse_glb(out_glb)
    n_joints = len(gltf["skins"][0]["joints"]) if gltf.get("skins") else 0
    print(f"Exported avatar GLB: {out_glb.name} ({size_kb} KB, {n_joints} joints, {len(hair_meshes)} hair meshes, {time.time()-t0:.1f}s)", flush=True)
    return {"file": out_glb.name, "size_kb": size_kb, "joints": n_joints, "deform_bones": len(deform_names)}


def _round_list(vals, digits: int = 4) -> list[float]:
    return [round(float(v), digits) for v in vals]


def _ensure_quat_continuity(flat_xyzw: list[float]) -> list[float]:
    """Ensure consecutive [x,y,z,w] quaternions stay in the same hemisphere for smooth SLERP."""
    out = list(flat_xyzw)
    for i in range(4, len(out), 4):
        dot = (out[i - 4] * out[i] + out[i - 3] * out[i + 1]
               + out[i - 2] * out[i + 2] + out[i - 1] * out[i + 3])
        if dot < 0.0:
            out[i] = -out[i]
            out[i + 1] = -out[i + 1]
            out[i + 2] = -out[i + 2]
            out[i + 3] = -out[i + 3]
    return out


def _load_avatar_bind_info(glb_path: Path) -> tuple[set[str], dict[str, tuple[float, float, float]]]:
    """Read joint names and their bind-pose local translations from a rig/avatar GLB."""
    gltf, _ = _parse_glb(glb_path)
    skin_joints = set(gltf["skins"][0]["joints"]) if gltf.get("skins") else set()
    deform_names: set[str] = set()
    bind_trans: dict[str, tuple[float, float, float]] = {}
    for idx, node in enumerate(gltf.get("nodes") or []):
        if idx in skin_joints and "name" in node:
            bn = node["name"]
            deform_names.add(bn)
            t = node.get("translation") or [0.0, 0.0, 0.0]
            bind_trans[bn] = (float(t[0]), float(t[1]), float(t[2]))
    return deform_names, bind_trans


RIG_PROFILE_CFG = {
    "galtis": {
        "label": "Galtis 8 (UE5 116-bone)",
        "root_bone": "pelvis",
        "clips_subdir": "clips",
        "manifest_name": "manifest.json",
        "rig_glb_rel": "galtis.glb",
        "export_def_bones": True,
        "min_bone_match": 100,
        "globs": ["* Mesh.fbx"],
        "exclude": ["no mesh", "mixamo", "metahuman", "manny", "quinn", "rigify", "pmx", "soma"],
        "unit_scale": 0.01,
    },
    "mixamo": {
        "label": "Mixamo (T-Pose 52-bone)",
        "root_bone": "mixamorig:Hips",
        "clips_subdir": "clips_mixamo",
        "manifest_name": "manifest_mixamo.json",
        "rig_glb_rel": "rigs/mixamo_rig.glb",
        "export_def_bones": False,
        "min_bone_match": 48,
        "globs": ["*Mixamo TPose.fbx", "*Mixamo.fbx"],
        "exclude": ["no mesh"],
        "unit_scale": 1.0,
    },
    "metahuman": {
        "label": "MetaHuman (A-Pose UE5)",
        "root_bone": "pelvis",
        "clips_subdir": "clips_metahuman",
        "manifest_name": "manifest_metahuman.json",
        "rig_glb_rel": "rigs/metahuman_rig.glb",
        "export_def_bones": False,
        "min_bone_match": 75,
        "globs": ["*MetaHuman APose.fbx"],
        "exclude": [],
        "unit_scale": 1.0,
    },
}


def export_skeleton_glb_from_fbx(sample_fbx: Path, out_glb: Path, root_bone_name: str) -> dict:
    """Export a clean bind-pose skeleton-only GLB (with 1-tri skin marker so GLTFLoader builds a real THREE.Skeleton)."""
    t0 = time.time()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(sample_fbx), anim_offset=0.0)
    rig = bpy.data.objects.get("root") or next((o for o in bpy.data.objects if o.type == "ARMATURE"), None)
    if rig is None:
        raise RuntimeError(f"No armature in reference FBX {sample_fbx}")

    if rig.animation_data:
        rig.animation_data.action = None
        for tr in list(rig.animation_data.nla_tracks):
            rig.animation_data.nla_tracks.remove(tr)
    for pb in rig.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.rotation_euler = (0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)
    for b in rig.data.bones:
        b.use_deform = True
    bpy.context.view_layer.update()

    # Tiny 1-tri mesh skinned to all bones so glTF 2.0 emits a complete `skins[0].joints` array
    me = bpy.data.meshes.new("RigSkinMarkerMesh")
    me.from_pydata([(0.0, 0.0, 0.0), (0.001, 0.0, 0.0), (0.0, 0.001, 0.0)], [], [(0, 1, 2)])
    marker = bpy.data.objects.new("RigSkinMarker", me)
    bpy.context.scene.collection.objects.link(marker)
    for b in rig.data.bones:
        vg = marker.vertex_groups.new(name=b.name)
        if b.name == root_bone_name:
            vg.add([0, 1, 2], 1.0, "REPLACE")
    mod = marker.modifiers.new("Armature", "ARMATURE")
    mod.object = rig

    for o in bpy.data.objects:
        o.select_set(o in (rig, marker))
    bpy.context.view_layer.objects.active = rig
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(out_glb),
        export_format="GLB",
        use_selection=True,
        export_def_bones=False,
        export_animations=False,
        export_skins=True,
        export_yup=True,
    )
    size_kb = round(out_glb.stat().st_size / 1024.0, 1)
    gltf, _ = _parse_glb(out_glb)
    n_joints = len(gltf["skins"][0]["joints"]) if gltf.get("skins") else 0
    print(f"Exported skeleton GLB: {out_glb.name} ({size_kb} KB, {n_joints} joints, {time.time()-t0:.1f}s)", flush=True)
    return {"file": str(out_glb.name), "size_kb": size_kb, "joints": n_joints, "rootBone": root_bone_name}


def _read_keyposes_for_sign(sign_root: Path, stamp: str) -> list[int]:
    """Read exact 60fps keypose frame numbers from:
      1. Scriptable Poses/<stamp> P*.txt  (Current Frame: N)
      2. <Upload>/Poses/CSV/* P*.csv      (current_frame,N)
      3. <Upload>/Documentation/*ReadMe.txt (KeyPose N: / Frame: N)
    Works seamlessly for both H:\\Galt Workspace and Sign-Language-Mocap-Archive!"""
    # 1. Scriptable Poses (workspace folder)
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
                m_f = re.search(r"Current Frame:\s*(\d+)", p.read_text(encoding="utf-8", errors="ignore"))
                if m_f:
                    frames.append(int(m_f.group(1)))
            if frames:
                return sorted(set(frames))

    # Locate Upload root (either sign_root itself IS the Upload folder, or contains '<stamp> Upload')
    upload_dir = sign_root if (sign_root / "FBX Files").is_dir() else (sign_root / f"{stamp} Upload")
    if not upload_dir.is_dir():
        cands = list(sign_root.glob("* Upload"))
        upload_dir = cands[0] if cands else sign_root

    # 2. Poses/CSV/* P*.csv (Archive & Workspace Upload)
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
                head = p.read_text(encoding="utf-8", errors="ignore")[:512]
                m_f = re.search(r"current_frame\s*,\s*(\d+)", head, re.I)
                if m_f:
                    frames.append(int(m_f.group(1)))
            if frames:
                return sorted(set(frames))

    # 3. Documentation/*ReadMe.txt or upload_dir/*ReadMe.txt (Archive & Workspace Upload)
    readme_dirs = [upload_dir / "Documentation", upload_dir]
    for rdir in readme_dirs:
        if rdir.is_dir():
            for p in rdir.glob("*ReadMe.txt"):
                text = p.read_text(encoding="utf-8", errors="ignore")
                frames = [int(m.group(1)) for m in re.finditer(r"KeyPose\s+\d+\s*:\s*\r?\n\s*Frame\s*:\s*(\d+)", text, re.I)]
                if frames:
                    return sorted(set(frames))

    return []


def _extract_clip_tracks_from_glb(
    gltf: dict,
    bin_buf: bytes,
    deform_names: set[str],
    bind_trans: dict[str, tuple[float, float, float]] | None = None,
    trans_thresh_cm: float = 0.05,
    root_bone: str = "pelvis",
) -> tuple[dict, dict, int]:
    """Extract all rig bone rotations + root & any varying bone translations."""
    anims = gltf.get("animations") or []
    if not anims:
        return {}, {}, 0
    anim = anims[0]
    nodes = gltf["nodes"]
    rotations = {}
    translations = {}
    n_frames = 0

    for ch in anim["channels"]:
        node_name = nodes[ch["target"]["node"]].get("name")
        if node_name not in deform_names:
            continue
        path = ch["target"]["path"]
        samp = anim["samplers"][ch["sampler"]]
        if path == "rotation":
            vals = _read_accessor(gltf, bin_buf, samp["output"])
            if not vals:
                continue
            n_frames = max(n_frames, len(vals))
            flat = []
            for q in vals:
                flat.extend(q)
            flat = _ensure_quat_continuity(flat)
            rotations[node_name] = flat
        elif path == "translation":
            vals = _read_accessor(gltf, bin_buf, samp["output"])
            if not vals:
                continue
            keep = (node_name == root_bone)
            if not keep and bind_trans is not None:
                bt = bind_trans.get(node_name, (0.0, 0.0, 0.0))
                max_dev = max(
                    max(abs(v[0] - bt[0]), abs(v[1] - bt[1]), abs(v[2] - bt[2]))
                    for v in vals
                )
                keep = max_dev > trans_thresh_cm
            if keep:
                flat = []
                for v in vals:
                    flat.extend(v)
                translations[node_name] = flat

    return rotations, translations, n_frames


def _clamp_i16(v: float) -> int:
    iv = int(round(v))
    if iv > 32767:
        return 32767
    if iv < -32767:
        return -32767
    return iv


def write_sgb1_binary(clip: dict, out_bin: Path, static_rot_eps: float = 0.0005, static_trans_eps: float = 0.02) -> float:
    """Serialize clip to compact SGB1 quantized binary format (~40-55 KB raw, ~22 KB gzipped).

    Layout (little-endian):
      - Magic: 4 bytes b"SGB1"
      - json_len: uint32 (padded to 4-byte boundary)
      - flags: uint32 (0)
      - header_json: json_len bytes UTF-8 JSON containing metadata, animated/static bone names & static values
      - rot_payload: len(animBones) * frameCount * 4 signed int16 (value / 32767.0 = [x,y,z,w])
      - trans_payload: len(animTransBones) * frameCount * 3 signed int16 (value * transScale = [x,y,z] cm)
    """
    n_frames = int(clip["frameCount"])
    rotations = clip["rotations"]
    translations = clip.get("translations") or {}

    anim_bones = []
    static_rot = {}
    for bn in sorted(rotations.keys()):
        arr = rotations[bn]
        if len(arr) < 4:
            continue
        x0, y0, z0, w0 = arr[0], arr[1], arr[2], arr[3]
        max_diff = 0.0
        for i in range(4, len(arr), 4):
            d = max(abs(arr[i] - x0), abs(arr[i + 1] - y0), abs(arr[i + 2] - z0), abs(arr[i + 3] - w0))
            if d > max_diff:
                max_diff = d
        if max_diff <= static_rot_eps:
            static_rot[bn] = [round(x0, 4), round(y0, 4), round(z0, 4), round(w0, 4)]
        else:
            anim_bones.append(bn)

    all_t_max = 0.0
    for arr in translations.values():
        for v in arr:
            av = abs(v)
            if av > all_t_max:
                all_t_max = av
    # Scale-invariant static threshold (~0.2 mm whether rig coordinates are meters or cm)
    eff_static_trans_eps = static_trans_eps if all_t_max > 10.0 else min(static_trans_eps, 0.0002)

    anim_trans_bones = []
    static_trans = {}
    max_abs_trans = 0.0
    for bn in sorted(translations.keys()):
        arr = translations[bn]
        if len(arr) < 3:
            continue
        x0, y0, z0 = arr[0], arr[1], arr[2]
        max_diff = 0.0
        for i in range(3, len(arr), 3):
            d = max(abs(arr[i] - x0), abs(arr[i + 1] - y0), abs(arr[i + 2] - z0))
            if d > max_diff:
                max_diff = d
        if max_diff <= eff_static_trans_eps:
            digits = 3 if all_t_max > 10.0 else 5
            static_trans[bn] = [round(x0, digits), round(y0, digits), round(z0, digits)]
        else:
            anim_trans_bones.append(bn)
            for v in arr:
                av = abs(v)
                if av > max_abs_trans:
                    max_abs_trans = av

    trans_scale = max(1e-5, max_abs_trans / 32000.0)

    header = {
        "id": clip["id"],
        "name": clip["name"],
        "stamp": clip["stamp"],
        "source": clip.get("source", "fbx_full_mesh"),
        "fps": clip["fps"],
        "frameCount": n_frames,
        "duration": clip["duration"],
        "leadInFrames": clip["leadInFrames"],
        "leadOutFrames": clip["leadOutFrames"],
        "keyposes": clip["keyposes"],
        "animBones": anim_bones,
        "staticRot": static_rot,
        "animTransBones": anim_trans_bones,
        "staticTrans": static_trans,
        "transScale": round(trans_scale, 6),
    }
    h_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    pad = (-len(h_bytes)) % 4
    if pad:
        h_bytes += b" " * pad

    rot_i16 = []
    for bn in anim_bones:
        arr = rotations[bn]
        expected = n_frames * 4
        if len(arr) < expected:
            last4 = arr[-4:] if len(arr) >= 4 else [0.0, 0.0, 0.0, 1.0]
            arr = list(arr) + last4 * ((expected - len(arr)) // 4)
        for v in arr[:expected]:
            rot_i16.append(_clamp_i16(v * 32767.0))

    inv_tscale = 1.0 / trans_scale
    trans_i16 = []
    for bn in anim_trans_bones:
        arr = translations[bn]
        expected = n_frames * 3
        if len(arr) < expected:
            last3 = arr[-3:] if len(arr) >= 3 else [0.0, 0.0, 0.0]
            arr = list(arr) + last3 * ((expected - len(arr)) // 3)
        for v in arr[:expected]:
            trans_i16.append(_clamp_i16(v * inv_tscale))

    out_bin.parent.mkdir(parents=True, exist_ok=True)
    with out_bin.open("wb") as fh:
        fh.write(struct.pack("<4sII", b"SGB1", len(h_bytes), 0))
        fh.write(h_bytes)
        if rot_i16:
            fh.write(struct.pack(f"<{len(rot_i16)}h", *rot_i16))
        if trans_i16:
            fh.write(struct.pack(f"<{len(trans_i16)}h", *trans_i16))

    return round(out_bin.stat().st_size / 1024.0, 1)


def read_sgb1_manifest_entry(bin_path: Path, rel_file: str) -> dict:
    """Read just the compact header of an existing .bin clip for incremental manifest merging."""
    with bin_path.open("rb") as fh:
        magic, hlen, _ = struct.unpack("<4sII", fh.read(12))
        if magic != b"SGB1":
            raise RuntimeError(f"Not an SGB1 clip: {bin_path}")
        hdr = json.loads(fh.read(hlen).decode("utf-8"))
    return {
        "id": hdr["id"],
        "name": hdr["name"],
        "file": rel_file,
        "fps": hdr["fps"],
        "frameCount": hdr["frameCount"],
        "duration": hdr["duration"],
        "keyposes": hdr["keyposes"],
        "size_kb": round(bin_path.stat().st_size / 1024.0, 1),
    }


def _save_clip(clip: dict, out_dir: Path, fmt: str, clips_subdir: str = "clips") -> dict:
    clips_dir = out_dir / clips_subdir
    clips_dir.mkdir(parents=True, exist_ok=True)
    cid = clip["id"]
    if fmt == "bin":
        out_path = clips_dir / f"{cid}.bin"
        size_kb = write_sgb1_binary(clip, out_path)
        rel_file = f"{clips_subdir}/{cid}.bin"
    else:
        rounded = dict(clip)
        rounded["rotations"] = {k: _round_list(v, 4) for k, v in clip["rotations"].items()}
        rounded["translations"] = {k: _round_list(v, 3) for k, v in clip["translations"].items()}
        out_path = clips_dir / f"{cid}.json"
        out_path.write_text(json.dumps(rounded, separators=(",", ":")), encoding="utf-8")
        size_kb = round(out_path.stat().st_size / 1024.0, 1)
        rel_file = f"{clips_subdir}/{cid}.json"
    return {
        "id": cid,
        "name": clip["name"],
        "file": rel_file,
        "fps": clip["fps"],
        "frameCount": clip["frameCount"],
        "duration": clip["duration"],
        "keyposes": clip["keyposes"],
        "size_kb": size_kb,
    }


def export_sign_clip_fbx(
    fbx_path: Path,
    sign_root: Path,
    stamp: str,
    out_dir: Path,
    deform_names: set[str],
    bind_trans: dict[str, tuple[float, float, float]],
    step: int = 2,
    fmt: str = "bin",
    rig_profile: str = "galtis",
) -> dict:
    """Export one sign's animation from a native Galtis, Mixamo, or MetaHuman FBX."""
    t0 = time.time()
    pcfg = RIG_PROFILE_CFG[rig_profile]
    label = label_from_stamp(stamp)
    clip_id = slugify(label)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.fps = 60
    bpy.ops.import_scene.fbx(filepath=str(fbx_path), anim_offset=0.0)

    rig = bpy.data.objects.get("root") or next((o for o in bpy.data.objects if o.type == "ARMATURE"), None)
    if rig is None or rig.type != "ARMATURE":
        raise RuntimeError(f"No armature in FBX {fbx_path}")
    if not (rig.animation_data and rig.animation_data.action):
        raise RuntimeError(f"No action in FBX {fbx_path}")

    if bpy.context.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    rig_bone_names = {b.name for b in rig.data.bones}
    matched_deform = len(deform_names & rig_bone_names)
    if matched_deform < pcfg["min_bone_match"]:
        raise RuntimeError(f"Incompatible rig '{rig.name}' ({matched_deform}/{len(deform_names)} expected {rig_profile} bones)")

    if pcfg["export_def_bones"]:
        for b in rig.data.bones:
            b.use_deform = (b.name in deform_names)
    else:
        for b in rig.data.bones:
            b.use_deform = True

    act = rig.animation_data.action
    f_start = int(round(act.frame_range[0]))
    f_end = int(round(act.frame_range[1]))
    scene.frame_start = f_start
    scene.frame_end = f_end

    src_fps = 60.0
    keyposes_src = [f for f in _read_keyposes_for_sign(sign_root, stamp) if f_start <= f <= f_end]

    for o in bpy.data.objects:
        o.select_set(o == rig)
    bpy.context.view_layer.objects.active = rig

    with tempfile.TemporaryDirectory(prefix=f"slerp_{rig_profile}_") as td:
        tmp_glb = Path(td) / "anim.glb"
        bpy.ops.export_scene.gltf(
            filepath=str(tmp_glb),
            export_format="GLB",
            use_selection=True,
            export_def_bones=pcfg["export_def_bones"],
            export_animations=True,
            export_animation_mode="ACTIVE_ACTIONS",
            export_force_sampling=True,
            export_frame_range=True,
            export_frame_step=step,
            export_optimize_animation_size=False,
            export_yup=True,
        )
        gltf, bin_buf = _parse_glb(tmp_glb)

    # Translation deviation threshold: 0.05 in cm-space (galtis) or 0.0005 in meter-space (mixamo/metahuman)
    trans_thresh = 0.05 if rig_profile == "galtis" else 0.0005
    rotations, translations, n_frames = _extract_clip_tracks_from_glb(
        gltf, bin_buf, deform_names, bind_trans=bind_trans,
        trans_thresh_cm=trans_thresh, root_bone=pcfg["root_bone"],
    )
    if n_frames < 2 or not rotations:
        raise RuntimeError(f"Empty animation tracks in FBX for {stamp}")

    clip_fps = src_fps / float(step)
    lead_in = min(max(0, int(round(20 / step))), max(0, n_frames // 3))
    lead_out = min(max(0, int(round(20 / step))), max(0, n_frames // 3))
    keyposes_clip = [int(round((f - f_start) / step)) for f in keyposes_src]
    keyposes_clip = [f for f in keyposes_clip if 0 <= f < n_frames]

    clip = {
        "id": clip_id,
        "name": label,
        "stamp": stamp,
        "source": f"fbx_{rig_profile}",
        "fps": round(clip_fps, 2),
        "frameCount": n_frames,
        "duration": round((n_frames - 1) / clip_fps, 3),
        "leadInFrames": lead_in,
        "leadOutFrames": lead_out,
        "keyposes": keyposes_clip,
        "bones": sorted(rotations.keys()),
        "rotations": rotations,
        "translations": translations,
    }
    entry = _save_clip(clip, out_dir, fmt, clips_subdir=pcfg["clips_subdir"])
    print(
        f"Exported {rig_profile} ({fmt}): {label:24s} ({n_frames:3d}f @ {clip_fps:.0f}fps, "
        f"{len(rotations)}r/{len(translations)}t, {len(keyposes_clip)} kps, "
        f"{entry['size_kb']:5.1f} KB, {time.time()-t0:.1f}s)",
        flush=True,
    )
    return entry


def export_sign_clip(
    baked_blend: Path,
    out_dir: Path,
    step: int = 2,
    bind_trans: dict[str, tuple[float, float, float]] | None = None,
    fmt: str = "bin",
) -> dict:
    """Export one baked sign's 116-bone deform animation from Baked.blend."""
    t0 = time.time()
    stamp = baked_blend.parent.name
    label = label_from_stamp(stamp)
    clip_id = slugify(label)

    bpy.ops.wm.open_mainfile(filepath=str(baked_blend))
    scene = bpy.context.scene
    rig = bpy.data.objects.get("root")
    if rig is None or rig.type != "ARMATURE":
        raise RuntimeError(f"No armature 'root' in {baked_blend}")
    if bpy.context.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    deform_names = _set_deform_whitelist(rig)
    src_fps = float(scene.render.fps or 60)
    f_start = max(1, int(scene.frame_start))
    f_end = int(scene.frame_end)
    keyposes_src = sorted(
        int(m.frame) for m in scene.timeline_markers
        if m.name.startswith("F_") and f_start <= int(m.frame) <= f_end
    )

    for o in bpy.data.objects:
        o.select_set(o == rig)
    bpy.context.view_layer.objects.active = rig

    with tempfile.TemporaryDirectory(prefix="slerp_clip_") as td:
        tmp_glb = Path(td) / "anim.glb"
        bpy.ops.export_scene.gltf(
            filepath=str(tmp_glb),
            export_format="GLB",
            use_selection=True,
            export_def_bones=True,
            export_animations=True,
            export_animation_mode="ACTIVE_ACTIONS",
            export_force_sampling=True,
            export_frame_range=True,
            export_frame_step=step,
            export_optimize_animation_size=False,
            export_yup=True,
        )
        gltf, bin_buf = _parse_glb(tmp_glb)

    rotations, translations, n_frames = _extract_clip_tracks_from_glb(
        gltf, bin_buf, deform_names, bind_trans=bind_trans
    )
    clip_fps = src_fps / float(step)
    if n_frames < 2 or not rotations:
        raise RuntimeError(f"Empty animation tracks for {stamp}")

    lead_in = min(max(0, int(round(20 / step))), max(0, n_frames // 3))
    lead_out = min(max(0, int(round(20 / step))), max(0, n_frames // 3))
    keyposes_clip = [int(round((f - f_start) / step)) for f in keyposes_src]
    keyposes_clip = [f for f in keyposes_clip if 0 <= f < n_frames]

    clip = {
        "id": clip_id,
        "name": label,
        "stamp": stamp,
        "source": "baked_blend",
        "fps": round(clip_fps, 2),
        "frameCount": n_frames,
        "duration": round((n_frames - 1) / clip_fps, 3),
        "leadInFrames": lead_in,
        "leadOutFrames": lead_out,
        "keyposes": keyposes_clip,
        "bones": sorted(rotations.keys()),
        "rotations": rotations,
        "translations": translations,
    }
    entry = _save_clip(clip, out_dir, fmt)
    print(
        f"Exported blend ({fmt}): {label:22s} ({n_frames:3d}f @ {clip_fps:.0f}fps, "
        f"{len(rotations)}r/{len(translations)}t, {entry['size_kb']:5.1f} KB, {time.time()-t0:.1f}s)",
        flush=True,
    )
    return entry


def export_fingerspelling(rig_blend: Path, out_json: Path) -> dict | None:
    """Export all A-Z (including J_1..J_3, Z_1..Z_4), 0-9, and NEUTRAL poses from FingerSpeller.py."""
    scripts_dir = Path(r"H:\Galt Workspace\Scripts")
    if not (scripts_dir / "FingerSpeller.py").is_file():
        return None
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    import FingerSpeller

    t0 = time.time()
    bpy.ops.wm.open_mainfile(filepath=str(rig_blend))
    scene = bpy.context.scene
    rig = bpy.data.objects.get("root")
    if rig is None or rig.type != "ARMATURE":
        return None
    if bpy.context.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    sw = rig.pose.bones.get("FKIK Switch")
    if sw is not None:
        for k in list(sw.keys()):
            if "IKFK" in k and isinstance(sw[k], (int, float)):
                sw[k] = type(sw[k])(0)

    deform_names = _set_deform_whitelist(rig)
    poses_dict = FingerSpeller.asl_poses
    neutral = poses_dict.get("NEUTRAL") or {}
    pose_keys = sorted(poses_dict.keys())

    rig.animation_data_create()
    act = bpy.data.actions.new("_FingerSpellerExport")
    rig.animation_data.action = act
    for tr in list(rig.animation_data.nla_tracks):
        rig.animation_data.nla_tracks.remove(tr)

    bpy.context.view_layer.objects.active = rig
    rig.select_set(True)
    bpy.ops.object.mode_set(mode="POSE")

    for frame_idx, key in enumerate(pose_keys, start=1):
        scene.frame_set(frame_idx)
        for pb in rig.pose.bones:
            pb.rotation_mode = "QUATERNION"
            pb.location = (0.0, 0.0, 0.0)
            pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
            pb.scale = (1.0, 1.0, 1.0)
        for bn, q in neutral.items():
            if bn in rig.pose.bones:
                rig.pose.bones[bn].rotation_quaternion = q
        for bn, q in poses_dict[key].items():
            if bn in rig.pose.bones:
                rig.pose.bones[bn].rotation_quaternion = q
        for pb in rig.pose.bones:
            if pb.name in neutral or pb.name in poses_dict[key]:
                pb.keyframe_insert(data_path="rotation_quaternion", frame=frame_idx)

    bpy.ops.object.mode_set(mode="OBJECT")
    scene.frame_start = 1
    scene.frame_end = len(pose_keys)
    for o in bpy.data.objects:
        o.select_set(o == rig)
    bpy.context.view_layer.objects.active = rig

    with tempfile.TemporaryDirectory(prefix="slerp_fs_") as td:
        tmp_glb = Path(td) / "fs.glb"
        bpy.ops.export_scene.gltf(
            filepath=str(tmp_glb),
            export_format="GLB",
            use_selection=True,
            export_def_bones=True,
            export_animations=True,
            export_animation_mode="ACTIVE_ACTIONS",
            export_force_sampling=True,
            export_frame_range=True,
            export_frame_step=1,
            export_optimize_animation_size=False,
            export_yup=True,
        )
        gltf, bin_buf = _parse_glb(tmp_glb)

    anim = gltf["animations"][0]
    nodes = gltf["nodes"]
    poses_out = {k: {"rotations": {}, "translations": {}} for k in pose_keys}
    bones_used = set()

    for ch in anim["channels"]:
        node_name = nodes[ch["target"]["node"]].get("name")
        if node_name not in deform_names:
            continue
        path = ch["target"]["path"]
        vals = _read_accessor(gltf, bin_buf, anim["samplers"][ch["sampler"]]["output"])
        if len(vals) < len(pose_keys):
            continue
        if path == "rotation":
            bones_used.add(node_name)
            for idx, key in enumerate(pose_keys):
                poses_out[key]["rotations"][node_name] = _round_list(vals[idx], 4)
        elif path == "translation" and node_name == "pelvis":
            for idx, key in enumerate(pose_keys):
                poses_out[key]["translations"][node_name] = _round_list(vals[idx], 3)

    payload = {
        "version": 1,
        "bones": sorted(bones_used),
        "keys": pose_keys,
        "poses": poses_out,
    }
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    size_kb = round(out_json.stat().st_size / 1024.0, 1)
    print(f"Exported fingerspelling: {out_json.name} ({len(pose_keys)} poses, {len(bones_used)} bones, {size_kb} KB, {time.time()-t0:.1f}s)", flush=True)
    return {"file": out_json.name, "poses": len(pose_keys), "size_kb": size_kb}


def _find_upload_dir_for_fbx(fbx: Path, root: Path) -> Path:
    """Walk up from a Mesh.fbx (in Full/, Game Ready/, FBX Files/, or directly in * Upload/) to the Upload folder."""
    cur = fbx.parent
    for _ in range(4):
        if cur == root or cur == cur.parent:
            break
        if cur.name.lower().endswith(" upload") or (cur / "Documentation").is_dir() or (cur / "Poses").is_dir():
            return cur
        cur = cur.parent
    return fbx.parent


def _fbx_folder_priority(fbx: Path) -> int:
    pn = fbx.parent.name.lower()
    if pn == "full":
        return 4
    if pn == "game ready":
        return 3
    if pn == "fbx files":
        return 2
    return 1


def discover_sign_items(
    source_dirs: list[Path],
    source_mode: str,
    limit: int,
    names: list[str],
    rig_profile: str = "galtis",
) -> list[dict]:
    """Discover sign sources across one or more roots (Workspace and/or Archive SG ASL Dictionary).
    Supports rig profiles: galtis (Full Mesh FBX), mixamo (Mixamo TPose / Mixamo FBX), metahuman (MetaHuman APose FBX).
    Deduplicates by clip_id, preferring newest date stamp and highest-priority FBX variant."""
    pcfg = RIG_PROFILE_CFG[rig_profile]
    by_id: dict[str, dict] = {}

    for root in source_dirs:
        if not root.is_dir():
            continue
        if source_mode == "fbx":
            for pat in pcfg["globs"]:
                for fbx in root.rglob(pat):
                    low_name = fbx.name.lower()
                    if not low_name.startswith("sg asl "):
                        continue
                    if any(ex in low_name for ex in pcfg["exclude"]):
                        continue
                    upload_dir = _find_upload_dir_for_fbx(fbx, root)
                    sign_root = upload_dir.parent if (upload_dir.parent / "Scriptable Poses").is_dir() else upload_dir
                    stamp = upload_dir.name[:-7].strip() if upload_dir.name.lower().endswith(" upload") else upload_dir.name
                    dt = date_tuple_from_stamp(stamp)
                    if rig_profile == "galtis" and 0 < dt[0] < 2024:
                        continue
                    cid = slugify(label_from_stamp(stamp))
                    prio = _fbx_folder_priority(fbx)
                    if low_name.endswith("mixamo tpose.fbx"):
                        prio += 10
                    mtime = fbx.stat().st_mtime
                    prev = by_id.get(cid)
                    if prev is None or (dt, prio, mtime) > (prev["date"], prev["prio"], prev["mtime"]):
                        by_id[cid] = {
                            "id": cid,
                            "name": label_from_stamp(stamp),
                            "stamp": stamp,
                            "kind": "fbx",
                            "path": fbx,
                            "sign_root": sign_root,
                            "date": dt,
                            "prio": prio,
                            "mtime": mtime,
                        }
        else:
            for bp in root.glob("SG ASL * 2026-*/*Baked.blend"):
                stamp = bp.parent.name
                cid = slugify(label_from_stamp(stamp))
                dt = date_tuple_from_stamp(stamp)
                mtime = bp.stat().st_mtime
                prev = by_id.get(cid)
                if prev is None or (dt, mtime) > (prev["date"], prev["mtime"]):
                    by_id[cid] = {
                        "id": cid,
                        "name": label_from_stamp(stamp),
                        "stamp": stamp,
                        "kind": "blend",
                        "path": bp,
                        "sign_root": bp.parent,
                        "date": dt,
                        "prio": 0,
                        "mtime": mtime,
                    }

    items = list(by_id.values())
    if names:
        want = [n.strip().lower() for n in names]
        items = [it for it in items if any(w in it["name"].lower() or w in it["stamp"].lower() for w in want)]
    if limit > 0 and len(items) > limit:
        items.sort(key=lambda it: (it["date"], it["mtime"]), reverse=True)
        items = items[:limit]
    items.sort(key=lambda it: it["name"].lower())
    return items


def build_manifest_from_clips_dir(
    out_dir: Path,
    rig_stem: str,
    source_mode: str,
    fmt: str,
    avatar_info: dict,
    fs_info: dict | None,
    rig_profile: str = "galtis",
) -> dict:
    """Scan out_dir/<clips_subdir> for exported clips and write a compact sorted manifest."""
    pcfg = RIG_PROFILE_CFG[rig_profile]
    clips_subdir = pcfg["clips_subdir"]
    clips_dir = out_dir / clips_subdir
    entries = []
    if clips_dir.is_dir():
        if fmt == "bin":
            for p in sorted(clips_dir.glob("*.bin")):
                try:
                    entries.append(read_sgb1_manifest_entry(p, f"{clips_subdir}/{p.name}"))
                except Exception as e:
                    print(f"!! Skipped corrupt bin {p.name}: {e}", flush=True)
        else:
            for p in sorted(clips_dir.glob("*.json")):
                try:
                    d = json.loads(p.read_text(encoding="utf-8"))
                    entries.append({
                        "id": d["id"],
                        "name": d["name"],
                        "file": f"{clips_subdir}/{p.name}",
                        "fps": d["fps"],
                        "frameCount": d["frameCount"],
                        "duration": d["duration"],
                        "keyposes": d.get("keyposes", []),
                        "size_kb": round(p.stat().st_size / 1024.0, 1),
                    })
                except Exception as e:
                    print(f"!! Skipped corrupt json {p.name}: {e}", flush=True)

    entries.sort(key=lambda e: e["name"].lower())
    manifest = {
        "version": 3,
        "format": fmt,
        "rigProfile": rig_profile,
        "rigLabel": pcfg["label"],
        "rootBone": pcfg["root_bone"],
        "rig": rig_stem if rig_profile == "galtis" else pcfg["label"],
        "source": source_mode,
        "avatar": avatar_info,
        "fingerspelling": fs_info if rig_profile == "galtis" else None,
        "unitScale": pcfg["unit_scale"],
        "clips": entries,
    }
    m_path = out_dir / pcfg["manifest_name"]
    m_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    total_mb = sum(e["size_kb"] for e in entries) / 1024.0
    print(f"Wrote {m_path} ({len(entries)} clips, {total_mb:.1f} MB total, manifest {m_path.stat().st_size/1024:.1f} KB).", flush=True)
    return manifest


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser(description="Export Galtis/Mixamo/MetaHuman GLB and compact SGB1 binary/JSON clips")
    ap.add_argument("--rig", type=Path, default=DEFAULT_RIG)
    ap.add_argument("--rig-profile", choices=tuple(RIG_PROFILE_CFG.keys()), default="galtis")
    ap.add_argument("--workspace", type=Path, action="append", default=[], help="Source dir(s) to scan (repeatable; defaults to H:\\Galt Workspace)")
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--source", choices=("fbx", "blend"), default="fbx", help="Clip source: Native FBX (default) or Baked.blend")
    ap.add_argument("--format", choices=("bin", "json"), default="bin", help="Clip format: SGB1 binary (default, ~5x smaller) or json")
    ap.add_argument("--limit", type=int, default=25, help="Number of sign clips to export (0 = all)")
    ap.add_argument("--step", type=int, default=2, help="Frame step (2 = 30fps from 60fps)")
    ap.add_argument("--incremental", action="store_true", help="Skip clips whose output file is newer than the source FBX/blend")
    ap.add_argument("--shard", default="", help="Optional worker shard 'i/n' (0-indexed) for parallel batch export")
    ap.add_argument("--no-manifest", action="store_true", help="Skip writing manifest (used by parallel worker shards)")
    ap.add_argument("--merge-manifest", action="store_true", help="Only rebuild manifest from clips on disk")
    ap.add_argument("--clips-only", action="store_true", help="Skip exporting avatar/skeleton GLB if it already exists")
    ap.add_argument("--skip-fingerspelling", action="store_true", help="Keep existing fingerspelling.json")
    ap.add_argument("--fingerspelling-only", action="store_true", help="Only export fingerspelling.json and update manifest")
    ap.add_argument("--sign", action="append", default=[], help="Filter specific sign name substrings")
    ns = ap.parse_args(argv)

    pcfg = RIG_PROFILE_CFG[ns.rig_profile]
    source_dirs = ns.workspace if ns.workspace else [DEFAULT_WORKSPACE]
    ns.out_dir.mkdir(parents=True, exist_ok=True)
    m_path = ns.out_dir / pcfg["manifest_name"]
    existing_manifest = json.loads(m_path.read_text(encoding="utf-8")) if m_path.is_file() else {}

    rig_glb = ns.out_dir / pcfg["rig_glb_rel"]
    avatar_info = existing_manifest.get("avatar") or {"file": pcfg["rig_glb_rel"], "rootBone": pcfg["root_bone"]}
    fs_info = existing_manifest.get("fingerspelling")

    if ns.merge_manifest:
        if rig_glb.is_file() and "joints" not in avatar_info:
            gltf_r, _ = _parse_glb(rig_glb)
            avatar_info = {
                "file": pcfg["rig_glb_rel"],
                "size_kb": round(rig_glb.stat().st_size / 1024.0, 1),
                "joints": len(gltf_r["skins"][0]["joints"]) if gltf_r.get("skins") else 0,
                "rootBone": pcfg["root_bone"],
            }
        build_manifest_from_clips_dir(ns.out_dir, ns.rig.stem, ns.source, ns.format, avatar_info, fs_info, rig_profile=ns.rig_profile)
        return

    if ns.rig_profile == "galtis" and not ns.skip_fingerspelling:
        fs_info = export_fingerspelling(ns.rig, ns.out_dir / "fingerspelling.json")
    if ns.fingerspelling_only:
        if m_path.is_file() and fs_info:
            existing_manifest["fingerspelling"] = fs_info
            m_path.write_text(json.dumps(existing_manifest, separators=(",", ":")), encoding="utf-8")
            print(f"Updated {m_path} with fingerspelling.", flush=True)
        return

    items = discover_sign_items(source_dirs, ns.source, ns.limit, ns.sign, rig_profile=ns.rig_profile)

    if ns.rig_profile == "galtis":
        if not ns.clips_only or not rig_glb.is_file():
            avatar_info = export_avatar_glb(ns.rig, rig_glb)
    else:
        if (not ns.clips_only or not rig_glb.is_file()) and items:
            info = export_skeleton_glb_from_fbx(items[0]["path"], rig_glb, pcfg["root_bone"])
            info["file"] = pcfg["rig_glb_rel"]
            avatar_info = info

    if not rig_glb.is_file():
        raise RuntimeError(f"Missing reference rig GLB: {rig_glb} (no source items found?)")

    deform_names, bind_trans = _load_avatar_bind_info(rig_glb)

    if ns.shard:
        s_idx, s_tot = (int(x) for x in ns.shard.split("/"))
        items = [it for idx, it in enumerate(items) if idx % s_tot == s_idx]
        print(f"[{ns.rig_profile} Shard {s_idx+1}/{s_tot}] Assigned {len(items)} sign(s) (format={ns.format}, incremental={ns.incremental})", flush=True)
    else:
        print(f"Exporting {len(items)} {ns.rig_profile} sign(s) (source={ns.source}, format={ns.format}, step={ns.step}, incremental={ns.incremental})", flush=True)

    ext = ".bin" if ns.format == "bin" else ".json"
    clips_dir = ns.out_dir / pcfg["clips_subdir"]
    clips_dir.mkdir(parents=True, exist_ok=True)
    skipped = 0
    exported = 0
    failed = 0

    for it in items:
        out_file = clips_dir / f"{it['id']}{ext}"
        if ns.incremental and out_file.is_file() and out_file.stat().st_mtime >= it["mtime"]:
            skipped += 1
            continue
        try:
            if it["kind"] == "fbx":
                export_sign_clip_fbx(
                    it["path"], it["sign_root"], it["stamp"], ns.out_dir,
                    deform_names, bind_trans, step=ns.step, fmt=ns.format,
                    rig_profile=ns.rig_profile,
                )
            else:
                export_sign_clip(it["path"], ns.out_dir, step=ns.step, bind_trans=bind_trans, fmt=ns.format)
            exported += 1
        except Exception as e:
            failed += 1
            print(f"!! Failed {it['stamp']}: {e}", flush=True)

    print(f"Finished ({ns.rig_profile}): {exported} exported, {skipped} skipped (up-to-date), {failed} failed.", flush=True)
    if not ns.no_manifest:
        build_manifest_from_clips_dir(ns.out_dir, ns.rig.stem, ns.source, ns.format, avatar_info, fs_info, rig_profile=ns.rig_profile)


if __name__ == "__main__":
    main()
