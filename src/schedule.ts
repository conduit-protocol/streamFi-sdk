/**
 * Validation for {@link StreamScheduleConfig} (#1097).
 *
 * Schedule parameters used to be passed as loose option objects that were
 * never checked; a reversed time range or a cliff outside the stream only
 * failed (or silently mis-vested) on-chain. `validateStreamSchedule` checks
 * the shape for each schedule kind up front.
 */

import type { StreamScheduleConfig } from "./types/index.js";

export class InvalidScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidScheduleError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function assertTimestamp(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidScheduleError(
      `${name} must be a non-negative integer Unix timestamp (seconds), got ${value}`,
    );
  }
}

/**
 * Throws {@link InvalidScheduleError} if `schedule` is malformed; returns the
 * schedule unchanged otherwise so it can be used inline.
 */
export function validateStreamSchedule<T extends StreamScheduleConfig>(
  schedule: T,
): T {
  assertTimestamp("startTime", schedule.startTime);

  switch (schedule.kind) {
    case "linear":
      assertTimestamp("endTime", schedule.endTime);
      if (schedule.endTime <= schedule.startTime) {
        throw new InvalidScheduleError("endTime must be after startTime");
      }
      return schedule;

    case "cliff":
      assertTimestamp("cliffTime", schedule.cliffTime);
      assertTimestamp("endTime", schedule.endTime);
      if (schedule.cliffTime < schedule.startTime) {
        throw new InvalidScheduleError(
          "cliffTime must not be before startTime",
        );
      }
      if (schedule.endTime <= schedule.cliffTime) {
        throw new InvalidScheduleError("endTime must be after cliffTime");
      }
      return schedule;

    case "stepped":
      if (
        !Number.isSafeInteger(schedule.stepDurationSeconds) ||
        schedule.stepDurationSeconds <= 0
      ) {
        throw new InvalidScheduleError(
          "stepDurationSeconds must be a positive integer",
        );
      }
      if (!Number.isSafeInteger(schedule.steps) || schedule.steps <= 0) {
        throw new InvalidScheduleError("steps must be a positive integer");
      }
      if (
        !Number.isSafeInteger(
          schedule.startTime + schedule.stepDurationSeconds * schedule.steps,
        )
      ) {
        throw new InvalidScheduleError(
          "stepped schedule end overflows a safe integer",
        );
      }
      return schedule;

    default: {
      const unknownKind = (schedule as { kind?: unknown }).kind;
      throw new InvalidScheduleError(
        `unknown schedule kind: ${String(unknownKind)}`,
      );
    }
  }
}

/** The timestamp (seconds) at which the schedule is fully vested. */
export function scheduleEndTime(schedule: StreamScheduleConfig): number {
  switch (schedule.kind) {
    case "linear":
    case "cliff":
      return schedule.endTime;
    case "stepped":
      return schedule.startTime + schedule.stepDurationSeconds * schedule.steps;
    default:
      throw new InvalidScheduleError(
        `unknown schedule kind: ${(schedule as any).kind}`,
      );
  }
}

// #1248: Support cliff, linear, and step-vesting schedule preview series generation
export interface VestingPoint {
  /** Unix timestamp (seconds) */
  time: number;
  /** Vested fraction at this point, in [0, 1] */
  vestedFraction: number;
}

/**
 * Generate a preview series of vesting points for visualization (#1248).
 * Returns an array of `{time, vestedFraction}` pairs showing how the stream
 * vests over time, suitable for rendering a chart.
 *
 * @param schedule - The vesting schedule config
 * @param points - Desired number of sample points (default 100)
 * @returns Array of vesting points from start (0%) to end (100%)
 */
export function generateVestingPreview(
  schedule: StreamScheduleConfig,
  points: number = 100,
): VestingPoint[] {
  validateStreamSchedule(schedule);
  const numPoints = Math.max(2, Math.trunc(points) || 100);
  const startTime = schedule.startTime;
  const endTime = scheduleEndTime(schedule);
  const duration = endTime - startTime;

  if (duration === 0) {
    return [
      { time: startTime, vestedFraction: 0 },
      { time: endTime, vestedFraction: 1 },
    ];
  }

  const result: VestingPoint[] = [];

  switch (schedule.kind) {
    case "linear":
      for (let i = 0; i < numPoints; i++) {
        const t = startTime + (duration * i) / (numPoints - 1);
        const fraction = (t - startTime) / duration;
        result.push({
          time: Math.round(t),
          vestedFraction: Math.min(1, Math.max(0, fraction)),
        });
      }
      break;

    case "cliff":
      const cliffTime = schedule.cliffTime;
      const cliffDuration = endTime - cliffTime;
      // Sample before cliff (0%), at cliff transition, and linearly after
      const beforeCliff = Math.max(1, Math.floor(numPoints * 0.3));
      const afterCliff = numPoints - beforeCliff - 1;

      for (let i = 0; i < beforeCliff; i++) {
        const t =
          startTime +
          ((cliffTime - startTime) * i) / Math.max(1, beforeCliff - 1);
        result.push({ time: Math.round(t), vestedFraction: 0 });
      }

      result.push({ time: cliffTime, vestedFraction: 0 });

      for (let i = 0; i < afterCliff; i++) {
        const t = cliffTime + (cliffDuration * (i + 1)) / afterCliff;
        const fraction = (t - cliffTime) / cliffDuration;
        result.push({
          time: Math.round(t),
          vestedFraction: Math.min(1, Math.max(0, fraction)),
        });
      }
      break;

    case "stepped":
      const stepDuration = schedule.stepDurationSeconds;
      const steps = schedule.steps;
      const pointsPerStep = Math.max(1, Math.floor(numPoints / steps));

      for (let step = 0; step < steps; step++) {
        const stepStart = startTime + step * stepDuration;
        const stepEnd = stepStart + stepDuration;
        const vestedAtStepStart = step / steps;
        const vestedAtStepEnd = (step + 1) / steps;

        for (let j = 0; j < pointsPerStep; j++) {
          const t = stepStart + (stepDuration * j) / pointsPerStep;
          const withinStepFraction = (t - stepStart) / stepDuration;
          const vested =
            vestedAtStepStart +
            withinStepFraction * (vestedAtStepEnd - vestedAtStepStart);
          result.push({
            time: Math.round(t),
            vestedFraction: Math.min(1, Math.max(0, vested)),
          });
        }
      }
      result.push({ time: endTime, vestedFraction: 1 });
      break;

    default:
      throw new InvalidScheduleError(
        `unknown schedule kind: ${(schedule as any).kind}`,
      );
  }

  // Ensure start and end points are always included
  if (result.length > 0 && result[0].time !== startTime) {
    result.unshift({ time: startTime, vestedFraction: 0 });
  }
  if (result.length > 0 && result[result.length - 1].time !== endTime) {
    result.push({ time: endTime, vestedFraction: 1 });
  }

  return result;
}
