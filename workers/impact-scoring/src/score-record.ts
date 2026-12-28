import type { Collection, ObjectID } from 'mongodb';

/** Collection of impact score records for all projects in the events database. */
export const IMPACT_SCORING_RECORDS_COLLECTION = 'eventsScoring';

/** Identifies one impact score calculation for an event. */
export interface ScoreKey {
  /** Project that owns the event. */
  projectId: string;
  /** Original event ID. */
  eventId: ObjectID;
  /** Scoring run start in milliseconds, or `NEW_EVENT_RUN_AT` for a newly saved event. */
  runAt: number;
}

/** A valid score or a failure code safe to persist. */
export type ScoreOutcome = { score: number; failure?: never } | {
  score?: never;
  failure: 'INVALID_SCORE' | 'SCORING_ERROR';
};

/** One stored outcome for an event and run. */
export interface ScoreRecord extends ScoreKey {
  /** Time the outcome was first written, used for expiry. */
  createdAt: Date;
  /** Result of the calculation. */
  outcome: ScoreOutcome;
}

/** MongoDB error code for a conflicting unique key. */
const DUPLICATE_KEY = 11000;

/**
 * Save an outcome and return the first result stored for this key.
 *
 * @param records - Impact score records in the events database
 * @param key - Event and run identity
 * @param outcome - Result to save
 * @returns {Promise<ScoreOutcome>} The stored outcome
 * @throws If storage fails
 */
export async function saveScore(
  records: Collection<ScoreRecord>,
  key: ScoreKey,
  outcome: ScoreOutcome
): Promise<ScoreOutcome> {
  try {
    const { value } = await records.findOneAndUpdate(key, {
      $setOnInsert: {
        createdAt: new Date(),
        outcome,
      },
    }, {
      upsert: true,
      returnDocument: 'after',
    });

    return value.outcome;
  } catch (error) {
    if (error.code === DUPLICATE_KEY) {
      const existing = await records.findOne(key);

      if (existing) {
        return existing.outcome;
      }
    }

    throw error;
  }
}
