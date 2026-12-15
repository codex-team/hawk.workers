import type {} from '@hawk.so/types';

/**
 * Extends the published event schema with the impact score field
 * until hawk.workers consumes an @hawk.so/types release that includes it.
 */
declare module '@hawk.so/types' {
  interface GroupedEventDBScheme {
    /** Impact score and the scoring run that produced it. */
    impactScore?: {
      score: number;
      runAt: number;
    };
  }
}
