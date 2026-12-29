import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, resolve} from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';

const execute = promisify(execFile), sourceRoot = resolve(import.meta.dirname, '..');
const baseline = process.env.DHARMA_PACK_VERIFIER_BASELINE_SHA;
if (baseline && !/^[a-f0-9]{40}$/.test(baseline)) throw new Error('verifier_baseline_invalid');
const verifier = baseline
  ? (await execute('git', ['show', `${baseline}:scripts/verify-package.mjs`], {cwd: sourceRoot, windowsHide: true})).stdout
  : await readFile(new URL('./verify-package.mjs', import.meta.url));
const workspaces = ['contracts', 'secure-store', 'policy', 'provider-adapters', 'better-harness-bridge',
  'evidence-reduction', 'relay-client', 'local-vault', 'task-runner', 'skill-manager', 'sdk', 'cli'];
const required = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSES/Qoder-Better-Harness-MIT.txt',
  '.agents/plugins/marketplace.json', 'plugins/dharma-agent-fabric/.codex-plugin/plugin.json',
  'plugins/dharma-agent-fabric/.mcp.json', 'plugins/dharma-agent-fabric/skills/dharma-agent-fabric/SKILL.md',
  'packages/cli/dist/index.js', 'packages/provider-adapters/dist/knowledge-server.js',
  ...['trajectory-capsule', 'evidence-request', 'evidence-response'].map(name => `packages/cli/dist/schemas/${name}.schema.json`)];

for (const suffix of ['contracts', 'evidence-reduction', 'local-vault', 'policy', 'provider-adapters', 'relay-client', 'sdk', 'secure-store', 'skill-manager', 'task-runner', 'unknown']) {
  for (const defect of suffix === 'unknown' ? ['undeclared'] : ['missing', 'range']) {
    test(`official pack verifier rejects CLI ${suffix} ${defect} before invoking npm`, async () => {
      const parent = await realpath(tmpdir()), root = await mkdtemp(resolve(parent, 'dharma-cli-pins-'));
      try {
        for (const path of required) {
          await mkdir(dirname(resolve(root, path)), {recursive: true});
          await writeFile(resolve(root, path), path === 'THIRD_PARTY_NOTICES.md' ? 'Better Harness MIT' : 'synthetic');
        }
        for (const workspace of workspaces) {
          const manifest = JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
          if (workspace === 'cli') {
            const name = `@dharma-ai-labs/agent-fabric-${suffix}`;
            if (defect === 'undeclared') manifest.dependencies[name] = '0.0.1';
            else if (defect === 'missing') delete manifest.dependencies[name];
            else manifest.dependencies[name] = `^${manifest.dependencies[name]}`;
          }
          const path = resolve(root, 'packages', workspace, 'package.json');
          await mkdir(dirname(path), {recursive: true}); await writeFile(path, JSON.stringify(manifest));
        }
        await mkdir(resolve(root, 'scripts'), {recursive: true});
        await writeFile(resolve(root, 'scripts/verify.mjs'), verifier);
        await assert.rejects(execute(process.execPath, [resolve(root, 'scripts/verify.mjs')], {
          cwd: root, timeout: 10_000, env: {...process.env, npm_execpath: resolve(root, 'must-not-execute.mjs')}, windowsHide: true,
        }), error => error.code === 1 && error.stdout === ''
          && error.stderr.includes(suffix === 'unknown' ? 'cli_runtime_package_unknown' : `cli_runtime_package_pin_invalid:${suffix}`)
          && !error.stderr.includes('MODULE_NOT_FOUND'));
      } finally {
        assert.equal(dirname(root), parent); assert.ok(root.startsWith(resolve(parent, 'dharma-cli-pins-')));
        await rm(root, {recursive: true, force: true});
      }
    });
  }
}

test('CLI pins a relay client published with setupClaimFailureMessage', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const relay = await manifest('relay-client'), cli = await manifest('cli');
  // 0.2.36 is on npm without this export. CI links the workspace copy, but a published CLI
  // pinned to 0.2.36 would stop at module load on every command, not only setup.
  assert.ok(relay.version.localeCompare('0.2.37', undefined, {numeric: true}) >= 0, `relay-client ${relay.version} is published without the export`);
  assert.equal(cli.dependencies[relay.name], relay.version);
});

