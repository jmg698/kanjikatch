/**
 * The memory model: FSRS, through ts-fsrs.
 *
 * Only graded reviews move memory. Everything else in the evidence ledger is
 * recorded but not applied yet (see VISION.md, "shadow mode").
 */
import { DefaultScheduler, Rating } from "ts-fsrs";
import type { Grade } from "./types.ts";

/** An FSRS card as ts-fsrs represents it. Opaque to the rest of the engine. */
export type Card = Record<string, unknown> & {
  stability: number;
  difficulty: number;
  dueAt: Date;
  lastReviewAt: Date | null;
  reps: number;
};

/** Memory state carried over from another system that kept no review history. */
export interface Seed {
  stability: number;
  difficulty: number;
  lastReviewAt: number;
  dueAt: number;
  reps: number;
  lapses: number;
}

export interface MemoryModel {
  version: string;
  newCard(at: number): Card;
  review(card: Card, grade: Grade, at: number): Card;
  seed(seed: Seed): Card;
  /** Predicted probability of recall at `at`. 0 for a card never reviewed. */
  recall(card: Card, at: number): number;
}

const RATING: Record<Grade, number> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
};

export async function createMemoryModel(version: string = process.env.KK_FSRS_VERSION ?? "FSRS-7"): Promise<MemoryModel> {
  // No learning steps and no fuzz: memory is replayed from the ledger, so the
  // same evidence must always produce the same state.
  const scheduler = await DefaultScheduler({
    version: version as never,
    desiredRetention: 0.9,
    enableShortTerm: false,
    enableFuzz: false,
  });
  const s = scheduler as unknown as {
    newCard(a: { now: Date }): Card;
    review(a: { card: Card; grade: number; now: Date }): { card: Card };
    chrono: { difference(a: Date, b: Date): number };
    model: { forgettingCurve(card: Card, elapsedDays: number): number };
  };
  return {
    version,
    newCard: (at) => s.newCard({ now: new Date(at) }),
    review: (card, grade, at) => s.review({ card, grade: RATING[grade], now: new Date(at) }).card,
    seed: (seed) => ({
      ...s.newCard({ now: new Date(seed.lastReviewAt) }),
      stability: seed.stability,
      // FSRS-7 tracks a second, faster-decaying trace. A system that only kept
      // an interval cannot tell us what it was, so assume it matches.
      stabilityFast: seed.stability,
      difficulty: seed.difficulty,
      state: 2,
      scheduleStatus: "review",
      dueAt: new Date(seed.dueAt),
      lastReviewAt: new Date(seed.lastReviewAt),
      reps: seed.reps,
      lapses: seed.lapses,
      scheduledDays: Math.max(0, (seed.dueAt - seed.lastReviewAt) / 86_400_000),
    }),
    recall: (card, at) => {
      if (!card.lastReviewAt || !card.stability) return 0;
      const elapsed = s.chrono.difference(card.lastReviewAt, new Date(Math.max(at, card.lastReviewAt.getTime())));
      return s.model.forgettingCurve(card, elapsed);
    },
  };
}

/**
 * ts-fsrs stamps each card with a random id. It means nothing here (cards are
 * keyed by item and skill), and keeping it would make a rebuilt cache differ
 * from the original, so it is left out of what is stored.
 */
export function dehydrate(card: Card): string {
  const { cardId: _cardId, ...rest } = card;
  return JSON.stringify(rest);
}

export function revive(json: string): Card {
  const raw = JSON.parse(json) as Record<string, unknown>;
  return {
    ...raw,
    cardId: "kk",
    dueAt: new Date(raw.dueAt as string),
    lastReviewAt: raw.lastReviewAt ? new Date(raw.lastReviewAt as string) : null,
  } as unknown as Card;
}
