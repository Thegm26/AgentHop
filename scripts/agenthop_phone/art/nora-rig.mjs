import { MathUtils } from 'three';
import { BEAT_SECONDS, CLIPS, GESTURES, heldTime } from './nora-motion.mjs';

const STYLE = {
  idle: {head: .72, hands: .56, body: .78},
  listening: {head: .85, hands: .44, body: .63},
  speaking: {head: .92, hands: .96, body: .78},
};

const JOINTS = ['Seat', 'Body', 'Head', 'Antenna', 'MittL', 'MittR', 'EyeL', 'EyeR', 'Mouth'];

export function createNoraRig(root, mixer, actions) {
  const joints = JOINTS.map(name => root.getObjectByName(name));
  if (joints.some(joint => !joint) || Object.values(CLIPS).flat().some(name => !actions.has(name))) {
    throw new Error('Nora’s GLB is missing required joints or animation clips.');
  }
  const [, body, head, antenna, left, right, leftEye, rightEye] = joints;
  const anchorActions = Object.fromEntries(Object.entries(CLIPS).map(([state, [name]]) => [
    state, mixer.clipAction(actions.get(name).getClip().clone()),
  ]));
  const prior = joints.map(joint => ({rotation: joint.quaternion.clone(), scale: joint.scale.clone()}));
  const sampled = joints.map(joint => ({rotation: joint.quaternion.clone(), scale: joint.scale.clone()}));
  let previousState;
  let anchor;
  let base;
  let remaining = 0;
  let posed = false;

  function pose({state, gesture, progress}, delta = 0, reduced = false) {
    const changed = state !== previousState;
    if (changed && posed && !reduced) {
      joints.forEach((joint, index) => {
        prior[index].rotation.copy(joint.quaternion);
        prior[index].scale.copy(joint.scale);
      });
      remaining = .22;
    }
    // The mixer can skip writing unchanged tracks. Restore the unmodified sample
    // before evaluation so procedural offsets never accumulate between frames.
    joints.forEach((joint, index) => {
      joint.quaternion.copy(sampled[index].rotation);
      joint.scale.copy(sampled[index].scale);
    });
    if (changed) {
      mixer.stopAllAction();
      anchor = anchorActions[state].reset().play();
      anchor.time = heldTime(state);
      base = undefined;
      previousState = state;
    }

    const working = state === 'working';
    const index = working ? 0 : GESTURES.indexOf(gesture);
    const names = CLIPS[state];
    const action = actions.get(names[index % names.length]);
    if (base !== action) {
      base?.stop();
      base = action.reset().play();
    }
    const crest = Math.min(progress, 1 - progress);
    const weight = working ? 1 : MathUtils.smoothstep(crest, 0, .24);
    const offset = (index % 3) * .58;
    const duration = base.getClip().duration;
    base.time = working ? progress * duration : (offset + progress * BEAT_SECONDS[state]) % duration;
    base.setEffectiveWeight(weight);
    anchor.setEffectiveWeight(1 - weight);
    mixer.update(0);
    joints.forEach((joint, index) => {
      sampled[index].rotation.copy(joint.quaternion);
      sampled[index].scale.copy(joint.scale);
    });

    const pulse = Math.sin(Math.PI * progress) ** 2;
    const wave = Math.sin(2 * Math.PI * progress);
    const {head: headStyle, hands, body: bodyStyle} = STYLE[state] ?? STYLE.idle;
    const headAngle = MathUtils.degToRad(14) * headStyle;
    const handAngle = MathUtils.degToRad(26) * hands;
    switch (working ? undefined : gesture) {
      case 'tilt-left':
        head.rotateZ(headAngle * pulse);
        head.rotateY(-headAngle * .35 * pulse);
        break;
      case 'tilt-right':
        head.rotateZ(-headAngle * pulse);
        head.rotateY(headAngle * .35 * pulse);
        break;
      case 'nod':
        head.rotateX(headAngle * 1.3 * pulse);
        break;
      case 'double-nod':
        head.rotateX(headAngle * wave ** 2);
        break;
      case 'look-across':
        head.rotateY(headAngle * 1.7 * wave * Math.sin(Math.PI * progress));
        break;
      case 'left-mitt':
        left.rotateX(-handAngle * pulse);
        left.rotateZ(-handAngle * .55 * pulse);
        head.rotateZ(headAngle * .35 * pulse);
        break;
      case 'right-mitt':
        right.rotateX(-handAngle * pulse);
        right.rotateZ(handAngle * .55 * pulse);
        head.rotateZ(-headAngle * .35 * pulse);
        break;
      case 'antenna-flick':
        antenna.rotateZ(.43 * wave * Math.sin(Math.PI * progress));
        break;
      case 'stretch':
        body.scale.multiplyScalar(1 + .07 * bodyStyle * pulse);
        head.rotateX(-headAngle * .75 * pulse);
        leftEye.scale.y *= 1 - .9 * pulse ** 6;
        rightEye.scale.y *= 1 - .9 * pulse ** 6;
        break;
    }

    if (remaining > 0 && !reduced) {
      remaining = Math.max(0, remaining - delta);
      const blend = MathUtils.smoothstep(remaining, 0, .22);
      joints.forEach((joint, index) => {
        joint.quaternion.slerp(prior[index].rotation, blend);
        joint.scale.lerp(prior[index].scale, blend);
      });
    }
    posed = true;
  }

  return {
    pose,
    joints,
    reset() {
      previousState = undefined;
      remaining = 0;
      posed = false;
    },
  };
}
