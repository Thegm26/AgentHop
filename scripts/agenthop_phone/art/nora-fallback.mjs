import frames from './nora-frames.mjs';
import { noraPixelRatio } from './nora-resolution.mjs';
import { FRAMES_PER_BEAT, GESTURES, STAGE_HALF_HEIGHT, STAGE_MIN_HALF_WIDTH, WORK_FRAMES } from './nora-motion.mjs';

export async function createNoraFallback(schedule) {
  const {size, columns, sheets} = frames;
  const canvas = document.createElement('canvas');
  canvas.className = 'nora-fallback';
  canvas.hidden = true;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Nora could not create a 2D canvas.');

  const images = new Map();
  let currentState;
  let paintedSheet;
  let paintedFrame;
  let paintedInput;
  let side;
  let left;
  let top;

  function load(state) {
    const cached = images.get(state);
    if (cached) return cached;
    const entry = {state};
    images.set(state, entry);
    const bytes = Uint8Array.from(atob(sheets[state]), character => character.charCodeAt(0));
    createImageBitmap(new Blob([bytes], {type: 'image/webp'})).then(atlas => {
      entry.atlas = atlas;
      // Keep at most two decoded sheets. Pending decodes are evicted as they settle.
      for (const [key, image] of images) {
        if (images.size <= 2) break;
        if (key === currentState || !image.atlas) continue;
        image.atlas.close();
        images.delete(key);
        if (image === paintedSheet) paintedSheet = undefined;
      }
      schedule();
    }).catch(error => {
      entry.failed = true;
      console.warn('Nora could not decode animation frames.', error);
      schedule();
    });
    return entry;
  }

  function draw(atlas, index) {
    context.drawImage(atlas, index % columns * size, Math.floor(index / columns) * size,
      size, size, left, top, side, side);
  }

  function drawFrame() {
    context.clearRect(0, 0, canvas.width, canvas.height);
    draw(paintedSheet.atlas, paintedFrame);
    if (paintedSheet.state === 'listening' && paintedInput > 0) {
      context.save();
      context.globalAlpha = Math.min(paintedInput, 1);
      context.globalCompositeOperation = 'source-atop';
      draw(paintedSheet.atlas, GESTURES.length * FRAMES_PER_BEAT + paintedFrame);
      context.restore();
    }
  }

  return {
    canvas,
    resize(width, height) {
      const ratio = noraPixelRatio(width, height, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      side = Math.min(canvas.height, canvas.width * STAGE_HALF_HEIGHT / STAGE_MIN_HALF_WIDTH);
      left = (canvas.width - side) / 2;
      top = (canvas.height - side) / 2;
      if (paintedSheet) drawFrame();
    },
    paint({state, gesture, progress}, input) {
      if (state !== currentState) {
        currentState = state;
        load(state);
      }
      const sheet = images.get(state);
      if (sheet?.failed) return null;
      if (!sheet?.atlas) return paintedSheet?.state === 'working' && state !== 'working' ? null : false;
      const index = state === 'working' ? Math.floor(progress * WORK_FRAMES)
        : GESTURES.indexOf(gesture) * FRAMES_PER_BEAT + Math.floor(progress * FRAMES_PER_BEAT);
      if (paintedSheet === sheet && paintedFrame === index && paintedInput === input) return true;
      paintedSheet = sheet;
      paintedFrame = index;
      paintedInput = input;
      drawFrame();
      return true;
    },
  };
}
