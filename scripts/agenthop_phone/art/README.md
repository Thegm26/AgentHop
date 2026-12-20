# Nora's 3D puppet

`nora.blend` contains the original model, rigidly weighted armature, six editable actions, and a portrait camera. In Blender, choose an action from the Action Editor to work on its poses. The NLA tracks carry the clip names used by the window. Keep each clip's first and last poses compatible so the loop holds through a crossfade.

The six authored clips supply the base motion for 3,024 procedural sequences. Each call state has its own cadence, pose and gesture intensity. Its 756 sequences arrange four distinct gestures selected from nine. The catalog counts each cyclic order once, even though playback can enter at different beats. Each state visits its whole catalog before it repeats. The live renderer samples the rig directly. The fallback assembles the same sequences from captured gestures and decodes only the sheets it needs.

The source script regenerates the scene, glTF binary, and still portrait with Blender 4.0.2. Run it from the repository root. Regeneration replaces the Blender file, so export hand-edited Blender changes from that file when working outside the script.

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

The runtime uses Three.js under MIT. The license is in `THREE-LICENSE.txt`. The popup renders the rigged GLB with WebGL2 when available. If WebGL2 or the GLB fails to load, a 2D canvas plays frames captured from the same clips. The Blender portrait stays visible until either renderer draws its first frame and is the last fallback if both renderers fail. Reduced motion holds each state's pose and retains the microphone's light response.

The AgentHop mascot artwork is Nora's design reference. The following CC BY 4.0 models were studied for shape and pose. Nora's meshes, materials, rig, and clips were created for AgentHop.

- [Cute Cartoon Robot by Ar3Designer](https://sketchfab.com/3d-models/cute-cartoon-robot-1515bb8be733456e980fea34e37dec39)
- [Small Robot Crowd by Jungle Jim](https://sketchfab.com/3d-models/small-robot-crowd-animated-4e5a434a726c4d61948ee91fc8c603a7)
- [Cute Robots by m1ch3lang3lo](https://sketchfab.com/3d-models/cute-robots-low-poly-rigged-animated-c9938d49af2d4bf7abe40e366d37a5d0)
