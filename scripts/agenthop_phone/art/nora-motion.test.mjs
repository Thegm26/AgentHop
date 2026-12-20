import assert from 'node:assert/strict';
import test from 'node:test';
import { BEAT_SECONDS, CLIPS, createChoreography, VARIATIONS } from './nora-motion.mjs';

function cyclicKey(motifs) {
  return motifs.map((_, phase) => [...motifs.slice(phase), ...motifs.slice(0, phase)].join('/')).sort()[0];
}

test('the catalog contains at least 2,000 state-specific motions with no repeated cycles', () => {
  const keys = new Set(VARIATIONS.map(cyclicKey));
  assert.equal(keys.size, VARIATIONS.length);
  assert(keys.size * Object.keys(CLIPS).length >= 2000);
  assert(VARIATIONS.every(motifs => motifs.length === 4 && new Set(motifs).size === motifs.length));
});

test('each state automatically plays the complete catalog before repeating', () => {
  for (const [state, seconds] of Object.entries(BEAT_SECONDS)) {
    const play = createChoreography(() => .58);
    play(state, 0, false);
    const played = new Set();
    for (let index = 0; index < VARIATIONS.length; index++) {
      const firstOffset = index === 0 ? .001 : seconds;
      const fourMotifs = [firstOffset, seconds, seconds, seconds].map(delta => {
        const motion = play(state, delta, false);
        assert.equal(motion.state, state);
        assert(motion.progress >= 0 && motion.progress < .01);
        return motion.gesture;
      });
      played.add(cyclicKey(fourMotifs));
    }
    assert.deepEqual(played, new Set(VARIATIONS.map(cyclicKey)));
  }
});

test('reduced motion holds each state anchor and motion restarts on preference change', () => {
  const play = createChoreography(() => .58);
  for (const state of Object.keys(CLIPS)) {
    const initial = play(state, .05, true);
    assert.deepEqual(play(state, 100, true), initial);
    assert.equal(initial.progress, 0);
    assert.equal(play(state, .05, false).progress, 0);
    assert(play(state, .05, false).progress > 0);
  }
});
