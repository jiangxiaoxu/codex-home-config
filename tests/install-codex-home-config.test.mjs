import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const TOML = require('@iarna/toml');
const installerPath = join(repositoryRoot, 'install-codex-home-config.ps1');
const syncScriptPath = join(repositoryRoot, 'sync-codex-home-config-repo.ps1');
const configToolPath = join(repositoryRoot, 'tools', 'config-toml-ops.cjs');
const pwshPath = process.platform === 'win32' ? 'pwsh.exe' : 'pwsh';
const pwshVersion = spawnSync(pwshPath, ['-NoLogo', '-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
  encoding: 'utf8'
});
const hasPwsh = pwshVersion.status === 0 && Number(pwshVersion.stdout.trim()) >= 7;
const windowsPowerShellPath = process.platform === 'win32' ? 'powershell.exe' : null;
const hasWindowsPowerShell = windowsPowerShellPath !== null && spawnSync(windowsPowerShellPath, [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  '$PSVersionTable.PSVersion.Major'
], { encoding: 'utf8' }).status === 0;
const modelsLocalFixture = Buffer.from('\uFEFF{\r\n  "models": []\r\n}\r\n', 'utf8');
const rolloverPluginId = 'context-window-rollover-reminder@jxx-codex-plugins';
const rolloverHook = `${rolloverPluginId}:hooks/hooks.json:post_tool_use:0:0`;
const threadMemoryId = 'thread-memory@jxx-codex-plugins';
const testToolsPath = mkdtempSync(join(tmpdir(), 'codex-installer-test-tools-'));
if (process.platform === 'win32') {
  for (const command of ['codex', 'npm']) {
    writeFileSync(join(testToolsPath, `${command}.cmd`), `@echo off\r\nif not "%CODEX_TEST_COMMAND_LOG%"=="" echo ${command} %*>>"%CODEX_TEST_COMMAND_LOG%"\r\nexit /b 99\r\n`);
  }
} else {
  for (const command of ['codex', 'npm']) {
    writeFileSync(join(testToolsPath, command), `#!/bin/sh\nif [ -n "$CODEX_TEST_COMMAND_LOG" ]; then printf "%s\\n" "${command} $*" >> "$CODEX_TEST_COMMAND_LOG"; fi\nexit 99\n`);
    chmodSync(join(testToolsPath, command), 0o755);
  }
}
after(() => rmSync(testToolsPath, { recursive: true, force: true, maxRetries: 3 }));

function testEnvironment({ policyState = '', policyLog = '', policyFailure = '', commandLog = '' } = {}) {
  return {
    ...process.env,
    PATH: `${testToolsPath}${delimiter}${process.env.PATH ?? process.env.Path ?? ''}`,
    CODEX_TEST_POLICY_STATE: policyState,
    CODEX_TEST_POLICY_LOG: policyLog,
    CODEX_TEST_POLICY_FAILURE: policyFailure,
    CODEX_TEST_COMMAND_LOG: commandLog
  };
}

function instrumentExecutionPolicy(source) {
  const marker = "$policyCommand = @'";
  assert.ok(source.includes(marker), 'Execution policy payload must be mocked before any test runs');
  const mock = [
    "$testShell = if ($PSVersionTable.PSVersion.Major -ge 7) { 'pwsh' } else { 'powershell' }",
    'function Get-ExecutionPolicy {',
    '  param($Scope)',
    '  if ($Scope -ne "CurrentUser") { throw "Unexpected policy scope" }',
    '  if ($env:CODEX_TEST_POLICY_LOG) { Add-Content -LiteralPath $env:CODEX_TEST_POLICY_LOG -Value "$testShell Get" }',
    '  $statePath = "$($env:CODEX_TEST_POLICY_STATE).$testShell"',
    '  if ($env:CODEX_TEST_POLICY_STATE -and (Test-Path -LiteralPath $statePath)) { return (Get-Content -LiteralPath $statePath -Raw).Trim() }',
    '  return "Unrestricted"',
    '}',
    'function Set-ExecutionPolicy {',
    '  param($Scope, $ExecutionPolicy, [switch]$Force)',
    '  if ($Scope -ne "CurrentUser" -or $ExecutionPolicy -ne "Unrestricted" -or -not $Force) { throw "Unexpected policy change" }',
    '  if ($env:CODEX_TEST_POLICY_LOG) { Add-Content -LiteralPath $env:CODEX_TEST_POLICY_LOG -Value "$testShell Set" }',
    '  if ($env:CODEX_TEST_POLICY_FAILURE -eq "set") { throw "Mock policy update denied" }',
    '  if ($env:CODEX_TEST_POLICY_FAILURE -ne "readback" -and $env:CODEX_TEST_POLICY_STATE) { Set-Content -LiteralPath "$($env:CODEX_TEST_POLICY_STATE).$testShell" -Value "Unrestricted" }',
    '}'
  ].join('\n');
  return source.replace(marker, `${marker}\n${mock}`);
}

function instrumentedSyncPath() {
  const path = join(testToolsPath, 'sync-codex-home-config-repo.ps1');
  writeFileSync(path, instrumentExecutionPolicy(readFileSync(syncScriptPath, 'utf8')), 'utf8');
  return path;
}

