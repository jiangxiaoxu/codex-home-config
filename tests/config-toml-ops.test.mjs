import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildMergeInstallConfig,
  buildMergeInstallTomlContent,
  buildPublishedSyncConfig,
  configTomlPolicy,
  orderTopLevelKeys,
  readTomlSnapshot,
  writeValidatedTomlContent
} = require('../tools/config-toml-ops.cjs');
const TOML = require('@iarna/toml');
const { parseTOML } = require('toml-eslint-parser');
const rolloverPluginId = 'context-window-rollover-reminder@jxx-codex-plugins';
const threadMemoryPluginId = 'thread-memory@jxx-codex-plugins';
const threadMemoryFragment = 'config-thread-memory.toml';
const multiAgentFragment = 'config-multi-agent.toml';
const tokenBudgetTablePattern = /^[ \t]*\[features\.token_budget\][ \t]*(?:#.*)?\r?$/m;
const rolloverHook = `${rolloverPluginId}:hooks/hooks.json:post_tool_use:0:0`;
const secondRolloverHook = `${rolloverPluginId}:hooks/hooks.json:session_start:1:0`;

function withTempDir(callback) {
  const tempDir = mkdtempSync(join(tmpdir(), 'codex-home-config-test-'));
  try {
    writeFileSync(join(tempDir, threadMemoryFragment), '', 'utf8');
    writeFileSync(join(tempDir, multiAgentFragment), '', 'utf8');
    callback(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test('publish-sync filters plugins and hook trust to the managed snapshot and removes rollover entries', () => {
  const previewPluginId = `${rolloverPluginId}-preview`;
  const hookKey = `${previewPluginId}:hooks/hooks.json:post_tool_use:0:0`;
  const managedConfig = {
    marketplaces: { public: { source_type: 'git', source: 'old' } },
    plugins: { [previewPluginId]: { enabled: true }, [rolloverPluginId]: { enabled: true } },
    hooks: {
      state: {
        [hookKey]: { trusted_hash: 'old' },
        [rolloverHook]: { enabled: true, trusted_hash: 'old-rollover' },
        [secondRolloverHook]: { enabled: false }
      }
    }
  };
  const localConfig = {
    marketplaces: { private: { source: 'private' }, public: { source_type: 'git', source: 'new' } },
    plugins: {
      'private@private': { enabled: true },
      [previewPluginId]: { enabled: false },
      [rolloverPluginId]: { enabled: true }
    },
    hooks: {
      enabled: false,
      state: {
        unrelated: { trusted_hash: 'private' },
        [hookKey]: { enabled: false, trusted_hash: 'new', local_setting: 1 },
        [rolloverHook]: { enabled: false, trusted_hash: 'new-rollover' },
        [secondRolloverHook]: { enabled: true }
      }
    }
  };
  assert.deepStrictEqual(buildPublishedSyncConfig(localConfig, managedConfig), {
    marketplaces: { public: { source_type: 'git', source: 'new' } },
    plugins: { [previewPluginId]: { enabled: false } },
    hooks: { state: { [hookKey]: { trusted_hash: 'new' } } }
  });
});

test('publish-sync and merge-install omit tables that only contained rollover entries', () => {
  const expected = { state: 'unrelated top-level setting' };
  const config = {
    ...expected,
    plugins: { [rolloverPluginId]: { enabled: true } },
    hooks: { state: { [rolloverHook]: { trusted_hash: 'old-rollover' } } }
  };
  const originalConfig = structuredClone(config);
  assert.deepStrictEqual(buildPublishedSyncConfig(config, config), expected);
  assert.deepStrictEqual(buildMergeInstallConfig(config, {}), expected);
  assert.deepStrictEqual(buildMergeInstallConfig({}, config), expected);
  assert.deepStrictEqual(config, originalConfig);
});

test('publish-sync does not keep retired tables on the allowlist when only unrelated local entries remain', () => {
  const managedConfig = {
    plugins: { [rolloverPluginId]: { enabled: true } },
    hooks: { state: { [rolloverHook]: { trusted_hash: 'old' } } }
  };
  const localConfig = {
    plugins: { 'local@market': { enabled: true } },
    hooks: { state: { local: { trusted_hash: 'local' } } }
  };

  assert.deepStrictEqual(buildPublishedSyncConfig(localConfig, managedConfig), {});
});

test('merge-install CLI removes rollover sections while preserving other plugin configuration and hook trust', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const hookKey = `${rolloverPluginId}-preview:hooks/hooks.json:post_tool_use:0:0`;
    const preservedBlocks = [
      "[marketplaces.private]\r\nsource = 'private' # local marketplace\r\n",
      "[plugins.'private@private']\r\nenabled = false # local plugin\r\n",
      "[hooks]\r\nenabled = false # global hook setting\r\n",
      "[hooks.state.unrelated]\r\ntrusted_hash = 'private' # local trust\r\n"
    ];
    writeFileSync(sourcePath, [
      '[marketplaces.public]', 'source_type = "git"', 'source = "new"',
      '[plugins."reminder@public"]', 'enabled = true',
      `[plugins."${rolloverPluginId}"]`, 'enabled = true',
      `[hooks.state."${hookKey}"]`, 'trusted_hash = "new"',
      `[hooks.state."${rolloverHook}"]`, 'trusted_hash = "old-managed-trust"', ''
    ].join('\n'), 'utf8');
    const localHookField = 'enabled = false # retain explicit local hook state\r\n';
    writeFileSync(targetPath, [
      '[marketplaces.public]\r\nsource_type = "git"\r\nsource = "old"\r\n',
      preservedBlocks[0],
      '[plugins."reminder@public"]\r\nenabled = false\r\n',
      preservedBlocks[1],
      `  [plugins.'${rolloverPluginId}']\r\nenabled = false\r\n`,
      preservedBlocks[2],
      `[hooks.state."${hookKey}"]\r\ntrusted_hash = "old"\r\n${localHookField}`,
      `[hooks.state.'${secondRolloverHook}']\r\nenabled = false\r\n`,
      preservedBlocks[3]
    ].join('\r\n'), 'utf8');
    const args = ['tools/config-toml-ops.cjs', 'merge-install', '--source', sourcePath, '--target', targetPath, '--output', outputPath];
    const result = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    for (const block of [...preservedBlocks, localHookField]) {
      assert.ok(outputText.includes(block), `Local source text must remain unchanged: ${block}`);
    }
    assert.doesNotMatch(outputText, /^ +\[hooks\]/m);
    const outputConfig = TOML.parse(outputText);
    assert.equal(outputConfig.marketplaces.public.source, 'new');
    assert.equal(outputConfig.plugins['reminder@public'].enabled, true);
    assert.equal(Object.hasOwn(outputConfig.plugins, rolloverPluginId), false);
    assert.deepStrictEqual(outputConfig.hooks.state[hookKey], { trusted_hash: 'new', enabled: false });
    assert.equal(Object.hasOwn(outputConfig.hooks.state, rolloverHook), false);
    assert.equal(Object.hasOwn(outputConfig.hooks.state, secondRolloverHook), false);
    writeFileSync(targetPath, outputText, 'utf8');
    const secondResult = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(secondResult.status, 0, secondResult.stderr);
    assert.equal(readFileSync(outputPath, 'utf8'), outputText);
  });
});

for (const [syntax, targetLines, expectedLines] of [
  ['inline tables', [
    `plugins = { '${rolloverPluginId}' = { enabled = true }, 'local@market' = { enabled = false } } # local plugins`,
    `hooks = { enabled = false, state = { a = { enabled = true }, '${rolloverHook}' = { enabled = false, trusted_hash = 'rollover' }, z = { trusted_hash = 'keep' } } } # local hook state`
  ], [
    "plugins = { 'local@market' = { enabled = false } } # local plugins",
    "hooks = { enabled = false, state = { a = { enabled = true }, z = { trusted_hash = 'keep' } } } # local hook state"
  ]],
  ['an inline table inside a section', [
    '[hooks] # local hook settings',
    'enabled = false # local choice',
    `state = { '${rolloverHook}' = { trusted_hash = 'rollover' }, z = { trusted_hash = 'keep' } } # local hook state`
  ], [
    '[hooks] # local hook settings',
    'enabled = false # local choice',
    "state = { z = { trusted_hash = 'keep' } } # local hook state"
  ]],
  ['dotted keys', [
    `plugins.'${rolloverPluginId}'.enabled = true`,
    "plugins.'local@market'.enabled = false # local plugin",
    `hooks.state.'${rolloverHook}'.enabled = false`,
    `hooks.state.'${rolloverHook}'.trusted_hash = 'rollover'`,
    "hooks.state.z.trusted_hash = 'keep' # local trust"
  ], [
    "plugins.'local@market'.enabled = false # local plugin",
    "hooks.state.z.trusted_hash = 'keep' # local trust"
  ]]
]) {
  test(`merge-install removes target-only rollover entries from ${syntax}`, () => {
    const sourceConfig = {};
    const targetText = targetLines.join('\r\n') + '\r\n';
    const expectedText = expectedLines.join('\r\n') + '\r\n';
    const targetConfig = TOML.parse(targetText);
    const mergedConfig = buildMergeInstallConfig(sourceConfig, targetConfig);
    assert.deepStrictEqual(mergedConfig, TOML.parse(expectedText));
    const output = buildMergeInstallTomlContent({ sourceConfig, targetConfig, mergedConfig, targetText });
    assert.ok(output.startsWith(expectedText), output);
    assert.equal(output.slice(expectedText.length).trim(), '');
  });
}

test('merge-install preserves a local hook section when the snapshot only manages rollover hook state', () => {
  const sourceConfig = { hooks: { state: { [rolloverHook]: { trusted_hash: 'old-managed' } } } };
  const localSection = "[hooks.state.'keep'] # local hook\r\ntrusted_hash = 'keep'\r\n";
  const targetText = `${localSection}\r\n[hooks.state.'${rolloverHook}']\r\ntrusted_hash = 'old-local'\r\n`;
  const targetConfig = TOML.parse(targetText);
  const mergedConfig = buildMergeInstallConfig(sourceConfig, targetConfig);
  const expected = TOML.parse(localSection);
  assert.deepStrictEqual(mergedConfig, expected);
  const output = buildMergeInstallTomlContent({ sourceConfig, targetConfig, mergedConfig, targetText });
  assert.deepStrictEqual(TOML.parse(output), expected);
  assert.ok(output.includes(localSection), output);
});

test('merge-install switches multi_agent_v2 independently of token_budget and normalizes legacy forms', () => {
  withTempDir((tempDir) => {
    const source = join(tempDir, 'config.toml');
    const target = join(tempDir, 'target.toml');
    writeFileSync(source, 'approval_policy = "never"\n');
    writeFileSync(join(tempDir, multiAgentFragment), '[features.multi_agent_v2]\nenabled = true\n');
    writeFileSync(join(tempDir, threadMemoryFragment), '[features.token_budget]\nenabled = true\n');
    const plugin = '[plugins."' + threadMemoryPluginId + '"]\nenabled = true\n';
    const args = ['tools/config-toml-ops.cjs', 'merge-install', '--source', source, '--target', target, '--output', target];
    for (const legacy of [
      '[features]\nlocal = true\n[features.multi_agent_v2.child]\nold = 1\n',
      'features.local = true\nfeatures.multi_agent_v2.enabled = false\n',
      'features = { local = true, multi_agent_v2 = { enabled = true } }\n'
    ]) {
      writeFileSync(target, 'model_catalog_json = "custom.json" # custom\n' + legacy + plugin);
      for (const slim of [true, false, true, true]) {
        const options = slim ? ['--slim', '1'] : [];
        const result = spawnSync(process.execPath, [...args, ...options, '--model-catalog-json', 'models.local.json'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        const content = readFileSync(target, 'utf8');
        parseTOML(content);
        const expected = { local: true, token_budget: { enabled: true } };
        assert.equal(TOML.parse(content).model_catalog_json, slim ? undefined : 'models.local.json');
        if (!slim) {
          expected.multi_agent_v2 = { enabled: true };
          assert.match(content, /\[features\.multi_agent_v2\]/);
        }
        assert.deepStrictEqual(TOML.parse(content).features, expected);
      }
    }
  });
});

test('publish-sync extracts multi_agent_v2 and retains the previous fragment from a slim source', () => {
  withTempDir((tempDir) => {
    const managed = join(tempDir, 'config.toml');
    const local = join(tempDir, 'local.toml');
    const fragment = join(tempDir, multiAgentFragment);
    writeFileSync(managed, '[features]\nlocal = true\n');
    writeFileSync(fragment, '[features.multi_agent_v2]\nenabled = false\nlimit = 1\n');
    const args = ['tools/config-toml-ops.cjs', 'publish-sync', '--local', local, '--managed', managed, '--output', managed];
    writeFileSync(local, '[features.multi_agent_v2]\nlimit = 2\nenabled = true\n[features.multi_agent_v2.child]\nvalue = 3\n');
    const full = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(full.status, 0, full.stderr);
    assert.deepStrictEqual(TOML.parse(readFileSync(managed, 'utf8')), { features: {} });
    const published = readFileSync(fragment, 'utf8');
    assert.deepStrictEqual(TOML.parse(published), { features: { multi_agent_v2: { enabled: true, limit: 2, child: { value: 3 } } } });
    assert.ok(published.indexOf('enabled') < published.indexOf('limit'));
    for (const definition of ['', 'multi_agent_v2.enabled = false\n']) {
      writeFileSync(local, '[features]\nlocal = false\n' + definition);
      const slim = spawnSync(process.execPath, args, { encoding: 'utf8' });
      assert.equal(slim.status, 0, slim.stderr);
      assert.deepStrictEqual(TOML.parse(readFileSync(managed, 'utf8')), { features: { local: false } });
      assert.equal(readFileSync(fragment, 'utf8'), published);
    }
  });
});

test('merge-install CLI conditionally combines the thread-memory fragment with base features', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const tokenBudget = { enabled: true, reminder_threshold_tokens: 123, reminders: { active: true } };
    writeFileSync(sourcePath, '[features]\nruntime_metrics = true\n[features.other]\nenabled = true\n', 'utf8');
    writeFileSync(join(tempDir, threadMemoryFragment), TOML.stringify({ features: { token_budget: tokenBudget } }), 'utf8');

    const args = ['tools/config-toml-ops.cjs', 'merge-install', '--source', sourcePath, '--target', targetPath, '--output', outputPath];
    for (const enabled of [true, false, undefined, 'true']) {
      const pluginSection = enabled === undefined ? '' :
        `[plugins."${threadMemoryPluginId}"]\nenabled = ${JSON.stringify(enabled)} # local plugin setting\n`;
      const targetText = [
        '[features]', 'runtime_metrics = false', '',
        '[features.token_budget]', 'enabled = false', 'stale = true', '',
        '[features.token_budget.reminders]', 'active = false', 'stale = true', '',
        pluginSection
      ].join('\n');
      writeFileSync(targetPath, targetText, 'utf8');

      const result = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const outputText = readFileSync(outputPath, 'utf8');
      const output = TOML.parse(outputText);
      const expectedFeatures = { runtime_metrics: true, other: { enabled: true } };
      if (enabled === true) {
        expectedFeatures.token_budget = tokenBudget;
        assert.match(outputText, tokenBudgetTablePattern);
      }
      assert.deepStrictEqual(output.features, expectedFeatures);
      assert.deepStrictEqual(output.plugins, TOML.parse(targetText).plugins);
      assert.ok(outputText.includes(pluginSection), outputText);
    }
  });
});

