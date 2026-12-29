import { realpathSync, lstatSync, statSync } from 'fs';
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

export type ReadOnlyToolName = 'read_file' | 'search_code' | 'find_references';
const READ_ONLY_TOOLS: readonly ReadOnlyToolName[] = ['read_file', 'search_code', 'find_references'];

export interface GovernancePolicy {
  /** Tools available to planning and verification agents. */
  readOnlyTools: readonly ReadOnlyToolName[];
  /** Writing is an explicit opt-in, never an ambient permission. */
  allowWrites: boolean;
  allowChecks: boolean;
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
  allowChecks: false,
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

  const policy = {
    ...DEFAULT_POLICY,
    ...overrides,
  };

  if (typeof policy.projectId !== 'string' || !policy.projectId.trim()) {
    throw new Error('projectId must be a nonempty string');
  }
  if (!Array.isArray(policy.readOnlyTools) || policy.readOnlyTools.some(tool => !READ_ONLY_TOOLS.includes(tool))) {
    throw new Error('readOnlyTools must contain only read-only capabilities');
  }
  if (!Array.isArray(policy.allowedEnvironments) ||
    policy.allowedEnvironments.some(env => env !== 'development' && env !== 'production')) {
    throw new Error('Invalid allowed environments');
  }
  if ([policy.allowAutoRun, policy.allowShell, policy.allowChecks, policy.allowWrites, policy.allowPackageInstallation]
    .some(flag => typeof flag !== 'boolean')) {
    throw new Error('Capability flags must be booleans');
  }
  if (!statSync(workspaceRoot).isDirectory()) {
    throw new Error('workspaceRoot must be a directory');
  }

  return {
    ...policy,
    readOnlyTools: [ ...policy.readOnlyTools ],
    allowedEnvironments: [ ...policy.allowedEnvironments ],
    workspaceRoot: realpathSync.native(workspaceRoot),
  };
}

/**
 * @param path - Requested file or directory path.
 * @param workspaceRoot - Workspace boundary to enforce.
 */
function pathIsWithinWorkspace(path: string, workspaceRoot: string): boolean {
  try {
    // Reject parent traversal before any lexical normalization can hide a
    // symlink followed by '..'. This applies to existing and new targets.
    if (typeof path !== 'string' || path.split(/[\\/]/).includes('..') || /^[\\/]{2}/.test(path)) {
      return false;
    }
    const within = (target: string): boolean => {
      const offset = relative(workspaceRoot, target);

      return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset);
    };
    let candidate = resolve(workspaceRoot, path);

    // Reject foreign paths before touching the target. Never adopt a new
    // root if a link replaces the original directory during the run.
    if (!within(candidate) || realpathSync.native(workspaceRoot) !== workspaceRoot) {
      return false;
    }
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

    return within(realpathSync.native(candidate));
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
      reason: 'environment is not enabled by policy',
    };
  }

  if ((request.tool === 'read_file' || request.tool === 'write_file') &&
    (typeof request.path !== 'string' || !request.path.trim())) {
    return {
      allowed: false,
      reason: 'file operations require a nonempty path',
    };
  }
  // Pathless searches still operate on the workspace root.
  if (!pathIsWithinWorkspace(request.path === undefined ? '.' : request.path, policy.workspaceRoot)) {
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
    ['run_check', policy.allowChecks],
    ['write_file', policy.allowWrites],
    ['shell', policy.allowShell],
    ['install_package', policy.allowPackageInstallation],
    ['auto_run', policy.allowAutoRun],
  ]);

  if (flags.get(request.tool) === true) {
    return {
      allowed: true,
      reason: 'capability is explicitly enabled by policy',
    };
  }

  return {
    allowed: false,
    reason: 'tool is denied by policy',
  };
}
