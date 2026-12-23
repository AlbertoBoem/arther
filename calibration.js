/**
 * calibration.js — fits the instrument to the player before it can be played.
 *
 * The player holds both hands at shoulder height, the pitch hand pointing
 * forward like a finger gun, and keeps still. From the two averaged palm positions we get
 * everything the placement needs:
 *
 *   pitch hand   -> where the rod stands
 *   volume hand  -> where the loop sits (dropBelowHand under the palm)
 *   the distance between them -> the size of the instrument
 *   the line between them     -> the way it faces
 *
 * Plain numbers only: no Three.js, no audio, no DOM. main.js decides when to
 * run it and what to do with the result.
 */

const horizontal = (a, b) => Math.hypot(b.x - a.x, b.z - a.z);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Size, position and yaw that put the model's rod on the pitch hand and its
 * loop under the volume hand.
 *
 * @param {object} pitchPalm   world position {x,y,z}
 * @param {object} volumePalm  world position {x,y,z}
 * @param {object} anchors     { pitch, volume } in unscaled model space
 * @param {object} cfg         CONFIG.calibration
 */
export function fitInstrument(pitchPalm, volumePalm, anchors, cfg) {
  const rod = anchors.pitch, loop = anchors.volume;

  const scale = clamp(
    horizontal(volumePalm, pitchPalm) / horizontal(loop, rod),
    cfg.minScale, cfg.maxScale
  );

  // Turn the model's loop->rod line onto the player's hand->hand line.
  const yaw =
    Math.atan2(-(pitchPalm.z - volumePalm.z), pitchPalm.x - volumePalm.x) -
    Math.atan2(-(rod.z - loop.z), rod.x - loop.x);
  const c = Math.cos(yaw), s = Math.sin(yaw);

  return {
    scale,
    yaw,
    position: {
      x: pitchPalm.x - scale * (rod.x * c + rod.z * s),
      y: volumePalm.y - cfg.dropBelowHand - scale * loop.y,
      z: pitchPalm.z - scale * (-rod.x * s + rod.z * c)
    }
  };
}

/**
 * How directly a hand points forward, away from the player, like a finger gun:
 * 1 = straight ahead, 0 = sideways or up, -1 = back at the player. "Forward" is
 * from the head to the middle of the two hands, so turning the head to look at
 * one of them doesn't matter. Palm direction isn't checked.
 * Returns null when the runtime gives no usable joints.
 */
export function pointingForward(head, pitchPalm, volumePalm, wrist, indexTip) {
  if (!wrist || !indexTip) return null;
  const fx = (pitchPalm.x + volumePalm.x) / 2 - head.x;
  const fz = (pitchPalm.z + volumePalm.z) / 2 - head.z;
  const x = indexTip.x - wrist.x, y = indexTip.y - wrist.y, z = indexTip.z - wrist.z;
  const len = Math.hypot(x, y, z) * Math.hypot(fx, fz);
  return len > 1e-9 ? (x * fx + z * fz) / len : null;
}

/**
 * @param {object} config   the whole CONFIG object
 * @param {object} anchors  { pitch, volume } in unscaled model space
 */
export function createCalibration(config, anchors) {
  const cfg = config.calibration;
  const pitchIsRight = config.pitch.hand === 'right';
  const modelSpan = horizontal(anchors.volume, anchors.pitch);

  // One object, mutated in place, like expression.js: nothing allocated per frame.
  const out = { step: 'show-hands', progress: 0, fit: null, timedOut: false };

  const pitchSum = { x: 0, y: 0, z: 0 };
  const volumeSum = { x: 0, y: 0, z: 0 };
  let samples = 0;
  let heldMs = 0;
  let badMs = 0;
  let waitedMs = 0;

  function clearHold() {
    pitchSum.x = pitchSum.y = pitchSum.z = 0;
    volumeSum.x = volumeSum.y = volumeSum.z = 0;
    samples = 0;
    heldMs = 0;
    badMs = 0;
  }

  function reset() {
    clearHold();
    waitedMs = 0;
    out.step = 'show-hands';
    out.progress = 0;
    out.fit = null;
    out.timedOut = false;
  }

  /** The first thing wrong with the pose, or null when it's good. */
  function problem(head, pitch, volume, pointing) {
    if (!pitch || !volume) return 'show-hands';

    const midX = (pitch.x + volume.x) / 2, midZ = (pitch.z + volume.z) / 2;
    const fx = midX - head.x, fz = midZ - head.z;
    const reach = Math.hypot(fx, fz);
    if (reach < cfg.minReach) return 'reach-out';

    for (const palm of [pitch, volume]) {
      const below = head.y - palm.y;
      if (below > cfg.maxBelowEyes) return 'raise-hands';
      if (below < cfg.minBelowEyes) return 'lower-hands';
    }
    if (Math.abs(pitch.y - volume.y) > cfg.levelTolerance) return 'level-hands';

    const span = horizontal(volume, pitch);
    if (span < cfg.minScale * modelSpan) return 'wider';
    if (span > cfg.maxScale * modelSpan) return 'closer';

    // Side by side as seen from the head, and not crossed over.
    const rightward = ((pitch.x - volume.x) * -fz + (pitch.z - volume.z) * fx) / (reach * span);
    if ((pitchIsRight ? rightward : -rightward) < cfg.sideBySide) return 'side-by-side';

    if (cfg.minPointing !== null && pointing !== null && pointing < cfg.minPointing) return 'turn-hand';
    return null;
  }

  function drifted(sum, palm) {
    return Math.hypot(
      palm.x - sum.x / samples, palm.y - sum.y / samples, palm.z - sum.z / samples
    ) > cfg.stillRadius;
  }

  /**
   * @param {number} dtMs
   * @param {object} head         head position
   * @param {object|null} pitch   pitch palm, null while it isn't tracked
   * @param {object|null} volume  volume palm, null while it isn't tracked
   * @param {number|null} pointing  from pointingForward()
   */
  function update(dtMs, head, pitch, volume, pointing) {
    if (out.fit) return out;
    waitedMs += dtMs;

    const wrong = problem(head, pitch, volume, pointing);
    if (wrong) {
      // Tracking drops the odd frame; only a lasting problem restarts the hold.
      badMs += dtMs;
      if (badMs > cfg.graceMs || samples === 0) {
        clearHold();
        out.step = wrong;
      }
    } else {
      badMs = 0;
      if (samples > 0 && (drifted(pitchSum, pitch) || drifted(volumeSum, volume))) clearHold();
      pitchSum.x += pitch.x; pitchSum.y += pitch.y; pitchSum.z += pitch.z;
      volumeSum.x += volume.x; volumeSum.y += volume.y; volumeSum.z += volume.z;
      samples++;
      heldMs += dtMs;
      out.step = 'hold';

      if (heldMs >= cfg.holdMs) {
        const mean = (s) => ({ x: s.x / samples, y: s.y / samples, z: s.z / samples });
        out.fit = fitInstrument(mean(pitchSum), mean(volumeSum), anchors, cfg);
      }
    }

    out.progress = Math.min(1, heldMs / cfg.holdMs);
    // Never while the player is mid-hold.
    out.timedOut = !out.fit && samples === 0 && cfg.giveUpMs > 0 && waitedMs >= cfg.giveUpMs;
    return out;
  }

  return { update, reset };
}