test('CLI pins runtime packages published with providerLaunch and requiredSkillFiles', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, runner, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'provider-adapters', 'task-runner', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.39 is on npm without providerLaunch, so a published CLI pinned to it
  // would stop at module load. task-runner 0.1.41 would silently ignore requiredSkillFiles.
  assert.ok(atLeast(provider.version, '0.1.40'), `provider-adapters ${provider.version} is published without providerLaunch`);
  assert.ok(atLeast(runner.version, '0.1.42'), `task-runner ${runner.version} is published without requiredSkillFiles`);
  assert.equal(cli.dependencies[provider.name], provider.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
  // One provider-adapters copy in the install: the packages that pin it move with it.
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(lifecycle.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
});

test('CLI pins provider-adapters published with providerCapabilityWithoutExecutable', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider] = await Promise.all(['cli', 'provider-adapters'].map(manifest));
  // #427's relay provider guard imports providerCapabilityWithoutExecutable. provider-adapters 0.1.40 is on npm
  // without it, so a published CLI pinned to 0.1.40 would stop at module load.
  assert.ok(provider.version.localeCompare('0.1.41', undefined, {numeric: true}) >= 0,
    `provider-adapters ${provider.version} is published without providerCapabilityWithoutExecutable`);
  assert.equal(cli.dependencies[provider.name], provider.version);
});

test('CLI pins contracts, task-runner and local-vault published with the 0.2.225 exports', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, contracts, runner, vault] = await Promise.all(['cli', 'contracts', 'task-runner', 'local-vault'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // Each of these is on npm without an export the 0.2.225 CLI uses, so a published CLI pinned to it
  // would fail at module load or at the call: contracts 0.1.18 lacks the session-message/v1 helpers (#445), task-runner
  // 0.1.43 lacks registeredCommandEnvironment and acceptanceCommandEnvironmentPolicy (#487, #489), and
  // local-vault 0.1.37 lacks countProviderSessionTaskExports (#472).
  assert.ok(atLeast(contracts.version, '0.1.19'), `contracts ${contracts.version} is published without the session-message helpers`);
  assert.ok(atLeast(runner.version, '0.1.44'), `task-runner ${runner.version} is published without the command environment exports`);
  assert.ok(atLeast(vault.version, '0.1.38'), `local-vault ${vault.version} is published without countProviderSessionTaskExports`);
  assert.equal(cli.dependencies[contracts.name], contracts.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
});

test('CLI pins a relay client published with serverCode and relay_response_timeout', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const relay = await manifest('relay-client'), cli = await manifest('cli');
  // 0.2.37 and 0.2.38 are on npm without AgentFabricRequestError.serverCode and the
  // relay_response_timeout code. The CLI loads relay-client from npm, so an installed CLI
  // reports these #513 diagnostics only when it pins a later relay-client.
  assert.ok(relay.version.localeCompare('0.2.39', undefined, {numeric: true}) >= 0, `relay-client ${relay.version} is published without serverCode`);
  assert.equal(cli.dependencies[relay.name], relay.version);
});

test('CLI pins a relay client published with the relay_connect_timeout limit', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const relay = await manifest('relay-client'), cli = await manifest('cli');
  // 0.2.39 and earlier hold device signing control for up to 90 s while a relay connection never
  // opens. #512 bounds that connect phase at 30 s with the relay_connect_timeout code; an installed
  // CLI gets the shorter hold only when it pins a later relay-client.
  assert.ok(relay.version.localeCompare('0.2.40', undefined, {numeric: true}) >= 0, `relay-client ${relay.version} has no connect limit`);
  assert.equal(cli.dependencies[relay.name], relay.version);
});