test('merge-install updates only token_budget when the base does not manage features', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    writeFileSync(sourcePath, 'approval_policy = "never"\n', 'utf8');
    const preservedFeature = "local_feature = 'keep' # local setting\r\n";
    const targetText = [
      '[features]\r\n', preservedFeature,
      '[features.token_budget]\r\nenabled = true\r\n',
      '[features.token_budget.reminders]\r\nactive = true\r\n',
      `[plugins."${threadMemoryPluginId}"]\r\nenabled = true\r\n`
    ].join('\r\n');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    const args = ['tools/config-toml-ops.cjs', 'merge-install', '--source', sourcePath, '--target', targetPath, '--output', targetPath];

    for (const tokenBudget of [undefined, { enabled: false, reminder_threshold_tokens: 123 }]) {
      writeFileSync(targetPath, targetText, 'utf8');
      writeFileSync(fragmentPath, tokenBudget === undefined ? '' : TOML.stringify({ features: { token_budget: tokenBudget } }), 'utf8');
      const result = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const outputText = readFileSync(targetPath, 'utf8');
      const expectedFeatures = { local_feature: 'keep' };
      if (tokenBudget !== undefined) {
        expectedFeatures.token_budget = tokenBudget;
      }
      assert.deepStrictEqual(TOML.parse(outputText), {
        approval_policy: 'never', features: expectedFeatures, plugins: { [threadMemoryPluginId]: { enabled: true } }
      });
      assert.ok(outputText.includes(preservedFeature), outputText);
    }
  });
});

test('the managed thread-memory snapshot is installed idempotently over an explicit token_budget table', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(process.cwd(), 'managed', 'config.toml');
    const fragmentPath = join(process.cwd(), 'managed', threadMemoryFragment);
    const targetPath = join(tempDir, 'target.toml');
    const base = TOML.parse(readFileSync(sourcePath, 'utf8'));
    const fragment = TOML.parse(readFileSync(fragmentPath, 'utf8'));
    const multiAgent = TOML.parse(readFileSync(join(process.cwd(), 'managed', multiAgentFragment), 'utf8'));
    assert.equal(Object.hasOwn(base.features, 'multi_agent_v2'), false);
    assert.deepStrictEqual(Object.keys(multiAgent.features), ['multi_agent_v2']);
    assert.equal(Object.hasOwn(base.features, 'token_budget'), false);
    assert.deepStrictEqual(Object.keys(fragment), ['features']);
    assert.deepStrictEqual(Object.keys(fragment.features), ['token_budget']);
    assert.equal(typeof fragment.features.token_budget, 'object');
    assert.ok(Object.keys(fragment.features.token_budget).length > 0);

    const tokenBudget = fragment.features.token_budget;
    const nodeReplLine = "mcp_servers.node_repl.command = 'node-repl.exe' # local node_repl\r\n";
    const args = ['tools/config-toml-ops.cjs', 'merge-install', '--source', sourcePath, '--target', targetPath, '--output', targetPath];
    const equalLine = `enabled = ${tokenBudget.enabled} # matching managed value\r\n`;
    const targetText = nodeReplLine + '[features.token_budget]\r\n' + equalLine +
      `reminder_threshold_tokens = ${tokenBudget.reminder_threshold_tokens + 1}\r\n` +
      `[plugins."${threadMemoryPluginId}"]\r\nenabled = true\r\n`;
    parseTOML(targetText);
    writeFileSync(targetPath, targetText, 'utf8');
    const result = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const firstOutput = readFileSync(targetPath, 'utf8');
    parseTOML(firstOutput);
    const output = TOML.parse(firstOutput);
    assert.deepStrictEqual(output.features, { ...base.features, ...multiAgent.features, ...fragment.features });
    const featureTables = Object.keys(output.features).filter((name) => typeof output.features[name] === 'object');
    assert.equal(featureTables[0], 'multi_agent_v2');
    assert.equal(featureTables.at(-1), 'token_budget');
    assert.match(firstOutput, tokenBudgetTablePattern);
    assert.ok(firstOutput.includes(nodeReplLine), firstOutput);
    assert.ok(firstOutput.includes(equalLine), firstOutput);
    const secondResult = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(secondResult.status, 0, secondResult.stderr);
    assert.equal(readFileSync(targetPath, 'utf8'), firstOutput);
  });
});

