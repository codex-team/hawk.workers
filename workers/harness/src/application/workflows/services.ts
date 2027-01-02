import type { Input } from '../../domain/run/run';
import type { Report } from '../ports/calls';

export interface Evidence {
  id: string;
  revision: string;
  text: string;
  diagnosis: string;
}

export type Planning = { issue: string; evidence: Evidence; context?: Input };
export type PlanReply =
  | { status: 'ready'; plan: unknown }
  | { status: 'needs_context'; requests?: string[] }
  | { status: 'blocked'; reason?: string };
export type Patch = { id: string; diff: string };
export type CheckInput = { patch: Patch; revision: string; name: string };
export type Checks = { patchId: string; revision: string; name: string; status: 'passed' | 'failed' | 'environment_error' };
export type ReviewInput = CheckInput & { plan: unknown; checks: Checks; checkId: string; context?: Input };
export interface Review {
  patchId: string;
  checkId: string;
  verdict: 'approved' | 'rejected' | 'needs_context';
  issues: unknown[];
}

type Agent<I, O> = (input: I, signal: globalThis.AbortSignal, report: Report) => Promise<O>;
export interface PlanningServices {
  read(id: string, signal: globalThis.AbortSignal): Promise<'denied' | 'transient_error' | 'permanent_error' | 'issue'>;
  source(revision: string, signal: globalThis.AbortSignal): Promise<Evidence>;
  plan: Agent<Planning, PlanReply>;
  extra?: Input;
}
export interface ImplementationServices {
  implement: Agent<{ plan: unknown; previous?: string; feedback?: unknown }, string>;
  checks: Agent<CheckInput, Checks>;
  review: Agent<ReviewInput, Review>;
  extra?: Input;
}
