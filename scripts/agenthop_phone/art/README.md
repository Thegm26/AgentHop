# Nora's 3D puppet

`nora.blend` contains the original model, rigidly weighted armature, six editable actions, and a portrait camera. In Blender, choose an action from the Action Editor to work on its poses. The NLA tracks carry the clip names used by the window. Keep each clip's first and last poses compatible so the loop holds through a crossfade.

Idle, listening, and speaking use 2,268 procedural sequences based on their authored clips. Each state visits all 756 arrangements of four distinct gestures before repeating. The working state plays the continuous Blender `Working` action, with alternating taps, a look up at the monitor, and a return to the keys. The exported `Workstation` object holds the desk, keyboard, and monitor. The renderer brings it into frame during active turns. Reduced motion holds the first work pose with the desk in view.

The live renderer samples the rig directly. The fallback plays the same poses from captured sheets and decodes only the sheets it needs.

The source script regenerates the scene, glTF binary, and still portrait with Blender 4.0.2. Run it from the repository root. Pass `-- --skip-poster` after the script path to export without rendering the still. Regeneration replaces the Blender file, so export hand-edited Blender changes from that file when working outside the script.

```sh
blender -b --python-exit-code 1 --python scripts/agenthop_phone/art/build_nora.py
npm ci --prefix scripts/agenthop_phone
```

After changing the model, clips, or lighting, regenerate the fallback frames in a browser with WebGL2. From the repository root, serve the capture page with:

```sh
capture_dir=$(mktemp -d)
scripts/agenthop_phone/node_modules/.bin/esbuild scripts/agenthop_phone/art/capture-nora.mjs \
  --bundle --format=esm --outfile="$capture_dir/capture.mjs"
cp scripts/agenthop_phone/art/nora.glb "$capture_dir/"
printf '%s\n' '<!doctype html><meta charset="utf-8"><script type="module" src="./capture.mjs"></script>' \
  > "$capture_dir/index.html"
python3 -m http.server 18956 --bind 127.0.0.1 --directory "$capture_dir"
```

Open `http://127.0.0.1:18956`, download `nora-frames.mjs`, and place it in this directory. The capture checks the rig pose curves for duplicates and compares rendered samples to check that each state's gestures are visibly distinct. Run `node --test scripts/agenthop_phone/art/nora-motion.test.mjs` to verify catalog coverage and reduced-motion scheduling, then `npm run --prefix scripts/agenthop_phone build:nora` to rebuild the served bundle.

The runtime uses Three.js under MIT. The license is in `THREE-LICENSE.txt`. The popup renders the rigged GLB with WebGL2 when available. If WebGL2 or the GLB fails to load, a 2D canvas plays frames captured from the same clips. The still portrait stays visible until either renderer draws its first frame and is the last fallback if both renderers fail. Reduced motion holds each state's pose and retains the microphone's light response.

Nora's current model draws on the [pink armored character reference](https://imgs.search.brave.com/ZNmDu0jYMODp5bx_Dx3yiKbRsQBnISoAKBAaM8DYvUQ/rs:fit:860:0:0:0/g:ce/aHR0cHM6Ly9pLnBp/bmltZy5jb20vb3Jp/Z2luYWxzLzc2LzY3/Lzk5Lzc2Njc5OWQ4/YjAxZjU4OTE5NTM0/MmZlMGRhZjg1NDkz/LmpwZw). The meshes, enamel materials, iris texture, rig and motion were authored for AgentHop.