test('merge-install normalizes alternate token_budget declarations and publish-sync ignores them', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    const separateOutputPath = join(tempDir, 'sync-output', 'config.toml');
    mkdirSync(dirname(separateOutputPath));
    const separateFragmentPath = join(dirname(separateOutputPath), threadMemoryFragment);
    const separateFragment = Buffer.from('# existing output fragment\r\n[features.token_budget]\r\nenabled = false\r\n', 'utf8');
    writeFileSync(separateFragmentPath, separateFragment);
    const invalidFragment = Buffer.from('[features.token_budget]\r\nenabled = \r\n', 'utf8');
    const managedBudget = { enabled: true, threshold: 123 };

    const rootDotted = 'features.token_budget.enabled = true # local\r\nfeatures.token_budget.threshold = 1_23\r\n';
    const tableDotted = "token_budget.enabled = false # local\r\ntoken_budget.reminder = 'keep'\r\n";
    const inline = "token_budget = { enabled = false, reminder = 'keep' }";
    const childOnly = '[features.token_budget.reminders] # local\r\nactive = false\r\n';
    for (const [definition, oldTokenText, enabled, syncOutputPath] of [
      ['features.runtime_metrics = false\r\n' + rootDotted, rootDotted, true, sourcePath],
      ['[features]\r\nruntime_metrics = false\r\n' + tableDotted, tableDotted, false, null],
      [`features = { runtime_metrics = false, ${inline} }\r\n`, inline, true, separateOutputPath],
      ['[features]\r\nruntime_metrics = false\r\n' + childOnly, childOnly, false, null]
    ]) {
      writeFileSync(sourcePath, '[features]\nruntime_metrics = true\n[features.other]\nenabled = true\n', 'utf8');
      writeFileSync(fragmentPath, TOML.stringify({ features: { token_budget: managedBudget } }), 'utf8');
      const targetText = definition + `[plugins."${threadMemoryPluginId}"]\r\nenabled = ${enabled}\r\n`;
      parseTOML(targetText);
      writeFileSync(targetPath, targetText, 'utf8');
      const expectedFeatures = { runtime_metrics: true, other: { enabled: true } };
      if (enabled) {
        expectedFeatures.token_budget = managedBudget;
      }

      const installTargets = syncOutputPath === sourcePath ? [targetPath, outputPath] : [targetPath];
      for (const installTarget of installTargets) {
        const result = spawnSync(process.execPath, [
          'tools/config-toml-ops.cjs', 'merge-install', '--source', sourcePath, '--target', installTarget, '--output', outputPath
        ], { cwd: process.cwd(), encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        const outputText = readFileSync(outputPath, 'utf8');
        parseTOML(outputText);
        assert.deepStrictEqual(TOML.parse(outputText).features, expectedFeatures);
        if (enabled) {
          assert.match(outputText, tokenBudgetTablePattern);
        } else {
          assert.doesNotMatch(outputText, tokenBudgetTablePattern);
        }
        assert.ok(!outputText.includes(oldTokenText), outputText);
        assert.doesNotMatch(outputText, /# local\b/);
      }

      if (syncOutputPath !== null) {
        writeFileSync(fragmentPath, invalidFragment);
        if (syncOutputPath === sourcePath) {
          const previousOutput = readFileSync(outputPath);
          const install = spawnSync(process.execPath, [
            'tools/config-toml-ops.cjs', 'merge-install', '--source', sourcePath, '--target', targetPath, '--output', outputPath
          ], { cwd: process.cwd(), encoding: 'utf8' });
          assert.notEqual(install.status, 0);
          assert.match(install.stderr, /config-thread-memory\.toml/);
          assert.deepStrictEqual(readFileSync(outputPath), previousOutput);
        }
        const result = spawnSync(process.execPath, [
          'tools/config-toml-ops.cjs', 'publish-sync', '--local', targetPath, '--managed', sourcePath, '--output', syncOutputPath
        ], { cwd: process.cwd(), encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.deepStrictEqual(TOML.parse(readFileSync(syncOutputPath, 'utf8')), { features: { runtime_metrics: false } });
        assert.deepStrictEqual(readFileSync(separateFragmentPath), separateFragment);
        assert.deepStrictEqual(readFileSync(fragmentPath), invalidFragment);
        assert.equal(readFileSync(targetPath, 'utf8'), targetText);
      }
    }

    const baseBefore = readFileSync(sourcePath);
    rmSync(fragmentPath);
    mkdirSync(fragmentPath);
    const invalidSnapshot = spawnSync(process.execPath, [
      'tools/config-toml-ops.cjs', 'publish-sync', '--local', targetPath, '--managed', sourcePath, '--output', sourcePath
    ], { cwd: process.cwd(), encoding: 'utf8' });
    assert.notEqual(invalidSnapshot.status, 0);
    assert.match(invalidSnapshot.stderr, /config-thread-memory\.toml/);
    assert.deepStrictEqual(readFileSync(sourcePath), baseBefore);
  });
});

test('install and sync generate an explicit token_budget table even when it is empty or contains only nested tables', () => {
  withTempDir((tempDir) => {
    const managedPath = join(tempDir, 'managed.toml');
    const targetPath = join(tempDir, 'target.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    writeFileSync(managedPath, 'approval_policy = "never"\n', 'utf8');
    const targetText = `features = { local_feature = 'keep' }\n[plugins."${threadMemoryPluginId}"]\nenabled = true\n`;

    for (const [fragmentText, tokenBudget] of [
      ['[features.token_budget]\n', {}],
      ['[features.token_budget]\n[features.token_budget.reminders]\nactive = true\n', { reminders: { active: true } }]
    ]) {
      writeFileSync(fragmentPath, fragmentText, 'utf8');
      writeFileSync(targetPath, targetText, 'utf8');
      const install = spawnSync(process.execPath, [
        'tools/config-toml-ops.cjs', 'merge-install', '--source', managedPath, '--target', targetPath, '--output', targetPath
      ], { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(install.status, 0, install.stderr);
      const installedText = readFileSync(targetPath, 'utf8');
      parseTOML(installedText);
      assert.match(installedText, tokenBudgetTablePattern);
      assert.deepStrictEqual(TOML.parse(installedText).features, { local_feature: 'keep', token_budget: tokenBudget });

      writeFileSync(fragmentPath, '[features.token_budget]\nenabled = false\n', 'utf8');
      const sync = spawnSync(process.execPath, [
        'tools/config-toml-ops.cjs', 'publish-sync', '--local', targetPath, '--managed', managedPath, '--output', managedPath
      ], { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(sync.status, 0, sync.stderr);
      const publishedText = readFileSync(fragmentPath, 'utf8');
      assert.match(publishedText, tokenBudgetTablePattern);
      assert.deepStrictEqual(TOML.parse(publishedText), { features: { token_budget: tokenBudget } });
    }
  });
});

test('merge-install replaces managed tables, preserves unmanaged keys, and keeps local projects', () => {
  const sourceConfig = {
    model: 'gpt-5.4',
    features: {
      runtime_metrics: true
    },
    notice: {
      hide_full_access_warning: true
    }
  };

  const targetConfig = {
    model: 'gpt-5.3-codex',
    features: {
      runtime_metrics: false,
      guardian_approval: true
    },
    windows: {
      sandbox: 'elevated'
    },
    projects: {
      'C:\\Users\\jxx73\\repo': {
        trust_level: 'trusted'
      }
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      model: 'gpt-5.4',
      features: {
        runtime_metrics: true
      },
      notice: {
        hide_full_access_warning: true
      },
      windows: {
        sandbox: 'elevated'
      },
      projects: {
        'C:\\Users\\jxx73\\repo': {
          trust_level: 'trusted'
        }
      }
    }
  );
});

test('merge-install does not import tui.model_availability_nux when it is missing locally', () => {
  assert.deepStrictEqual(
    buildMergeInstallConfig(
      {
        tui: {
          status_line: ['model-with-reasoning'],
          model_availability_nux: {
            'gpt-6-astra': 4
          }
        }
      },
      {
        tui: {
          status_line: ['current-dir']
        }
      }
    ),
    {
      tui: {
        status_line: ['model-with-reasoning']
      }
    }
  );
});

test('merge-install always removes notice.model_migrations from the installed result', () => {
  const sourceConfig = {
    features: {
      runtime_metrics: true
    }
  };

  const targetConfig = {
    notice: {
      hide_full_access_warning: true,
      model_migrations: {
        'gpt-5.1-codex-max': 'gpt-5.3-codex'
      }
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      features: {
        runtime_metrics: true
      },
      notice: {
        hide_full_access_warning: true
      }
    }
  );
});

test('only slim installations keep a local context window, never a snapshot limit', () => {
  const snapshot = { model_context_window: 128_000, model_auto_compact_token_limit: 100_000 };
  const local = { model_context_window: 500_000, model_auto_compact_token_limit: 400_000 };
  for (const slim of [false, true]) {
    assert.deepStrictEqual(buildMergeInstallConfig(snapshot, {}, { slim }), {});
    assert.deepStrictEqual(buildMergeInstallConfig(snapshot, local, { slim }),
      slim ? { model_context_window: 500_000 } : {});
  }
  assert.deepStrictEqual(buildPublishedSyncConfig(local, snapshot), {});
});

test('merge-install replaces the complete agents table and removes model_context_window', () => {
  const sourceConfig = {
    model_context_window: 200000,
    agents: {
      reviewer: {
        model: 'gpt-5.4'
      }
    },
    features: {
      runtime_metrics: true
    }
  };

  const targetConfig = {
    model_context_window: 100000,
    agents: {
      stale_local: {
        model: 'gpt-5.3-codex'
      }
    },
    windows: {
      sandbox: 'elevated'
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      agents: {
        reviewer: {
          model: 'gpt-5.4'
        }
      },
      features: {
        runtime_metrics: true
      },
      windows: {
        sandbox: 'elevated'
      }
    }
  );
});

for (const [syntax, localAgents] of [
  ['table headers', '[agents]\nmax_threads = 4\n[agents.reviewer]\nmodel = "local"\n'],
  ['dotted keys', 'agents.max_threads = 4\nagents.reviewer.model = "local"\n'],
  ['inline table', 'agents = { max_threads = 4, reviewer = { model = "local" } }\n']
]) {
  test(`merge-install removes local agents declared with ${syntax} when absent from the managed snapshot`, () => {
    const sourceConfig = { features: { runtime_metrics: true } };
    const localSettings = "[windows]\nsandbox = 'elevated' # local setting\n";
    const targetText = `${localAgents}\n${localSettings}`;
    const targetConfig = TOML.parse(targetText);
    const mergedConfig = buildMergeInstallConfig(sourceConfig, targetConfig);
    const output = buildMergeInstallTomlContent({ sourceConfig, targetConfig, mergedConfig, targetText });

    assert.deepStrictEqual(TOML.parse(output), {
      features: { runtime_metrics: true },
      windows: { sandbox: 'elevated' }
    });
    assert.ok(output.includes(localSettings));
  });
}

test('merge-install preserves local service_tier and plan_mode_reasoning_effort when the managed snapshot defines them', () => {
  const sourceConfig = {
    model: 'gpt-5.4',
    model_reasoning_effort: 'high',
    service_tier: 'default',
    plan_mode_reasoning_effort: 'xhigh',
    features: {
      runtime_metrics: true
    }
  };

  const targetConfig = {
    model: 'gpt-5.3-codex',
    model_reasoning_effort: 'medium',
    service_tier: 'fast',
    plan_mode_reasoning_effort: 'low',
    windows: {
      sandbox: 'elevated'
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      model: 'gpt-5.4',
      model_reasoning_effort: 'high',
      features: {
        runtime_metrics: true
      },
      service_tier: 'fast',
      plan_mode_reasoning_effort: 'low',
      windows: {
        sandbox: 'elevated'
      }
    }
  );
});

test('merge-install syncs managed mcp servers by server name and preserves unmanaged local servers', () => {
  const sourceConfig = {
    mcp_servers: {
      lm_tools_bridge: {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-Command',
          'node "managed.js"'
        ],
        tool_timeout_sec: 120
      },
      openaiDeveloperDocs: {
        url: 'https://developers.openai.com/mcp'
      }
    }
  };

  const targetConfig = {
    mcp_servers: {
      lm_tools_bridge: {
        command: 'pwsh.exe',
        args: [
          '-NoProfile',
          '-Command',
          'node "local.js"'
        ],
        tool_timeout_sec: 30
      },
      custom_local: {
        url: 'https://localhost:4000/mcp'
      }
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      mcp_servers: {
        lm_tools_bridge: {
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-Command',
            'node "managed.js"'
          ],
          tool_timeout_sec: 120
        },
        openaiDeveloperDocs: {
          url: 'https://developers.openai.com/mcp'
        },
        custom_local: {
          url: 'https://localhost:4000/mcp'
        }
      }
    }
  );
});

test('merge-install preserves local feature values but applies source apps without special handling', () => {
  const sourceConfig = {
    apps: {
      _default: {
        enabled: true
      },
      connector_managed_only: {
        enabled: true
      }
    },
    features: {
      workspace_dependencies: true,
      apps: true,
      unified_exec: true
    }
  };

  const targetConfig = {
    apps: {
      _default: {
        enabled: false
      },
      connector_local_only: {
        enabled: true
      }
    },
    features: {
      workspace_dependencies: false,
      apps: false
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      apps: {
        _default: {
          enabled: true
        },
        connector_managed_only: {
          enabled: true
        }
      },
      features: {
        workspace_dependencies: false,
        apps: false,
        unified_exec: true
      }
    }
  );
});

test('merge-install omits preserved feature values absent from target without filtering source apps', () => {
  assert.deepStrictEqual(
    buildMergeInstallConfig(
      {
        apps: {
          _default: {
            enabled: false
          },
          connector_managed: {
            enabled: true
          }
        },
        features: {
          workspace_dependencies: false,
          apps: false,
          unified_exec: true
        }
      },
      {}
    ),
    {
      apps: {
        _default: {
          enabled: false
        },
        connector_managed: {
          enabled: true
        }
      },
      features: {
        unified_exec: true
      }
    }
  );
});

test('merge-install preserves all local apps when the managed snapshot has no apps table', () => {
  const targetConfig = {
    apps: {
      _default: {
        enabled: false
      },
      local_app: {
        enabled: true
      }
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig({ features: { unified_exec: true } }, targetConfig),
    {
      features: {
        unified_exec: true
      },
      apps: targetConfig.apps
    }
  );
});

test('merge-install preserves local sandbox_workspace_write.writable_roots as an unmanaged nested path', () => {
  const sourceConfig = {
    sandbox_workspace_write: {
      network_access: true,
      writable_roots: [
        'C:\\managed-only'
      ]
    }
  };

  const targetConfig = {
    sandbox_workspace_write: {
      network_access: false,
      writable_roots: [
        'C:\\local-one',
        'D:\\local-two'
      ]
    }
  };

  assert.deepStrictEqual(
    buildMergeInstallConfig(sourceConfig, targetConfig),
    {
      sandbox_workspace_write: {
        network_access: true,
        writable_roots: [
          'C:\\local-one',
          'D:\\local-two'
        ]
      }
    }
  );
});

test('publish-sync excludes unmanaged top-level keys, projects, and notice.model_migrations', () => {
  const localConfig = {
    model: 'gpt-5.4',
    model_reasoning_effort: 'medium',
    service_tier: 'fast',
    plan_mode_reasoning_effort: 'low',
    agents: {
      reviewer: {
        model: 'gpt-5.4'
      }
    },
    features: {
      runtime_metrics: true,
      guardian_approval: false
    },
    notice: {
      hide_full_access_warning: true,
      model_migrations: {
        'gpt-5.1-codex-max': 'gpt-5.3-codex'
      }
    },
    windows: {
      sandbox: 'elevated'
    },
    projects: {
      sample: {
        trust_level: 'trusted'
      }
    }
  };

  const managedConfig = {
    model: 'gpt-5.3-codex',
    model_reasoning_effort: 'high',
    service_tier: 'default',
    plan_mode_reasoning_effort: 'xhigh',
    features: {
      runtime_metrics: false
    },
    notice: {
      hide_full_access_warning: false,
      model_migrations: {
        'gpt-5.1-codex-max': 'gpt-5.3-codex'
      }
    },
    sandbox_workspace_write: {
      network_access: true
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {
      features: {
        runtime_metrics: true,
        guardian_approval: false
      },
      notice: {
        hide_full_access_warning: true
      }
    }
  );
});

test('merge-install CLI allows a missing target file and writes UTF-8 TOML output', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'missing-target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        'model = "gpt-5.4"',
        '',
        '[features]',
        'runtime_metrics = true',
        ''
      ].join('\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepStrictEqual(
      TOML.parse(readFileSync(outputPath, 'utf8')),
      {
        model: 'gpt-5.4',
        features: {
          runtime_metrics: true
        }
      }
    );
  });
});

test('merge-install CLI round-trips an agents profile with config_file', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        '[agents.xxxx]',
        'config_file = "./agents/xxxx.toml"',
        ''
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      targetPath,
      [
        '[agents.stale_local]',
        'config_file = "./agents/stale-local.toml"',
        ''
      ].join('\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepStrictEqual(
      TOML.parse(readFileSync(outputPath, 'utf8')),
      {
        agents: {
          xxxx: {
            config_file: './agents/xxxx.toml'
          }
        }
      }
    );
  });
});

