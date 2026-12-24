# Studio Galt — ASL Dictionary Combiner

**Launch the interactive web app:** [https://studiogalt.github.io/ASL-Dictionary-Combiner/](https://studiogalt.github.io/ASL-Dictionary-Combiner/)

A free, browser-based 3D tool (Three.js, MIT) that combines motion-capture signs from the [Studio Galt Sign Language Mocap Archive](https://github.com/StudioGalt/Sign-Language-Mocap-Archive) into continuous ASL sequences — no installation or 3D software required.

## Features
- **2,150+ ASL Signs + Automatic Fingerspelling:** Click signs from the searchable dictionary or type a sequence in **Quick Gloss Input** (unlisted words automatically fingerspell A–Z / 0–9).
- **Full Mocap Between Keyposes:** Preserves real recorded motion-capture frames between each sign's first and last keypose, keeping natural lead-in on the first sign and cooldown on the last sign.
- **Smooth Velocity-Matched Transitions:** Blends between signs using clamped Lie-algebra cubic Hermite quaternion splines on SO(3) (preventing wrist flips) with optional transition-only 2-bone arm IK torso anti-clipping.
- **Multi-Rig In-Browser Exports (100% Client-Side):**
  - **Animated `.glb`** — Full Galtis 8 avatar + hair, or skeleton-only animation for **Galtis 8 (UE5)**, **Mixamo (T-Pose)**, and **MetaHuman (A-Pose)**
  - **Mocap `.bvh`** — Ready for Blender, Maya, Unreal Engine, Mixamo, and Cascadeur
  - **Video `.webm`** — Record a playback pass directly from any camera angle
  - **Project Recipe `.txt`** — Save, edit, share, or drag-and-drop back into the app anytime to recreate a sequence
  - **Baked `.json`** — Frame-by-frame quaternions and bone translations
- **Motion-Matched Inertialization & Compare A/B *(Work in Progress)*:** Experimental transition mode (`MM Inertialize (WIP)`) and side-by-side **Compare A/B (WIP)** viewer exploring seam matching, quintic inertialization, and finger pre-shaping.

## Running Locally
You can also run the web app locally with Python 3 (no build step or dependencies):

```bash
git clone https://github.com/StudioGalt/ASL-Dictionary-Combiner.git
cd ASL-Dictionary-Combiner
python serve.py 8765
```
Then open `http://127.0.0.1:8765/` in your browser.

## Optional: Native 60 fps FBX Export in Blender
If you have cloned the [Sign-Language-Mocap-Archive](https://github.com/StudioGalt/Sign-Language-Mocap-Archive) and want native 60 fps `.fbx` output (for **MetaHuman**, **Mixamo**, **Galtis 8**, **UE5 Manny**, or **Quinn**), save a `.txt` project recipe from the web app and run `combine_fbx_recipe.py` with Blender:

```bash
blender -b --python combine_fbx_recipe.py -- \
  --recipe "SG_ASL_Sequence.txt" \
  --rig metahuman \
  --workspace "/path/to/Sign-Language-Mocap-Archive/SG ASL Dictionary" \
  --out "combined_metahuman.fbx"
```
Supported `--rig` targets: `galtis`, `metahuman`, `metahuman_t`, `mixamo`, `manny`, `quinn`.

## Credits & License
- Motion-capture library: [Studio Galt Sign Language Mocap Archive](https://github.com/StudioGalt/Sign-Language-Mocap-Archive)
- Web combiner code: MIT License
