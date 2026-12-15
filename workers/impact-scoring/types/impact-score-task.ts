/**
 * Run of the first scoring of a newly saved event.
 * Scheduled runs start later, so their scores supersede the first one.
 */
export const NEW_EVENT_RUN_AT = 0;

/** Queue request to score a single event. */
export interface ImpactScoreTask {
  /** Distinguishes a single-event request from a scheduled scan. */
  type: 'score-event';
  /** ID of the project that owns the event. */
  projectId: string;
  /** ID of the original event. */
  eventId: string;
  /** Scoring run start in milliseconds, or `NEW_EVENT_RUN_AT` for a newly saved event. */
  runAt: number;
}

/** Cron request to score active events. */
export interface ImpactScoringTick {
  /** Distinguishes a scheduled scan from a single-event request. */
  type: 'scan-events';
}
