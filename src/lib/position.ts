const STEP = 1024;
const MIN_GAP = 0.0005;

/** Fractional index between two neighbours. */
export function positionBetween(prev: number | undefined, next: number | undefined): number {
  if (prev === undefined && next === undefined) return STEP;
  if (prev === undefined) return (next as number) - STEP;
  if (next === undefined) return prev + STEP;
  return (prev + next) / 2;
}

export function gapTooSmall(prev: number | undefined, next: number | undefined): boolean {
  return prev !== undefined && next !== undefined && Math.abs(next - prev) < MIN_GAP;
}

export function evenlySpaced(count: number): number[] {
  return Array.from({ length: count }, (_, i) => (i + 1) * STEP);
}

export const POSITION_STEP = STEP;
