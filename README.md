# Studio Galt — ASL Dictionary Combiner

Static Three.js (MIT) web app that combines signs from the [Studio Galt Sign Language Mocap Archive](https://github.com/StudioGalt/Sign-Language-Mocap-Archive) on **Galtis 8** (`116`-bone `Unreal (Deform Rig)`).

- **Full Mocap Between Keyposes:** Keeps real recorded animation frames between each sign's first and last `F_` keypose (preserving pre-keypose lead-in on the first sign and post-keypose cooldown on the last sign).
- **Velocity-Matched SLERP (Cubic Hermite on SO(3)):** Blends smoothly between signs using clamped C1 Lie-algebra cubic Hermite quaternion splines (eliminating `>90°` antipodal wrist flips) and cubic Hermite bone translations, plus optional transition-only 2-bone arm IK torso anti-clipping.
- **Motion-Matched Inertialization & Compare A/B *(Work in Progress)*:** Experimental transition mode (`MM Inertialize (WIP)`) and side-by-side **Compare A/B (WIP)** toggle using exit/approach seam search, Bollo C2 quintic inertialization, and ASL finger pre-shaping. Kept as WIP pending continuous conversational ASL mocap data.
- **Compact `SGB1` Binary Clips:** Quantized `int16` binary format (`~56 KB` raw / `~37 KB` gzipped per sign, `< 0.05°` rotation error, `0.1 mm` translation precision) — scales cleanly to 2,600+ signs (~147 MB total) with windowed instant search.
- **100% Client-Side Exports:** Project recipes (`.txt`), viewport video (`.webm`), Animated GLB (`.glb`), Anim-Only GLB, BVH (`.bvh`), and Baked JSON.

## Local Quick Start
1. Double-click `Start Combiner.bat` (or run `python serve.py 8765` and open `http://127.0.0.1:8765/`).
2. Click signs in the left dictionary (or enter glosses in **Quick Gloss Input** and click **Build**). Unknown words automatically fingerspell A–Z / 0–9.

## Exporting Clips from Blender (Parallel & Incremental)
```powershell
# Export all workspace signs into compact SGB1 .bin clips (4 workers)
python export_parallel.py --workers 4 --limit 0

# Export the entire Sign-Language-Mocap-Archive (Galtis, Mixamo, or MetaHuman)
python export_parallel.py --rig-profile galtis --workers 8 --limit 0 `
  --workspace "H:\New Github\Sign-Language-Mocap-Archive\SG ASL Dictionary" `
  --workspace "H:\Galt Workspace"
python export_parallel.py --rig-profile mixamo --workers 4 --limit 0 `
  --workspace "H:\New Github\Sign-Language-Mocap-Archive\SG ASL Dictionary" `
  --workspace "H:\Galt Workspace"
python export_parallel.py --rig-profile metahuman --workers 4 --limit 0 `
  --workspace "H:\New Github\Sign-Language-Mocap-Archive\SG ASL Dictionary" `
  --workspace "H:\Galt Workspace"
```
- Reads native FBX files (`Full\* Mesh.fbx`, `Mixamo\*Mixamo TPose.fbx`, `Unreal_Engine\*MetaHuman APose.fbx`) + keypose frames from `Scriptable Poses\*.txt`, `Poses\CSV\*.csv`, or `Documentation\*ReadMe.txt`.
- Never modifies production `.blend` or archive files.

## Native FBX Combiner from Web `.txt` Recipes (Blender)
Save any sequence from the web combiner via **Export ▾ → Project File (`.txt`)**, then combine the native `.fbx` files directly at full 60 fps:
```powershell
H:\blender.exe -b --python combine_fbx_recipe.py -- `
  --recipe "SG_ASL_Sequence.txt" --rig metahuman --out "combined_metahuman.fbx"

# Supported --rig targets: galtis, metahuman, metahuman_t, mixamo, manny, quinn
```

## Hosting on GitHub Pages
- `.github/workflows/pages.yml` automatically deploys `web/` to GitHub Pages on push to `main` (Settings → Pages → Source: **GitHub Actions**).
- Note: Private repositories require GitHub Pro/Team/Enterprise to publish GitHub Pages; you can keep the repo private during development and publish when ready.
