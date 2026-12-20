export const STAGE_HALF_HEIGHT = 1.71;
export const STAGE_MIN_HALF_WIDTH = 1.36;

export const CLIPS = {
  idle: ['Idle', 'Idle Curious'],
  listening: ['Listening'],
  speaking: ['Speaking', 'Speaking Soft'],
  working: ['Working'],
};

export const GESTURES = [
  'tilt-left', 'tilt-right', 'nod', 'double-nod', 'look-across',
  'left-mitt', 'right-mitt', 'antenna-flick', 'stretch',
];

export const BEAT_SECONDS = {idle: 1.65, listening: 1.32, speaking: 1.08};
export const FRAMES_PER_BEAT = 17;
export const WORK_SECONDS = 149 / 30; // Blender frames 1–150 at 30 fps.
export const WORK_FRAMES = 120;

export const VARIATIONS = [];
for (const first of GESTURES) {
  // Start with the lowest-index gesture so cyclic rotations never count twice.
  const remaining = GESTURES.slice(GESTURES.indexOf(first) + 1);
  for (const second of remaining) {
    for (const third of remaining.filter(gesture => gesture !== second)) {
      for (const fourth of remaining.filter(gesture => gesture !== second && gesture !== third)) {
        VARIATIONS.push([first, second, third, fourth]);
      }
    }
  }
}

export function createChoreography(random = Math.random) {
  const cursors = Object.fromEntries(Object.keys(CLIPS).map(state => [
    state, {start: Math.floor(random() * VARIATIONS.length), offset: 0},
  ]));
  let elapsed = 0;
  let variation;
  let startBeat = 0;
  let state;
  function nextVariation(next) {
    const cursor = cursors[next];
    const index = (cursor.start + cursor.offset) % VARIATIONS.length;
    // 137 and 756 are coprime. Visit every variation before repeating.
    cursor.offset = (cursor.offset + 137) % VARIATIONS.length;
    variation = VARIATIONS[index];
    startBeat = index % variation.length;
  }
  return (next, delta, reduced) => {
    if (reduced) {
      state = undefined;
      return {state: next, gesture: GESTURES[0], progress: 0};
    }
    if (state !== next) {
      state = next;
      elapsed = 0;
      if (state !== 'working') nextVariation(state);
    } else {
      elapsed += delta;
    }
    if (state === 'working') return {state, progress: (elapsed % WORK_SECONDS) / WORK_SECONDS};
    const duration = BEAT_SECONDS[state];
    while (elapsed >= duration * variation.length) {
      elapsed -= duration * variation.length;
      nextVariation(state);
    }
    const beat = Math.floor(elapsed / duration);
    return {state, gesture: variation[(beat + startBeat) % variation.length], progress: elapsed / duration - beat};
  };
}

export function noraMotion(panel) {
  const {callState, noraPose, micState} = panel.dataset;
  const state = noraPose === 'working' ? 'working' : Object.hasOwn(BEAT_SECONDS, callState) ? callState : 'idle';
  const input = state === 'listening' && micState === 'live'
    ? Number(panel.style.getPropertyValue('--mic-level')) || 0 : 0;
  return {state, input};
}

export function heldTime(state) {
  return state === 'speaking' ? .4 : 0;
}
