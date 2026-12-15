/** Queue request to score a single event. */
export interface ImpactScoreTask {
  /** Distinguishes a single-event request from a scheduled scan. */
  type: 'score-event';
  /** ID of the project that owns the event. */
  projectId: string;
  /** ID of the original event. */
  eventId: string;
  /** Scoring run start in milliseconds, or zero for a newly saved event. */
  runAt: number;
}

/** Cron request to score active events. */
export interface ImpactScoringTick {
  /** Distinguishes a scheduled scan from a single-event request. */
  type: 'scan-events';
}
