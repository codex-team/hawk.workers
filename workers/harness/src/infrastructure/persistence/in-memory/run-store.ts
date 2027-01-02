import { isDeepStrictEqual } from 'util';
import type { Artifact, SelectedArtifact, Snapshot, Submission } from '../../../domain/run/run';
import type { RunStore, Ticket } from '../../../application/ports/run-store';

import type { Accounting, Block, Charge, Reserve } from '../../../application/ports/calls';
import { RunAccounting } from './accounting';

type Task = { project: string; issue: string; runs: string[] };

/** Disposable storage for a single local Harness. No I/O between compare and write. */
export class InMemoryRunStore implements RunStore {
  private readonly calls = new Map<string, RunAccounting>();
  private readonly tasks = new Map<string, Task>();
  private readonly runs = new Map<string, Snapshot>();
  private readonly requests = new Map<string, { request: Submission; ticket: Ticket }>();
  private readonly artifacts = new Map<string, Artifact>();

  /** @param request - New issue or references to a previous run of that task. */
  public async createOnce(request: Submission): Promise<Ticket> {
    const { key, revision, input, workflow, refs, taskId } = request;
    const previous = this.requests.get(key);

    if (previous) {
      if (!isDeepStrictEqual(previous.request, globalThis.structuredClone(request))) {
        throw new Error('Request key conflict');
      }

      return { ...previous.ticket };
    }
    const existing = taskId !== undefined;
    const task = existing
      ? this.tasks.get(taskId)
      : {
        project: input.data.project,
        issue: input.id,
        runs: [],
      };
    const validRefs = existing
      ? Array.isArray(refs) && refs.length > 0 && new Set(refs).size === refs.length
      : refs === undefined;

    if (!key.trim() || !revision.trim() || !input.id.trim() || !workflow.trim() || !task?.project?.trim() || !validRefs) {
      throw new Error('Invalid submission');
    }

    const selected = Array.from(refs ?? [], id => this.resolve(id, taskId, revision));
    const ticket = {
      taskId: taskId ?? 'T' + (this.tasks.size + 1),
      runId: 'R' + (this.runs.size + 1),
    };
    const snapshot: Snapshot = {
      ...ticket,
      workflow,
      revision,
      input,
      refs: refs || [],
      selected,
      version: 0,
      status: 'queued',
      history: [],
      artifacts: [],
    };

    this.requests.set(key, globalThis.structuredClone({
      request,
      ticket,
    }));
    task.runs.push(ticket.runId);
    this.calls.set(ticket.runId, new RunAccounting());
    this.tasks.set(ticket.taskId, task);
    this.runs.set(ticket.runId, globalThis.structuredClone(snapshot));

    return ticket;
  }

  /** @param runId - Session-local run identifier. */
  public async read(runId: string): Promise<Snapshot> {
    const run = this.runs.get(runId);

    if (!run) {
      throw new Error('Unknown run');
    }

    return globalThis.structuredClone(run);
  }

  /** @param next - Replacement based on the last read version. */
  public async save(next: Snapshot): Promise<boolean> {
    const current = this.runs.get(next.runId);

    if (!current || current.taskId !== next.taskId || current.version !== next.version ||
      current.workflow !== next.workflow || current.revision !== next.revision) {
      return false;
    }

    const saved = globalThis.structuredClone(next);
    const added = saved.artifacts.slice(current.artifacts.length);

    if (added.some(item => this.artifacts.has(item.id) || item.runId !== next.runId ||
      item.taskId !== next.taskId || item.revision !== next.revision || item.stepId !== current.active?.id)) {
      throw new Error('Invalid artifact origin');
    }

    saved.version++;
    this.runs.set(next.runId, saved);
    added.forEach(item => this.artifacts.set(item.id, item));

    return true;
  }

  /**
   * @param runId - Run owning the gate.
   * @param callId - Gate attempt.
   * @param reserve - Maximum charge.
   */
  public async recordReserve(runId: string, callId: number, reserve: Reserve): Promise<void> {
    this.calls.get(runId).reserve(callId, reserve);
  }

  /**
   * @param runId - Run owning the gate.
   * @param callId - Gate attempt.
   * @param actual - Reported charge.
   * @param sent - False for a reservation released before dispatch.
   */
  public async settleOnce(runId: string, callId: number, actual: Charge, sent = true): Promise<void> {
    this.calls.get(runId).settle(callId, actual, sent);
  }

  /**
   * @param runId - Affected run.
   * @param cause - Unresolved accounting condition.
   */
  public async blockSpending(runId: string, cause: Block): Promise<void> {
    this.calls.get(runId).block(cause);
  }

  /** @param runId - Run to summarize. */
  public async accounting(runId: string): Promise<Accounting> {
    return this.calls.get(runId).view();
  }

  /**
   * Resolve provenance from the producer, never from the submission payload.
   *
   * @param id - Artifact ID.
   * @param taskId - Requested task.
   * @param revision - Requested source revision.
   */
  private resolve(id: string, taskId: string, revision: string): SelectedArtifact {
    const artifact = this.artifacts.get(id);
    const run = artifact && this.runs.get(artifact.runId);

    if (!run || run.status !== 'completed' || artifact.taskId !== taskId || artifact.revision !== revision ||
      !run.history.some(entry => entry.kind === 'attempt' && entry.id === artifact.stepId && entry.refs.includes(id))) {
      throw new Error('Invalid artifact reference');
    }

    return {
      ...artifact,
      workflow: run.workflow,
      outcome: run.outcome,
    };
  }
}
