/** Local inputs never cross the process boundary. */
export type Fields = Record<string, string>;
export type Input = { id: string; data: Fields };
export type Submission = {
  workflow: string;
  key: string;
  revision: string;
  input: Input;
  taskId?: string;
  refs?: string[];
};

export type Output = { kind: string; data: unknown };
export type Artifact = Output & {
  id: string;
  taskId: string;
  runId: string;
  revision: string;
  stepId: string;
};
export type SelectedArtifact = Artifact & { workflow: string; outcome: string };
export type Active = { id: string; step: string; operation: string; deadline: number; attempt: number };
export type Acceptance =
  | { kind: 'valid'; event: string; artifacts: Output[] }
  | { kind: 'invalid' | 'transient_error' | 'permanent_error'; reason: string };
export type Attempt = Active & { kind: 'attempt'; event: string; refs: string[]; reason?: string };
export type Entry = Attempt | { kind: 'resume'; requestId: string; input: Input };
export type Status = 'queued' | 'running' | 'waiting' | 'stopping' | 'stopped' | 'failed' | 'completed';
export type Failure = 'budget_exhausted' | 'invalid_result' | 'timeout' | 'unknown_execution'
  | 'limit_reached' | 'access_denied' | 'step_error' | 'invalid_transition';

export interface Snapshot {
  runId: string;
  taskId: string;
  workflow: string;
  version: number;
  status: Status;
  revision: string;
  input: Input;
  refs: string[];
  active?: Active;
  history: Entry[];
  selected: SelectedArtifact[];
  artifacts: Artifact[];
  request?: { id: string; message: string };
  outcome?: string;
}
