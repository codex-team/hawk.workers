import fs, { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { authorize, createPolicy, GovernancePolicy, ToolName } from '../../src/domain/governance/policy';
import { cleanup, workspaceFixture } from './fixture';

describe('policy', () => {
  let fixture: ReturnType<typeof workspaceFixture>;
  let policy: GovernancePolicy;

  beforeEach(() => {
    fixture = workspaceFixture();
    policy = createPolicy(fixture.workspace, { projectId: 'p' });
  });
  afterEach(() => cleanup(fixture.root));
  const request = {
    tool: 'read_file' as ToolName,
    projectId: 'p',
    environment: 'development' as const,
    path: 'file.txt',
  };

  it.each([undefined, '', '  '])('rejects project scope %s', projectId => {
    expect(() => createPolicy(fixture.workspace, { projectId })).toThrow('projectId');
  });
  it('denies an invalid policy scope', () => {
    expect(authorize({
      ...policy,
      projectId: undefined,
    }, request)).toEqual({
      allowed: false,
      reason: 'project scope does not match the run',
    });
  });
  it.each(['allowWrites', 'allowChecks', 'allowShell', 'allowAutoRun', 'allowPackageInstallation'])('rejects a string %s flag', field => {
    expect(() => createPolicy(fixture.workspace, {
      projectId: 'p',
      [field]: 'false',
    })).toThrow('booleans');
  });
  it('rejects a network share before probing the target', () => {
    const probe = jest.spyOn(fs, 'lstatSync').mockImplementation(() => {
      throw new Error('Unexpected filesystem access');
    });

    try {
      expect(authorize(policy, {
        ...request,
        path: '\\\\host.invalid\\share\\file',
      }).allowed).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });
  it.each(['read_file', 'search_code', 'find_references'] as const)('rejects %s after workspace root replacement', tool => {
    renameSync(fixture.workspace, join(fixture.root, 'previous'));
    const outside = join(fixture.root, 'outside');

    mkdirSync(outside);
    symlinkSync(outside, fixture.workspace, process.platform === 'win32' ? 'junction' : 'dir');
    expect(authorize(policy, {
      ...request,
      tool,
      path: tool === 'read_file' ? request.path : undefined,
    }).allowed).toBe(false);
  });
  it.each(['write_file', 'shell', 'install_package', 'auto_run', 'run_check'] as const)('rejects %s in the read-only list', tool => {
    expect(() => createPolicy(fixture.workspace, {
      projectId: 'p',
      readOnlyTools: [ tool ],
    } as unknown as GovernancePolicy)).toThrow('read-only');
  });
  it.each(['write_file', 'shell', 'install_package', 'auto_run', 'run_check'] as const)('denies %s despite a malformed allowlist', tool => {
    const invalid = {
      ...policy,
      readOnlyTools: [ tool ],
    } as unknown as GovernancePolicy;

    expect(authorize(invalid, {
      ...request,
      tool,
    })).toEqual({
      allowed: false,
      reason: 'tool is denied by policy',
    });
  });
  it.each(['read_file', 'search_code', 'find_references'] as const)('allows %s by default', tool => {
    expect(authorize(policy, {
      ...request,
      tool,
    })).toEqual({
      allowed: true,
      reason: 'tool is allowlisted as read-only',
    });
  });
  it.each(['read_file', 'write_file'] as const)('%s requires a path', tool => {
    expect(authorize({
      ...policy,
      allowWrites: true,
    }, {
      ...request,
      tool,
      path: undefined,
    })).toEqual({
      allowed: false,
      reason: 'file operations require a nonempty path',
    });
  });
  it.each(['', '  '])('rejects blank path %s', path => {
    expect(authorize(policy, {
      ...request,
      path,
    })).toEqual({
      allowed: false,
      reason: 'file operations require a nonempty path',
    });
  });
  it('checks project scope', () => {
    expect(authorize(policy, {
      ...request,
      projectId: 'other',
    })).toEqual({
      allowed: false,
      reason: 'project scope does not match the run',
    });
  });
  it('checks environment scope', () => {
    expect(authorize(policy, {
      ...request,
      environment: 'production',
    })).toEqual({
      allowed: false,
      reason: 'environment is not enabled by policy',
    });
  });
  it('checks workspace scope', () => {
    expect(authorize(policy, {
      ...request,
      path: join(fixture.root, 'outside.txt'),
    })).toEqual({
      allowed: false,
      reason: 'path is outside the run workspace',
    });
  });
  it('allows explicitly approved checks', () => {
    expect(authorize({
      ...policy,
      allowChecks: true,
    }, {
      ...request,
      tool: 'run_check',
    })).toEqual({
      allowed: true,
      reason: 'capability is explicitly enabled by policy',
    });
  });
  it('allows explicitly approved writes', () => {
    expect(authorize({
      ...policy,
      allowWrites: true,
    }, {
      ...request,
      tool: 'write_file',
    })).toEqual({
      allowed: true,
      reason: 'capability is explicitly enabled by policy',
    });
  });
  it.each(['existing.txt', 'new.txt', ''])('rejects outside links with suffix %s', suffix => {
    const outside = join(fixture.root, 'outside');

    mkdirSync(outside);
    writeFileSync(join(outside, 'existing.txt'), 'synthetic');
    symlinkSync(outside, join(fixture.workspace, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(authorize(policy, {
      ...request,
      path: join('out', suffix),
    })).toEqual({
      allowed: false,
      reason: 'path is outside the run workspace',
    });
  });
  it('rejects parent traversal through a link', () => {
    const outside = join(fixture.root, 'outside');

    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'synthetic');
    symlinkSync(outside, join(fixture.workspace, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(authorize(policy, {
      ...request,
      path: 'out/../outside/secret.txt',
    })).toEqual({
      allowed: false,
      reason: 'path is outside the run workspace',
    });
  });
  it('rejects dangling links', () => {
    symlinkSync(join(fixture.root, 'missing'), join(fixture.workspace, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(authorize(policy, {
      ...request,
      path: 'dangling/new.txt',
    })).toEqual({
      allowed: false,
      reason: 'path is outside the run workspace',
    });
  });
  it('does not share default arrays between policies', () => {
    (policy.allowedEnvironments as string[]).push('production');
    expect(createPolicy(fixture.workspace, { projectId: 'p' }).allowedEnvironments).toEqual([ 'development' ]);
  });
  it('copies caller arrays', () => {
    const environments: ('development' | 'production')[] = [ 'development' ];
    const copy = createPolicy(fixture.workspace, {
      projectId: 'p',
      allowedEnvironments: environments,
    });

    environments.push('production');
    expect(copy.allowedEnvironments).toEqual([ 'development' ]);
  });
});