function withTempDir(callback) {
  const tempDir = mkdtempSync(join(tmpdir(), 'codex-home-config-installer-test-'));
  try {
    callback(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 30000
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
  return result;
}

function writeSnapshot(rootPath, {
  config = 'model = "base"\n',
  threadMemoryConfig = '',
  multiAgentConfig = '',
  multiAgentInstructions = '',
  modelsLocal = modelsLocalFixture,
  agents = 'base instructions\n',
  agent = 'base agent\n'
} = {}) {
  mkdirSync(join(rootPath, 'managed', 'agents'), { recursive: true });
  mkdirSync(join(rootPath, 'tools'), { recursive: true });
  writeFileSync(join(rootPath, '.gitattributes'), 'managed/models.local.json -text\n', 'utf8');
  writeFileSync(join(rootPath, 'install-codex-home-config.ps1'), instrumentExecutionPolicy(readFileSync(installerPath, 'utf8')), 'utf8');
  cpSync(configToolPath, join(rootPath, 'tools', 'config-toml-ops.cjs'));
  writeFileSync(join(rootPath, 'managed', 'config.toml'), config, 'utf8');
  writeFileSync(join(rootPath, 'managed', 'config-thread-memory.toml'), threadMemoryConfig, 'utf8');
  writeFileSync(join(rootPath, 'managed', 'config-multi-agent.toml'), multiAgentConfig, 'utf8');
  writeFileSync(join(rootPath, 'managed', 'AGENTS-multi-agent.md'), multiAgentInstructions, 'utf8');
  writeFileSync(join(rootPath, 'managed', 'models.local.json'), modelsLocal);
  writeFileSync(join(rootPath, 'managed', 'AGENTS.md'), agents, 'utf8');
  writeFileSync(join(rootPath, 'managed', 'agents', 'reviewer.toml'), agent, 'utf8');
}

function commitAll(repositoryPath, message) {
  run('git', ['add', '--all'], repositoryPath);
  run('git', ['-c', 'user.name=Installer Test', '-c', 'user.email=installer-test@example.invalid', 'commit', '-m', message], repositoryPath);
}

function createLocalRepository(tempDir) {
  const remotePath = join(tempDir, 'remote.git');
  const seedPath = join(tempDir, 'seed');
  const localPath = join(tempDir, 'local');
  mkdirSync(seedPath, { recursive: true });
  writeSnapshot(seedPath);
  run('git', ['init', '--initial-branch=main'], seedPath);
  commitAll(seedPath, 'Initial installer snapshot');
  run('git', ['init', '--bare', '--initial-branch=main', remotePath], tempDir);
  run('git', ['remote', 'add', 'origin', remotePath], seedPath);
  run('git', ['push', '--set-upstream', 'origin', 'main'], seedPath);
  run('git', ['clone', remotePath, localPath], tempDir);
  return { localPath, seedPath };
}

function createPublishedReleaseArchive(tempDir) {
  const publishedReleaseRoot = join(tempDir, 'published-release');
  const publishedReleaseSnapshotPath = join(publishedReleaseRoot, 'codex-home-config-release');
  const archivePath = join(tempDir, 'published-release.zip');
  const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
  writeSnapshot(publishedReleaseSnapshotPath, {
    config: 'model = "published-release"\n',
    threadMemoryConfig: '[features.token_budget]\nenabled = true\n',
    multiAgentConfig: '[features.multi_agent_v2]\nmax_concurrent_threads_per_session = 4\n',
    multiAgentInstructions: '## Agent 协作\n\npublished schedule\n',
    agents: 'published release instructions\n',
    agent: 'published release agent\n'
  });

  const result = spawnSync(
    pwshPath,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Compress-Archive -LiteralPath ${quotePowerShell(publishedReleaseSnapshotPath)} -DestinationPath ${quotePowerShell(archivePath)} -Force`
    ],
    {
      cwd: tempDir,
      encoding: 'utf8',
      timeout: 30000
    }
  );
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
  return archivePath;
}

function runInstaller(repositoryPath, targetPath, args = [], {
  shell = pwshPath,
  commandPrefix = '',
  encoding = 'utf8',
  environment = {}
} = {}) {
  const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
  const commandArguments = args.map((argument) => argument.startsWith('-') ? argument : quotePowerShell(argument));
  const command = [
    ...(commandPrefix ? [commandPrefix + ';'] : []),
    '&',
    quotePowerShell(join(repositoryPath, 'install-codex-home-config.ps1')),
    '-TargetCodexPath',
    quotePowerShell(targetPath),
    ...commandArguments
  ].join(' ');

  return spawnSync(
    shell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      command
    ],
    {
      cwd: repositoryPath,
      encoding,
      env: testEnvironment(environment),
      timeout: 30000
    }
  );
}

function runInstallerWithPublishedReleaseMock(repositoryPath, targetPath, archivePath, args = [], {
  apiFailure = false,
  archiveFailure = false,
  ghInstalled = true,
  ghAuthenticated = true,
  ghInstallFailure = false,
  ghLoginFailure = false,
  ghLogPath = join(repositoryPath, '..', 'github-cli.log'),
  environment = {}
} = {}) {
  const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
  const commandArguments = args.map((argument) => argument.startsWith('-') ? argument : quotePowerShell(argument));
  const mockCommit = "[pscustomobject]@{ sha = '0123456789abcdef0123456789abcdef01234567'; html_url = 'https://example.invalid/commit/0123456789abcdef0123456789abcdef01234567'; commit = [pscustomobject]@{ message = 'Published release snapshot'; committer = [pscustomobject]@{ name = 'Release Bot'; date = '2026-01-02T03:04:05Z' }; author = [pscustomobject]@{ name = 'Release Bot'; date = '2026-01-02T03:04:05Z' } } }";
  const ghMock = [
    `$global:testGhInstalled = $${ghInstalled}`,
    `$global:testGhAuthenticated = $${ghAuthenticated}`,
    `function Invoke-TestGh {
      $commandLine = $args -join ' '
      Add-Content -LiteralPath ${quotePowerShell(ghLogPath)} -Value "gh $commandLine"
      $global:LASTEXITCODE = 0
      switch -Wildcard ($commandLine) {
        'auth status *' { if (-not $global:testGhAuthenticated) { $global:LASTEXITCODE = 1 }; return }
        'auth login *' { ${ghLoginFailure ? '$global:LASTEXITCODE = 1' : '$global:testGhAuthenticated = $true'}; return }
        'auth token *' { if (-not $global:testGhAuthenticated) { throw 'Token requested before authentication' }; return 'mock-github-secret' }
        default { throw "Unexpected gh command: $commandLine" }
      }
    }`,
    `function Invoke-TestWinget {
      Add-Content -LiteralPath ${quotePowerShell(ghLogPath)} -Value "winget $($args -join ' ')"
      $global:LASTEXITCODE = ${ghInstallFailure ? '1' : '0'}
      ${ghInstallFailure ? '' : '$global:testGhInstalled = $true'}
    }`,
    `function Get-Command {
      param($Name, $CommandType, $ErrorAction)
      if ($Name -in @('gh', 'gh.exe')) {
        ${ghInstalled ? "return [pscustomobject]@{ Source = 'Invoke-TestGh'; Path = 'Invoke-TestGh' }" : 'return $null'}
      }
      if ($Name -in @('winget', 'winget.exe')) { return [pscustomobject]@{ Source = 'Invoke-TestWinget'; Path = 'Invoke-TestWinget' } }
      Microsoft.PowerShell.Core\\Get-Command @PSBoundParameters
    }`,
    `function Test-Path {
      param($LiteralPath, $Path, $PathType, $ErrorAction)
      $candidate = if ($LiteralPath) { $LiteralPath } else { $Path }
      if ($candidate -match '[\\\\/]GitHub CLI[\\\\/]gh.exe$') { return $global:testGhInstalled }
      Microsoft.PowerShell.Management\\Test-Path @PSBoundParameters
    }`,
    `if ($env:ProgramFiles) { Set-Alias -Name (Join-Path $env:ProgramFiles 'GitHub CLI\\gh.exe') -Value Invoke-TestGh }`
  ].join('; ');
  const restMethodMock = apiFailure
    ? "function Invoke-RestMethod { param($Uri, $Headers) if ($Headers.Authorization -ne 'Bearer mock-github-secret') { throw 'Missing authenticated API request' }; throw 'Mocked published release commit API failure' }"
    : `function Invoke-RestMethod { param($Uri, $Headers) if ($Headers.Authorization -ne 'Bearer mock-github-secret') { throw 'Missing authenticated API request' }; Add-Content -LiteralPath ${quotePowerShell(ghLogPath)} -Value 'api commit'; return ${mockCommit} }`;
  const webRequestMock = archiveFailure
    ? "function Invoke-WebRequest { param($Uri, $Headers, $OutFile) throw 'Mocked published release archive download failure' }"
    : `function Invoke-WebRequest { param($Uri, $Headers, $OutFile) if ($Headers.ContainsKey('Authorization')) { throw 'Archive request must not carry credentials' }; if ($Uri -ne 'https://codeload.github.com/jiangxiaoxu/codex-home-config/zip/0123456789abcdef0123456789abcdef01234567') { throw "Archive must match the resolved release commit" }; Copy-Item -LiteralPath ${quotePowerShell(archivePath)} -Destination $OutFile -Force }`;
  const command = [
    ghMock,
    restMethodMock,
    webRequestMock,
    ...(apiFailure || archiveFailure ? ['function Start-Sleep { param($Seconds) }'] : []),
    [
      '&',
      quotePowerShell(join(repositoryPath, 'install-codex-home-config.ps1')),
      '-TargetCodexPath',
      quotePowerShell(targetPath),
      '-UsePublishedRelease',
      ...commandArguments
    ].join(' ')
  ].join('; ');

  return spawnSync(
    pwshPath,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      command
    ],
    {
      cwd: repositoryPath,
      encoding: 'utf8',
      env: testEnvironment(environment),
      timeout: 30000
    }
  );
}

function runInstallerFromDynamicScriptBlock(repositoryPath, targetPath, args = []) {
  const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
  const commandArguments = args.map((argument) => argument.startsWith('-') ? argument : quotePowerShell(argument));
  const installerSourceMarker = 'function Get-LocalRepositoryRoot {';
  const installerSourceReplacement = `${installerSourceMarker}\n    return ${quotePowerShell(repositoryPath)}`;
  const command = [
    "function Invoke-WebRequest { throw 'Unexpected network request in dynamic scriptblock test' }",
    `$installerContent = Get-Content -LiteralPath ${quotePowerShell(join(repositoryPath, 'install-codex-home-config.ps1'))} -Raw`,
    `$installerContent = $installerContent.Replace(${quotePowerShell(installerSourceMarker)}, ${quotePowerShell(installerSourceReplacement)})`,
    [
      '&([scriptblock]::Create($installerContent))',
      '-TargetCodexPath',
      quotePowerShell(targetPath),
      ...commandArguments
    ].join(' ')
  ].join('; ');

  return spawnSync(
    pwshPath,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      command
    ],
    {
      cwd: repositoryPath,
      encoding: 'utf8',
      env: testEnvironment(),
      timeout: 30000
    }
  );
}

function runSync(repositoryPath, sourcePath, args = [], { skipInitialPull = true, commandPrefix = '', environment = {} } = {}) {
  const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
  const componentsIndex = args.indexOf('-Components');
  const commandArguments = componentsIndex === -1
    ? args.map((argument) => argument.startsWith('-') ? argument : quotePowerShell(argument))
    : [
      ...args.slice(0, componentsIndex).map((argument) => argument.startsWith('-') ? argument : quotePowerShell(argument)),
      '-Components',
      args.slice(componentsIndex + 1).map(quotePowerShell).join(',')
    ];
  const command = [
    ...(commandPrefix ? [commandPrefix + ';'] : []),
    '&',
    quotePowerShell(instrumentedSyncPath()),
    '-SourceCodexPath',
    quotePowerShell(sourcePath),
    '-RepoPath',
    quotePowerShell(repositoryPath),
    ...(skipInitialPull ? ['-SkipInitialPull'] : []),
    ...commandArguments
  ].join(' ');

  return spawnSync(
    pwshPath,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      command
    ],
    {
      cwd: repositoryPath,
      encoding: 'utf8',
      env: testEnvironment(environment),
      timeout: 30000
    }
  );
}

function runSyncFromWindowsPowerShell(repositoryPath, sourcePath, components, { skipInitialPull = false } = {}) {
  const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
  const command = [
    '&',
    quotePowerShell(instrumentedSyncPath()),
    '-SourceCodexPath',
    quotePowerShell(sourcePath),
    '-RepoPath',
    quotePowerShell(repositoryPath),
    '-Components',
    components.join(','),
    ...(skipInitialPull ? ['-SkipInitialPull'] : [])
  ].join(' ');

  return spawnSync(
    windowsPowerShellPath,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      command
    ],
    {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: testEnvironment(),
      timeout: 30000
    }
  );
}

test('installer has no action or component selection', () => {
  const installer = readFileSync(installerPath, 'utf8');

  assert.doesNotMatch(installer, /\$Action\b|\b-Action\b|\bRestore\b/);
  assert.doesNotMatch(installer, /\$Components\b|\b-Components\b/);
});

test('startup preserves Unrestricted policies and repairs both shells before DryRun continues', {
  skip: !hasPwsh || !hasWindowsPowerShell
}, () => {
  for (const initialPolicy of ['Unrestricted', 'RemoteSigned']) {
    withTempDir((tempDir) => {
      const repositoryPath = join(tempDir, 'repository');
      const targetPath = join(tempDir, 'target');
      const policyState = join(tempDir, 'policy');
      const policyLog = join(tempDir, 'policy.log');
      writeSnapshot(repositoryPath);
      run('git', ['init', '--initial-branch=main'], repositoryPath);
      for (const shell of ['pwsh', 'powershell']) {
        writeFileSync(`${policyState}.${shell}`, initialPolicy, 'utf8');
      }

      const result = runInstaller(repositoryPath, targetPath, ['-DryRun'], {
        environment: { policyState, policyLog }
      });
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
      const calls = readFileSync(policyLog, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const shell of ['pwsh', 'powershell']) {
        assert.ok(calls.includes(`${shell} Get`), `${shell} must be checked`);
        assert.equal(calls.filter((call) => call === `${shell} Set`).length, initialPolicy === 'Unrestricted' ? 0 : 1);
        assert.equal(readFileSync(`${policyState}.${shell}`, 'utf8').trim(), 'Unrestricted');
      }
      assert.ok(!existsSync(targetPath));
    });
  }
});

test('installer and sync stop before file changes when policy update fails or does not take effect', {
  skip: !hasPwsh || !hasWindowsPowerShell
}, () => {
  for (const policyFailure of ['set', 'readback']) {
    for (const script of ['installer', 'sync']) {
      withTempDir((tempDir) => {
        const { localPath: repositoryPath } = createLocalRepository(tempDir);
        const targetPath = join(tempDir, 'target');
        const policyState = join(tempDir, 'policy');
        const policyLog = join(tempDir, 'policy.log');
        const configBefore = readFileSync(join(repositoryPath, 'managed', 'config.toml'));
        for (const shell of ['pwsh', 'powershell']) {
          writeFileSync(`${policyState}.${shell}`, 'RemoteSigned', 'utf8');
        }
        const options = { environment: { policyState, policyLog, policyFailure } };
        const result = script === 'installer'
          ? runInstaller(repositoryPath, targetPath, [], options)
          : runSync(repositoryPath, targetPath, [], options);
        assert.equal(result.error, undefined, result.error?.message);
        assert.notEqual(result.status, 0, `${script}: ${policyFailure}`);
        assert.match(readFileSync(policyLog, 'utf8'), /Set/);
        assert.ok(!existsSync(targetPath));
        assert.deepEqual(readFileSync(join(repositoryPath, 'managed', 'config.toml')), configBefore);
      });
    }
  }
});

test('normal installation succeeds without invoking Codex CLI or npm', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const commandLog = join(tempDir, 'commands.log');
    const result = runInstaller(localPath, targetPath, [], { environment: { commandLog } });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.equal(TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8')).model, 'base');
    assert.ok(!existsSync(commandLog), 'Codex CLI and npm must not be called');
  });
});

test('installation rejects Windows PowerShell 5.1 before checking execution policies or changing the target', {
  skip: !hasWindowsPowerShell
}, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const configPath = join(targetPath, 'config.toml');
    const originalConfig = 'model = "target-before"\n';
    const policyLog = join(tempDir, 'policy.log');
    mkdirSync(targetPath);
    writeFileSync(configPath, originalConfig);

    const result = runInstaller(localPath, targetPath, [], {
      shell: windowsPowerShellPath,
      environment: { policyLog }
    });

    assert.equal(result.error, undefined, result.error?.message);
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    assert.notEqual(result.status, 0, output);
    assert.match(output, /PowerShell 7/i);
    assert.match(output, /pwsh/i);
    assert.ok(!existsSync(policyLog));
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('configuration installation removes rollover entries from an old snapshot and backs up the target', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const commandLog = join(tempDir, 'commands.log');
    const usageId = 'context-window-usage-reminder@jxx-codex-plugins';
    const usageHook = `${usageId}:hooks/hooks.json:post_tool_use:0:0`;
    const trustedHash = 'sha256:1d26b05240dba2ed2d34ff6bc51465a86226a0bcf96234236de553f26155e390';
    const marketplace = { source_type: 'git', source: 'https://github.com/jiangxiaoxu/jxx-codex-plugins.git' };
    const managed = {
      plugins: { [usageId]: { enabled: true }, [rolloverPluginId]: { enabled: true } },
      marketplaces: { 'jxx-codex-plugins': marketplace },
      hooks: { state: {
        [usageHook]: { trusted_hash: trustedHash },
        [rolloverHook]: { trusted_hash: 'old-managed-rollover' }
      } }
    };
    writeFileSync(join(localPath, 'managed', 'config.toml'), TOML.stringify(managed), 'utf8');
    commitAll(localPath, 'Publish plugin configuration');
    mkdirSync(targetPath);
    const originalConfig = TOML.stringify({
      plugins: {
        [rolloverPluginId]: { enabled: false },
        'local-plugin@local': { enabled: false }
      },
      hooks: { state: {
        [rolloverHook]: { enabled: true, trusted_hash: 'old-local-rollover' },
        [usageHook]: { enabled: false, trusted_hash: 'previous-hash' },
        'local-hook': { enabled: true, trusted_hash: 'local-hash' }
      } }
    });
    writeFileSync(join(targetPath, 'config.toml'), originalConfig, 'utf8');

    const result = runInstaller(localPath, targetPath, [], { environment: { commandLog } });
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    const installed = TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8'));
    assert.deepEqual(installed.marketplaces['jxx-codex-plugins'], marketplace);
    assert.equal(installed.plugins[usageId].enabled, true);
    assert.equal(Object.hasOwn(installed.plugins, rolloverPluginId), false);
    assert.equal(Object.hasOwn(installed.hooks.state, rolloverHook), false);
    assert.deepEqual(installed.hooks.state[usageHook], { trusted_hash: trustedHash, enabled: false });
    assert.deepEqual(installed.plugins['local-plugin@local'], { enabled: false });
    assert.deepEqual(installed.hooks.state['local-hook'], { enabled: true, trusted_hash: 'local-hash' });
    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    const [backupVersion] = readdirSync(backupRoot);
    assert.equal(readFileSync(join(backupRoot, backupVersion, 'config.toml'), 'utf8'), originalConfig);
    assert.ok(!existsSync(commandLog), 'configuration installation must not invoke Codex CLI or npm');
  });
});

test('installation requires the target to already enable thread-memory before installing token_budget', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const otherPluginId = 'local-plugin@local';
    const tokenBudget = { enabled: true, thresholds: { reminder: 334800 } };
    writeFileSync(join(localPath, 'managed', 'config.toml'), TOML.stringify({
      features: { unified_exec: true },
      plugins: { [threadMemoryId]: { enabled: true } }
    }), 'utf8');
    writeFileSync(join(localPath, 'managed', 'config-thread-memory.toml'), TOML.stringify({
      features: { token_budget: tokenBudget }
    }), 'utf8');
    commitAll(localPath, 'Publish managed token budget and thread-memory plugin');

    for (const [name, enabled] of [['enabled', true], ['disabled', false]]) {
      const targetPath = join(tempDir, name);
      const configPath = join(targetPath, 'config.toml');
      const originalConfig = TOML.stringify({
        features: { apps: false, token_budget: { enabled: false, thresholds: { reminder: 12000 } } },
        plugins: { [otherPluginId]: { enabled: false }, [threadMemoryId]: { enabled } }
      });
      mkdirSync(targetPath);
      writeFileSync(configPath, originalConfig, 'utf8');

      if (enabled === false) {
        const preview = runInstaller(localPath, targetPath, ['-DryRun']);
        assert.equal(preview.status, 0, preview.stdout + preview.stderr);
        assert.match(preview.stdout, /^-\s*\[features\.token_budget\]/m);
        assert.match(preview.stdout, /^-\s*\[features\.token_budget\.thresholds\]/m);
        assert.doesNotMatch(preview.stdout, /^\+\s*\[features\.token_budget/m);
        assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
        assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
      }

      const result = runInstaller(localPath, targetPath);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const installed = TOML.parse(readFileSync(configPath, 'utf8'));
      assert.deepEqual(installed.features, {
        unified_exec: true,
        apps: false,
        ...(enabled === true ? { token_budget: tokenBudget } : {})
      }, name);
      assert.deepEqual(installed.plugins[otherPluginId], { enabled: false }, name);
      assert.ok(!existsSync(join(targetPath, 'config-thread-memory.toml')), name);
    }
  });
});

test('Interactive rejects Slim and retries invalid input before previewing the full installation', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const conflict = runInstaller(localPath, targetPath, ['-Interactive', '-Slim'], {
      commandPrefix: "function Read-Host { throw 'Unexpected choice prompt' }"
    });
    assert.notEqual(conflict.status, 0, conflict.stdout + conflict.stderr);
    assert.doesNotMatch(conflict.stdout + conflict.stderr, /Unexpected choice prompt/);
    assert.ok(!existsSync(targetPath));

    const cancelled = runInstaller(localPath, targetPath, ['-Interactive'], {
      commandPrefix: "function Read-Host { return '' }"
    });
    assert.equal(cancelled.status, 0, cancelled.stdout + cancelled.stderr);
    assert.match(cancelled.stdout, /1\. 完整版/);
    assert.match(cancelled.stdout, /2\. 精简版/);
    assert.ok(!existsSync(targetPath));

    const preview = runInstaller(localPath, targetPath, ['-Interactive', '-DryRun'], {
      commandPrefix: [
        '$global:choices = [Collections.Generic.Queue[string]]::new()',
        "$global:choices.Enqueue('invalid')",
        "$global:choices.Enqueue('1')",
        "function Read-Host { Write-Host 'Choice requested'; $global:choices.Dequeue() }"
      ].join('; ')
    });
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    assert.equal(preview.stdout.match(/Choice requested/g)?.length, 2);
    assert.match(preview.stdout, /^\+model_catalog_json\s*=/m);
    assert.match(preview.stdout, /^\+base agent$/m);
    assert.match(preview.stdout, /^models\.local\.json: differs$/m);
    assert.ok(!existsSync(targetPath));
  });
});

test('Interactive slim choice survives relaunch and removes local agents even without an agents snapshot', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath, seedPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const updatedInstaller = join(seedPath, 'install-codex-home-config.ps1');
    writeFileSync(updatedInstaller, readFileSync(updatedInstaller, 'utf8').replace(
      'Set-StrictMode -Version Latest',
      "function Read-Host { throw 'Unexpected prompt after relaunch' }\nSet-StrictMode -Version Latest"
    ));
    writeFileSync(join(seedPath, 'managed', 'config.toml'), 'model = "pulled-slim"\n');
    rmSync(join(seedPath, 'managed', 'agents', 'reviewer.toml'));
    commitAll(seedPath, 'Publish updated installer and configuration');
    run('git', ['push'], seedPath);

    mkdirSync(join(targetPath, 'agents'), { recursive: true });
    writeFileSync(join(targetPath, 'agents', 'custom.toml'), 'custom agent\n');
    const result = runInstaller(localPath, targetPath, ['-Interactive'], {
      commandPrefix: "function Read-Host { Write-Host 'Choice requested'; return '2' }"
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.match(/Choice requested/g)?.length, 1);
    assert.match(result.stdout, /relaunching the latest installer/i);
    const config = TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8'));
    assert.equal(config.model, 'pulled-slim');
    assert.ok(!existsSync(join(localPath, 'managed', 'agents')));
    assert.ok(!Object.hasOwn(config, 'model_catalog_json'));
    assert.ok(!existsSync(join(targetPath, 'models.local.json')));
    assert.ok(!existsSync(join(targetPath, 'agents')));
  });
});

test('slim installation previews, backs up and removes the entire agents directory, multi-agent overrides and the local model catalog', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const configPath = join(targetPath, 'config.toml');
    const agentsPath = join(targetPath, 'AGENTS.md');
    const reviewer = join(targetPath, 'agents', 'reviewer.toml');
    const nestedAgent = join(targetPath, 'agents', 'team', 'worker.toml');
    const localAgent = join(targetPath, 'agents', 'team', 'reviewer.toml');
    const modelsPath = join(targetPath, 'models.local.json');
    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    const base = '## Tools\n\nbase\n\n';
    const board = '## Board 协作\n\nboard\n';
    const scheduling = '## Agent 协作\n\nschedule tasks\n';
    const multiAgent = { max_concurrent_threads_per_session: 8 };
    writeSnapshot(localPath, {
      config: '[features]\nunified_exec = true\n',
      multiAgentConfig: TOML.stringify({ features: { multi_agent_v2: multiAgent } }),
      agents: base + board,
      multiAgentInstructions: scheduling
    });
    mkdirSync(join(localPath, 'managed', 'agents', 'team'));
    writeFileSync(join(localPath, 'managed', 'agents', 'team', 'worker.toml'), 'nested worker\n');
    commitAll(localPath, 'Publish multi-agent overrides');

    const freshPath = join(tempDir, 'fresh');
    const fresh = runInstaller(localPath, freshPath, ['-Slim']);
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
    assert.ok(!existsSync(join(freshPath, 'agents')));
    assert.ok(!existsSync(join(freshPath, 'models.local.json')));
    const freshConfig = TOML.parse(readFileSync(join(freshPath, 'config.toml'), 'utf8'));
    assert.ok(!Object.hasOwn(freshConfig, 'model_catalog_json'));
    assert.ok(!Object.hasOwn(freshConfig, 'model_context_window'));
    assert.ok(!Object.hasOwn(freshConfig, 'model_auto_compact_token_limit'));
    assert.equal(readFileSync(join(freshPath, 'AGENTS.md'), 'utf8'), base + board);

    const full = runInstaller(localPath, targetPath);
    assert.equal(full.status, 0, full.stdout + full.stderr);
    const fullConfig = readFileSync(configPath, 'utf8');
    const fullInstructions = base + scheduling + '\n' + board;
    assert.equal(TOML.parse(fullConfig).model_catalog_json, modelsPath);
    assert.deepEqual(readFileSync(modelsPath), modelsLocalFixture);
    assert.deepEqual(TOML.parse(fullConfig).features, { unified_exec: true, multi_agent_v2: multiAgent });
    assert.equal(readFileSync(agentsPath, 'utf8'), fullInstructions);
    assert.ok(!existsSync(join(targetPath, 'config-multi-agent.toml')));
    assert.ok(!existsSync(join(targetPath, 'AGENTS-multi-agent.md')));
    assert.equal(readFileSync(reviewer, 'utf8'), 'base agent\n');
    assert.equal(readFileSync(nestedAgent, 'utf8'), 'nested worker\n');
    writeFileSync(reviewer, 'edited reviewer\n');
    writeFileSync(localAgent, 'local reviewer\n');

    const preview = runInstaller(localPath, targetPath, ['-DryRun', '-Slim']);
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    assert.match(preview.stdout, /^-\s*\[features\.multi_agent_v2\]/m);
    assert.match(preview.stdout, /^-schedule tasks/m);
    assert.match(preview.stdout, /^-edited reviewer$/m);
    assert.match(preview.stdout, /^-nested worker$/m);
    assert.match(preview.stdout, /^-local reviewer$/m);
    assert.match(preview.stdout, /agents[\\/]team[\\/]reviewer\.toml/);
    assert.equal(readFileSync(reviewer, 'utf8'), 'edited reviewer\n');
    assert.equal(readFileSync(nestedAgent, 'utf8'), 'nested worker\n');
    assert.equal(readFileSync(localAgent, 'utf8'), 'local reviewer\n');
    assert.match(preview.stdout, /^-model_catalog_json\s*=/m);
    assert.match(preview.stdout, /^models\.local\.json: differs$/m);
    assert.doesNotMatch(preview.stdout, /^[+-]\s+"models":/m);
    assert.deepEqual(readFileSync(modelsPath), modelsLocalFixture);
    assert.ok(!existsSync(backupRoot));
    assert.equal(readFileSync(configPath, 'utf8'), fullConfig);
    assert.equal(readFileSync(agentsPath, 'utf8'), fullInstructions);

    const reduced = runInstaller(localPath, targetPath, ['-Slim']);
    assert.equal(reduced.status, 0, reduced.stdout + reduced.stderr);
    const slimConfig = TOML.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(slimConfig.features, { unified_exec: true });
    assert.ok(!Object.hasOwn(slimConfig, 'model_catalog_json'));
    assert.ok(!existsSync(modelsPath));
    const versions = readdirSync(backupRoot);
    assert.equal(versions.length, 1);
    const backup = join(backupRoot, versions[0]);
    assert.deepEqual(readFileSync(join(backup, 'models.local.json')), modelsLocalFixture);
    assert.equal(readFileSync(join(backup, 'config.toml'), 'utf8'), fullConfig);
    assert.equal(readFileSync(join(backup, 'AGENTS.md'), 'utf8'), fullInstructions);
    assert.equal(readFileSync(join(backup, 'agents', 'reviewer.toml'), 'utf8'), 'edited reviewer\n');
    assert.equal(readFileSync(join(backup, 'agents', 'team', 'worker.toml'), 'utf8'), 'nested worker\n');
    assert.equal(readFileSync(join(backup, 'agents', 'team', 'reviewer.toml'), 'utf8'), 'local reviewer\n');
    assert.equal(readFileSync(agentsPath, 'utf8'), base + board);
    assert.ok(!existsSync(join(targetPath, 'agents')));

    const restored = runInstaller(localPath, targetPath);
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    const restoredConfig = TOML.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(restoredConfig.features.multi_agent_v2, multiAgent);
    assert.equal(restoredConfig.model_catalog_json, modelsPath);
    assert.equal(readFileSync(reviewer, 'utf8'), 'base agent\n');
    assert.equal(readFileSync(nestedAgent, 'utf8'), 'nested worker\n');
    assert.deepEqual(readFileSync(modelsPath), modelsLocalFixture);
    assert.equal(readFileSync(agentsPath, 'utf8'), fullInstructions);
  });
});

test('installation and sync require the managed thread-memory config fragment to exist', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const targetConfigPath = join(targetPath, 'config.toml');
    const managedConfigPath = join(localPath, 'managed', 'config.toml');
    const fragmentPath = join(localPath, 'managed', 'config-thread-memory.toml');
    const originalConfig = 'model = "target-before"\n';
    const originalManagedConfig = readFileSync(managedConfigPath);
    mkdirSync(targetPath);
    writeFileSync(targetConfigPath, originalConfig, 'utf8');
    rmSync(fragmentPath);
    commitAll(localPath, 'Publish incomplete snapshot without thread-memory config');

    for (const args of [[], ['-DryRun']]) {
      const result = runInstaller(localPath, targetPath, args);
      const output = result.stdout + result.stderr;
      assert.notEqual(result.status, 0, output);
      assert.match(output, /config-thread-memory\.toml/);
      assert.equal(readFileSync(targetConfigPath, 'utf8'), originalConfig);
      assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
      assert.ok(!existsSync(join(targetPath, 'AGENTS.md')));
    }

    const result = runSync(localPath, targetPath, ['-Components', 'Config']);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /config-thread-memory\.toml/);
    assert.deepEqual(readFileSync(managedConfigPath), originalManagedConfig);
    assert.ok(!existsSync(fragmentPath));
  });
});

test('local repository pull happens before default installation and installs the pulled snapshot', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath, seedPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');

    writeFileSync(join(seedPath, 'managed', 'config.toml'), 'model = "pulled-latest"\n', 'utf8');
    commitAll(seedPath, 'Publish newer configuration');
    run('git', ['push'], seedPath);

    const result = runInstaller(localPath, targetPath);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(readFileSync(join(targetPath, 'config.toml'), 'utf8'), /pulled-latest/);
    assert.deepEqual(readFileSync(join(targetPath, 'models.local.json')), modelsLocalFixture);
    assert.match(result.stdout, /git pull|Pulling|Updating|repository/i);
  });
});

test('without a models snapshot default installation preserves the local file and slim installation backs it up and removes it', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath, seedPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalModelsLocal = Buffer.from('\uFEFF{\r\n  "models": ["local-only"]\r\n}\r\n', 'utf8');
    rmSync(join(seedPath, 'managed', 'models.local.json'));
    commitAll(seedPath, 'Publish snapshot without local models');
    run('git', ['push'], seedPath);
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'models.local.json'), originalModelsLocal);

    const result = runInstaller(localPath, targetPath);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.deepEqual(readFileSync(join(targetPath, 'models.local.json')), originalModelsLocal);
    assert.equal(TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8')).model_catalog_json, join(targetPath, 'models.local.json'));

    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    assert.ok(
      !existsSync(backupRoot) || readdirSync(backupRoot).every(
        (backupVersion) => !existsSync(join(backupRoot, backupVersion, 'models.local.json'))
      ),
      'a missing managed models.local.json must not create a models-only backup'
    );

    const slim = runInstaller(localPath, targetPath, ['-Slim']);
    assert.equal(slim.status, 0, slim.stdout + slim.stderr);
    assert.ok(!existsSync(join(targetPath, 'models.local.json')));
    assert.ok(!Object.hasOwn(TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8')), 'model_catalog_json'));
    const backups = readdirSync(backupRoot)
      .map((version) => join(backupRoot, version, 'models.local.json'))
      .filter(existsSync);
    assert.equal(backups.length, 1);
    assert.deepEqual(readFileSync(backups[0]), originalModelsLocal);
  });
});

test('installation replaces a stale model catalog path with the target path', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target with spaces');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), TOML.stringify({
      model_catalog_json: join(tempDir, 'wrong location', 'models.local.json')
    }), 'utf8');

    const result = runInstaller(localPath, targetPath);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.equal(TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8')).model_catalog_json, join(targetPath, 'models.local.json'));
    assert.deepEqual(readFileSync(join(targetPath, 'models.local.json')), modelsLocalFixture);
  });
});

test('a failed local git pull stops before touching the install target', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath, seedPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), 'model = "must-not-change"\n', 'utf8');

    writeFileSync(join(seedPath, 'managed', 'config.toml'), 'model = "remote-change"\n', 'utf8');
    commitAll(seedPath, 'Remote conflicting configuration');
    run('git', ['push'], seedPath);

    writeFileSync(join(localPath, 'managed', 'config.toml'), 'model = "local-change"\n', 'utf8');
    commitAll(localPath, 'Local conflicting configuration');

    const result = runInstaller(localPath, targetPath);
    assert.notEqual(result.status, 0, 'git pull conflict must fail the installer');
    assert.match([result.stdout, result.stderr].filter(Boolean).join('\n'), /git pull|rebase|conflict/i);
    assert.equal(readFileSync(join(targetPath, 'config.toml'), 'utf8'), 'model = "must-not-change"\n');
  });
});

const ghInstallHelp = /winget install --id GitHub\.cli --exact|https:\/\/cli\.github\.com\//;
const ghLoginHelp = /gh auth login --hostname github\.com --git-protocol https --web/;

test('UsePublishedRelease guides GitHub CLI installation and browser login in Chinese without a refreshed PATH', { skip: !hasPwsh || process.platform !== 'win32' }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const archivePath = createPublishedReleaseArchive(tempDir);
    const targetPath = join(tempDir, 'target');
    const ghLogPath = join(tempDir, 'github-cli.log');
    const result = runInstallerWithPublishedReleaseMock(localPath, targetPath, archivePath, [], {
      ghInstalled: false,
      ghAuthenticated: false,
      ghLogPath
    });
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    assert.equal(result.status, 0, output);
    assert.match(readFileSync(join(targetPath, 'config.toml'), 'utf8'), /published-release/);
    assert.doesNotMatch(output, /mock-github-secret/);
    assert.match(output, /安装.*GitHub CLI|GitHub CLI.*安装/);
    assert.match(output, /浏览器/);
    assert.match(output, /一次性/);
    assert.match(output, /https:\/\/github\.com\/login\/device/);
    const calls = readFileSync(ghLogPath, 'utf8').trim().split(/\r?\n/);
    assert.match(calls[0], /^winget install .*--id GitHub\.cli.*--exact.*--source winget/);
    assert.equal(calls.filter((line) => line.startsWith('winget ')).length, 1);
    assert.equal(calls.filter((line) => line.startsWith('gh auth login ')).length, 1);
    assert.ok(calls.findIndex((line) => line.startsWith('gh auth login ')) < calls.indexOf('api commit'));
  });
});

for (const failure of ['install', 'login']) {
  test(`UsePublishedRelease stops after GitHub CLI ${failure} failure before changing the target`, { skip: !hasPwsh || process.platform !== 'win32' }, () => {
    withTempDir((tempDir) => {
      const { localPath } = createLocalRepository(tempDir);
      const targetPath = join(tempDir, 'target');
      const ghLogPath = join(tempDir, 'github-cli.log');
      const originalConfig = Buffer.from('model = "target-before"\n', 'utf8');
      mkdirSync(targetPath, { recursive: true });
      writeFileSync(join(targetPath, 'config.toml'), originalConfig);
      const result = runInstallerWithPublishedReleaseMock(localPath, targetPath, join(tempDir, 'unused.zip'), [], {
        ghInstalled: failure !== 'install',
        ghAuthenticated: false,
        ghInstallFailure: failure === 'install',
        ghLoginFailure: failure === 'login',
        ghLogPath
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
      assert.notEqual(result.status, 0, output);
      assert.match(output, failure === 'install' ? /安装/ : /登录/);
      assert.match(output, failure === 'install' ? ghInstallHelp : ghLoginHelp);
      const calls = readFileSync(ghLogPath, 'utf8').trim().split(/\r?\n/);
      assert.equal(calls.filter((line) => line.startsWith(failure === 'install' ? 'winget ' : 'gh auth login ')).length, 1);
      assert.ok(!calls.includes('api commit'));
      assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
      assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
    });
  });
}

test('UsePublishedRelease DryRun requires existing GitHub CLI authentication without installing or logging in', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    for (const ghInstalled of [false, true]) {
      const targetPath = join(tempDir, `target-${ghInstalled}`);
      const ghLogPath = join(tempDir, `github-cli-${ghInstalled}.log`);
      const originalConfig = Buffer.from('model = "target-before"\n', 'utf8');
      mkdirSync(targetPath, { recursive: true });
      writeFileSync(join(targetPath, 'config.toml'), originalConfig);
      const result = runInstallerWithPublishedReleaseMock(localPath, targetPath, join(tempDir, 'unused.zip'), ['-DryRun'], {
        ghInstalled,
        ghAuthenticated: false,
        ghLogPath
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
      assert.notEqual(result.status, 0, output);
      assert.match(output, /DryRun|dry run/i);
      assert.match(output, ghInstalled ? /登录/ : /安装/);
      assert.match(output, ghInstalled ? ghLoginHelp : ghInstallHelp);
      const calls = existsSync(ghLogPath) ? readFileSync(ghLogPath, 'utf8') : '';
      assert.doesNotMatch(calls, /winget |gh auth login |api commit/);
      assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
      assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
    }
  });
});

test('UsePublishedRelease ignores a dirty local checkout and installs the mocked published release', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const archivePath = createPublishedReleaseArchive(tempDir);
    const targetPath = join(tempDir, 'target');
    writeFileSync(join(localPath, 'managed', 'config.toml'), 'model = "local-checkout"\n', 'utf8');
    mkdirSync(targetPath);
    writeFileSync(join(targetPath, 'config.toml'), TOML.stringify({
      plugins: { [threadMemoryId]: { enabled: true } }
    }), 'utf8');

    const result = runInstallerWithPublishedReleaseMock(localPath, targetPath, archivePath);

    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    const installed = TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8'));
    assert.equal(installed.model, 'published-release');
    assert.deepEqual(installed.features.token_budget, { enabled: true });
    assert.deepEqual(installed.features.multi_agent_v2, { max_concurrent_threads_per_session: 4 });
    assert.ok(!existsSync(join(targetPath, 'config-thread-memory.toml')));
    assert.equal(readFileSync(join(targetPath, 'AGENTS.md'), 'utf8'), 'published release instructions\n\n## Agent 协作\n\npublished schedule\n');
    assert.doesNotMatch(readFileSync(join(tempDir, 'github-cli.log'), 'utf8'), /winget |gh auth login /);
    assert.doesNotMatch(result.stdout, /https:\/\/github\.com\/login\/device/);
    assert.doesNotMatch([result.stdout, result.stderr].join('\n'), /mock-github-secret/);
  });
});

test('UsePublishedRelease slim DryRun omits multi-agent overrides and models without modifying the target', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const archivePath = createPublishedReleaseArchive(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalConfig = Buffer.from('model = "target-before"\n', 'utf8');
    writeFileSync(join(localPath, 'managed', 'config.toml'), 'model = "local-checkout"\n', 'utf8');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), originalConfig);

    const result = runInstallerWithPublishedReleaseMock(localPath, targetPath, archivePath, ['-DryRun', '-Slim']);

    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /\+model = "published-release"/);
    assert.match(result.stdout, /\+published release instructions/);
    assert.doesNotMatch(result.stdout, /multi_agent_v2|published schedule|model_catalog_json|models\.local\.json/);
    assert.doesNotMatch(result.stdout, /published release agent|agents[\\/]reviewer\.toml/);
    assert.doesNotMatch(result.stdout, /^\+\s*\[features\.token_budget/m);
    assert.doesNotMatch(result.stdout, /local-checkout|Pulling latest changes for local branch|Using local repository snapshot/);
    assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('UsePublishedRelease fails on a published release commit API error without falling back to a dirty local checkout', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalConfig = Buffer.from('model = "target-before"\n', 'utf8');
    writeFileSync(join(localPath, 'managed', 'config.toml'), 'model = "local-checkout"\n', 'utf8');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), originalConfig);
    const archivePath = createPublishedReleaseArchive(tempDir);

    const result = runInstallerWithPublishedReleaseMock(
      localPath,
      targetPath,
      archivePath,
      [],
      { apiFailure: true }
    );
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');

    assert.notEqual(result.status, 0, 'a published release commit API failure must fail the installer');
    assert.match(output, /GitHub API request failed.*Mocked published release commit API failure/i);
    assert.doesNotMatch(output, /uncommitted changes|Using local repository snapshot|local-checkout/i);
    assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('UsePublishedRelease DryRun fails on an archive download error without falling back to a dirty local checkout', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalConfig = Buffer.from('model = "target-before"\n', 'utf8');
    writeFileSync(join(localPath, 'managed', 'config.toml'), 'model = "local-checkout"\n', 'utf8');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), originalConfig);

    const result = runInstallerWithPublishedReleaseMock(
      localPath,
      targetPath,
      join(tempDir, 'unused-release.zip'),
      ['-DryRun'],
      { archiveFailure: true }
    );
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');

    assert.notEqual(result.status, 0, 'a published release archive download failure must fail the installer');
    assert.match(output, /Download request failed.*Mocked published release archive download failure/i);
    assert.doesNotMatch(output, /uncommitted changes|Using local repository snapshot|local-checkout/i);
    assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('default installation updates every managed component, including models.local.json, without printing a diff', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalModelsLocal = Buffer.from('\uFEFF{\r\n  "models": ["old"]\r\n}\r\n', 'utf8');
    mkdirSync(join(targetPath, 'agents'), { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), 'model = "old"\n', 'utf8');
    writeFileSync(join(targetPath, 'models.local.json'), originalModelsLocal);
    writeFileSync(join(targetPath, 'AGENTS.md'), 'old instructions\n', 'utf8');
    writeFileSync(join(targetPath, 'agents', 'reviewer.toml'), 'old agent\n', 'utf8');

    const result = runInstaller(localPath, targetPath);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(readFileSync(join(targetPath, 'config.toml'), 'utf8'), /model = "base"/);
    assert.deepEqual(readFileSync(join(targetPath, 'models.local.json')), modelsLocalFixture);
    assert.equal(readFileSync(join(targetPath, 'AGENTS.md'), 'utf8'), 'base instructions\n');
    assert.equal(readFileSync(join(targetPath, 'agents', 'reviewer.toml'), 'utf8'), 'base agent\n');
    assert.doesNotMatch(result.stdout, /Installation diff:|diff --git|Binary files/);

    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    const backupVersions = readdirSync(backupRoot);
    assert.equal(backupVersions.length, 1);
    assert.deepEqual(
      readFileSync(join(backupRoot, backupVersions[0], 'models.local.json')),
      originalModelsLocal
    );
  });
});

test('DryRun prints actual managed file diffs without modifying the target or creating a backup', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalFiles = {
      config: Buffer.from([
        'model = "old"',
        `[plugins."${rolloverPluginId}"]`,
        'enabled = true',
        `[hooks.state."${rolloverHook}"]`,
        'enabled = false',
        'trusted_hash = "old-rollover"',
        ''
      ].join('\n'), 'utf8'),
      modelsLocal: Buffer.from('\uFEFF{\r\n  "models": ["old"]\r\n}\r\n', 'utf8'),
      agents: Buffer.from('old instructions\n', 'utf8'),
      agent: Buffer.from('old agent\n', 'utf8')
    };
    mkdirSync(join(targetPath, 'agents'), { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), originalFiles.config);
    writeFileSync(join(targetPath, 'models.local.json'), originalFiles.modelsLocal);
    writeFileSync(join(targetPath, 'AGENTS.md'), originalFiles.agents);
    writeFileSync(join(targetPath, 'agents', 'reviewer.toml'), originalFiles.agent);

    const result = runInstaller(localPath, targetPath, ['-DryRun']);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /^(?:diff --git|--- |@@ )/m);
    assert.match(result.stdout, /config\.toml/);
    assert.match(result.stdout, /^models\.local\.json: differs$/m);
    assert.match(result.stdout, /AGENTS\.md/);
    assert.match(result.stdout, /agents[\\/]reviewer\.toml/);
    assert.match(result.stdout, /-model = "old"/);
    assert.match(result.stdout, /\+model = "base"/);
    const diffLines = result.stdout.split(/\r?\n/);
    assert.ok(diffLines.includes(`-[plugins."${rolloverPluginId}"]`));
    assert.ok(diffLines.includes(`-[hooks.state."${rolloverHook}"]`));
    assert.ok(diffLines.includes('-trusted_hash = "old-rollover"'));
    assert.ok(result.stdout.includes('+' + TOML.stringify({ model_catalog_json: join(targetPath, 'models.local.json') }).trimEnd()));
    assert.doesNotMatch(result.stdout, /model_catalog_json.*codex-home-config-dry-run-/);
    assert.doesNotMatch(result.stdout, /^(?:diff --git .*models\.local\.json|--- .*models\.local\.json|\+\+\+ .*models\.local\.json)$/m);
    assert.doesNotMatch(result.stdout, /^[+-]\s+"models":/m);
    assert.match(result.stdout, /-old instructions/);
    assert.match(result.stdout, /\+base instructions/);
    assert.match(result.stdout, /-old agent/);
    assert.match(result.stdout, /\+base agent/);
    assert.doesNotMatch(result.stdout, /\[codex-home-config\]\s+(?:Checking Node\.js runtime|Using Node\.js runtime|Preparing repository snapshot|Using local repository snapshot|Dry run enabled|Installing |Normalizing temporary config\.toml)/);
    assert.doesNotMatch(result.stdout, /^(?:Install source commit:|Installed |Removed )/m);

    assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalFiles.config);
    assert.deepEqual(readFileSync(join(targetPath, 'models.local.json')), originalFiles.modelsLocal);
    assert.deepEqual(readFileSync(join(targetPath, 'AGENTS.md')), originalFiles.agents);
    assert.deepEqual(readFileSync(join(targetPath, 'agents', 'reviewer.toml')), originalFiles.agent);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('DryRun supports the GUI dynamic ScriptBlock invocation without script-scoped target state', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const originalConfig = Buffer.from('model = "old"\n', 'utf8');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), originalConfig);

    const result = runInstallerFromDynamicScriptBlock(localPath, targetPath, ['-DryRun']);

    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /config\.toml/);
    assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('DryRun reports only whether models.local.json differs', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    mkdirSync(join(targetPath, 'agents'), { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), TOML.stringify({
      model: 'base',
      model_catalog_json: join(targetPath, 'models.local.json')
    }), 'utf8');
    writeFileSync(join(targetPath, 'models.local.json'), '{\n  "models": ["private-model"]\n}\n', 'utf8');
    writeFileSync(join(targetPath, 'AGENTS.md'), 'base instructions\n', 'utf8');
    writeFileSync(join(targetPath, 'agents', 'reviewer.toml'), 'base agent\n', 'utf8');

    const result = runInstaller(localPath, targetPath, ['-DryRun']);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /^models\.local\.json: differs$/m);
    assert.doesNotMatch(result.stdout, /private-model|^diff --git |^--- |^\+\+\+ |No differences would be applied\./m);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('DryRun ignores large unrelated target files outside the managed installation scope', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const sessionsPath = join(targetPath, 'sessions');
    const unrelatedPath = join(sessionsPath, 'unrelated.bin');
    const originalConfig = Buffer.from('model = "old"\n', 'utf8');
    const originalUnrelatedFile = Buffer.alloc(1024 * 1024, 0xA5);
    mkdirSync(sessionsPath, { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), originalConfig);
    writeFileSync(unrelatedPath, originalUnrelatedFile);

    const result = runInstaller(localPath, targetPath, ['-DryRun']);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /config\.toml/);
    assert.doesNotMatch(result.stdout, /sessions[\\/]unrelated\.bin|unrelated\.bin/i);
    assert.deepEqual(readFileSync(join(targetPath, 'config.toml')), originalConfig);
    assert.deepEqual(readFileSync(unrelatedPath), originalUnrelatedFile);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('DryRun hides TOML serializer-only node_repl changes while showing managed config changes', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    mkdirSync(join(targetPath, 'agents'), { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), [
      'model = "old"',
      "node_repl='node'",
      ''
    ].join('\n'), 'utf8');
    writeFileSync(join(targetPath, 'models.local.json'), modelsLocalFixture);
    writeFileSync(join(targetPath, 'AGENTS.md'), 'base instructions\n', 'utf8');
    writeFileSync(join(targetPath, 'agents', 'reviewer.toml'), 'base agent\n', 'utf8');

    const result = runInstaller(localPath, targetPath, ['-DryRun']);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /-model = "old"/);
    assert.match(result.stdout, /\+model = "base"/);
    assert.doesNotMatch(result.stdout, /^[+-]\s*node_repl\s*=/m);
  });
});

test('DryRun reports when the target already matches the managed snapshot', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    mkdirSync(join(targetPath, 'agents'), { recursive: true });
    writeFileSync(join(targetPath, 'config.toml'), TOML.stringify({
      model: 'base',
      model_catalog_json: join(targetPath, 'models.local.json')
    }), 'utf8');
    writeFileSync(join(targetPath, 'models.local.json'), modelsLocalFixture);
    writeFileSync(join(targetPath, 'AGENTS.md'), 'base instructions\n', 'utf8');
    writeFileSync(join(targetPath, 'agents', 'reviewer.toml'), 'base agent\n', 'utf8');

    const result = runInstaller(localPath, targetPath, ['-DryRun']);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /No changes|No differences|No diff/i);
    assert.doesNotMatch(result.stdout, /^diff --git /m);
    assert.ok(!existsSync(join(targetPath, 'sync_codex-home-config_backup')));
  });
});

test('sync removes rollover entries and local model limits from the snapshot and preserves the source file', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const sourcePath = join(tempDir, 'source');
    const sourceConfigPath = join(sourcePath, 'config.toml');
    const managedConfigPath = join(localPath, 'managed', 'config.toml');
    const marketplace = { source_type: 'git', source: 'https://github.com/jiangxiaoxu/jxx-codex-plugins.git' };
    const originalConfig = TOML.stringify({
      model_context_window: 500_000,
      model_auto_compact_token_limit: 400_000,
      marketplaces: { 'jxx-codex-plugins': marketplace },
      plugins: { [rolloverPluginId]: { enabled: true } },
      hooks: { state: { [rolloverHook]: { enabled: false, trusted_hash: 'old-rollover' } } }
    });
    mkdirSync(sourcePath);
    writeFileSync(sourceConfigPath, originalConfig);
    writeFileSync(managedConfigPath, originalConfig);
    commitAll(localPath, 'Prepare old managed plugin configuration');

    const result = runSync(localPath, sourcePath, ['-Components', 'Config']);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.deepEqual(TOML.parse(readFileSync(managedConfigPath, 'utf8')), {
      marketplaces: { 'jxx-codex-plugins': marketplace }
    });
    assert.equal(readFileSync(sourceConfigPath, 'utf8'), originalConfig);
  });
});

test('sync splits multi-agent overrides and retains both fragments when syncing a slim home', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const sourcePath = join(tempDir, 'source');
    const managed = join(localPath, 'managed');
    const configFragment = join(managed, 'config-multi-agent.toml');
    const agentsFragment = join(managed, 'AGENTS-multi-agent.md');
    const multiAgent = { max_concurrent_threads_per_session: 8 };
    const scheduling = '## Agent 协作\n\nschedule tasks\n\n### Board 协作\n\nmore instructions\n';
    const legacy = '## 子代理协作\n\nprevious section\n\n## 子代理调度\n\nlegacy section\n';
    const args = ['-Components', 'Config', 'AgentFile'];
    writeFileSync(join(managed, 'config.toml'), '[features]\nunified_exec = false\n');
    commitAll(localPath, 'Manage features in the base snapshot');
    mkdirSync(sourcePath);
    writeFileSync(join(sourcePath, 'config.toml'), TOML.stringify({
      features: { unified_exec: true, multi_agent_v2: multiAgent }
    }));
    writeFileSync(join(sourcePath, 'AGENTS.md'), ('base\n\n' + scheduling + '\n' + legacy).replaceAll('\n', '\r\n'));
    const full = runSync(localPath, sourcePath, args);
    assert.equal(full.status, 0, full.stdout + full.stderr);
    assert.deepEqual(TOML.parse(readFileSync(join(managed, 'config.toml'), 'utf8')).features, { unified_exec: true });
    assert.equal(readFileSync(join(managed, 'AGENTS.md'), 'utf8'), 'base\n\n' + legacy);
    const config = readFileSync(configFragment, 'utf8');
    const instructions = readFileSync(agentsFragment, 'utf8');
    assert.deepEqual(TOML.parse(config), { features: { multi_agent_v2: multiAgent } });
    assert.equal(instructions.trimEnd(), scheduling.trimEnd());
    commitAll(localPath, 'Sync full home');

    writeFileSync(join(sourcePath, 'config.toml'), '[features]\nunified_exec = false\n');
    writeFileSync(join(sourcePath, 'AGENTS.md'), 'updated\n\n' + legacy);
    const slim = runSync(localPath, sourcePath, args);
    assert.equal(slim.status, 0, slim.stdout + slim.stderr);
    assert.deepEqual(TOML.parse(readFileSync(join(managed, 'config.toml'), 'utf8')).features, { unified_exec: false });
    assert.equal(readFileSync(join(managed, 'AGENTS.md'), 'utf8'), 'updated\n\n' + legacy);
    assert.equal(readFileSync(configFragment, 'utf8'), config);
    assert.equal(readFileSync(agentsFragment, 'utf8'), instructions);
  });
});

test('sync updates the thread-memory fragment only when the source enables the plugin and defines token_budget', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const sourcePath = join(tempDir, 'source');
    const sourceConfigPath = join(sourcePath, 'config.toml');
    const managedConfigPath = join(localPath, 'managed', 'config.toml');
    const fragmentPath = join(localPath, 'managed', 'config-thread-memory.toml');
    const originalFragment = Buffer.from('# existing fragment\r\n[features.token_budget]\r\nenabled = false\r\n', 'utf8');
    const tokenBudget = { enabled: true, thresholds: { reminder: 334800 } };
    mkdirSync(sourcePath);
    writeFileSync(managedConfigPath, TOML.stringify({
      features: { unified_exec: false }
    }), 'utf8');
    writeFileSync(fragmentPath, originalFragment);
    commitAll(localPath, 'Publish split config snapshot');

    for (const [name, enabled, unifiedExec] of [
      ['plugin disabled', false, true],
      ['plugin enabled', true, false]
    ]) {
      const originalConfig = TOML.stringify({
        features: { unified_exec: unifiedExec, token_budget: tokenBudget },
        plugins: { [threadMemoryId]: { enabled } }
      });
      writeFileSync(sourceConfigPath, originalConfig, 'utf8');
      const result = runSync(localPath, sourcePath, ['-Components', 'Config']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(TOML.parse(readFileSync(managedConfigPath, 'utf8')), {
        features: { unified_exec: unifiedExec }
      }, name);
      if (enabled) {
        assert.deepEqual(TOML.parse(readFileSync(fragmentPath, 'utf8')), {
          features: { token_budget: tokenBudget }
        }, name);
      } else {
        assert.deepEqual(readFileSync(fragmentPath), originalFragment, name);
      }
      assert.equal(readFileSync(sourceConfigPath, 'utf8'), originalConfig, name);
      commitAll(localPath, `Sync ${name}`);
    }
  });
});

for (const [accepted, outcome] of ['working tree only', 'local commit only', 'main only', 'main and release'].entries()) {
  test(`sync confirmation leaves changes on ${outcome}`, { skip: !hasPwsh }, () => {
    withTempDir((tempDir) => {
      const { localPath } = createLocalRepository(tempDir);
      const remotePath = join(tempDir, 'remote.git');
      const initial = run('git', ['rev-parse', 'HEAD'], localPath).stdout.trim();
      run('git', ['push', 'origin', 'HEAD:refs/heads/release'], localPath);
      run('git', ['config', 'user.name', 'Sync Test'], localPath);
      run('git', ['config', 'user.email', 'sync-test@example.invalid'], localPath);
      const sourcePath = join(tempDir, 'source');
      mkdirSync(sourcePath);
      writeFileSync(join(sourcePath, 'models.local.json'), '{"models":["updated"]}\n');

      // Redirected input declines any prompt for which the test does not supply an answer.
      const commandPrefix = [
        `$global:answersLeft = ${accepted}`,
        'function Confirm-TestStep { param($Prompt)',
        'Write-Host "$Prompt $(git rev-parse HEAD) $(git rev-parse origin/main)"',
        '$global:answersLeft--; return $global:answersLeft -ge 0 }',
        ...(accepted >= 1 ? ['Set-Alias Read-YesOrEnterChoice Confirm-TestStep'] : []),
        ...(accepted >= 3 ? ['Set-Alias Read-EnterAcceptChoice Confirm-TestStep'] : [])
      ].join('; ');
      const result = runSync(localPath, sourcePath, ['-Components', 'ModelsLocalFile'], { commandPrefix });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const head = run('git', ['rev-parse', 'HEAD'], localPath).stdout.trim();
      assert.equal(head !== initial, accepted >= 1);
      assert.equal(run('git', ['rev-parse', 'refs/heads/main'], remotePath).stdout.trim(), accepted >= 2 ? head : initial);
      assert.equal(run('git', ['rev-parse', 'refs/heads/release'], remotePath).stdout.trim(), accepted >= 3 ? head : initial);
      if (accepted === 3) {
        assert.ok(result.stdout.includes(`Commit these changes locally? ${initial} ${initial}`));
        assert.ok(result.stdout.includes(`Push this commit to origin/main? ${head} ${initial}`));
        assert.ok(result.stdout.includes(`Also publish this same commit to origin/release? ${head} ${head}`));
      }
      const status = run('git', ['status', '--porcelain'], localPath).stdout;
      if (accepted === 0) {
        assert.match(status, /^ M managed\/models\.local\.json$/m);
      } else {
        assert.equal(status.trim(), '');
        assert.equal(run('git', ['show', 'HEAD:managed/models.local.json'], localPath).stdout.trim(), '{"models":["updated"]}');
      }
    });
  });
}

test('sync relaunch preserves source, repository, and component parameters after a pull', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath, seedPath } = createLocalRepository(tempDir);
    const sourcePath = join(tempDir, 'source');
    const capturePath = join(tempDir, 'relaunch-parameters.json');
    mkdirSync(sourcePath, { recursive: true });
    writeFileSync(join(sourcePath, 'models.local.json'), modelsLocalFixture);

    writeFileSync(
      join(seedPath, 'sync-codex-home-config-repo.ps1'),
      instrumentExecutionPolicy(readFileSync(syncScriptPath, 'utf8')),
      'utf8'
    );
    commitAll(seedPath, 'Add sync script to repository snapshot');
    run('git', ['push'], seedPath);

    const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
    writeFileSync(join(seedPath, 'sync-codex-home-config-repo.ps1'), [
      '[CmdletBinding()]',
      'param(',
      '  [string]$SourceCodexPath = "",',
      '  [string]$RepoPath = "",',
      '  [string]$RepoUrl = "",',
      '  [string]$CommitMessage = "",',
      '  [ValidateSet("Config", "ModelsLocalFile", "AgentFile", "AgentFolder", "Skill")]',
      '  [string[]]$Components = @("Config", "ModelsLocalFile", "AgentFile", "AgentFolder", "Skill"),',
      '  [switch]$SkipInitialPull',
      ')',
      "[ordered]@{ SourceCodexPath = \$SourceCodexPath; RepoPath = \$RepoPath; Components = @(\$Components); SkipInitialPull = [bool]\$SkipInitialPull } | ConvertTo-Json -Compress | Set-Content -LiteralPath " + quotePowerShell(capturePath) + " -Encoding utf8"
    ].join('\n'), 'utf8');
    commitAll(seedPath, 'Update sync script relaunch probe');
    run('git', ['push'], seedPath);

    const result = runSync(localPath, sourcePath, ['-Components', 'ModelsLocalFile'], { skipInitialPull: false });
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(result.stdout, /relaunching latest sync script/i);

    const relaunchParameters = JSON.parse(readFileSync(capturePath, 'utf8'));
    assert.equal(relaunchParameters.SourceCodexPath, sourcePath);
    assert.equal(relaunchParameters.RepoPath, localPath);
    assert.deepEqual(relaunchParameters.Components, ['ModelsLocalFile']);
    assert.equal(relaunchParameters.SkipInitialPull, true);
  });
});

test('Windows PowerShell bootstrap preserves multi-value relaunch parameters', { skip: !hasWindowsPowerShell || !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const remotePath = join(tempDir, 'remote.git');
    run('git', ['remote', 'set-url', 'origin', join(tempDir, 'missing-remote.git')], localPath);
    run('git', ['remote', 'set-url', '--push', 'origin', remotePath], localPath);
    writeFileSync(join(localPath, 'managed', 'config.toml'), '[features]\nunified_exec = false\n', 'utf8');
    commitAll(localPath, 'Prepare bootstrap parameter probe');

    const sourcePath = join(tempDir, 'source');
    const sourceModelsLocal = Buffer.from('\uFEFF{\r\n  "models": ["bootstrap"]\r\n}\r\n', 'utf8');
    mkdirSync(sourcePath, { recursive: true });
    writeFileSync(join(sourcePath, 'config.toml'), '[features]\nunified_exec = true\n', 'utf8');
    writeFileSync(join(sourcePath, 'models.local.json'), sourceModelsLocal);

    const result = runSyncFromWindowsPowerShell(
      localPath,
      sourcePath,
      ['Config', 'ModelsLocalFile'],
      { skipInitialPull: true }
    );
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
    assert.match(readFileSync(join(localPath, 'managed', 'config.toml'), 'utf8'), /unified_exec = true/);
    assert.deepEqual(readFileSync(join(localPath, 'managed', 'models.local.json')), sourceModelsLocal);
  });
});

test('default installation preserves local apps and protected feature values while backing up config.toml unchanged', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(localPath, 'managed', 'config.toml'), [
      '[features]',
      'unified_exec = true',
      ''
    ].join('\n'), 'utf8');
    commitAll(localPath, 'Use managed config for local-only test');
    const originalConfig = [
      '[apps._default]',
      'enabled = false',
      '',
      '[features]',
      'workspace_dependencies = false',
      'apps = false',
      'local_before_update = true',
      ''
    ].join('\n');
    writeFileSync(join(targetPath, 'config.toml'), originalConfig, 'utf8');

    const result = runInstaller(localPath, targetPath);
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));

    const installedConfig = readFileSync(join(targetPath, 'config.toml'), 'utf8');
    assert.match(installedConfig, /\[apps\._default\][\s\S]*enabled = false/);
    assert.match(installedConfig, /workspace_dependencies = false/);
    assert.match(installedConfig, /apps = false/);
    assert.match(installedConfig, /unified_exec = true/);

    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    const backupVersions = readdirSync(backupRoot);
    assert.equal(backupVersions.length, 1);
    const backupConfig = readFileSync(join(backupRoot, backupVersions[0], 'config.toml'), 'utf8');
    assert.equal(backupConfig, originalConfig);
  });
});

test('default installation can update a config.toml with an unchanged managed nested table twice', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const managedConfig = [
      '[features]',
      'unified_exec = true',
      '',
      '[features.current_time_reminder]',
      'enabled = true',
      'clock_source = "system"',
      ''
    ].join('\n');
    const targetConfig = [
      '[features]',
      'unified_exec = false',
      'apps = false',
      '',
      '[features.current_time_reminder]',
      'enabled = true',
      'clock_source = "system"',
      ''
    ].join('\n');

    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(localPath, 'managed', 'config.toml'), managedConfig, 'utf8');
    commitAll(localPath, 'Use repeatable managed config test fixture');
    writeFileSync(join(targetPath, 'config.toml'), targetConfig, 'utf8');

    const firstResult = runInstaller(localPath, targetPath);
    assert.equal(firstResult.status, 0, [firstResult.stdout, firstResult.stderr].filter(Boolean).join('\n'));
    const firstInstalledConfig = TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8'));
    assert.deepStrictEqual(firstInstalledConfig.features, {
      unified_exec: true,
      apps: false,
      current_time_reminder: {
        enabled: true,
        clock_source: 'system'
      }
    });

    const secondResult = runInstaller(localPath, targetPath);
    assert.equal(secondResult.status, 0, [secondResult.stdout, secondResult.stderr].filter(Boolean).join('\n'));
    assert.deepStrictEqual(
      TOML.parse(readFileSync(join(targetPath, 'config.toml'), 'utf8')),
      firstInstalledConfig
    );
  });
});

test('default installation merges mixed inline MCP while preserving its backup', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const targetConfigPath = join(targetPath, 'config.toml');
    const targetConfig = Buffer.from(
      "mcp_servers = { managed = { command = 'stale.exe' }, node_repl = { command = 'node-repl.exe' } }\r\n",
      'utf8'
    );

    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(localPath, 'managed', 'config.toml'), '[mcp_servers.managed]\ncommand = "managed.exe"\n', 'utf8');
    commitAll(localPath, 'Use mixed inline MCP semantic guard fixture');
    writeFileSync(targetConfigPath, targetConfig);

    const result = runInstaller(localPath, targetPath);
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    assert.equal(result.status, 0, output);
    const installed = TOML.parse(readFileSync(targetConfigPath, 'utf8'));
    assert.equal(installed.mcp_servers.managed.command, 'managed.exe');
    assert.equal(installed.mcp_servers.node_repl.command, 'node-repl.exe');
    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    const [backup] = readdirSync(backupRoot);
    assert.deepStrictEqual(readFileSync(join(backupRoot, backup, 'config.toml')), targetConfig);
  });
});

test('installer and sync keep pull and confirmation behavior', () => {
  const installer = readFileSync(installerPath, 'utf8');
  const syncScript = readFileSync(syncScriptPath, 'utf8');

  assert.match(syncScript, /\[ValidateSet\([^)]*'ModelsLocalFile'/);
  assert.match(installer, /function\s+Invoke-LocalRepositoryPull\b/);
  assert.match(installer, /pull\s+--rebase\s+origin/);
  assert.match(installer, /\[switch\]\s*\$DryRun\b/);
  assert.ok(installer.indexOf('Invoke-LocalRepositoryPull') < installer.indexOf('Install-Snapshot'));
  assert.doesNotMatch(syncScript, /Write-PendingRepositoryDiff|diff\s+--no-index|Tracked file diff|Untracked file diffs/);
  assert.match(syncScript, /Read-YesOrEnterChoice -Prompt 'Commit these changes locally\?'/);
  assert.match(syncScript, /Read-YesOrEnterChoice -Prompt "Push this commit to origin\/\$\{mainBranch\}\?"/);
  assert.match(syncScript, /Read-EnterAcceptChoice -Prompt "Also publish this same commit to origin\/\$\{releaseBranch\}\?"/);
});


test('installation preserves an existing backup from the same second', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const targetPath = join(tempDir, 'target');
    const backupRoot = join(targetPath, 'sync_codex-home-config_backup');
    const existingBackup = join(backupRoot, '20261014_133359');
    mkdirSync(existingBackup, { recursive: true });
    writeFileSync(join(existingBackup, 'config.toml'), 'model = "older"\n');
    writeFileSync(join(targetPath, 'config.toml'), 'model = "before-install"\n');
    const result = runInstaller(localPath, targetPath, [], {
      commandPrefix: "function Get-Date { param($Format) return '20261014_133359' }"
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(join(existingBackup, 'config.toml'), 'utf8'), 'model = "older"\n');
    const backups = readdirSync(backupRoot);
    assert.equal(backups.length, 2);
    const newBackup = backups.find((name) => name !== '20261014_133359');
    assert.equal(readFileSync(join(backupRoot, newBackup, 'config.toml'), 'utf8'), 'model = "before-install"\n');
  });
});


test('DryRun and installation remove the auto-compact limit and preserve the local context window only in slim mode', { skip: !hasPwsh }, () => {
  withTempDir((tempDir) => {
    const { localPath } = createLocalRepository(tempDir);
    const contextLine = '"model_context_window"  = 500_000 # local window';
    const original = [
      'model = "base"',
      contextLine,
      'model_auto_compact_token_limit = 400_000',
      '[notice.model_migrations]',
      'old = "new"',
      ''
    ].join('\n');
    for (const slim of [false, true]) {
      const args = slim ? ['-Slim'] : [];
      const targetPath = join(tempDir, slim ? 'slim' : 'full');
      const configPath = join(targetPath, 'config.toml');
      mkdirSync(targetPath);
      writeFileSync(configPath, original);

      const preview = runInstaller(localPath, targetPath, ['-DryRun', ...args]);
      assert.equal(preview.status, 0, preview.stdout + preview.stderr);
      assert.match(preview.stdout, /^-model_auto_compact_token_limit = 400_000$/m);
      assert.match(preview.stdout, /-old = "new"/);
      if (slim) {
        assert.doesNotMatch(preview.stdout, /^[+-].*model_context_window/m);
      } else {
        assert.ok(preview.stdout.includes('-' + contextLine));
      }
      assert.equal(readFileSync(configPath, 'utf8'), original);

      const result = runInstaller(localPath, targetPath, args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const installed = readFileSync(configPath, 'utf8');
      const config = TOML.parse(installed);
      assert.ok(!Object.hasOwn(config, 'model_auto_compact_token_limit'));
      assert.equal(config.model_context_window, slim ? 500_000 : undefined);
      assert.equal(installed.split(/\r?\n/).includes(contextLine), slim);
    }
  });
});
