/** Request to run one evaluator for a group and run. */
export interface ScoreEvaluationTask {
  /** Project that owns the group. */
  projectId: string;
  /** MongoDB ID of the group, encoded as a string for transport. */
  groupId: string;
  /** Stable run ID; zero denotes the creation evaluation. */
  runAt: number;
  /** ID of the evaluator to run. */
  evaluatorId: string;
}
