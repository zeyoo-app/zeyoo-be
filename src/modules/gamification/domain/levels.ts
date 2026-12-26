import { CreatorLevel } from '@prisma/client';

export interface LevelDefinition {
  level: CreatorLevel;
  /** XP needed to reach it. */
  xp: number;
}

/** Lowest first. Levels never change pay rates, holds or withdrawal rules. */
export const LEVELS: readonly LevelDefinition[] = [
  { level: 'STARTER', xp: 0 },
  { level: 'RISING', xp: 1_000 },
  { level: 'PRO', xp: 5_000 },
  { level: 'ELITE', xp: 15_000 },
  { level: 'ICON', xp: 40_000 },
];

export function levelForXp(xp: number): CreatorLevel {
  return [...LEVELS].reverse().find((definition) => xp >= definition.xp)?.level ?? 'STARTER';
}

export function levelRank(level: CreatorLevel): number {
  return LEVELS.findIndex((definition) => definition.level === level);
}

export function nextLevel(level: CreatorLevel): LevelDefinition | null {
  return LEVELS[levelRank(level) + 1] ?? null;
}
