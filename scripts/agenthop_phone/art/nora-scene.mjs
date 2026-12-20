import {
  ACESFilmicToneMapping, AmbientLight, AnimationMixer, CanvasTexture, Color, DirectionalLight,
  MathUtils, Mesh, MeshBasicMaterial, OrthographicCamera, PlaneGeometry, Quaternion, Scene, WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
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
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.20;
  const scene = new Scene();
  const camera = new OrthographicCamera(-1.55, 1.55, 1.55, -1.55, .1, 30);
  camera.position.set(.5, 2.82, 7);
  camera.lookAt(0, 1.36, 0);
  scene.add(new AmbientLight(0xffefd7, 1.08), contactShadow());
  for (const [color, intensity, position] of [
    [0xffe6c6, 2.35, [-3, 5, 4]],
    [0xc1ddd7, 1.05, [4, 3, 2]],
    [0xffdfa1, 2.1, [1, 4, -4]],
  ]) {
    const light = new DirectionalLight(color, intensity);
    light.position.set(...position);
    scene.add(light);
  }

  let model;
  try {
    model = await new GLTFLoader().loadAsync(modelUrl);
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
  const sourcePose = new Quaternion();
  const materials = new Map();
  model.scene.traverse(node => {
    if (node.isMesh) materials.set(node.material.name, node.material);
  });
  const ears = materials.get('Listening ear inserts');
  const chest = materials.get('Chest lamp');
  const green = new Color(0xd5e897);
  const gold = new Color(0xffc777);

  function resize(width, height) {
    const aspect = width / height;
    const halfHeight = Math.max(1.55, 1.36 / aspect);
    camera.left = -halfHeight * aspect;
    camera.right = halfHeight * aspect;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
  }

  function paint(state, level, turnHead) {
    ears.emissiveIntensity = .12 + .55 * level;
    chest.color.copy(state === 'working' ? gold : green);

    sourcePose.copy(head.quaternion);
    if (turnHead && state === 'listening') head.rotateY(MathUtils.degToRad(-6 * level));
    renderer.render(scene, camera);
    head.quaternion.copy(sourcePose);
  }

  return {rig, resize, paint};
}