test('merge-install CLI preserves the original unmanaged node_repl MCP text while updating managed configuration', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const nodeReplBlock = [
      '# Keep this locally generated MCP server exactly as written.',
      '[mcp_servers.node_repl]',
      'args = [] # Preserve this inline comment.',
      "command = 'E:\\Codex-win32-x64\\resources\\cua_node\\bin\\node_repl.exe' # Keep literal quotes.",
      'startup_timeout_sec = 120',
      '',
      '  # Preserve the local environment table and its formatting.',
      '  [mcp_servers.node_repl.env]',
      "  NODE_REPL_NODE_MODULE_DIRS = 'E:\\Codex-win32-x64\\resources\\cua_node\\bin\\node_modules' # Keep literal quotes.",
      '  NODE_REPL_NODE_PATH = "E:\\\\Codex-win32-x64\\\\resources\\\\cua_node\\\\bin\\\\node.exe"',
      "  CODEX_HOME = 'C:\\Users\\local-user\\.codex'",
      ''
    ].join('\r\n');

    writeFileSync(
      sourcePath,
      [
        'model = "gpt-5.6-terra"',
        'approval_policy = "on-request"',
        '',
        '[features]',
        'runtime_metrics = true',
        '',
        '[mcp_servers.managed_bridge]',
        'command = "powershell.exe"',
        'args = ["-NoProfile", "-Command", "managed"]',
        'tool_timeout_sec = 120',
        ''
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        'approval_policy = "never"',
        '',
        nodeReplBlock,
        '[mcp_servers.managed_bridge]',
        'command = "pwsh.exe"',
        'args = ["--stale"]',
        'tool_timeout_sec = 30',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);

    const outputText = readFileSync(outputPath, 'utf8');
    const nodeReplBlockStart = outputText.indexOf(nodeReplBlock);
    assert.notEqual(nodeReplBlockStart, -1, 'node_repl block must retain its original CRLF text');
    assert.equal(
      outputText.slice(nodeReplBlockStart, nodeReplBlockStart + nodeReplBlock.length),
      nodeReplBlock,
      'node_repl block must retain literal quotes, comments, CRLF, and multiline env formatting'
    );

    const outputConfig = TOML.parse(outputText);
    assert.equal(outputConfig.model, 'gpt-5.6-terra');
    assert.equal(outputConfig.approval_policy, 'on-request');
    assert.deepStrictEqual(outputConfig.features, { runtime_metrics: true });
    assert.deepStrictEqual(outputConfig.mcp_servers.managed_bridge, {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-Command',
        'managed'
      ],
      tool_timeout_sec: 120
    });
    assert.equal(
      outputConfig.mcp_servers.node_repl.command,
      'E:\\Codex-win32-x64\\resources\\cua_node\\bin\\node_repl.exe'
    );
    assert.equal(
      outputConfig.mcp_servers.node_repl.env.NODE_REPL_NODE_MODULE_DIRS,
      'E:\\Codex-win32-x64\\resources\\cua_node\\bin\\node_modules'
    );
  });
});

test('merge-install CLI remains valid when the installed output becomes the next target', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const sourceText = [
      'model = "gpt-5.6-terra"',
      '',
      '[features]',
      'unified_exec = true',
      'apps = false',
      'inline_settings = { enabled = true, clock_source = "system" }',
      '',
      '[features.current_time_reminder]',
      'enabled = true',
      'clock_source = "system"',
      ''
    ].join('\n');
    const targetChildBlock = [
      '  # Preserve this target child table exactly.',
      '  [features.current_time_reminder]',
      '  enabled = true # Preserve this comment.',
      "  clock_source = 'system' # Preserve literal quotes.",
      ''
    ].join('\r\n');
    const targetInlineSetting = "inline_settings = { enabled = true, clock_source = 'system' } # Preserve this inline target comment.";

    writeFileSync(sourcePath, sourceText, 'utf8');
    writeFileSync(
      targetPath,
      [
        '# Keep this root prefix out of nested preserved assignments.',
        'model = "gpt-5.4"',
        '',
        '[features]',
        'apps = false # Preserve this target comment.',
        targetInlineSetting,
        'unified_exec = false',
        '',
        targetChildBlock
      ].join('\r\n'),
      'utf8'
    );

    const mergeArguments = [
      'tools/config-toml-ops.cjs',
      'merge-install',
      '--source',
      sourcePath,
      '--target',
      targetPath,
      '--output',
      targetPath
    ];
    const firstResult = spawnSync(process.execPath, mergeArguments, {
      cwd: process.cwd(),
      encoding: 'utf8'
    });
    assert.equal(firstResult.status, 0, firstResult.stderr);

    const firstOutput = readFileSync(targetPath, 'utf8');
    assert.doesNotMatch(firstOutput, /\[features\.current_time_reminder\][\s\S]*\[features\.current_time_reminder\]/);
    assert.equal(TOML.parse(firstOutput).model, 'gpt-5.6-terra');
    assert.match(firstOutput, /apps = false # Preserve this target comment\./);
    assert.equal((firstOutput.match(/apps = false # Preserve this target comment\./g) ?? []).length, 1);
    assert.match(firstOutput, new RegExp(targetInlineSetting.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(firstOutput.includes(targetChildBlock), 'unchanged child table must retain its target quotes, comments, and CRLF text');
    assert.deepStrictEqual(TOML.parse(firstOutput).features, {
      unified_exec: true,
      apps: false,
      inline_settings: {
        enabled: true,
        clock_source: 'system'
      },
      current_time_reminder: {
        enabled: true,
        clock_source: 'system'
      }
    });

    const secondResult = spawnSync(process.execPath, mergeArguments, {
      cwd: process.cwd(),
      encoding: 'utf8'
    });
    assert.equal(secondResult.status, 0, secondResult.stderr);
    const secondOutput = readFileSync(targetPath, 'utf8');
    assert.match(secondOutput, /apps = false # Preserve this target comment\./);
    assert.match(secondOutput, new RegExp(targetInlineSetting.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(secondOutput.includes(targetChildBlock), 'unchanged child table must remain raw after a second merge');
    assert.equal(secondOutput, firstOutput, 'a second merge must not accumulate separators or duplicate raw fragments');
    assert.deepStrictEqual(TOML.parse(secondOutput), TOML.parse(firstOutput));
  });
});

test('merge-install CLI keeps preserved service_tier at the TOML root after a features table', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        'model = "gpt-5.6-terra"',
        'service_tier = "default"',
        '',
        '[features]',
        'runtime_metrics = true',
        ''
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        'service_tier = "fast"',
        '',
        '[features]',
        'runtime_metrics = false',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputConfig = TOML.parse(readFileSync(outputPath, 'utf8'));
    assert.equal(outputConfig.service_tier, 'fast');
    assert.equal(Object.hasOwn(outputConfig.features, 'service_tier'), false);
    assert.equal(outputConfig.features.runtime_metrics, true);
  });
});

test('merge-install CLI removes target notice.model_migrations when source has no notice table', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        'model = "gpt-5.6-terra"',
        '',
        '[features]',
        'runtime_metrics = true',
        ''
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        '',
        '[notice]',
        'hide_full_access_warning = true',
        '',
        '[notice.model_migrations]',
        '"gpt-5.1-codex-max" = "gpt-5.3-codex"',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    const outputConfig = TOML.parse(outputText);
    assert.deepStrictEqual(outputConfig.notice, { hide_full_access_warning: true });
    assert.equal(Object.hasOwn(outputConfig.notice, 'model_migrations'), false);
    assert.doesNotMatch(outputText, /\[notice\.model_migrations\]/);
  });
});

