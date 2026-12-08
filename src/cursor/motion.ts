import type { MotionOptions, Point, Rect } from '../types.js';

export interface TrajectoryStep {
  x: number;
  y: number;
  delayMs: number;
}

export interface GeneratedPath {
  points: TrajectoryStep[];
  durationMs: number;
  target: Point;
}

export interface ScrollStep {
  deltaX: number;
  deltaY: number;
  delayMs: number;
}

/** Deterministic PRNG (Mulberry32) when `seed` is provided; falls back to `Math.random`. */
export function createPrng(seed?: number): () => number {
  if (seed === undefined || !Number.isFinite(seed)) {
    return () => Math.random();
  }
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Minimum-jerk easing curve (models natural human wrist/arm velocity profile). */
export function minimumJerkEase(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  const c3 = c * c * c;
  return 10 * c3 - 15 * c3 * c + 6 * c3 * c * c;
}

/** Picks an organic landing coordinate inside the safe inner region of a target bounding box. */
export function pickHumanTargetPoint(rect: Rect, prng: () => number = Math.random): Point {
  const safeW = Math.max(1, rect.width);
  const safeH = Math.max(1, rect.height);

  // Average two uniform samples for a soft center-biased distribution inside inner 56%
  const rx = (prng() + prng()) * 0.5;
  const ry = (prng() + prng()) * 0.5;

  const padX = Math.min(safeW * 0.22, 24);
  const padY = Math.min(safeH * 0.22, 14);

  const minX = rect.x + padX;
  const maxX = rect.x + safeW - padX;
  const minY = rect.y + padY;
  const maxY = rect.y + safeH - padY;

  const x = minX >= maxX ? rect.x + safeW / 2 : minX + rx * (maxX - minX);
  const y = minY >= maxY ? rect.y + safeH / 2 : minY + ry * (maxY - minY);

  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
  };
}

/** Computes realistic travel duration via Fitts's Law scaled by speed multiplier. */
export function computeFittsDurationMs(
  from: Point,
  to: Point,
  targetWidth = 48,
  options: MotionOptions = {},
  prng: () => number = Math.random
): number {
  const speed = Math.max(0.25, Math.min(4.0, options.speed ?? 1.0));
  if (typeof options.durationMs === 'number' && options.durationMs > 0) {
    return Math.round(options.durationMs / speed);
  }

  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 4) {
    return Math.round((45 + prng() * 35) / speed);
  }

  const width = Math.max(14, targetWidth);
  const fitts = 135 + 82 * Math.log2(dist / width + 1) + dist * 0.12;
  const clamped = Math.max(150, Math.min(760, fitts));
  const jittered = clamped * (0.9 + prng() * 0.2);
  return Math.max(60, Math.round(jittered / speed));
}

