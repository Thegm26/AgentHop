import assert from 'node:assert/strict';
import test from 'node:test';
import { BEAT_SECONDS, CLIPS, createChoreography, noraMotion, VARIATIONS, WORK_SECONDS } from './nora-motion.mjs';

function cyclicKey(motifs) {
  return motifs.map((_, phase) => [...motifs.slice(phase), ...motifs.slice(0, phase)].join('/')).sort()[0];
}

test('the catalog contains at least 2,000 state-specific motions with no repeated cycles', () => {
  const keys = new Set(VARIATIONS.map(cyclicKey));
  assert.equal(keys.size, VARIATIONS.length);
  assert(keys.size * Object.keys(BEAT_SECONDS).length >= 2000);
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

test('work has one continuous authored loop and starts fresh on re-entry', () => {
  const play = createChoreography();
  assert.equal(play('working', 0, false).progress, 0);
  assert.equal(play('working', WORK_SECONDS / 2, false).progress, .5);
  assert.equal(play('working', WORK_SECONDS / 2, false).progress, 0);
  play('idle', .05, false);
  assert.equal(play('working', .05, false).progress, 0);
});

test('the desk uses the explicit work pose and mic input only animates live listening', () => {
  const panel = {dataset: {}, style: {getPropertyValue: () => '.8'}};
  for (const pose of ['pending', 'thinking', 'working', 'listening', 'answering']) {
    const callState = {working: 'thinking', answering: 'speaking'}[pose] ?? pose;
    for (const micState of ['live', 'muted']) {
      panel.dataset = {noraPose: pose, callState, micState};
      const state = {pending: 'idle', thinking: 'idle', answering: 'speaking'}[pose] ?? pose;
      assert.deepEqual(noraMotion(panel), {state, input: state === 'listening' && micState === 'live' ? .8 : 0});
    }
  }
});