test('merge-install CLI preserves local tui.model_availability_nux', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        '[tui]',
        'status_line = ["model-with-reasoning"]',
        'resume_cwd = "session"',
        ''
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      targetPath,
      [
        '[tui]',
        'status_line = ["model-with-reasoning"] # Keep this comment.',
        'resume_cwd = "session"',
        'obsolete_setting = "remove-me"',
        '',
        '[tui.model_availability_nux]',
        '"gpt-6-astra" = 4',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    assert.match(outputText, /status_line = \["model-with-reasoning"\] # Keep this comment\./);
    assert.deepStrictEqual(TOML.parse(outputText), {
      tui: {
        status_line: ['model-with-reasoning'],
        resume_cwd: 'session',
        model_availability_nux: {
          'gpt-6-astra': 4
        }
      }
    });
  });
});

test('merge-install CLI preserves a target-only inline mcp_servers table', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const inlineMcpServers = "mcp_servers = { node_repl = { command = 'node.exe', args = [] } } # Keep this inline table.";

    writeFileSync(sourcePath, 'model = "gpt-5.6-terra"\n', 'utf8');
    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        inlineMcpServers,
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    assert.match(outputText, new RegExp(`^${inlineMcpServers.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.deepStrictEqual(TOML.parse(outputText).mcp_servers, {
      node_repl: {
        command: 'node.exe',
        args: []
      }
    });
  });
});

test('merge-install CLI preserves target-only mcp_servers parent and node_repl child tables', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const mcpBlock = [
      '[mcp_servers]',
      'enabled = true # Preserve the parent table.',
      '',
      '[mcp_servers.node_repl]',
      "command = 'node.exe' # Preserve the child table.",
      'args = []',
      ''
    ].join('\r\n');

    writeFileSync(sourcePath, 'model = "gpt-5.6-terra"\n', 'utf8');
    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        '',
        mcpBlock
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    assert.ok(outputText.includes(mcpBlock), 'target-only mcp_servers table hierarchy must remain byte-for-byte intact');
    assert.deepStrictEqual(TOML.parse(outputText).mcp_servers, {
      enabled: true,
      node_repl: {
        command: 'node.exe',
        args: []
      }
    });
  });
});

test('merge-install CLI preserves adjacent unchanged managed root assignments and their inline comments', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const modelLine = "model = 'gpt-5.6-terra' # Preserve this model comment.";
    const approvalPolicyLine = "approval_policy = 'never' # Preserve this approval comment.";

    writeFileSync(
      sourcePath,
      [
        "model = 'gpt-5.6-terra' # Managed source model comment.",
        "approval_policy = 'never' # Managed source approval comment.",
        ''
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      targetPath,
      [
        modelLine,
        approvalPolicyLine,
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    assert.ok(outputText.includes(`${modelLine}\r\n${approvalPolicyLine}`));
    assert.equal((outputText.match(/# Preserve this model comment\./g) ?? []).length, 1);
    assert.equal((outputText.match(/# Preserve this approval comment\./g) ?? []).length, 1);
    assert.deepStrictEqual(TOML.parse(outputText), {
      model: 'gpt-5.6-terra',
      approval_policy: 'never'
    });
  });
});

test('publish-sync CLI retains managed order recursively and stays stable after local reordering', () => {
  withTempDir((tempDir) => {
    const localPath = join(tempDir, 'local.toml');
    const managedPath = join(tempDir, 'managed.toml');
    const outputPath = join(tempDir, 'output.toml');
    const localConfig = {
      mcp_servers: {
        unlisted: { command: 'unlisted.exe' },
        zulu: { command: 'zulu.exe' },
        alpha: {
          args: ['second', 'first'],
          command: 'updated-alpha.exe',
          env: { NEW_Z: 'z', SECOND: 'updated', FIRST: 'first', NEW_A: 'a', ['__proto__']: 'needed' }
        }
      },
      notice: { hide_full_access_warning: true, updated_at: new Date('2026-09-17T00:00:00Z') },
      features: {
        new_z: true,
        multi_agent: true,
        runtime_metrics: true,
        new_a: false
      },
      unlisted_top_level: { enabled: true }
    };
    const managedConfig = {
      features: { runtime_metrics: false, removed: true, multi_agent: false },
      notice: { hide_full_access_warning: false, updated_at: new Date('2026-09-16T00:00:00Z') },
      mcp_servers: {
        alpha: {
          command: 'old-alpha.exe',
          args: ['first', 'second'],
          env: { FIRST: 'first', REMOVED: 'old', SECOND: 'old' }
        },
        removed: { command: 'removed.exe' },
        zulu: { command: 'zulu.exe' }
      },
      removed_table: { enabled: true }
    };
    writeFileSync(managedPath, TOML.stringify(managedConfig), 'utf8');

    // The second publication changes only local key order, including newly managed keys.
    const reorderedLocalConfig = {
      features: { new_a: false, runtime_metrics: true, new_z: true, multi_agent: true },
      notice: localConfig.notice,
      mcp_servers: {
        alpha: {
          env: { ['__proto__']: 'needed', NEW_A: 'a', FIRST: 'first', NEW_Z: 'z', SECOND: 'updated' },
          command: 'updated-alpha.exe',
          args: ['second', 'first']
        },
        zulu: localConfig.mcp_servers.zulu,
        unlisted: localConfig.mcp_servers.unlisted
      },
      unlisted_top_level: localConfig.unlisted_top_level
    };
    let firstOutput;
    for (const config of [localConfig, reorderedLocalConfig]) {
      writeFileSync(localPath, TOML.stringify(config), 'utf8');
      const result = spawnSync(
        process.execPath,
        [
          'tools/config-toml-ops.cjs',
          'publish-sync',
          '--local', localPath,
          '--managed', managedPath,
          '--output', outputPath
        ],
        { cwd: process.cwd(), encoding: 'utf8' }
      );
      assert.equal(result.status, 0, result.stderr);
      const outputText = readFileSync(outputPath, 'utf8');
      if (firstOutput !== undefined) {
        assert.equal(outputText, firstOutput, 'local reordering must not change the published file');
        continue;
      }

      const published = TOML.parse(outputText);
      assert.deepStrictEqual(published, {
        features: { runtime_metrics: true, multi_agent: true, new_z: true, new_a: false },
        notice: { hide_full_access_warning: true, updated_at: new Date('2026-09-17T00:00:00Z') },
        mcp_servers: {
          alpha: {
            command: 'updated-alpha.exe',
            args: ['second', 'first'],
            env: { FIRST: 'first', SECOND: 'updated', NEW_Z: 'z', NEW_A: 'a', ['__proto__']: 'needed' }
          },
          zulu: { command: 'zulu.exe' }
        }
      });
      assert.deepStrictEqual(Object.keys(published), ['features', 'notice', 'mcp_servers']);
      assert.deepStrictEqual(Object.keys(published.features), ['runtime_metrics', 'multi_agent', 'new_z', 'new_a']);
      assert.deepStrictEqual(Object.keys(published.mcp_servers), ['alpha', 'zulu']);
      assert.deepStrictEqual(Object.keys(published.mcp_servers.alpha), ['command', 'args', 'env']);
      assert.deepStrictEqual(Object.keys(published.mcp_servers.alpha.env).filter(key => key !== '__proto__'), ['FIRST', 'SECOND', 'NEW_Z', 'NEW_A']);
      firstOutput = outputText;
      writeFileSync(managedPath, firstOutput, 'utf8');
    }
  });
});

test('publish-sync retains the empty managed features allowlist when local features temporarily contain only excluded or conditional fields', () => {
  withTempDir((tempDir) => {
    const managedPath = join(tempDir, 'managed.toml');
    const localPath = join(tempDir, 'local.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    writeFileSync(managedPath, '[features]\nruntime_metrics = false\n', 'utf8');
    writeFileSync(fragmentPath, '[features.token_budget]\nenabled = false\n', 'utf8');
    const args = ['tools/config-toml-ops.cjs', 'publish-sync', '--local', localPath, '--managed', managedPath, '--output', managedPath];
    for (const features of [{ token_budget: { enabled: true } }, { apps: true, workspace_dependencies: false }]) {
      const localConfig = { features, plugins: { [threadMemoryPluginId]: { enabled: true } } };
      writeFileSync(localPath, TOML.stringify(localConfig), 'utf8');
      const firstResult = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(firstResult.status, 0, firstResult.stderr);
      assert.deepStrictEqual(TOML.parse(readFileSync(managedPath, 'utf8')), { features: {} });

      localConfig.features.runtime_metrics = true;
      writeFileSync(localPath, TOML.stringify(localConfig), 'utf8');
      const secondResult = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(secondResult.status, 0, secondResult.stderr);
      assert.deepStrictEqual(TOML.parse(readFileSync(managedPath, 'utf8')), { features: { runtime_metrics: true } });
    }
    assert.deepStrictEqual(TOML.parse(readFileSync(fragmentPath, 'utf8')), { features: { token_budget: { enabled: true } } });
  });
});

test('publish-sync CLI updates the thread-memory fragment independently and preserves managed key order recursively', () => {
  withTempDir((tempDir) => {
    const managedPath = join(tempDir, 'managed.toml');
    const localPath = join(tempDir, 'local.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    const oldBudget = { enabled: false, threshold: 100, removed: true, reminders: { first: 1, second: 2 } };
    const localBudget = { threshold: 200, enabled: true, appended: true, reminders: { second: 4, extra: 5, first: 3 } };
    writeFileSync(managedPath, '[features]\nruntime_metrics = false\n', 'utf8');
    writeFileSync(fragmentPath, TOML.stringify({ features: { token_budget: oldBudget } }), 'utf8');

    const args = ['tools/config-toml-ops.cjs', 'publish-sync', '--local', localPath, '--managed', managedPath, '--output', managedPath];
    const config = { features: { token_budget: localBudget, runtime_metrics: true }, plugins: { [threadMemoryPluginId]: { enabled: true } } };
    writeFileSync(localPath, TOML.stringify(config), 'utf8');
    const result = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepStrictEqual(TOML.parse(readFileSync(managedPath, 'utf8')), { features: { runtime_metrics: true } });
    const fragmentText = readFileSync(fragmentPath, 'utf8');
    const fragment = TOML.parse(fragmentText);
    assert.deepStrictEqual(fragment, { features: { token_budget: localBudget } });
    assert.deepStrictEqual(Object.keys(fragment.features.token_budget), ['enabled', 'threshold', 'appended', 'reminders']);
    assert.deepStrictEqual(Object.keys(fragment.features.token_budget.reminders), ['first', 'second', 'extra']);

    const reorderedBudget = { appended: true, enabled: true, threshold: 200, reminders: { extra: 5, first: 3, second: 4 } };
    config.features.token_budget = reorderedBudget;
    writeFileSync(localPath, TOML.stringify(config), 'utf8');
    const secondResult = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(secondResult.status, 0, secondResult.stderr);
    assert.equal(readFileSync(fragmentPath, 'utf8'), fragmentText);
  });
});

test('publish-sync rolls back both previous outputs when replacing the thread-memory fragment fails', () => {
  withTempDir((tempDir) => {
    const managedPath = join(tempDir, 'managed.toml');
    const localPath = join(tempDir, 'local.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    const otherOutputDir = join(tempDir, 'separate-output');
    const originalBase = Buffer.from('# keep original bytes\r\n[features]\r\nruntime_metrics = false\r\n', 'utf8');
    const originalFragment = Buffer.from('[features.token_budget] # keep\r\nenabled = false\r\n', 'utf8');
    writeFileSync(managedPath, originalBase);
    writeFileSync(fragmentPath, originalFragment);
    writeFileSync(localPath, TOML.stringify({
      features: { runtime_metrics: true, multi_agent_v2: { enabled: true }, token_budget: { enabled: true } },
      plugins: { [threadMemoryPluginId]: { enabled: true } }
    }), 'utf8');
    mkdirSync(otherOutputDir);

    const injectRenameFailure = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { resolve } = require('node:path');
      const [localPath, managedPath, outputPath, fragmentPath] = process.argv.slice(1);
      const realRename = fs.renameSync;
      let attemptedFragmentRename = false;
      fs.renameSync = (source, destination) => {
        if (resolve(destination) === resolve(fragmentPath)) {
          attemptedFragmentRename = true;
          assert.match(fs.readFileSync(outputPath, 'utf8'), /runtime_metrics = true/);
          throw Object.assign(new Error('injected fragment rename failure'), { code: 'EPERM' });
        }
        return realRename(source, destination);
      };
      const { publishSyncConfig } = require('./tools/config-toml-ops.cjs');
      assert.throws(() => publishSyncConfig({ localPath, managedPath, outputPath }), /injected fragment rename failure/);
      assert.equal(attemptedFragmentRename, true);
    `;
    for (const [outputPath, outputFragmentPath] of [
      [managedPath, fragmentPath],
      [join(otherOutputDir, 'config.toml'), join(otherOutputDir, threadMemoryFragment)]
    ]) {
      const result = spawnSync(process.execPath, [
        '-e', injectRenameFailure, localPath, managedPath, outputPath, outputFragmentPath
      ], { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.deepStrictEqual(readFileSync(managedPath), originalBase);
      assert.deepStrictEqual(readFileSync(fragmentPath), originalFragment);
      assert.equal(readFileSync(join(tempDir, multiAgentFragment), 'utf8'), '');
      if (outputPath !== managedPath) {
        assert.equal(existsSync(join(otherOutputDir, multiAgentFragment)), false);
        assert.equal(existsSync(outputPath), false);
        assert.equal(existsSync(outputFragmentPath), false);
      }
    }
  });
});

test('publish-sync CLI preserves the thread-memory fragment byte-for-byte when the local plugin is disabled or token_budget is missing', () => {
  withTempDir((tempDir) => {
    const managedPath = join(tempDir, 'managed.toml');
    const localPath = join(tempDir, 'local.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    const separateOutputDir = join(tempDir, 'separate-output');
    const separateOutputPath = join(separateOutputDir, 'config.toml');
    const caseAlias = process.platform === 'win32' ? join(dirname(tempDir), basename(tempDir).toUpperCase(), 'MANAGED.TOML') : null;
    mkdirSync(separateOutputDir);
    const original = Buffer.from("# Published fragment\r\n[features.token_budget] # keep\r\nenabled = true\r\nreminder = 'unchanged'\r\n", 'utf8');
    writeFileSync(fragmentPath, original);
    const oldTime = new Date('2020-01-01T00:00:00Z');
    utimesSync(fragmentPath, oldTime, oldTime);
    const originalMtime = statSync(fragmentPath).mtimeMs;

    for (const [enabled, hasBudget] of [[false, true], [undefined, true], ['true', true], [true, false]]) {
      const config = { features: { runtime_metrics: true } };
      if (hasBudget) {
        config.features.token_budget = { enabled: false, reminder: 'local only' };
      }
      if (enabled !== undefined) {
        config.plugins = { [threadMemoryPluginId]: { enabled } };
      }
      writeFileSync(localPath, TOML.stringify(config), 'utf8');
      writeFileSync(managedPath, '[features]\nruntime_metrics = false\n', 'utf8');

      const outputPaths = [managedPath];
      if (enabled === false) {
        outputPaths.push(separateOutputPath);
        if (caseAlias !== null) {
          outputPaths.push(caseAlias);
        }
      }
      for (const outputPath of outputPaths) {
        const result = spawnSync(process.execPath, [
          'tools/config-toml-ops.cjs', 'publish-sync', '--local', localPath, '--managed', managedPath, '--output', outputPath
        ], { cwd: process.cwd(), encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.deepStrictEqual(TOML.parse(readFileSync(outputPath, 'utf8')), { features: { runtime_metrics: true } });
        if (outputPath === separateOutputPath) {
          assert.deepStrictEqual(readFileSync(join(separateOutputDir, threadMemoryFragment)), original);
        }
        assert.deepStrictEqual(readFileSync(fragmentPath), original);
        assert.equal(statSync(fragmentPath).mtimeMs, originalMtime);
      }
    }
  });
});

test('merge-install CLI writes changed managed sections in source order while retaining raw unmanaged node_repl text', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');
    const nodeReplBlock = [
      '# Keep this target-only MCP block raw.',
      '[mcp_servers.node_repl]',
      "command = 'node-repl.exe' # Keep literal quotes and comment.",
      'args = []',
      ''
    ].join('\r\n');

    writeFileSync(
      sourcePath,
      [
        'model = "gpt-5.6-terra"',
        '',
        '[features]',
        'runtime_metrics = true',
        '',
        '[mcp_servers.alpha]',
        'command = "managed-alpha.exe"',
        '',
        '[mcp_servers.zulu]',
        'command = "managed-zulu.exe"',
        ''
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        '',
        nodeReplBlock,
        '[mcp_servers.zulu]',
        'command = "stale-zulu.exe"',
        '',
        '[features]',
        'runtime_metrics = false',
        '',
        '[mcp_servers.alpha]',
        'command = "stale-alpha.exe"',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    assert.ok(outputText.includes(nodeReplBlock), 'unmanaged node_repl text must remain raw');
    assert.ok(
      outputText.indexOf('[features]') < outputText.indexOf('[mcp_servers.alpha]') &&
      outputText.indexOf('[mcp_servers.alpha]') < outputText.indexOf('[mcp_servers.zulu]'),
      'changed managed sections must follow source order'
    );
  });
});

test('merge-install CLI normalizes CRLF developer_instructions before writing TOML output', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'missing-target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        'developer_instructions = """',
        'First line',
        '',
        'Second line',
        '"""',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const outputText = readFileSync(outputPath, 'utf8');
    assert.doesNotMatch(outputText, /\\r/);
    assert.equal(TOML.parse(outputText).developer_instructions.includes('\r'), false);
  });
});

