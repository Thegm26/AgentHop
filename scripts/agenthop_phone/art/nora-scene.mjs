import {
  ACESFilmicToneMapping, AmbientLight, AnimationMixer, CanvasTexture, Color, DirectionalLight,
  MathUtils, Mesh, MeshBasicMaterial, OrthographicCamera, PlaneGeometry, Quaternion, Scene, Texture, WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STAGE_HALF_HEIGHT, STAGE_MIN_HALF_WIDTH } from './nora-motion.mjs';
import { createNoraRig } from './nora-rig.mjs';

function contactShadow() {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 64;
  const context = tile.getContext('2d');
  const falloff = context.createRadialGradient(32, 32, 5, 32, 32, 31);
  falloff.addColorStop(0, 'rgba(9, 18, 19, .58)');
  falloff.addColorStop(1, 'rgba(9, 18, 19, 0)');
  context.fillStyle = falloff;
  context.fillRect(0, 0, 64, 64);
  const surface = new Mesh(new PlaneGeometry(2.42, 1.65), new MeshBasicMaterial({
    map: new CanvasTexture(tile), transparent: true, depthWrite: false, toneMapped: false,
  }));
  surface.rotation.x = -Math.PI / 2;
  surface.position.set(0, .012, .29);
  return surface;
}

export async function createNoraScene(canvas, modelUrl) {
  const context = canvas.getContext('webgl2', {alpha: true, antialias: true});
  if (!context) throw new Error('WebGL2 is unavailable.');
  const renderer = new WebGLRenderer({canvas, context, alpha: true, antialias: true});
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.20;
  const scene = new Scene();
  const camera = new OrthographicCamera(-STAGE_HALF_HEIGHT, STAGE_HALF_HEIGHT,
    STAGE_HALF_HEIGHT, -STAGE_HALF_HEIGHT, .1, 30);
  camera.position.set(.5, 2.62, 7);
  camera.lookAt(0, 1.55, 0);
  scene.add(new AmbientLight(0xfff1ee, 1.08), contactShadow());
  for (const [color, intensity, position] of [
    [0xffece5, 2.35, [-3, 5, 4]],
    [0xdee6ff, 1.05, [4, 3, 2]],
    [0xffdfd2, 2.1, [1, 4, -4]],
  ]) {
    const light = new DirectionalLight(color, intensity);
    light.position.set(...position);
    scene.add(light);
  }

  let model;
  try {
    const loader = new GLTFLoader();
    // Decode the embedded iris directly. Masterview's CSP disallows fetching blob URLs.
    loader.register(parser => ({
      name: 'NoraEmbeddedIris',
      loadTexture(index) {
        const definition = parser.json.textures[index];
        const image = parser.json.images[definition.source];
        if (image?.name !== 'Iris gradient' || image.bufferView === undefined || !globalThis.createImageBitmap) return null;
        return parser.getDependency('bufferView', image.bufferView).then(async bytes => {
          const bitmap = await createImageBitmap(new Blob([bytes], {type: image.mimeType}), {
            premultiplyAlpha: 'none', colorSpaceConversion: 'none',
          });
          const texture = new Texture(bitmap);
          texture.name = image.name;
          texture.flipY = false;
          texture.needsUpdate = true;
          parser.associations.set(texture, {textures: index});
          return texture;
        });
      },
    }));
    model = await loader.loadAsync(modelUrl);
  } catch (error) {
    renderer.dispose();
    throw error;
  }
  scene.add(model.scene);
  const mixer = new AnimationMixer(model.scene);
  const actions = new Map(model.animations.map(clip => [clip.name, mixer.clipAction(clip)]));
  let rig;
  try {
    rig = createNoraRig(model.scene, mixer, actions);
  } catch (error) {
    renderer.dispose();
    throw error;
  }
  const head = model.scene.getObjectByName('Head');
  const desk = model.scene.getObjectByName('Workstation');
  if (!desk) {
    renderer.dispose();
    throw new Error('Nora’s GLB is missing the workstation.');
  }
  desk.visible = false;
  let deskPresence = 0;
  const sourcePose = new Quaternion();
  const materials = new Map();
  model.scene.traverse(node => {
    if (node.isMesh) materials.set(node.material.name, node.material);
  });
  const ears = materials.get('Listening ear inserts');
  const chest = materials.get('Chest lamp');
  const rose = new Color(0xf7c0c5);
  const gold = new Color(0xffcc9c);
  let aspect = 1;

  function frameStage(work) {
    const halfHeight = Math.max(STAGE_HALF_HEIGHT, STAGE_MIN_HALF_WIDTH / aspect);
    camera.left = -halfHeight * aspect;
    camera.right = halfHeight * aspect;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.zoom = 1 - .07 * work;
    camera.position.y = 2.62 - .08 * work;
    camera.lookAt(0, 1.55 - .08 * work, 0);
    camera.updateProjectionMatrix();
  }

  function resize(width, height, pixelRatio = Math.min(window.devicePixelRatio || 1, 1.75)) {
    aspect = width / height;
    frameStage(MathUtils.smoothstep(deskPresence, 0, 1));
    renderer.setDrawingBufferSize(width, height, pixelRatio);
  }

  function paint(state, level, turnHead, delta) {
    ears.emissiveIntensity = .12 + .55 * level;
    chest.color.copy(state === 'working' ? gold : rose);
    const target = state === 'working' ? 1 : 0;
    const presence = delta === undefined ? target : deskPresence + MathUtils.clamp(
      target - deskPresence, -delta / .18, delta / .28);
    if (presence !== deskPresence) {
      deskPresence = presence;
      const work = MathUtils.smoothstep(presence, 0, 1);
      desk.visible = presence > 0;
      desk.scale.setScalar(work);
      frameStage(work);
    }

    sourcePose.copy(head.quaternion);
    if (turnHead && state === 'listening') head.rotateY(MathUtils.degToRad(-6 * level));
    renderer.render(scene, camera);
    head.quaternion.copy(sourcePose);
  }

  return {rig, resize, paint};
}
