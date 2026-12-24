import { realpathSync, lstatSync } from 'fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'path';

/** Capabilities exposed to an agent. The default policy is intentionally small. */
export type ToolName =
  | 'read_file'
  | 'search_code'
  | 'find_references'
  | 'run_check'
  | 'write_file'
  | 'shell'
  | 'install_package'
  | 'auto_run';

export type Environment = 'development' | 'production';

export type ReadOnlyToolName = 'read_file' | 'search_code' | 'find_references' | 'run_check';
const READ_ONLY_TOOLS: readonly ReadOnlyToolName[] = ['read_file', 'search_code', 'find_references', 'run_check'];

export interface GovernancePolicy {
  /** Tools available to planning and verification agents. */
  readOnlyTools: readonly ReadOnlyToolName[];
  /** Writing is an explicit opt-in, never an ambient permission. */
  allowWrites: boolean;
  /** Shell and dependency installation remain disabled in the MVP. */
  allowShell: boolean;
  allowPackageInstallation: boolean;
  allowAutoRun: boolean;
  /** Production access is opt-in and should normally remain false. */
  allowedEnvironments: readonly Environment[];
  /** A run may not cross project boundaries. */
  projectId: string;
  workspaceRoot: string;
}

export interface AuthorizationRequest {
  tool: ToolName;
  projectId: string;
  environment: Environment;
  path?: string;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
}

export const DEFAULT_POLICY: Omit<GovernancePolicy, 'workspaceRoot' | 'projectId'> = {
  readOnlyTools: [ ...READ_ONLY_TOOLS ],
  allowWrites: false,
  allowShell: false,
  allowPackageInstallation: false,
  allowAutoRun: false,
  allowedEnvironments: [ 'development' ],
};

/**
 * Returns a policy with safe defaults. Callers must provide the workspace root
 * so path checks cannot accidentally authorize a machine-wide path.
 *
 * @param workspaceRoot - Absolute path to the existing run workspace.
 * @param overrides - Required project scope and optional capability settings.
 */
export function createPolicy(
  workspaceRoot: string,
  overrides: Partial<GovernancePolicy> & Pick<GovernancePolicy, 'projectId'>
): GovernancePolicy {
  if (!workspaceRoot || !isAbsolute(workspaceRoot)) {
    throw new Error('workspaceRoot must be an absolute path');
  }

  if (typeof overrides?.projectId !== 'string' || !overrides.projectId.trim()) {
    throw new Error('projectId must be a nonempty string');
  }
  if (overrides.readOnlyTools && overrides.readOnlyTools.some(tool => !READ_ONLY_TOOLS.includes(tool))) {
    throw new Error('readOnlyTools must contain only read-only capabilities');
  }

  return {
    ...DEFAULT_POLICY,
    ...overrides,
    workspaceRoot: realpathSync(workspaceRoot),
  };
}

/**
 * @param path - Requested file or directory path.
 * @param workspaceRoot - Workspace boundary to enforce.
 */
function pathIsWithinWorkspace(path: string, workspaceRoot: string): boolean {
  try {
    const boundary = realpathSync(workspaceRoot);
    let candidate = resolve(boundary, path);
    // For a new file, validate its nearest existing ancestor. lstat ensures
    // dangling links fail closed instead of being treated as missing files.

    while (true) {
      try {
        lstatSync(candidate);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        const parent = dirname(candidate);

        if (parent === candidate) {
          return false;
        }
        candidate = parent;
      }
    }
    const relativePath = relative(boundary, realpathSync(candidate));

    return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
  } catch {
    return false;
  }
}

/**
 * Authorizes one capability request. This function is the execution boundary.
 *
 * @param policy - Capabilities and scope assigned to the run.
 * @param request - Tool invocation to authorize.
 */
export function authorize(policy: GovernancePolicy, request: AuthorizationRequest): AuthorizationDecision {
  if (typeof policy.projectId !== 'string' || !policy.projectId.trim() || policy.projectId !== request.projectId) {
    return {
      allowed: false,
      reason: 'project scope does not match the run',
    };
  }

  if (!policy.allowedEnvironments.includes(request.environment)) {
    return {
      allowed: false,
      reason: `environment ${request.environment} is not enabled by policy`,
    };
  }

  if (request.path !== undefined && !pathIsWithinWorkspace(request.path, policy.workspaceRoot)) {
    return {
      allowed: false,
      reason: 'path is outside the run workspace',
    };
  }

  if (READ_ONLY_TOOLS.includes(request.tool as ReadOnlyToolName) &&
    policy.readOnlyTools.includes(request.tool as ReadOnlyToolName)) {
    return {
      allowed: true,
      reason: 'tool is allowlisted as read-only',
    };
  }

  const flags = new Map<ToolName, boolean>([
    ['write_file', policy.allowWrites],
    ['shell', policy.allowShell],
    ['install_package', policy.allowPackageInstallation],
    ['auto_run', policy.allowAutoRun],
  ]);

  if (flags.get(request.tool)) {
    return {
      allowed: true,
      reason: 'capability is explicitly enabled by policy',
    };
  }

  return {
    allowed: false,
    reason: `tool ${request.tool} is denied by policy`,
  };
}