test('orderTopLevelKeys always places model keys before other top-level entries', () => {
  assert.deepStrictEqual(
    Object.keys(orderTopLevelKeys({
      features: {
        runtime_metrics: true
      },
      model_reasoning_effort: 'medium',
      notice: {
        hide_full_access_warning: true
      },
      model: 'gpt-5.4'
    })),
    [
      'model',
      'model_reasoning_effort',
      'features',
      'notice'
    ]
  );
});

test('publish-sync only emits managed mcp servers by server name', () => {
  const localConfig = {
    mcp_servers: {
      lm_tools_bridge: {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-Command',
          'node "local.js"'
        ]
      },
      custom_local: {
        url: 'https://localhost:4000/mcp'
      }
    }
  };

  const managedConfig = {
    mcp_servers: {
      lm_tools_bridge: {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-Command',
          'node "managed.js"'
        ]
      },
      openaiDeveloperDocs: {
        url: 'https://developers.openai.com/mcp'
      }
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {
      mcp_servers: {
        lm_tools_bridge: {
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-Command',
            'node "local.js"'
          ]
        }
      }
    }
  );
});

test('publish-sync omits mcp_servers when no managed servers remain after filtering', () => {
  assert.deepStrictEqual(
    buildPublishedSyncConfig(
      { web_search: 'live', mcp_servers: { node_repl: { command: 'node.exe' } } },
      { web_search: 'live', mcp_servers: { docs: { url: 'https://example.com/mcp' } } }
    ),
    { web_search: 'live' }
  );
});

