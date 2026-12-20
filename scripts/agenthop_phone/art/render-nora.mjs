import { MathUtils } from 'three';
import { createNoraScene } from './nora-scene.mjs';
import { createChoreography, noraMotion } from './nora-motion.mjs';
import { createNoraFallback } from './nora-fallback.mjs';
import { noraPixelRatio } from './nora-resolution.mjs';

async function createLivePuppet(canvas) {
  const scene = await createNoraScene(canvas, new URL('./nora.glb', import.meta.url).href);
  let level = 0;
  return {
    resize(width, height) {
      scene.resize(width, height, noraPixelRatio(width, height, window.devicePixelRatio || 1));
    },
    resetMotion: scene.rig.reset,
    paint(motion, input, delta, reduced) {
      level = reduced ? input : MathUtils.damp(level, input, 11, delta);
      scene.rig.pose(motion, delta, reduced);
      scene.paint(motion.state, level, !reduced, reduced ? undefined : delta);
      return true;
    },
  };
}

export async function renderNora(panel) {
  const stage = panel.querySelector('.call-avatar');
  const poster = stage.querySelector('img');
  const liveCanvas = stage.querySelector('canvas');
  const choreography = createChoreography();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let puppet;
  let canvas;
  let fallback;
  let lost = false;
  let request = 0;
  let previousTime;

  function active() {
    return puppet && !document.hidden && !panel.hasAttribute('data-puppet-paused')
      && !stage.hasAttribute('data-offscreen') && stage.clientWidth && stage.clientHeight;
  }

  function paint(time) {
    request = 0;
    if (!active()) {
      previousTime = undefined;
      return;
    }
    const {state, input} = noraMotion(panel);
    const delta = Math.min((time - (previousTime ?? time)) / 1000, .05);
    previousTime = time;
    const motion = choreography(state, delta, reduced.matches);
    const painted = puppet.paint(motion, input, delta, reduced.matches);
    if (painted !== false) {
      canvas.hidden = !painted;
      poster.hidden = painted;
    }
    if (!reduced.matches) schedule();
  }

  function schedule() {
    if (!request && active()) request = requestAnimationFrame(paint);
  }

  function resize() {
    if (!puppet || !stage.clientWidth || !stage.clientHeight) return;
    puppet.resize(stage.clientWidth, stage.clientHeight);
    schedule();
  }

  function watchPixelRatio() {
    const density = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    density.addEventListener('change', () => {
      watchPixelRatio();
      resize();
    }, {once: true});
  }

  function show(next, nextCanvas) {
    if (canvas) canvas.hidden = true;
    poster.hidden = false;
    puppet = next;
    canvas = nextCanvas;
    previousTime = undefined;
    resize();
  }

  async function showFallback() {
    fallback ??= createNoraFallback(schedule);
    try {
      const result = await fallback;
      if (!result.canvas.isConnected) stage.append(result.canvas);
      if (lost) show(result, result.canvas);
    } catch (error) {
      console.warn('Nora is using her still portrait.', error);
    }
  }

  reduced.addEventListener('change', () => {
    puppet?.resetMotion?.();
    previousTime = undefined;
    schedule();
  });
  const visibility = new MutationObserver(schedule);
  visibility.observe(panel, {attributes: true, attributeFilter: [
    'data-call-state', 'data-mic-state', 'data-nora-pose', 'data-puppet-paused', 'style',
  ]});
  visibility.observe(stage, {attributes: true, attributeFilter: ['data-offscreen']});
  document.addEventListener('visibilitychange', schedule);
  new ResizeObserver(resize).observe(stage);
  watchPixelRatio();

  let live;
  try {
    live = await createLivePuppet(liveCanvas);
  } catch (error) {
    console.warn('Nora is using rendered animation frames.', error);
    lost = true;
    await showFallback();
    return;
  }
  liveCanvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    lost = true;
    show(undefined, undefined);
    void showFallback();
  });
  liveCanvas.addEventListener('webglcontextrestored', () => {
    lost = false;
    live.resetMotion();
    show(live, liveCanvas);
  });
  show(live, liveCanvas);
}
