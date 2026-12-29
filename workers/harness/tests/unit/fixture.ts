import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditSink } from '../../src/application/ports/audit';
import { GovernanceEvent } from '../../src/domain/governance/audit';

/**
 *
 */
export class MemoryAuditSink implements AuditSink {
  public readonly events: GovernanceEvent[] = [];
  /**
   * @param event - Decision copied into the test audit history.
   */
  public async append(event: GovernanceEvent): Promise<void> {
    this.events.push({
      ...event,
      details: { ...event.details },
    });
  }
}

/**
 *
 */
export function workspaceFixture(): { root: string; workspace: string } {
  const root = mkdtempSync(join(tmpdir(), 'harness-review-'));
  const workspace = join(root, 'workspace');

  mkdirSync(workspace);

  return {
    root,
    workspace,
  };
}

/**
 * @param root - Temporary fixture directory to remove.
 */
export function cleanup(root: string): void {
  rmSync(root, {
    recursive: true,
    force: true,
  });
}