test('publish-sync excludes the entire apps table even when apps are already managed', () => {
  const localConfig = {
    apps: {
      _default: {
        enabled: true
      },
      connector_managed: {
        enabled: false
      },
      connector_local_only: {
        enabled: true
      }
    }
  };

  const managedConfig = {
    apps: {
      _default: {
        enabled: false
      },
      connector_managed: {
        enabled: true
      },
      connector_published_only: {
        enabled: true
      }
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {}
  );
});

test('publish-sync excludes apps and locally preserved feature values', () => {
  assert.deepStrictEqual(
    buildPublishedSyncConfig(
      {
        apps: {
          _default: {
            enabled: false
          },
          connector_managed: {
            enabled: true
          }
        },
        features: {
          workspace_dependencies: false,
          apps: false,
          unified_exec: true
        }
      },
      {
        apps: {
          _default: {
            enabled: true
          },
          connector_managed: {
            enabled: false
          }
        },
        features: {
          workspace_dependencies: true,
          apps: true,
          unified_exec: false
        }
      }
    ),
    {
      features: {
        unified_exec: true
      }
    }
  );
});

test('publish-sync excludes apps with the real managed allowlist', () => {
  const managedConfig = TOML.parse(readFileSync(join(process.cwd(), 'managed', 'config.toml'), 'utf8'));
  assert.equal(Object.hasOwn(managedConfig, 'apps'), false);

  assert.deepStrictEqual(
    buildPublishedSyncConfig(
      {
        apps: {
          _default: {
            enabled: false,
            other_setting: 'published'
          },
          unlisted_local_app: {
            enabled: true
          }
        }
      },
      managedConfig
    ),
    {}
  );
});

test('managed config.toml contains no sync-excluded configuration', () => {
  const managedConfig = TOML.parse(readFileSync(join(process.cwd(), 'managed', 'config.toml'), 'utf8'));
  const hasPath = (pathSegments) => {
    let value = managedConfig;
    for (const pathSegment of pathSegments) {
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, pathSegment)) {
        return false;
      }
      value = value[pathSegment];
    }
    return true;
  };

  for (const key of configTomlPolicy.sync.excludedTopLevelKeys) {
    assert.equal(Object.hasOwn(managedConfig, key), false, `managed/config.toml must exclude ${key}`);
  }

  for (const pathSegments of configTomlPolicy.sync.excludedNestedPaths) {
    assert.equal(hasPath(pathSegments), false, `managed/config.toml must exclude ${pathSegments.join('.')}`);
  }
});

test('README shows an optional 500K top-level context window for slim installations', () => {
  const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8');
  const example = readme.match(/\*\*精简版可选设置\*\*[^\n]*\n\n```toml\n([\s\S]*?)\n```/);
  assert.ok(example);
  assert.deepStrictEqual(TOML.parse(example[1]), { model_context_window: 500_000 });
});

test('README config.toml 同步策略完整记录用户可见的同步排除规则', () => {
  const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8');
  const sectionMatch = readme.match(/<summary>发布同步和 config\.toml 合并规则<\/summary>([\s\S]*?)<\/details>/);
  assert.notEqual(sectionMatch, null, 'README 必须包含集中的 config.toml 同步策略章节');
  const policySection = sectionMatch[1];
  const pathNames = (paths) => paths.map((pathSegments) => pathSegments.join('.'));
  const policyRows = new Map(
    [...policySection.matchAll(/^\| ([^|]+) \| ([^|]+) \|$/gm)]
      .map((match) => [match[1].trim(), match[2].trim()])
  );
  const localOnlyPaths = pathNames(configTomlPolicy.syncExcludedInstallPreservedNestedPaths);
  const regularExcludedNestedPaths = pathNames(configTomlPolicy.sync.excludedNestedPaths)
    .filter((pathName) => !localOnlyPaths.includes(pathName));
  const installPreservedLocalOnlyPaths = pathNames(configTomlPolicy.install.preservedNestedPaths)
    .filter((pathName) => localOnlyPaths.includes(pathName));
  assert.deepStrictEqual(
    new Set(installPreservedLocalOnlyPaths),
    new Set(localOnlyPaths),
    '所有本地专属配置都必须在安装时保留'
  );
  const expectedNamesByRow = new Map([
    ['顶层配置', configTomlPolicy.sync.excludedTopLevelKeys],
    ['嵌套配置', regularExcludedNestedPaths],
    ['本地专属配置', localOnlyPaths]
  ]);

  for (const policyName of new Set([
    configTomlPolicy.sync.topLevelAllowlistSource,
    ...configTomlPolicy.sync.childAllowlistedTables
  ])) {
    assert.ok(policySection.includes(`\`${policyName}\``), `同步范围说明必须记录 ${policyName}`);
  }

  for (const [rowName, policyNames] of expectedNamesByRow) {
    const rowText = policyRows.get(rowName);
    assert.notEqual(rowText, undefined, `README config.toml 同步策略章节必须包含 ${rowName} 行`);
    for (const policyName of new Set(policyNames)) {
      assert.ok(rowText.includes(`\`${policyName}\``), `${rowName} 必须记录 ${policyName}`);
    }
  }

  for (const policyName of installPreservedLocalOnlyPaths) {
    assert.ok(policySection.includes(`\`${policyName}\``), `local-only 说明必须记录 ${policyName}`);
  }

  for (const policyName of [
    ...configTomlPolicy.install.preservedTopLevelKeys,
    ...configTomlPolicy.install.preservedTopLevelTables,
    ...pathNames(configTomlPolicy.install.preservedNestedPaths),
    ...configTomlPolicy.install.removedTopLevelKeys,
    ...pathNames(configTomlPolicy.install.removedNestedPaths)
  ]) {
    assert.ok(policySection.includes(`\`${policyName}\``), `安装行为说明必须记录 ${policyName}`);
  }

  assert.match(policySection, /`apps` 整张 table 都不会上传/);
  assert.match(policySection, /`mcp_servers\.local_mcp` 不会上传/);
  assert.match(policySection, /不包含 `apps`[^\n]*保留本机的 `apps`/);
  assert.match(policySection, /`mcp_servers`[\s\S]*按名称合并/);

  assert.match(policySection, /`models\.local\.json` 整个文件原样同步, 不受 TOML 排除规则影响/);
  assert.match(policySection, /备份会原样保留上述配置/);
});

test('publish-sync excludes sandbox_workspace_write.writable_roots from managed output', () => {
  const localConfig = {
    sandbox_workspace_write: {
      network_access: true,
      writable_roots: [
        'C:\\local-one',
        'D:\\local-two'
      ]
    }
  };

  const managedConfig = {
    sandbox_workspace_write: {
      network_access: true,
      writable_roots: [
        'C:\\managed-only'
      ]
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {
      sandbox_workspace_write: {
        network_access: true
      }
    }
  );
});

test('publish-sync excludes tui.model_availability_nux from managed output', () => {
  const localConfig = {
    tui: {
      status_line: [
        'current-dir',
        'model-with-reasoning'
      ],
      model_availability_nux: {
        'gpt-5.5': 2
      }
    }
  };

  const managedConfig = {
    tui: {
      status_line: [
        'current-dir'
      ],
      model_availability_nux: {
        'gpt-5.5': 1
      }
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {
      tui: {
        status_line: [
          'current-dir',
          'model-with-reasoning'
        ]
      }
    }
  );
});

test('publish-sync excludes top-level model_catalog_json from managed output', () => {
  const localConfig = {
    model_catalog_json: '~/.codex/model_catalog.json',
    tui: {
      status_line: [
        'current-dir',
        'model-with-reasoning'
      ]
    }
  };

  const managedConfig = {
    model_catalog_json: '~/.codex/model_catalog.json',
    tui: {
      status_line: [
        'current-dir'
      ]
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {
      tui: {
        status_line: [
          'current-dir',
          'model-with-reasoning'
        ]
      }
    }
  );
});

test('merge-install CLI writes model keys at the top of the output file', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      sourcePath,
      [
        'approval_policy = "never"',
        '',
        '[features]',
        'runtime_metrics = true',
        ''
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      targetPath,
      [
        'model = "gpt-5.4"',
        'model_reasoning_effort = "medium"',
        'service_tier = "fast"',
        ''
      ].join('\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(
      readFileSync(outputPath, 'utf8'),
      /^model = "gpt-5\.4"\nmodel_reasoning_effort = "medium"\napproval_policy = "never"/
    );
  });
});

test('publish-sync CLI drops managed keys that are missing locally', () => {
  withTempDir((tempDir) => {
    const localPath = join(tempDir, 'local.toml');
    const managedPath = join(tempDir, 'managed.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(
      localPath,
      [
        'model = "gpt-5.4"',
        'model_reasoning_effort = "medium"',
        '',
        '[features]',
        'runtime_metrics = true',
        '',
        '[notice]',
        'hide_full_access_warning = true',
        '',
        '[notice.model_migrations]',
        '"gpt-5.1-codex-max" = "gpt-5.3-codex"',
        '',
        '[windows]',
        'sandbox = "elevated"',
        ''
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      managedPath,
      [
        'model = "gpt-5.3-codex"',
        'model_reasoning_effort = "high"',
        '',
        '[features]',
        'runtime_metrics = false',
        '',
        '[notice]',
        'hide_full_access_warning = false',
        '',
        '[notice.model_migrations]',
        '"gpt-5.1-codex-max" = "gpt-5.3-codex"',
        '',
        '[sandbox_workspace_write]',
        'network_access = true',
        ''
      ].join('\n'),
      'utf8'
    );

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'publish-sync',
        '--local',
        localPath,
        '--managed',
        managedPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepStrictEqual(
      TOML.parse(readFileSync(outputPath, 'utf8')),
      {
        features: {
          runtime_metrics: true
        },
        notice: {
          hide_full_access_warning: true
        }
      }
    );
  });
});

test('publish-sync replaces the complete managed agents table while excluding local-only keys', () => {
  const localConfig = {
    model: 'gpt-5.4',
    model_context_window: 200000,
    model_reasoning_effort: 'medium',
    plan_mode_reasoning_effort: 'low',
    agents: {
      reviewer: {
        model: 'gpt-5.4'
      },
      explorer: {
        config_file: './agents/explorer.toml'
      }
    },
    service_tier: 'fast',
    notice: {
      hide_full_access_warning: true,
      model_migrations: {
        'gpt-5.1-codex-max': 'gpt-5.3-codex'
      }
    },
    windows: {
      sandbox: 'elevated'
    }
  };

  const managedConfig = {
    agents: {
      reviewer: {
        model: 'gpt-5.3-codex'
      }
    },
    model: 'gpt-5.3-codex',
    model_context_window: 100000,
    model_reasoning_effort: 'high',
    service_tier: 'default',
    plan_mode_reasoning_effort: 'xhigh',
    notice: {
      hide_full_access_warning: false,
      model_migrations: {
        'gpt-5.1-codex-max': 'gpt-5.3-codex'
      }
    },
    windows: {
      sandbox: 'workspace-write'
    }
  };

  assert.deepStrictEqual(
    buildPublishedSyncConfig(localConfig, managedConfig),
    {
      agents: {
        reviewer: {
          model: 'gpt-5.4'
        },
        explorer: {
          config_file: './agents/explorer.toml'
        }
      },
      notice: {
        hide_full_access_warning: true
      },
      windows: {
        sandbox: 'elevated'
      }
    }
  );
});

test('CLI returns a non-zero exit code for invalid TOML input', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const outputPath = join(tempDir, 'output.toml');

    writeFileSync(sourcePath, 'model = \n', 'utf8');
    writeFileSync(targetPath, 'model = "gpt-5.4"\n', 'utf8');

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        outputPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Failed to parse TOML/);
  });
});

