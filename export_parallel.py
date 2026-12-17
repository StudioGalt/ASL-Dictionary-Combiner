"""Parallel incremental launcher for export_slerp_assets.py.

Spawns N headless Blender workers across shards (0/N .. N-1/N) and merges manifest.json once finished.
Safe and read-only on source archives/workspaces; writes only to --out-dir.

Examples:
    # Export all 78 workspace signs into compact SGB1 .bin clips (4 workers, ~20s):
    python export_parallel.py --workers 4 --limit 0

    # Export all ~2,662 signs from Sign-Language-Mocap-Archive + Workspace (~10-15 min, incremental):
    python export_parallel.py --workers 4 --limit 0 --workspace "H:\\New Github\\Sign-Language-Mocap-Archive\\SG ASL Dictionary" --workspace "H:\\Galt Workspace"
"""

from __future__ import annotations

import argparse
import subprocess
import sys
import time
from pathlib import Path

BLENDER_EXE = Path(r"H:\blender.exe")
EXPORTER_PY = Path(__file__).resolve().parent / "export_slerp_assets.py"
DEFAULT_OUT = Path(__file__).resolve().parent / "web" / "assets"


def main():
    ap = argparse.ArgumentParser(description="Parallel incremental SLERP clip exporter")
    ap.add_argument("--blender", type=Path, default=BLENDER_EXE)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--rig-profile", choices=("galtis", "mixamo", "metahuman"), default="galtis")
    ap.add_argument("--workspace", type=Path, action="append", default=[])
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--source", choices=("fbx", "blend"), default="fbx")
    ap.add_argument("--format", choices=("bin", "json"), default="bin")
    ap.add_argument("--limit", type=int, default=0, help="0 = all signs")
    ap.add_argument("--step", type=int, default=2)
    ap.add_argument("--no-incremental", action="store_true", help="Force re-export of all clips")
    ap.add_argument("--sign", action="append", default=[])
    ns = ap.parse_args()

    t0 = time.time()
    workers = max(1, ns.workers)
    base_args = [
        "--rig-profile", ns.rig_profile,
        "--source", ns.source,
        "--format", ns.format,
        "--limit", str(ns.limit),
        "--step", str(ns.step),
        "--out-dir", str(ns.out_dir),
        "--clips-only",
        "--skip-fingerspelling",
        "--no-manifest",
    ]
    if not ns.no_incremental:
        base_args.append("--incremental")
    for ws in ns.workspace:
        base_args.extend(["--workspace", str(ws)])
    for s in ns.sign:
        base_args.extend(["--sign", s])

    # Ensure reference skeleton GLB exists before parallel shards start (avoids race on rigs/*.glb)
    if ns.rig_profile != "galtis":
        rig_glb = ns.out_dir / "rigs" / f"{ns.rig_profile}_rig.glb"
        if not rig_glb.is_file():
            prep_cmd = [
                str(ns.blender), "-b", "--python", str(EXPORTER_PY), "--",
                "--rig-profile", ns.rig_profile, "--source", ns.source, "--format", ns.format,
                "--out-dir", str(ns.out_dir), "--limit", "1", "--incremental", "--no-manifest",
                *[a for ws in ns.workspace for a in ("--workspace", str(ws))],
            ]
            subprocess.check_call(prep_cmd)

    procs = []
    print(f"Launching {workers} Blender worker(s) (rig={ns.rig_profile}, format={ns.format}, limit={ns.limit or 'ALL'})...", flush=True)
    for i in range(workers):
        cmd = [
            str(ns.blender), "-b", "--python", str(EXPORTER_PY), "--",
            *base_args, "--shard", f"{i}/{workers}",
        ]
        procs.append((i, subprocess.Popen(cmd)))

    rc_fail = 0
    for i, p in procs:
        rc = p.wait()
        if rc != 0:
            rc_fail += 1
            print(f"!! Worker {i+1}/{workers} exited with code {rc}", flush=True)

    # Merge manifest.json from all exported clips on disk
    merge_cmd = [
        str(ns.blender), "-b", "--python", str(EXPORTER_PY), "--",
        "--rig-profile", ns.rig_profile,
        "--out-dir", str(ns.out_dir),
        "--source", ns.source,
        "--format", ns.format,
        "--merge-manifest",
    ]
    rc_merge = subprocess.call(merge_cmd)
    elapsed = time.time() - t0
    print(f"Parallel export complete in {elapsed:.1f}s (worker errors: {rc_fail}, merge rc: {rc_merge}).", flush=True)
    sys.exit(1 if (rc_fail or rc_merge) else 0)


if __name__ == "__main__":
    main()