function cubicBezier(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/**
 * Generates a natural curved human cursor trajectory from `from` to `to`.
 * Includes subtle lateral arc, decaying micro-tremor, minimum-jerk timing, and
 * occasional tiny overshoot on longer drags/travels.
 */
export function generateHumanPath(
  from: Point,
  to: Point,
  options: MotionOptions & { targetWidth?: number; viewport?: { width: number; height: number } } = {}
): GeneratedPath {
  const prng = createPrng(options.seed);
  const durationMs = computeFittsDurationMs(from, to, options.targetWidth ?? 48, options, prng);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);

  const stepIntervalMs = 11; // ~90Hz smooth visual motion
  const numSteps = Math.max(8, Math.min(85, Math.round(durationMs / stepIntervalMs)));

  const ux = dist > 0 ? dx / dist : 1;
  const uy = dist > 0 ? dy / dist : 0;
  const nx = -uy;
  const ny = ux;

  // Subtle lateral curve scaled cleanly to travel distance
  const arcSign = prng() < 0.5 ? -1 : 1;
  const arcAmplitude = Math.min(72, dist * (0.08 + prng() * 0.14)) * arcSign;
  const secondaryOffset = arcAmplitude * (0.35 + prng() * 0.45);

  const ctrl1: Point = {
    x: from.x + dx * (0.24 + prng() * 0.14) + nx * arcAmplitude,
    y: from.y + dy * (0.24 + prng() * 0.14) + ny * arcAmplitude,
  };
  const ctrl2: Point = {
    x: from.x + dx * (0.64 + prng() * 0.16) + nx * secondaryOffset,
    y: from.y + dy * (0.64 + prng() * 0.16) + ny * secondaryOffset,
  };

  // Optional slight overshoot on long moves (> 300px)
  const shouldOvershoot = dist > 300 && prng() < 0.28;
  const overshootDist = shouldOvershoot ? 4 + prng() * 7 : 0;
  const aimEnd: Point = shouldOvershoot
    ? { x: to.x + ux * overshootDist, y: to.y + uy * overshootDist }
    : to;

  const vp = options.viewport;
  const clampPoint = (p: Point): Point => {
    if (!vp) return p;
    return {
      x: Math.max(1, Math.min(vp.width - 2, p.x)),
      y: Math.max(1, Math.min(vp.height - 2, p.y)),
    };
  };

  const points: TrajectoryStep[] = [];
  const mainSteps = shouldOvershoot ? Math.max(6, Math.round(numSteps * 0.86)) : numSteps;
  const baseDelay = Math.max(4, Math.round(durationMs / numSteps));

  for (let i = 1; i <= mainSteps; i++) {
    const rawT = i / mainSteps;
    const eased = minimumJerkEase(rawT);

    // Subtle hand tremor strongest mid-flight, fading to zero at endpoint
    const tremorScale = Math.sin(rawT * Math.PI) * Math.min(1.6, dist * 0.004);
    const jitterX = (prng() - 0.5) * 2 * tremorScale;
    const jitterY = (prng() - 0.5) * 2 * tremorScale;

    const rawPoint = clampPoint({
      x: Math.round((cubicBezier(from.x, ctrl1.x, ctrl2.x, aimEnd.x, eased) + jitterX) * 10) / 10,
      y: Math.round((cubicBezier(from.y, ctrl1.y, ctrl2.y, aimEnd.y, eased) + jitterY) * 10) / 10,
    });

    points.push({
      x: rawPoint.x,
      y: rawPoint.y,
      delayMs: i === mainSteps && !shouldOvershoot ? 0 : baseDelay,
    });
  }

  if (shouldOvershoot) {
    const settleSteps = Math.max(3, numSteps - mainSteps);
    for (let j = 1; j <= settleSteps; j++) {
      const t = minimumJerkEase(j / settleSteps);
      const p = clampPoint({
        x: Math.round((aimEnd.x + (to.x - aimEnd.x) * t) * 10) / 10,
        y: Math.round((aimEnd.y + (to.y - aimEnd.y) * t) * 10) / 10,
      });
      points.push({
        x: p.x,
        y: p.y,
        delayMs: j === settleSteps ? 0 : baseDelay + 2,
      });
    }
  }

  // Ensure exact arrival on final coordinate
  const finalClamped = clampPoint(to);
  if (points.length > 0) {
    points[points.length - 1] = {
      x: Math.round(finalClamped.x * 10) / 10,
      y: Math.round(finalClamped.y * 10) / 10,
      delayMs: 0,
    };
  }

  return {
    points,
    durationMs,
    target: finalClamped,
  };
}

/** Splits a wheel scroll distance into smooth incremental human scroll ticks. */
export function generateHumanScrollSteps(
  totalDeltaY: number,
  totalDeltaX = 0,
  speed = 1.0,
  seed?: number
): ScrollStep[] {
  const prng = createPrng(seed);
  const clampedSpeed = Math.max(0.25, Math.min(4.0, speed));
  const dominant = Math.max(Math.abs(totalDeltaY), Math.abs(totalDeltaX));
  if (dominant === 0) return [];

  const tickCount = Math.max(5, Math.min(26, Math.round(dominant / 38)));
  const weights: number[] = [];
  let sumWeights = 0;

  for (let i = 0; i < tickCount; i++) {
    // Bell-shaped speed profile: smooth start, brisk middle, soft stop
    const t = (i + 0.5) / tickCount;
    const bell = 0.35 + Math.sin(t * Math.PI) * 0.95;
    weights.push(bell);
    sumWeights += bell;
  }

  const steps: ScrollStep[] = [];
  let accY = 0;
  let accX = 0;

  for (let i = 0; i < tickCount; i++) {
    const isLast = i === tickCount - 1;
    const ratio = weights[i] / sumWeights;
    const stepY = isLast ? totalDeltaY - accY : Math.round(totalDeltaY * ratio);
    const stepX = isLast ? totalDeltaX - accX : Math.round(totalDeltaX * ratio);
    accY += stepY;
    accX += stepX;

    if (stepY === 0 && stepX === 0 && !isLast) continue;

    steps.push({
      deltaX: stepX,
      deltaY: stepY,
      delayMs: isLast ? 0 : Math.max(8, Math.round((18 + prng() * 14) / clampedSpeed)),
    });
  }

  return steps;
}