test('merge-install and publish-sync reject overlapping or misplaced managed settings and reserved fragment paths before changing files', () => {
  withTempDir((tempDir) => {
    const managedPath = join(tempDir, 'managed.toml');
    const localPath = join(tempDir, 'local.toml');
    const fragmentPath = join(tempDir, threadMemoryFragment);
    const originalLocal = Buffer.from(`[features]\nruntime_metrics = true\n[features.token_budget]\nenabled = true\n[plugins."${threadMemoryPluginId}"]\nenabled = true\n`, 'utf8');
    writeFileSync(localPath, originalLocal);
    for (const [baseText, fragmentText, args] of [
      [
        '[features.token_budget]\nenabled = false\n', '[features.token_budget]\nenabled = true\n',
        ['merge-install', '--source', managedPath, '--target', localPath, '--output', localPath]
      ],
      [
        '[features]\nruntime_metrics = false\n', '[features]\nruntime_metrics = true\n',
        ['publish-sync', '--local', localPath, '--managed', managedPath, '--output', managedPath]
      ],
      [
        '[features]\nruntime_metrics = false\n', 'features.token_budget.enabled = true\n',
        ['merge-install', '--source', managedPath, '--target', localPath, '--output', localPath]
      ]
    ]) {
      writeFileSync(managedPath, baseText, 'utf8');
      writeFileSync(fragmentPath, fragmentText, 'utf8');
      const result = spawnSync(process.execPath, ['tools/config-toml-ops.cjs', ...args], { cwd: process.cwd(), encoding: 'utf8' });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /features\.token_budget/);
      assert.equal(readFileSync(managedPath, 'utf8'), baseText);
      assert.equal(readFileSync(fragmentPath, 'utf8'), fragmentText);
      assert.deepStrictEqual(readFileSync(localPath), originalLocal);
    }

    const originalBase = Buffer.from('[features]\nruntime_metrics = false\n', 'utf8');
    const originalFragment = Buffer.from('[features.token_budget]\nenabled = true\n', 'utf8');
    writeFileSync(managedPath, originalBase);
    writeFileSync(fragmentPath, originalFragment);
    const reservedPaths = [
      [managedPath, fragmentPath],
      [join(tempDir, threadMemoryFragment.toUpperCase()), managedPath]
    ];
    for (const [basePath, outputPath] of reservedPaths) {
      const result = spawnSync(process.execPath, [
        'tools/config-toml-ops.cjs', 'publish-sync', '--local', localPath, '--managed', basePath, '--output', outputPath
      ], { cwd: process.cwd(), encoding: 'utf8' });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /reserved for the thread-memory configuration fragment/);
      assert.deepStrictEqual(readFileSync(managedPath), originalBase);
      assert.deepStrictEqual(readFileSync(fragmentPath), originalFragment);
      assert.deepStrictEqual(readFileSync(localPath), originalLocal);
    }
  });
});

test('validated TOML writes leave the existing output bytes unchanged when generated content is invalid', () => {
  withTempDir((tempDir) => {
    const outputPath = join(tempDir, 'output.toml');
    const originalContent = Buffer.from('model = "gpt-5.4"\r\n', 'utf8');
    writeFileSync(outputPath, originalContent);

    const dottedCollision = 'features.token_budget.enabled = true\n[features.token_budget]\nreminder_threshold_tokens = 123\n';
    assert.doesNotThrow(() => TOML.parse(dottedCollision));
    for (const invalidContent of ['model = \n', dottedCollision]) {
      assert.throws(
        () => writeValidatedTomlContent(outputPath, invalidContent),
        /Refusing to write invalid generated TOML.*output\.toml/
      );
      assert.deepStrictEqual(readFileSync(outputPath), originalContent);
    }
  });
});

test('validated TOML writes reject a changed in-place target without replacing it', () => {
  withTempDir((tempDir) => {
    const outputPath = join(tempDir, 'output.toml');
    writeFileSync(outputPath, 'model = "gpt-5.4"\n', 'utf8');
    const expectedSnapshot = readTomlSnapshot(outputPath);
    const concurrentContent = Buffer.from('model = "gpt-5.6-terra"\r\n', 'utf8');
    writeFileSync(outputPath, concurrentContent);

    assert.throws(
      () => writeValidatedTomlContent(outputPath, 'model = "gpt-5.6-sol"\n', { expectedSnapshot }),
      /Refusing to replace .*output\.toml because it changed while TOML output was being generated/
    );
    assert.deepStrictEqual(readFileSync(outputPath), concurrentContent);
  });
});

test('merge-install updates mixed inline MCP tables and preserves local child source text', () => {
  withTempDir((tempDir) => {
    const sourcePath = join(tempDir, 'source.toml');
    const targetPath = join(tempDir, 'target.toml');
    const targetContent = Buffer.from(
      "mcp_servers = { managed = { command = 'stale.exe' }, node_repl = { command = 'node-repl.exe' } }\r\n",
      'utf8'
    );
    writeFileSync(sourcePath, '[mcp_servers.managed]\ncommand = "managed.exe"\n', 'utf8');
    writeFileSync(targetPath, targetContent);

    const result = spawnSync(
      process.execPath,
      [
        'tools/config-toml-ops.cjs',
        'merge-install',
        '--source',
        sourcePath,
        '--target',
        targetPath,
        '--output',
        targetPath
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8'
      }
    );

    assert.equal(result.status, 0, result.stderr);
    const output = readFileSync(targetPath, 'utf8');
    assert.ok(output.includes("node_repl = { command = 'node-repl.exe' }"));
    assert.deepStrictEqual(TOML.parse(output).mcp_servers, {
      managed: { command: 'managed.exe' },
      node_repl: { command: 'node-repl.exe' }
    });
  });
});

test('merge-install keeps preserved fields in their table at a shared insertion boundary', () => {
  const sourceConfig = { features: { apps: false }, tui: { status_line: ['model'], show_tooltips: false } };
  const targetText = '[features]\napps = false\nold_setting = true\n[tui]\nstatus_line = ["model"]\n';
  const targetConfig = TOML.parse(targetText);
  const mergedConfig = buildMergeInstallConfig(sourceConfig, targetConfig);
  const output = buildMergeInstallTomlContent({ sourceConfig, targetConfig, mergedConfig, targetText });
  assert.deepStrictEqual(TOML.parse(output), mergedConfig);
  assert.deepStrictEqual(TOML.parse(output).tui, sourceConfig.tui);
});

for (const [name, sourceText, targetText] of [
  ['dotted inline children', 'hooks = { x = { y = 2, z = 3 } }', 'hooks = { x.y = 1 }'],
  ['root assignment without final newline', 'model = "old"', 'foo = 1\nmodel = "old"'],
  ['nested arrays of tables', '[hooks]\nmanaged = true', '[[hooks.SessionStart]]\nmatcher = "startup"\n[[hooks.SessionStart.hooks]]\ncommand = "foo"\ntype = "command"\n'],
  ['partially changed array of tables', 'hooks = { SessionStart = [{ matcher = "same" }, { matcher = "new" }] }', '[[hooks.SessionStart]]\nmatcher = "same"\n[[hooks.SessionStart]]\nmatcher = "old"\n'],
  ['appended array of tables item', 'hooks = { SessionStart = [{ matcher = "same" }, { matcher = "new" }] }', '[[hooks.SessionStart]]\nmatcher = "same"\n'],
  ['unchanged array beside changed field', 'hooks = { flag = true, SessionStart = [{ matcher = "same" }] }', '[hooks]\nflag = false\n[[hooks.SessionStart]]\nmatcher = "same"\n'],
  ['changed offset datetime', 'x = 1979-05-27T07:32:00Z', 'x = 1980-05-27T07:32:00Z'],
  ['date and offset datetime at midnight', 'x = 1979-05-27', 'x = 1979-05-27T00:00:00Z'],
  ['NaN', 'x = nan', 'x = nan'],
  ['inline arrays and datetime', 'x = { a = [{ date = 1979-05-27T00:00:00Z, values = [1, 2] }] }', 'x = { a = [] }']
]) {
  test(`merge-install preserves expected semantics for ${name}`, () => {
    const sourceConfig = TOML.parse(sourceText);
    const targetConfig = TOML.parse(targetText);
    const mergedConfig = buildMergeInstallConfig(sourceConfig, targetConfig);
    const output = buildMergeInstallTomlContent({ sourceConfig, targetConfig, mergedConfig, targetText });
    assert.deepStrictEqual(TOML.parse(output), mergedConfig);
  });
}


test('install and publish retain literal __proto__ configuration keys', () => {
  const cases = [
    ['"__proto__" = "hello"\n', ''],
    ['[mcp_servers."__proto__"]\ncommand = "new"\n', '[mcp_servers."__proto__"]\ncommand = "old"\n'],
    ['[hooks."__proto__"]\nenabled = true\n', '[hooks."__proto__"]\nenabled = false\n']
  ];
  for (const [sourceText, targetText] of cases) {
    const sourceConfig = TOML.parse(sourceText);
    const targetConfig = TOML.parse(targetText);
    const mergedConfig = buildMergeInstallConfig(sourceConfig, targetConfig);
    const output = buildMergeInstallTomlContent({ sourceConfig, targetConfig, mergedConfig, targetText });
    assert.deepStrictEqual(TOML.parse(output), sourceConfig);
    assert.deepStrictEqual(buildPublishedSyncConfig(sourceConfig, sourceConfig), sourceConfig);
  }
});