test('CLI pins provider-adapters, evidence-reduction, task-runner and local-vault published with hidden child windows', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, evidence, runner, vault] = await Promise.all(
    ['cli', 'provider-adapters', 'evidence-reduction', 'task-runner', 'local-vault'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.41 is on npm with version and sign-in probes and a process run that start
  // their children without windowsHide (#531), so on Windows each opens a console window. The CLI
  // loads provider-adapters from npm, directly and through evidence-reduction, task-runner and
  // local-vault, so each of those pins the later provider-adapters and the CLI pins them all.
  assert.ok(atLeast(provider.version, '0.1.42'), `provider-adapters ${provider.version} is published without windowsHide`);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  for (const runtime of [provider, evidence, runner, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins a relay client published with setup claim clock-skew correction', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const relay = await manifest('relay-client'), cli = await manifest('cli');
  // 0.2.40 is on npm with a setup claim that fails as response_invalid when this machine's clock is more
  // than 5 s behind the server, and without the clock_skew reason. #542 corrects up to 45 s and reports
  // clock_skew with clockOffsetSeconds beyond that; an installed CLI gets it only when it pins a later relay-client.
  assert.ok(relay.version.localeCompare('0.2.41', undefined, {numeric: true}) >= 0, `relay-client ${relay.version} has no clock-skew correction`);
  assert.equal(cli.dependencies[relay.name], relay.version);
});

test('CLI pins provider-adapters, evidence-reduction, task-runner and local-vault published with executable-aware Codex and Claude capability', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, evidence, runner, vault] = await Promise.all(
    ['cli', 'provider-adapters', 'evidence-reduction', 'task-runner', 'local-vault'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.42 is on npm with Codex and Claude adapters that report evidence available when no
  // executable is installed, so the platform registers an active endpoint for them on such a host.
  // #544 reports nothing available without the executable. The CLI loads provider-adapters from npm,
  // directly and through evidence-reduction, task-runner and local-vault, so each of those pins the
  // later provider-adapters and the CLI pins them all.
  assert.ok(atLeast(provider.version, '0.1.43'), `provider-adapters ${provider.version} reports Codex and Claude capability without an executable`);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  for (const runtime of [provider, evidence, runner, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins provider-adapters, evidence-reduction, task-runner and local-vault published with Claude tools limited to the task authority', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, evidence, runner, vault] = await Promise.all(
    ['cli', 'provider-adapters', 'evidence-reduction', 'task-runner', 'local-vault'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.43 is on npm with a Claude task argv that keeps Edit and Write available and
  // auto-approved (acceptEdits, no --tools) for a read-only signed task. #508 passes --tools with only
  // the authorized tools and runs read-only tasks with dontAsk. The CLI loads provider-adapters from npm,
  // directly and through evidence-reduction, task-runner and local-vault, so each of those pins the
  // later provider-adapters and the CLI pins them all.
  assert.ok(atLeast(provider.version, '0.1.44'), `provider-adapters ${provider.version} lets read-only Claude tasks edit`);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  for (const runtime of [provider, evidence, runner, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins a relay client published with the Linux credential store setup failure', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const relay = await manifest('relay-client'), cli = await manifest('cli');
  // 0.2.41 is on npm with a setup claim that reports a failed Linux Secret Service probe at store_preflight
  // without a reason or fix. #551 reports credential_store_unavailable with the keyring fix; an installed
  // CLI gets it only when it pins a later relay-client.
  assert.ok(relay.version.localeCompare('0.2.42', undefined, {numeric: true}) >= 0, `relay-client ${relay.version} has no credential_store_unavailable reason`);
  assert.equal(cli.dependencies[relay.name], relay.version);
});

test('CLI pins provider-adapters, evidence-reduction, task-runner and local-vault published with session segment capture', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, evidence, runner, vault, lifecycle] = await Promise.all(
    ['cli', 'provider-adapters', 'evidence-reduction', 'task-runner', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.44 is on npm without readSessionTurns, listProviderSessionFiles, providerSessionId and
  // sessionWorkspaceQualified, and evidence-reduction 0.2.43 without trajectorySegmentSessionLink,
  // TRAJECTORY_SEGMENT_TOO_LARGE and segment capsules (#502). A published CLI pinned to either would stop at
  // module load. The CLI loads both from npm, directly and through task-runner and local-vault, so each of
  // those pins the later versions and the CLI pins them all.
  assert.ok(atLeast(provider.version, '0.1.45'), `provider-adapters ${provider.version} is published without readSessionTurns`);
  assert.ok(atLeast(evidence.version, '0.2.44'), `evidence-reduction ${evidence.version} is published without segment capsules`);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(lifecycle.dependencies[evidence.name], evidence.version);
  for (const runtime of [provider, evidence, runner, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins evidence-reduction and local-vault published with HQ-accepted redaction receipt classes', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // evidence-reduction 0.2.44 is on npm and reports the receipt classes google_api_key, slack_token and
  // generic_secret, which HQ's automatic capsule validator rejects. 0.2.45 reports authorization for them and
  // exports SECRET_REDACTION_RECEIPT_CLASSES. The CLI loads it from npm, directly and through local-vault, so
  // local-vault pins the later version and the CLI pins both.
  assert.ok(atLeast(evidence.version, '0.2.45'), `evidence-reduction ${evidence.version} reports redaction classes HQ rejects`);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(lifecycle.dependencies[evidence.name], evidence.version);
  for (const runtime of [evidence, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins evidence-reduction and local-vault published with outbound token credential redaction', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // evidence-reduction 0.2.45 is on npm without the redactTokenCredentials and replaceSecretFieldNames options:
  // a CLI that loads it sends token-named values and secret-named keys that HQ rejects as secret disclosures.
  // 0.2.46 adds both, so local-vault pins it and the CLI pins both.
  assert.ok(atLeast(evidence.version, '0.2.46'), `evidence-reduction ${evidence.version} lacks outbound token credential redaction`);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(lifecycle.dependencies[evidence.name], evidence.version);
  for (const runtime of [evidence, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins evidence-reduction and local-vault published with colon-form and spaced credential redaction', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // evidence-reduction 0.2.46 is on npm without the secret_line, secret_json_field and netrc_password rules:
  // a CLI that loads it sends 'password: value' and 'NPM_TOKEN = value' lines inside captured text.
  // 0.2.47 adds them, so local-vault pins it and the CLI pins both.
  assert.ok(atLeast(evidence.version, '0.2.47'), `evidence-reduction ${evidence.version} lacks colon-form credential redaction`);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(lifecycle.dependencies[evidence.name], evidence.version);
  for (const runtime of [evidence, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins provider-adapters, evidence-reduction, task-runner and local-vault published with bounded session capture', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, evidence, runner, vault, lifecycle] = await Promise.all(
    ['cli', 'provider-adapters', 'evidence-reduction', 'task-runner', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.45 is on npm without the readSessionTurns resume option, so a capture pass cut at its
  // tick deadline cannot continue inside a turn. evidence-reduction 0.2.47 is on npm with the regular-expression
  // exclude matcher that took seconds to minutes on one long tool payload. 0.1.46 and 0.2.48 add the resume
  // option and the segment matcher; task-runner and local-vault pin them and the CLI pins them all.
  assert.ok(atLeast(provider.version, '0.1.46'), `provider-adapters ${provider.version} lacks the readSessionTurns resume option`);
  assert.ok(atLeast(evidence.version, '0.2.48'), `evidence-reduction ${evidence.version} lacks the segment exclude matcher`);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(lifecycle.dependencies[evidence.name], evidence.version);
  for (const runtime of [provider, evidence, runner, vault]) assert.equal(cli.dependencies[runtime.name], runtime.version);
});

test('CLI pins provider-adapters published with the Codex npm-bin fallback for login shells', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, evidence, runner] = await Promise.all(
    ['cli', 'provider-adapters', 'evidence-reduction', 'task-runner'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.46 is on npm without the CODEX_MANAGED_PACKAGE_ROOT fallback, so a setup run through a
  // login shell that resets PATH finds no codex and registers it without task execution. 0.1.47 adds the fallback;
  // evidence-reduction and task-runner pin it and the CLI pins it.
  assert.ok(atLeast(provider.version, '0.1.47'), `provider-adapters ${provider.version} lacks the Codex npm-bin fallback`);
  assert.equal(evidence.dependencies[provider.name], provider.version);
  assert.equal(runner.dependencies[provider.name], provider.version);
  assert.equal(cli.dependencies[provider.name], provider.version);
});

test('CLI pins relay-client published with the reclaim of a recovery marker whose owner has stopped', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, relay] = await Promise.all(['cli', 'relay-client'].map(manifest));
  // relay-client 0.2.42 is on npm without reclaimStoppedRelayLockMarkers, which this CLI imports for `relay stop`.
  // 0.2.43 adds it and reclaims such a marker when a relay starts.
  assert.ok(relay.version.localeCompare('0.2.43', undefined, {numeric: true}) >= 0, `relay-client ${relay.version} has no marker reclaim`);
  assert.equal(cli.dependencies[relay.name], relay.version);
});

test('CLI pins task-runner published with the registered-command sandbox', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, runner] = await Promise.all(['cli', 'task-runner'].map(manifest));
  // task-runner 0.1.50 is on npm without the command sandbox exports (detectRegisteredCommandSandbox, SANDBOX_FIX),
  // which this CLI imports for task admission and `relay sandbox status`. 0.1.51 adds them.
  assert.ok(runner.version.localeCompare('0.1.51', undefined, {numeric: true}) >= 0, `task-runner ${runner.version} has no command sandbox`);
  assert.equal(cli.dependencies[runner.name], runner.version);
});

test('CLI and its runtime packages pin the releases with the evidence and keychain hardening', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, store, provider, evidence, vault, relay, runner] = await Promise.all(
    ['cli', 'secure-store', 'provider-adapters', 'evidence-reduction', 'local-vault', 'relay-client', 'task-runner'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // secure-store 0.1.10, provider-adapters 0.1.47 and evidence-reduction 0.2.49 are on npm without the hardening:
  // macOS keychain values on stdin, workspace attribution by provider context only, and tool results linked to an
  // excluded-path call kept local. Every package that pins one of them pins the release that has it.
  assert.ok(atLeast(store.version, '0.1.11'), `secure-store ${store.version} lacks the keychain hardening`);
  assert.ok(atLeast(provider.version, '0.1.48'), `provider-adapters ${provider.version} lacks the workspace attribution fix`);
  assert.ok(atLeast(evidence.version, '0.2.50'), `evidence-reduction ${evidence.version} lacks the linked-result exclusion`);
  for (const consumer of [vault, relay, cli]) assert.equal(consumer.dependencies[store.name], store.version);
  for (const consumer of [evidence, runner, cli]) assert.equal(consumer.dependencies[provider.name], provider.version);
  for (const consumer of [vault, cli]) assert.equal(consumer.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
  assert.equal(cli.dependencies[relay.name], relay.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
});

test('CLI pins evidence-reduction published with the excluded-value echo redaction', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, evidence, vault] = await Promise.all(['cli', 'evidence-reduction', 'local-vault'].map(manifest));
  // evidence-reduction 0.2.50 is on npm without excludedValueDigests, which this CLI imports to redact values
  // read from an excluded path where a session repeats them. 0.2.51 adds it; local-vault and the CLI pin it.
  assert.ok(evidence.version.localeCompare('0.2.51', undefined, {numeric: true}) >= 0, `evidence-reduction ${evidence.version} has no echo redaction`);
  assert.equal(vault.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
});

test('CLI pins provider-adapters published with the session listing filter', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, runner, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'provider-adapters', 'task-runner', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  // provider-adapters 0.1.48 is on npm without the include option of listProviderSessionFiles, which the relay
  // capture passes to skip transcripts outside the allowlist. 0.1.49 adds it; every package that pins it moves.
  assert.ok(provider.version.localeCompare('0.1.49', undefined, {numeric: true}) >= 0,
    `provider-adapters ${provider.version} has no session listing filter`);
  for (const consumer of [cli, runner, evidence]) assert.equal(consumer.dependencies[provider.name], provider.version);
  for (const consumer of [cli, vault, lifecycle]) assert.equal(consumer.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
});

test('CLI pins evidence-reduction and task-runner published with the excluded-path and exec-rule fixes', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, runner, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'provider-adapters', 'task-runner', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  // evidence-reduction 0.2.52 is on npm without the excluded-path shell forms and the bracket-range fix, and
  // task-runner 0.1.53 and provider-adapters 0.1.49 without the relayed Codex exec-rule fix. Every package that
  // pins them moves.
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  assert.ok(atLeast(evidence.version, '0.2.53'), `evidence-reduction ${evidence.version} lacks the excluded-path fixes`);
  assert.ok(atLeast(runner.version, '0.1.54'), `task-runner ${runner.version} lacks the exec-rule fix`);
  assert.ok(atLeast(provider.version, '0.1.50'), `provider-adapters ${provider.version} lacks the exec-rule fix`);
  for (const consumer of [cli, runner, evidence]) assert.equal(consumer.dependencies[provider.name], provider.version);
  for (const consumer of [cli, vault, lifecycle]) assert.equal(consumer.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
});

test('CLI pins evidence-reduction published with the further excluded-path forms', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, evidence, vault, lifecycle] = await Promise.all(['cli', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  // evidence-reduction 0.2.53 is on npm without the PowerShell, cmd, interpreter, ssh and tool-glob forms of the
  // excluded-path check. Every package that pins it moves.
  assert.ok(evidence.version.localeCompare('0.2.54', undefined, {numeric: true}) >= 0,
    `evidence-reduction ${evidence.version} lacks the further excluded-path forms`);
  for (const consumer of [cli, vault, lifecycle]) assert.equal(consumer.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
});

test('CLI pins contracts and task-runner published with the contained task class', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, contracts, runner, lifecycle] = await Promise.all(['cli', 'contracts', 'task-runner', 'lifecycle-adapter'].map(manifest));
  // contracts 0.1.19 is on npm with a task envelope schema that rejects taskClass and contained_task_linux_v1, and
  // task-runner 0.1.54 without the contained admission and its exports. Every package that pins them moves.
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  assert.ok(atLeast(contracts.version, '0.1.20'), `contracts ${contracts.version} is published without the contained class`);
  assert.ok(atLeast(runner.version, '0.1.55'), `task-runner ${runner.version} is published without contained admission`);
  for (const consumer of [cli, runner, lifecycle]) assert.equal(consumer.dependencies[contracts.name], contracts.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
});

test('CLI release that pins the contained task class is newer than the published 0.2.247', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, contracts, runner] = await Promise.all(['cli', 'contracts', 'task-runner'].map(manifest));
  // CLI 0.2.247 is on npm pinned to contracts 0.1.19 and task-runner 0.1.54. The pins to contracts 0.1.20 and
  // task-runner 0.1.55 reach users only in a new CLI version, and the publish job skips a version already on npm.
  assert.ok(cli.version.localeCompare('0.2.248', undefined, {numeric: true}) >= 0,
    `CLI ${cli.version} is already published with the old contracts and task-runner pins`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  for (const [workspace, current] of [['cli', cli], ['contracts', contracts], ['task-runner', runner]]) {
    assert.equal(lock.packages[`packages/${workspace}`].version, current.version);
  }
  assert.equal(lock.packages['packages/cli'].dependencies[contracts.name], contracts.version);
  assert.equal(lock.packages['packages/cli'].dependencies[runner.name], runner.version);
});

test('CLI pins provider-adapters published with the Codex 0.179 profile readback', async () => {
  const manifest = async workspace => JSON.parse(await readFile(resolve(sourceRoot, 'packages', workspace, 'package.json'), 'utf8'));
  const [cli, provider, runner, evidence, vault, lifecycle] = await Promise.all(
    ['cli', 'provider-adapters', 'task-runner', 'evidence-reduction', 'local-vault', 'lifecycle-adapter'].map(manifest));
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // provider-adapters 0.1.50 is on npm with a restricted-profile check that rejects the null credentials and
  // transparent_tcp keys Codex 0.179 serializes, so Linux named-Codex setup stops before browser approval.
  // 0.1.51 accepts them only when null; every package that pins it moves, and the CLI ships as 0.2.249.
  assert.ok(atLeast(provider.version, '0.1.51'), `provider-adapters ${provider.version} rejects Codex 0.179 profiles`);
  assert.ok(atLeast(evidence.version, '0.2.55'), `evidence-reduction ${evidence.version} is published with the old pin`);
  assert.ok(atLeast(runner.version, '0.1.56'), `task-runner ${runner.version} is published with the old pin`);
  // local-vault 0.1.53 is on npm and refuses a setup-session result that names its startup category.
  assert.ok(atLeast(vault.version, '0.1.54'), `local-vault ${vault.version} is published without the setup failure category`);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['packages/local-vault'].version, vault.version);
  assert.equal(lock.packages['packages/cli'].dependencies[vault.name], vault.version);
  assert.ok(atLeast(cli.version, '0.2.249'), `CLI ${cli.version} is published with the old pins`);
  for (const consumer of [cli, runner, evidence]) assert.equal(consumer.dependencies[provider.name], provider.version);
  for (const consumer of [cli, vault, lifecycle]) assert.equal(consumer.dependencies[evidence.name], evidence.version);
  assert.equal(cli.dependencies[runner.name], runner.version);
  assert.equal(cli.dependencies[vault.name], vault.version);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
});

test('CLI release with the Codex 0.179 provider-home sandbox profile is newer than the published 0.2.249', async () => {
  const cli = JSON.parse(await readFile(resolve(sourceRoot, 'packages', 'cli', 'package.json'), 'utf8'));
  // CLI 0.2.249 is on npm denying the whole Codex home, so Codex 0.179 cannot start its sandbox helper from
  // CODEX_HOME/tmp and named-Codex setup stops at thread/start. The fix reaches users only in a new CLI version.
  assert.ok(cli.version.localeCompare('0.2.250', undefined, {numeric: true}) >= 0,
    `CLI ${cli.version} is already published with the whole-home deny`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release with the Linux secure-store preflight and Codex 0.179 tool-call field is newer than the published 0.2.250', async () => {
  const cli = JSON.parse(await readFile(resolve(sourceRoot, 'packages', 'cli', 'package.json'), 'utf8'));
  // CLI 0.2.250 is on npm refusing Codex 0.179 setup tool calls that carry supportedResultFormat, and it hides
  // a missing Linux Secret Service behind setup_runtime_unclassified. The fix reaches users only in a new CLI version.
  assert.ok(cli.version.localeCompare('0.2.251', undefined, {numeric: true}) >= 0,
    `CLI ${cli.version} is already published without the Linux setup fixes`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release with the setup intent-expiry code and setup-side activation is newer than the published 0.2.251', async () => {
  const cli = JSON.parse(await readFile(resolve(sourceRoot, 'packages', 'cli', 'package.json'), 'utf8'));
  // CLI 0.2.251 is on npm reporting an expired setup prompt as an unconfirmed readiness, and its setup waits on the
  // background relay to install an offered package. The fixes reach users only in a new CLI version.
  assert.ok(cli.version.localeCompare('0.2.252', undefined, {numeric: true}) >= 0,
    `CLI ${cli.version} is already published without the setup expiry and activation fixes`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release with the shared setup session, relay version check and read-only session is newer than the published 0.2.252', async () => {
  const cli = JSON.parse(await readFile(resolve(sourceRoot, 'packages', 'cli', 'package.json'), 'utf8'));
  // CLI 0.2.252 is on npm opening a new signed session for every startup check, which can use up setup's 120 seconds.
  // It also hides an older relay's version and stops setup when a repository has no approved write folder.
  // The fixes reach users only in a new CLI version.
  assert.ok(cli.version.localeCompare('0.2.253', undefined, {numeric: true}) >= 0,
    `CLI ${cli.version} is already published without the setup startup fixes`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release with setup reads that hold while the relay renews is newer than the published 0.2.253', async () => {
  const cli = JSON.parse(await readFile(resolve(sourceRoot, 'packages', 'cli', 'package.json'), 'utf8'));
  // CLI 0.2.253 is on npm refusing a finished setup when the relay renews the authorization or replaces its poll file
  // during the last checks. The fixes reach users only in a new CLI version.
  assert.ok(cli.version.localeCompare('0.2.254', undefined, {numeric: true}) >= 0,
    `CLI ${cli.version} is already published without the setup renewal fixes`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = JSON.parse(await readFile(resolve(sourceRoot, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release that lets setup sign beside a busy relay ships with the relay client that carries the change', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const client = await read('packages', 'relay-client', 'package.json');
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // relay-client 0.2.44 and CLI 0.2.254 are on npm. There, a relay retakes signing control at once and a setup beside
  // it can time out. Both versions have to move, or the new CLI installs the published relay client without the change.
  assert.ok(atLeast(client.version, '0.2.45'), `relay-client ${client.version} is already published without the release gap`);
  assert.ok(atLeast(cli.version, '0.2.255'), `CLI ${cli.version} is already published without the signing wait fixes`);
  assert.equal(cli.dependencies['@dharma-ai-labs/agent-fabric-relay-client'], client.version);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  const lock = await read('package-lock.json');
  assert.equal(lock.packages['packages/cli'].version, cli.version);
  assert.equal(lock.packages['packages/cli'].dependencies['@dharma-ai-labs/agent-fabric-relay-client'], client.version);
  assert.equal(lock.packages['packages/relay-client'].version, client.version);
});

test('CLI release that keeps connectors out of Codex runs and gives setup 45 minutes ships every package that carries the changes', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const lock = await read('package-lock.json');
  const atLeast = (version, floor) => version.localeCompare(floor, undefined, {numeric: true}) >= 0;
  // The versions just below these are on npm: tasks there start Codex with the account's connectors, write tasks are not
  // told about their copy, and setup must finish within 15 minutes. Evidence-reduction moves because it pins provider-adapters.
  for (const [name, floor] of [['provider-adapters', '0.1.52'], ['task-runner', '0.1.57'], ['relay-client', '0.2.46'],
    ['local-vault', '0.1.55'], ['evidence-reduction', '0.2.56']]) {
    const manifest = await read('packages', name, 'package.json');
    assert.ok(atLeast(manifest.version, floor), `${name} ${manifest.version} is already published without the changes`);
    assert.equal(cli.dependencies[`@dharma-ai-labs/agent-fabric-${name}`], manifest.version);
    assert.equal(lock.packages[`packages/${name}`].version, manifest.version);
    assert.equal(lock.packages['packages/cli'].dependencies[`@dharma-ai-labs/agent-fabric-${name}`], manifest.version);
  }
  const provider = await read('packages', 'provider-adapters', 'package.json');
  for (const name of ['task-runner', 'evidence-reduction']) {
    const manifest = await read('packages', name, 'package.json');
    assert.equal(manifest.dependencies['@dharma-ai-labs/agent-fabric-provider-adapters'], provider.version);
    assert.equal(lock.packages[`packages/${name}`].dependencies['@dharma-ai-labs/agent-fabric-provider-adapters'], provider.version);
  }
  assert.ok(atLeast(cli.version, '0.2.256'), `CLI ${cli.version} is already published without the changes`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release with the shared setup source check and the startup lock wait has a version of its own', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const lock = await read('package-lock.json');
  // 0.2.256 is on npm: setup there reads the git source around every step and gives up on a busy startup lock after 250 ms.
  assert.ok(cli.version.localeCompare('0.2.257', undefined, {numeric: true}) >= 0, `CLI ${cli.version} is already published without the changes`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release that leaves a session start to the relay supervisor has a version of its own', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const lock = await read('package-lock.json');
  // 0.2.257 is on npm: sessions start there can win the race against the relay and leave a session that setup refuses.
  assert.ok(cli.version.localeCompare('0.2.258', undefined, {numeric: true}) >= 0, `CLI ${cli.version} is already published without the change`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release that finishes setup at the daily upload limit has versions of its own', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const vault = await read('packages', 'local-vault', 'package.json');
  const lock = await read('package-lock.json');
  const reached = (version, minimum) => version.localeCompare(minimum, undefined, {numeric: true}) >= 0;
  // On npm, CLI 0.2.258 stops setup when the organization used its daily upload allowance, and local vault 0.1.55
  // refuses the readiness receipt of a setup that finished that way.
  assert.ok(reached(cli.version, '0.2.259'), `CLI ${cli.version} is already published without the change`);
  assert.ok(reached(vault.version, '0.1.56'), `Local vault ${vault.version} is already published without the change`);
  assert.equal(cli.dependencies['@dharma-ai-labs/agent-fabric-local-vault'], vault.version);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  assert.equal(lock.packages['packages/cli'].version, cli.version);
  assert.equal(lock.packages['packages/local-vault'].version, vault.version);
});

test('CLI release that records skill versions ships the evidence reduction that builds them', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const evidence = await read('packages', 'evidence-reduction', 'package.json');
  const lock = await read('package-lock.json');
  // On npm, evidence-reduction 0.2.56 drops the skill versions of a session segment.
  assert.ok(evidence.version.localeCompare('0.2.57', undefined, {numeric: true}) >= 0,
    `Evidence reduction ${evidence.version} is already published without the change`);
  assert.equal(cli.dependencies['@dharma-ai-labs/agent-fabric-evidence-reduction'], evidence.version);
  assert.equal(lock.packages['packages/evidence-reduction'].version, evidence.version);
  assert.equal(lock.packages['packages/cli'].dependencies['@dharma-ai-labs/agent-fabric-evidence-reduction'], evidence.version);
});

test('CLI release with a provider-adapters change ships every package that pins it', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const lock = await read('package-lock.json');
  const reached = (version, minimum) => version.localeCompare(minimum, undefined, {numeric: true}) >= 0;
  // The versions just below these are on npm and hold back a finished Codex session. Task-runner, evidence-reduction and
  // local-vault move because each pins, directly or through the next, provider-adapters.
  const versions = {};
  for (const [name, minimum] of [['provider-adapters', '0.1.54'], ['task-runner', '0.1.59'], ['evidence-reduction', '0.2.59'],
    ['local-vault', '0.1.58']]) {
    const manifest = await read('packages', name, 'package.json');
    versions[name] = manifest.version;
    assert.ok(reached(manifest.version, minimum), `${name} ${manifest.version} is already published without the change`);
    assert.equal(cli.dependencies[`@dharma-ai-labs/agent-fabric-${name}`], manifest.version);
    assert.equal(lock.packages[`packages/${name}`].version, manifest.version);
    assert.equal(lock.packages['packages/cli'].dependencies[`@dharma-ai-labs/agent-fabric-${name}`], manifest.version);
  }
  for (const [name, dependency] of [['task-runner', 'provider-adapters'], ['evidence-reduction', 'provider-adapters'],
    ['local-vault', 'evidence-reduction']]) {
    const manifest = await read('packages', name, 'package.json');
    assert.equal(manifest.dependencies[`@dharma-ai-labs/agent-fabric-${dependency}`], versions[dependency]);
    assert.equal(lock.packages[`packages/${name}`].dependencies[`@dharma-ai-labs/agent-fabric-${dependency}`], versions[dependency]);
  }
  assert.ok(reached(cli.version, '0.2.261'), `CLI ${cli.version} is already published without the change`);
  const source = await readFile(resolve(sourceRoot, 'packages', 'cli', 'src', 'index.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/^const VERSION = '([^']+)';$/gm)].map(match => match[1]), [cli.version]);
  assert.equal(lock.packages['packages/cli'].version, cli.version);
});

test('CLI release that installs an approved bundle by itself ships the skill manager that does it', async () => {
  const read = async (...path) => JSON.parse(await readFile(resolve(sourceRoot, ...path), 'utf8'));
  const cli = await read('packages', 'cli', 'package.json');
  const manager = await read('packages', 'skill-manager', 'package.json');
  const lock = await read('package-lock.json');
  // On npm, skill-manager 0.2.11 and CLI 0.2.261 refuse every R3 bundle without an approval id.
  for (const [name, version, minimum] of [['skill-manager', manager.version, '0.2.12'], ['CLI', cli.version, '0.2.262']]) {
    assert.ok(version.localeCompare(minimum, undefined, {numeric: true}) >= 0, `${name} ${version} is already published without the change`);
  }
  assert.equal(cli.dependencies['@dharma-ai-labs/agent-fabric-skill-manager'], manager.version);
  assert.equal(lock.packages['packages/skill-manager'].version, manager.version);
  assert.equal(lock.packages['packages/cli'].dependencies['@dharma-ai-labs/agent-fabric-skill-manager'], manager.version);
});
