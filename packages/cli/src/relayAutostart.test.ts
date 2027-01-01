import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, posix } from 'node:path';
import test from 'node:test';
import * as startup from './relayAutostart.js';
import type { RelayAutostartOptions } from './relayAutostart.js';
import { classifyCodexSetupFailure } from './codexSetupDiagnostic.js';
import {
  disableRelayAutostart, enableRelayAutostart, linuxRelayUnit,
  relayAutostartStatus, windowsRelayStartupScript,
  startRelayAutostart, stopRelayAutostart, inspectOwnedRelayAutostart, macRelayLaunchAgent,
  assertRelayAutostartPaused, relayAutostartTelemetry,
} from './relayAutostart.js';

const startupPreflight = async (options: RelayAutostartOptions & { version?: string }) => {
  const check = Reflect.get(startup, 'assertRelayStartupOwnership');
  assert.equal(typeof check, 'function', 'startup ownership must be checked before enrollment');
  await check(options);
};

test('signing-maintenance staging retains owned Linux startup metadata but never enables or starts it',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dharma-paused-startup-'));const calls:string[][]=[];let state='enabled';
  const options={platform:'linux' as const,home:join(root,'device'),userHome:root,workspace:'/fixtures/repo',
    launcher:'/fixtures/repo/.dharma/bin/dharma',policy:'/fixtures/repo/.dharma/approved-policy.json',version:'0.2.207',
    wslHost:{context:async()=>null},run:async(file:string,args:string[])=>{
      calls.push([file,...args]);if(args.includes('disable'))state='disabled';if(args.includes('enable'))state='enabled';return{stdout:(args.includes('is-active')?'inactive':state)+'\n'};}};
  await enableRelayAutostart(options);calls.length=0;
  const result=await enableRelayAutostart({...options,version:'0.2.211',pauseForSigningMaintenance:true});
  assert.equal(result.state,'disabled');assert.equal((await inspectOwnedRelayAutostart(options)).version,'0.2.211');
  await assertRelayAutostartPaused(options);
  assert(calls.some(v=>v.includes('disable')));assert(!calls.some(v=>v.includes('enable')||v.includes('start')));
  assert((await readFile(join(root,'.config','systemd','user','dharma-agent-fabric.service'),'utf8')).includes(options.launcher));
});

test('disabled startup alone does not prove a paused systemd receiver',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dharma-pause-active-rejection-'));let state='enabled';
  const options={platform:'linux'as const,home:join(root,'device'),userHome:root,workspace:'/fixtures/repo',
    launcher:'/fixtures/repo/.dharma/bin/dharma',policy:'/fixtures/repo/.dharma/approved-policy.json',version:'0.2.207',
    wslHost:{context:async()=>null},run:async(_file:string,args:string[])=>{
      if(args.includes('disable'))state='disabled';return{stdout:(args.includes('is-active')?'active':state)+'\n'};}};
  await enableRelayAutostart(options);await enableRelayAutostart({...options,pauseForSigningMaintenance:true});
  await assert.rejects(assertRelayAutostartPaused(options),/pause_unconfirmed/);
});

test('paused signing-maintenance startup cannot create an enrollment registration or change platform',async()=>{
  for(const platform of['linux','win32','darwin']as const){
    const root=await mkdtemp(join(tmpdir(),'dharma-paused-new-startup-')),calls:string[][]=[];
    await assert.rejects(enableRelayAutostart({platform,home:join(root,'device'),userHome:root,workspace:'/fixtures/repo',
      launcher:'/fixtures/repo/.dharma/bin/dharma',policy:'/fixtures/repo/.dharma/approved-policy.json',version:'0.2.211',
      pauseForSigningMaintenance:true,run:async(file,args)=>{calls.push([file,...args]);return{stdout:'disabled\n'};}}),/startup_scope_invalid/);
    assert.deepEqual(calls,[]);
    await assert.rejects(readFile(join(root,'device','relay','autostart.json')),/ENOENT/);
  }
});

test('Linux startup retains only the selected nondefault Codex home in an owned versioned receipt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-startup-context-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const options = {platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repo', launcher: '/fixtures/repo/.dharma/bin/dharma',
    policy: '/fixtures/repo/.dharma/approved-policy.json', version: '0.2.175',
    codexHome: '/fixtures/private Codex%home', run: async () => ({stdout: 'enabled\n'})};
  await enableRelayAutostart(options);
  const receipt = JSON.parse(await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8'));
  assert.equal(receipt.schema, 'dharma.relay-autostart/v4');
  assert.equal(receipt.codexHome, options.codexHome);
  assert.deepEqual(Object.keys(receipt).sort(), ['schema','backend','launcher','policy','workspace','version','taskName','codexHome'].sort());
  const unit = await readFile(join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'), 'utf8');
  assert.match(unit, /Environment="CODEX_HOME=\/fixtures\/private Codex%%home"\n/);
  assert.doesNotMatch(unit, /OPENAI_API_KEY|TOKEN|PASSWORD|--grant|EnvironmentFile/);
  assert.equal((await relayAutostartStatus(options)).state, 'enabled');
  await startupPreflight(options);
  assert.equal((await inspectOwnedRelayAutostart(options)).schema, 'dharma.relay-autostart/v4');
});

test('Linux startup upgrades its owned legacy context and preserves it when called outside Codex', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-context-upgrade-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const options = {platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repo', launcher: '/fixtures/repo/.dharma/bin/dharma',
    policy: '/fixtures/repo/.dharma/approved-policy.json', version: '0.2.175', run: async () => ({stdout: 'enabled\n'})};
  await enableRelayAutostart(options);
  await enableRelayAutostart({...options, codexHome: '/fixtures/selected-codex', preserveStandardAnchor: true});
  const unitPath = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const receiptPath = join(options.home, 'relay', 'autostart.json');
  const before = await readFile(unitPath, 'utf8');
  assert.match(before, /CODEX_HOME=\/fixtures\/selected-codex/);
  await enableRelayAutostart({...options, version: '0.2.176'});
  assert.equal(JSON.parse(await readFile(receiptPath, 'utf8')).codexHome, '/fixtures/selected-codex');
  assert.match(await readFile(unitPath, 'utf8'), /CODEX_HOME=\/fixtures\/selected-codex/);
  const owned = await readFile(unitPath, 'utf8');
  await assert.rejects(enableRelayAutostart({...options, version: '0.2.176', codexHome: '/fixtures/other-codex',
    preserveStandardAnchor: true}), /relay_startup_provider_context_conflict/);
  assert.equal(await readFile(unitPath, 'utf8'), owned);
  await enableRelayAutostart({...options, version: '0.2.176', policy: null});
  assert.match(await readFile(unitPath, 'utf8'), /CODEX_HOME=\/fixtures\/selected-codex/);
  await enableRelayAutostart({...options, restoreCodexHome: null});
  assert.doesNotMatch(await readFile(unitPath, 'utf8'), /CODEX_HOME/);
  assert.equal(JSON.parse(await readFile(receiptPath, 'utf8')).schema, 'dharma.relay-autostart/v1');
});

test('Linux startup refuses malformed Codex homes before writing or controlling a service', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-context-invalid-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const options = {platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repo', launcher: '/fixtures/repo/.dharma/bin/dharma',
    policy: '/fixtures/repo/.dharma/approved-policy.json', version: '0.2.175',
    run: async () => {throw new Error('No OS control for invalid context');}};
  for (const codexHome of ['relative', '/fixtures/../other', '/', '/fixtures/codex\nTOKEN=private', '/fixtures/codex\0', 'x'.repeat(4097)]) {
    await assert.rejects(enableRelayAutostart({...options, codexHome}), /relay_startup_provider_context_invalid/);
  }
  await assert.rejects(readFile(join(options.home, 'relay', 'autostart.json')), {code: 'ENOENT'});
});

test('Linux startup context tampering cannot be adopted, started or disabled', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-context-tamper-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const options = {platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repo', launcher: '/fixtures/repo/.dharma/bin/dharma',
    policy: '/fixtures/repo/.dharma/approved-policy.json', version: '0.2.175',
    codexHome: '/fixtures/private-codex', run: async () => ({stdout: 'enabled\n'})};
  await enableRelayAutostart(options);
  const receiptPath = join(options.home, 'relay', 'autostart.json');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  await writeFile(receiptPath, JSON.stringify({...receipt, environment: {OPENAI_API_KEY: 'CANARY_NOT_ALLOWED'}}));
  assert.equal((await relayAutostartStatus(options)).reason, 'autostart_receipt_invalid');
  await assert.rejects(startRelayAutostart(options), /autostart_receipt_invalid/);
  await writeFile(receiptPath, JSON.stringify(receipt));
  const unitPath = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const unit = await readFile(unitPath, 'utf8');
  await writeFile(unitPath, unit.replace(/Environment="CODEX_HOME=[^\n]+\n/, ''));
  assert.equal((await relayAutostartStatus(options)).reason, 'autostart_conflict');
  await assert.rejects(startRelayAutostart(options), /autostart_conflict/);
  await assert.rejects(disableRelayAutostart(options), /autostart_conflict/);
  await assert.rejects(startupPreflight(options), /autostart_conflict/);
});

test('a sibling repository cannot replace an absent/default Codex profile on the existing startup anchor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-sibling-anchor-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const calls: string[] = [];
  const options = {platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repo-a', launcher: '/fixtures/repo-a/.dharma/bin/dharma',
    policy: '/fixtures/repo-a/.dharma/approved-policy.json', version: '0.2.175',
    run: async (file: string) => {calls.push(file);return {stdout: 'enabled\n'};}};
  await enableRelayAutostart(options);
  const receiptPath = join(options.home, 'relay', 'autostart.json');
  const unitPath = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const receipt = await readFile(receiptPath, 'utf8'), unit = await readFile(unitPath, 'utf8');
  calls.length = 0;
  await assert.rejects(enableRelayAutostart({...options, workspace: '/fixtures/repo-b',
    launcher: '/fixtures/repo-b/.dharma/bin/dharma', policy: '/fixtures/repo-b/.dharma/approved-policy.json',
    codexHome: '/fixtures/repo-b-profile', preserveStandardAnchor: true}), /relay_startup_provider_context_conflict/);
  assert.equal(await readFile(receiptPath, 'utf8'), receipt);
  assert.equal(await readFile(unitPath, 'utf8'), unit);assert.deepEqual(calls, []);
});

test('Linux startup preflight rejects a second device home without modifying its existing anchor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-preflight-'));
  const calls: string[] = [];
  const options = { platform: 'linux' as const, home: join(root, 'accepted'), userHome: root,
    workspace: '/fixtures/accepted', launcher: '/fixtures/accepted/.dharma/bin/dharma',
    policy: '/fixtures/accepted/.dharma/approved-policy.json', version: '0.2.174',
    run: async (file: string) => { calls.push(file); return { stdout: 'enabled\n' }; } };
  await enableRelayAutostart(options);
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const receipt = join(options.home, 'relay', 'autostart.json');
  const before = await readFile(unit, 'utf8'), registration = await readFile(receipt, 'utf8');
  calls.length = 0;
  await assert.rejects(startupPreflight({ ...options, home: join(root, 'fresh') }), /autostart_conflict/);
  assert.equal(await readFile(unit, 'utf8'), before);
  assert.equal(await readFile(receipt, 'utf8'), registration);
  await assert.rejects(readFile(join(root, 'fresh', 'relay', 'autostart.json')), { code: 'ENOENT' });
  assert.deepEqual(calls, [], 'preflight may not run any startup control');
});

test('Linux startup preflight permits an absent or exactly owned current and legacy anchor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-preflight-owned-'));
  const options = { platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repository', launcher: '/fixtures/repository/.dharma/bin/dharma',
    policy: null, version: '0.2.174', run: async () => ({ stdout: 'enabled\n' }) };
  await startupPreflight(options);
  await enableRelayAutostart(options);
  await startupPreflight(options);
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const current = await readFile(unit, 'utf8');
  const legacy = current.replace(/^WorkingDirectory=.*$/m, `WorkingDirectory="${options.workspace}"`);
  await writeFile(unit, legacy);
  await startupPreflight(options);
  assert.equal(await readFile(unit, 'utf8'), legacy, 'preflight does not migrate the anchor');
  await writeFile(unit, `${current}# unowned modification\n`);
  await assert.rejects(startupPreflight(options), /autostart_conflict/);
});

test('Linux startup preflight fails closed on invalid receipts and unreadable anchors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-preflight-invalid-'));
  const home = join(root, 'device'), options = { platform: 'linux' as const, home, userHome: root };
  await mkdir(join(home, 'relay'), { recursive: true });
  await writeFile(join(home, 'relay', 'autostart.json'), '{broken');
  await assert.rejects(startupPreflight(options), /autostart_receipt_invalid/);
  const fresh = { ...options, home: join(root, 'fresh') };
  await mkdir(join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'), { recursive: true });
  await assert.rejects(startupPreflight(fresh));
});

test('Linux startup preflight rejects an orphaned systemd receipt without recreating its missing unit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-preflight-orphan-'));
  const calls: string[][] = [];
  const options = { platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repository', launcher: '/fixtures/repository/.dharma/bin/dharma',
    policy: null, version: '0.2.174',
    run: async (file: string, args: string[]) => { calls.push([file, ...args]); return { stdout: 'enabled\n' }; } };
  await enableRelayAutostart(options);
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const receipt = join(options.home, 'relay', 'autostart.json');
  const before = await readFile(receipt, 'utf8');
  await rm(unit);
  calls.length = 0;
  await assert.rejects(startupPreflight(options), /autostart_conflict/);
  assert.equal(await readFile(receipt, 'utf8'), before);
  await assert.rejects(readFile(unit), { code: 'ENOENT' });
  assert.deepEqual(calls, []);
});

for (const policy of [null, '/fixtures/repository/.dharma/approved-policy.json']) {
  test(`startup version preflight preserves migration semantics for policy=${policy === null ? 'demo' : 'standard'}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dharma-startup-version-'));
    const calls: string[][] = [];
    const options = { platform: 'linux' as const, home: join(root, 'device'), userHome: root,
      workspace: '/fixtures/repository', launcher: '/fixtures/repository/.dharma/bin/dharma',
      policy, version: '0.2.174',
      run: async (file: string, args: string[]) => { calls.push([file, ...args]); return { stdout: 'enabled\n' }; } };
    await enableRelayAutostart(options);
    const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
    const receipt = join(options.home, 'relay', 'autostart.json');
    // systemctl --user enable links the unit here; a real enabled registration has this link.
    await mkdir(join(root, '.config', 'systemd', 'user', 'default.target.wants'), { recursive: true });
    await writeFile(join(root, '.config', 'systemd', 'user', 'default.target.wants', 'dharma-agent-fabric.service'), '');
    const before = await Promise.all([unit, receipt].map(path => readFile(path, 'utf8')));
    calls.length = 0;
    if (policy === null) await startupPreflight({ ...options, version: '0.2.175' });
    else await assert.rejects(startupPreflight({ ...options, version: '0.2.175' }), /relay_runtime_upgrade_required/);
    assert.deepEqual(await Promise.all([unit, receipt].map(path => readFile(path, 'utf8'))), before);
    assert.deepEqual(calls, []);
  });
}

test('bootstrap may inspect an exact owned legacy anchor for migration without admitting legacy start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-preflight-legacy-'));
  const calls: string[][] = [];
  const options = { platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repository', launcher: '/fixtures/repository/.dharma/bin/dharma',
    policy: null, version: '0.2.174',
    run: async (file: string, args: string[]) => { calls.push([file, ...args]); return { stdout: 'enabled\n' }; } };
  await enableRelayAutostart(options);
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const legacy = (await readFile(unit, 'utf8')).replace(/^WorkingDirectory=.*$/m, `WorkingDirectory="${options.workspace}"`);
  await writeFile(unit, legacy);
  calls.length = 0;
  await startupPreflight(options);
  assert.equal((await relayAutostartStatus(options)).state, 'unavailable');
  await assert.rejects(inspectOwnedRelayAutostart(options), /autostart_conflict/);
  const registration = await Reflect.apply(inspectOwnedRelayAutostart, undefined, [options, { allowLegacy: true }]);
  assert.equal(registration.workspace, options.workspace);
  await assert.rejects(startRelayAutostart(options), /autostart_conflict/);
  assert.equal(await readFile(unit, 'utf8'), legacy);
  assert.deepEqual(calls, [], 'inspection cannot migrate, enable or start the legacy unit');
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  assert.match(await readFile(unit, 'utf8'), /^WorkingDirectory=\//m);
  await writeFile(unit, `${legacy}# foreign modification\n`);
  await assert.rejects(Reflect.apply(inspectOwnedRelayAutostart, undefined, [options, { allowLegacy: true }]), /autostart_conflict/);
});

test('startup preflight leaves macOS registration behavior unchanged', async () => {
  await startupPreflight({ platform: 'darwin', home: '/not-read', userHome: '/not-read',
    run: async () => { throw new Error('preflight must not execute an OS command'); } });
});

async function macFixture(words: {enabled: string; disabled: string} = {enabled: 'false', disabled: 'true'}) {
  const root = await mkdtemp(join(tmpdir(), 'dharma-mac-startup-'));
  const calls: string[][] = [];
  let loaded = false, disabled = true, foreign = false, stopping = 0, refusals = 0, bootoutCode: number | undefined;
  const options = { platform: 'darwin' as const, uid: 501, userHome: root, home: join(root, 'dharma'),
    workspace: '/Users/fixture/Repo Space', launcher: '/Users/fixture/Repo Space/.dharma/bin/dharma',
    policy: '/Users/fixture/Repo Space/.dharma/policy.json', version: '0.2.130', pause: async () => { calls.push(['pause']); },
    run: async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (file === '/usr/bin/plutil') return { stdout: 'OK\n' };
      assert.equal(file, '/bin/launchctl');
      if (args[0] === 'print') {
        if (!loaded && stopping-- <= 0) throw Object.assign(new Error('not loaded'), { code: 113, stderr: 'Could not find service' });
        return { stdout: `gui/501/io.dharma.agent-fabric.relay = {\n`
          + ` path = ${join(root, 'Library', 'LaunchAgents', 'io.dharma.agent-fabric.relay.plist')}\n`
          + ` program = ${foreign ? '/foreign' : options.launcher}\n arguments = {\n`
          + ` ${options.launcher}\n relay\n supervise\n --policy\n ${options.policy}\n }\n`
          + ` working directory = ${options.workspace}\n environment = {\n DHARMA_HOME => ${options.home}\n }\n}\n` };
      }
      if (args[0] === 'print-disabled') return { stdout: `disabled services = {\n "io.dharma.agent-fabric.relay" => ${disabled ? words.disabled : words.enabled}\n}\n` };
      if (args[0] === 'enable') disabled = false;
      if (args[0] === 'disable') disabled = true;
      if (args[0] === 'bootstrap') {
        assert.equal(loaded, false);
        if (stopping > 0 || refusals-- > 0) throw Object.assign(new Error('Bootstrap failed: 5: Input/output error'), { code: 5 });
        loaded = true;
      }
      if (args[0] === 'bootout') {
        loaded = false;
        if (bootoutCode) throw Object.assign(new Error('Boot-out failed: 36: Operation now in progress'), { code: bootoutCode });
      }
      return { stdout: '' };
    } };
  return { options, calls, plist: join(root, 'Library', 'LaunchAgents', 'io.dharma.agent-fabric.relay.plist'),
    setForeign: () => { foreign = true; }, setLoaded: () => { loaded = true; },
    setStopping: (reads: number, code?: number) => { stopping = reads; bootoutCode = code; },
    setRefusals: (count: number) => { refusals = count; } };
}

// Windows permission bits cannot model launchd's private-file ownership checks.
const macFilesystem = { skip: process.platform === 'win32' };

test('macOS owned registration supports restart, stop, same-device upgrade and disable', macFilesystem, async () => {
  const { options, calls, plist } = await macFixture();
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const xml = await readFile(plist, 'utf8');
  assert.match(xml, /RunAtLoad/);
  assert.match(xml, /KeepAlive/);
  assert.doesNotMatch(xml, /--grant|token|password/);
  assert.equal((await inspectOwnedRelayAutostart(options)).backend, 'launchd-user');
  await stopRelayAutostart(options);
  assert.equal((await relayAutostartStatus(options)).state, 'enabled');
  await startRelayAutostart(options);
  assert.equal(calls.filter(call => call[1] === 'bootstrap').length, 2);
  assert.equal((await enableRelayAutostart({ ...options, version: '0.2.131' })).state, 'enabled');
  assert.equal((await relayAutostartStatus(options)).version, '0.2.131');
  assert.equal((await disableRelayAutostart(options)).state, 'disabled');
  assert.equal((await relayAutostartStatus(options)).state, 'disabled');
});

test('macOS start state is read from both forms that launchctl prints', macFilesystem, async () => {
  for (const words of [{ enabled: 'false', disabled: 'true' }, { enabled: 'enabled', disabled: 'disabled' }]) {
    const { options, calls } = await macFixture(words);
    assert.equal((await enableRelayAutostart(options)).state, 'enabled', words.enabled);
    calls.length = 0;
    // A resumed setup finds the entry that it registered before and leaves the running relay alone.
    assert.equal((await enableRelayAutostart({ ...options, preserveStandardAnchor: true })).state, 'enabled');
    assert.ok(!calls.some(call => ['bootstrap', 'bootout'].includes(call[1]!)));
    await options.run('/bin/launchctl', ['disable', 'gui/501/io.dharma.agent-fabric.relay']);
    assert.equal((await relayAutostartStatus(options)).state, 'disabled', words.disabled);
  }
  // A word that no known release prints does not prove that the relay starts.
  const unknown = await macFixture({ enabled: 'enabled-later', disabled: 'disabled' });
  await assert.rejects(enableRelayAutostart(unknown.options), /was not verified \(disabled\)/);
});

test('macOS waits until launchd has let go of a stopped relay before it starts one again', macFilesystem, async () => {
  for (const code of [undefined, 36]) {
    const { options, setStopping } = await macFixture();
    await enableRelayAutostart(options);
    setStopping(3, code);
    await stopRelayAutostart(options);
    assert.equal((await startRelayAutostart(options)).state, 'start_requested');
    setStopping(3, code);
    assert.equal((await enableRelayAutostart({ ...options, version: '0.2.131' })).state, 'enabled');
    setStopping(3, code);
    assert.equal((await disableRelayAutostart(options)).state, 'disabled');
    assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  }
});

test('macOS tries again while launchd refuses a relay that just stopped, and reports a refusal that stays', macFilesystem, async () => {
  const { options, calls, setRefusals } = await macFixture();
  setRefusals(3);
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  assert.equal(calls.filter(call => call[1] === 'bootstrap').length, 4);
  await stopRelayAutostart(options);
  setRefusals(3);
  assert.equal((await startRelayAutostart(options)).state, 'start_requested');
  await stopRelayAutostart(options);
  setRefusals(1_000);
  calls.length = 0;
  await assert.rejects(startRelayAutostart(options), /Bootstrap failed: 5/);
  assert.equal(calls.filter(call => call[1] === 'bootstrap').length, 140);
  const other = { ...options, run: async (file: string, args: string[]) => {
    if (args[0] === 'bootstrap') throw Object.assign(new Error('Bootstrap failed: 125'), { code: 125 });
    return options.run(file, args);
  } };
  calls.length = 0;
  await assert.rejects(startRelayAutostart(other), /Bootstrap failed: 125/);
  assert.ok(!calls.some(call => call[0] === 'pause'), 'another error is not tried again');
});

test('macOS reports a relay that does not stop and keeps its start entry', macFilesystem, async () => {
  for (const [code, expected] of [[undefined, /the relay did not stop/], [36, /Boot-out failed: 36/]] as const) {
    const { options, calls, plist, setStopping } = await macFixture();
    await enableRelayAutostart(options);
    const before = await readFile(plist, 'utf8');
    setStopping(1_000, code);
    calls.length = 0;
    await assert.rejects(disableRelayAutostart(options), expected);
    assert.equal(calls.filter(call => call[0] === 'pause').length, 140);
    assert.ok(!calls.some(call => call[1] === 'disable'));
    assert.equal(await readFile(plist, 'utf8'), before);
  }
  const { options } = await macFixture();
  await enableRelayAutostart(options);
  let stopped = false;
  await assert.rejects(stopRelayAutostart({ ...options, run: async (file, args) => {
    if (args[0] === 'print' && stopped) throw Object.assign(new Error('launchd does not answer'), { code: 1 });
    stopped ||= args[0] === 'bootout';
    return options.run(file, args);
  } }), /launchd does not answer/);
});

// It registers the real label, so it runs only on a throwaway CI computer.
test('macOS launchd runs, reports, restarts and removes a real startup entry', {
  skip: process.platform !== 'darwin' || process.env.GITHUB_ACTIONS !== 'true', timeout: 120_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-launchd-')));
  const launcher = join(root, 'dharma');
  // Like the relay, it needs a moment to stop.
  await writeFile(launcher, `#!/bin/sh\necho run >> '${join(root, 'starts')}'\ntrap 'sleep 2; exit 0' TERM\nsleep 600 &\nwait\n`, { mode: 0o700 });
  const options = { platform: 'darwin' as const, home: join(root, 'home'), userHome: root, workspace: root,
    launcher, policy: join(root, 'policy.json'), version: '0.2.130' };
  const service = `gui/${process.getuid!()}/io.dharma.agent-fabric.relay`;
  const launchctl = (...args: string[]) => spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const started = async (count: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await readFile(join(root, 'starts'), 'utf8').catch(() => '')).split('\n').length - 1 === count) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.fail(`launchd did not reach start ${count}`);
  };
  assert.notEqual(launchctl('print', service).status, 0, 'this computer already has a relay');
  try {
    assert.equal((await enableRelayAutostart(options)).state, 'enabled');
    assert.equal((await startRelayAutostart(options)).state, 'start_requested');
    await started(1);
    assert.equal((await enableRelayAutostart({ ...options, preserveStandardAnchor: true })).state, 'enabled');
    await stopRelayAutostart(options);
    assert.equal((await startRelayAutostart(options)).state, 'start_requested');
    await started(2);
    assert.equal((await enableRelayAutostart({ ...options, version: '0.2.131' })).state, 'enabled');
    await started(3);
    assert.equal((await disableRelayAutostart(options)).state, 'disabled');
    assert.notEqual(launchctl('print', service).status, 0);
    assert.equal((await enableRelayAutostart(options)).state, 'enabled');
    assert.equal(launchctl('disable', service).status, 0);
    assert.equal((await relayAutostartStatus(options)).state, 'disabled');
  } finally {
    console.log(launchctl('print-disabled', `gui/${process.getuid!()}`).stdout.match(/^.*io\.dharma.*$/m)?.[0]);
    launchctl('bootout', service);
  }
});

test('macOS preserves the established startup anchor for another repository', macFilesystem, async () => {
  const { options, calls, plist } = await macFixture();
  await enableRelayAutostart(options);
  const before = await readFile(plist, 'utf8');
  calls.length = 0;
  await enableRelayAutostart({ ...options, workspace: '/Users/other', launcher: '/Users/other/dharma',
    policy: '/Users/other/policy.json', preserveStandardAnchor: true });
  assert.equal(await readFile(plist, 'utf8'), before);
  assert.ok(!calls.some(call => ['bootstrap', 'bootout'].includes(call[1]!)));
});

test('macOS refuses foreign loaded services and tampered startup files', macFilesystem, async () => {
  const fixture = await macFixture();
  await enableRelayAutostart(fixture.options);
  fixture.setForeign();
  fixture.calls.length = 0;
  await assert.rejects(enableRelayAutostart(fixture.options), /autostart_conflict/);
  await assert.rejects(stopRelayAutostart(fixture.options), /autostart_conflict/);
  await assert.rejects(disableRelayAutostart(fixture.options), /autostart_conflict/);
  assert.ok(!fixture.calls.some(call => ['bootout', 'disable'].includes(call[1]!)));
  const clean = await macFixture();
  await enableRelayAutostart(clean.options);
  await writeFile(clean.plist, 'foreign');
  clean.calls.length = 0;
  assert.equal((await relayAutostartStatus(clean.options)).reason, 'autostart_conflict');
  await assert.rejects(disableRelayAutostart(clean.options), /autostart_conflict/);
  assert.deepEqual(clean.calls, []);
});

test('macOS will not take over a loaded service without a receipt', async () => {
  const fixture = await macFixture();
  fixture.setLoaded();
  await assert.rejects(enableRelayAutostart(fixture.options), /without an ownership receipt/);
  assert.ok(!fixture.calls.some(call => call[1] === 'bootout'));
});

test('macOS will not follow a plist symlink', { skip: process.platform === 'win32' }, async () => {
  const linked = await macFixture();
  await mkdir(join(linked.options.userHome, 'Library', 'LaunchAgents'), { recursive: true });
  await writeFile(join(linked.options.userHome, 'foreign.plist'), 'foreign');
  await symlink(join(linked.options.userHome, 'foreign.plist'), linked.plist);
  await assert.rejects(enableRelayAutostart(linked.options), /private regular file/);
  assert.equal(await readFile(linked.plist, 'utf8'), 'foreign');
});

test('macOS loaded scope and argument mismatches fail before mutation', macFilesystem, async () => {
  for (const [from, to] of [[' supervise\n', ' bootstrap\n'], [' working directory = ', ' wrong directory = '],
    [' DHARMA_HOME => ', ' FOREIGN_HOME => '], [' path = ', ' unknown path = ']]) {
    const fixture = await macFixture();
    await enableRelayAutostart(fixture.options);
    const run = fixture.options.run;
    const modified = { ...fixture.options, run: async (file: string, args: string[]) => {
      const result = await run(file, args);
      return { stdout: args[0] === 'print' ? result.stdout.replace(from!, to!) : result.stdout };
    } };
    fixture.calls.length = 0;
    assert.equal((await relayAutostartStatus(modified)).reason, 'autostart_conflict');
    await assert.rejects(enableRelayAutostart(modified), /autostart_conflict/);
    await assert.rejects(disableRelayAutostart(modified), /autostart_conflict/);
    assert.ok(!fixture.calls.some(call => ['bootout', 'disable'].includes(call[1]!)));
  }
});

test('macOS rejects relative or control-character paths and root registration', async () => {
  assert.throws(() => macRelayLaunchAgent('relative', null, '/repo', '/home'), /absolute/);
  assert.throws(() => macRelayLaunchAgent('/bin/true', null, '/repo\tbad', '/home'), /Invalid LaunchAgent path/);
  const { options, calls } = await macFixture();
  await assert.rejects(enableRelayAutostart({ ...options, uid: 0 }), /non-root/);
  assert.deepEqual(calls, []);
});

test('macOS launchd failure does not produce enabled status', macFilesystem, async () => {
  const { options } = await macFixture();
  await enableRelayAutostart(options);
  const unavailable = { ...options, run: async () => { throw new Error('GUI domain unavailable'); } };
  assert.equal((await relayAutostartStatus(unavailable)).state, 'unavailable');
  await assert.rejects(startRelayAutostart(unavailable), /autostart_conflict/);
});

test('macOS generated plist passes the native property-list parser', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-native-plist-'));
  const file = join(root, 'test.plist');
  await writeFile(file, macRelayLaunchAgent('/bin/true', '/Users/test/Policy & "quote"', '/Users/test/Repo Space', root));
  const result = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

// Mock Linux OS paths remain POSIX even when receipt files live on Windows.
const linuxWorkspace = (root: string, name: string) => posix.join('/fixtures', basename(root), name);

test('Linux startup invokes only the pinned launcher and canonical policy', () => {
  const unit = linuxRelayUnit('/home/a b/repo/.dharma/bin/dharma', '/home/a b/repo/.dharma/approved-policy.json', '/home/a b/repo');
  assert.match(unit, /ExecStart="\/home\/a b\/repo\/\.dharma\/bin\/dharma" relay supervise --policy/);
  assert.match(unit, /Restart=on-failure/);
  assert.doesNotMatch(unit, /grant|token|password/i);
  assert.match(unit, /^WorkingDirectory=\/home\/a b\/repo$/m);
});

test('Linux generated unit passes the actual systemd parser with spaces and literal specifiers', {
  skip: process.platform !== 'linux' || spawnSync('systemd-analyze', ['--version'], { windowsHide: true }).status !== 0,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-unit-parser-'));
  const workspace = join(root, 'repo space % quote"');
  await mkdir(workspace);
  const file = join(root, 'dharma-parser-test.service');
  await writeFile(file, linuxRelayUnit('/bin/true', null, workspace, join(root, 'private home'), join(root, 'selected Codex%home')));
  const result = spawnSync('systemd-analyze', ['--user', 'verify', file], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});

test('Linux rejects nonabsolute or unrepresentable working directories before registration', () => {
  for (const workspace of ['relative/repo', '/tmp/repo ', '/tmp/repo\\', '/tmp/repo\t']) {
    assert.throws(() => linuxRelayUnit('/bin/true', null, workspace), /working directory/i);
  }
});

test('Linux enable migrates only an exact owned legacy unit without enabling it prematurely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-legacy-unit-'));
  const options = { platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo space'), launcher: '/bin/true', policy: null, version: '0.2.104',
    run: async () => ({ stdout: 'enabled\n' }) };
  await enableRelayAutostart(options);
  const file = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const legacy = linuxRelayUnit(options.launcher, null, options.workspace, options.home)
    .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory="${options.workspace}"`);
  await writeFile(file, legacy);
  assert.equal((await relayAutostartStatus(options)).state, 'unavailable');
  await assert.rejects(startRelayAutostart(options), /autostart_conflict/);
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  assert.match(await readFile(file, 'utf8'), /^WorkingDirectory=\//m);
  assert.equal((await startRelayAutostart(options)).state, 'start_requested');
  await writeFile(file, `${legacy}# foreign modification\n`);
  await assert.rejects(enableRelayAutostart(options), /autostart_conflict/);
  await assert.rejects(disableRelayAutostart(options), /autostart_conflict/);
  assert.equal(await readFile(file, 'utf8'), `${legacy}# foreign modification\n`);
  await writeFile(file, legacy);
  assert.equal((await disableRelayAutostart(options)).state, 'disabled');
});

test('Windows startup escapes paths as PowerShell literals without embedding credentials', () => {
  const script = windowsRelayStartupScript("C:\\A's Repo\\.dharma\\bin\\dharma.cmd", "C:\\A's Repo\\.dharma\\approved-policy.json");
  assert.match(script, /A''s Repo/);
  assert.match(script, /relay supervise --policy/);
  assert.doesNotMatch(script, /grant|token|password/i);
});

test('Linux enable, status and disable preserve an explicit OS registration receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-autostart-'));
  const calls: string[] = [];
  const run = async (file: string, args: string[]) => {
    calls.push(`${file} ${args.join(' ')}`);
    return { stdout: args.includes('is-enabled') ? 'enabled\n' : '' };
  };
  const options = {
    platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', '.dharma', 'bin', 'dharma'),
    policy: join(root, 'repo', '.dharma', 'approved-policy.json'), version: '0.2.102', run,
  };
  const installed = await enableRelayAutostart(options);
  assert.equal(installed.state, 'enabled');
  assert.match(await readFile(join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'), 'utf8'), /relay supervise/);
  assert.match(calls.join('\n'), /systemctl --user enable dharma-agent-fabric.service/);
  assert.equal((await relayAutostartStatus(options)).state, 'enabled');
  assert.equal((await disableRelayAutostart(options)).state, 'disabled');
  assert.match(calls.join('\n'), /systemctl --user disable dharma-agent-fabric.service/);
});

test('startup status never calls a missing OS registration healthy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-autostart-missing-'));
  const result = await relayAutostartStatus({
    platform: 'linux', home: join(root, 'dharma'), userHome: root,
    run: async () => { throw new Error('No systemd user bus'); },
  });
  assert.equal(result.state, 'disabled');
});

test('Linux status distinguishes a disabled owned unit from a failed user manager', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-autostart-disabled-'));
  const calls: string[][] = [];
  let disabled = false;
  let failure: Record<string, unknown> | null = null;
  const options = { platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repository', launcher: '/fixtures/repository/.dharma/bin/dharma',
    policy: '/fixtures/repository/.dharma/approved-policy.json', version: '0.2.175',
    run: async (file: string, args: string[]) => {
      assert.equal(file, 'systemctl');
      calls.push(args);
      if (args.includes('is-enabled')) {
        if (failure) throw Object.assign(new Error('synthetic manager failure'), failure);
        if (disabled) throw Object.assign(new Error('synthetic disabled exit'), {
          code: 1, stdout: 'disabled\n', stderr: '', killed: false, signal: null,
        });
        return { stdout: 'enabled\n' };
      }
      if (args.includes('enable')) disabled = false;
      return { stdout: '' };
    } };
  await enableRelayAutostart(options);
  disabled = true;
  calls.length = 0;
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const receipt = join(options.home, 'relay', 'autostart.json');
  const before = await Promise.all([unit, receipt].map(path => readFile(path, 'utf8')));
  assert.deepEqual(await relayAutostartStatus(options), {
    state: 'disabled', backend: 'systemd-user', version: options.version,
  });
  assert.deepEqual(calls, [['--user', 'is-enabled', 'dharma-agent-fabric.service']]);
  assert.deepEqual(await Promise.all([unit, receipt].map(path => readFile(path, 'utf8'))), before);
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  assert.ok(calls.some(args => args.includes('enable')));
  for (const invalid of [
    { code: 1, stdout: '', stderr: 'Failed to connect to bus' },
    { code: 1, stdout: 'disabled\n', stderr: 'Failed to connect to bus' },
    { code: 2, stdout: 'disabled\n', stderr: '' },
    { code: 1, stdout: 'masked\n', stderr: '' },
    { code: 1, stdout: 'disabled\n', stderr: '', killed: true, signal: 'SIGTERM' },
    { code: 'ENOENT', stdout: 'disabled\n', stderr: '' },
  ]) {
    failure = invalid;
    const status = await relayAutostartStatus(options);
    assert.equal(status.state, 'unavailable');
    assert.equal(status.reason, 'systemd_user_unavailable');
  }
  assert.deepEqual(await Promise.all([unit, receipt].map(path => readFile(path, 'utf8'))), before);
});

test('a second standard repository preserves the verified user startup anchor on Linux and Windows', async () => {
  for (const platform of ['linux', 'win32'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'dharma-startup-anchor-'));
    const calls: string[] = [];
    const run = async (file: string, args: string[]) => {
      const text = file === 'powershell.exe' ? Buffer.from(args.at(-1)!, 'base64').toString('utf16le') : args.join(' ');
      calls.push(text);
      return { stdout: text.includes("'exists'") ? 'absent\n' : 'enabled\n' };
    };
    const options = { platform, home: join(root, 'dharma'), userHome: root,
      workspace: platform === 'linux' ? '/fixtures/first' : 'C:\\first',
      launcher: platform === 'linux' ? '/fixtures/first/.dharma/bin/dharma' : 'C:\\first\\.dharma\\bin\\dharma.cmd',
      policy: platform === 'linux' ? '/fixtures/first/.dharma/approved-policy.json' : 'C:\\first\\.dharma\\approved-policy.json',
      version: '0.2.119', run };
    await enableRelayAutostart(options);
    const receipt = join(options.home, 'relay', 'autostart.json');
    const file = platform === 'linux' ? join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service')
      : join(options.home, 'relay', 'autostart.ps1');
    const before = await readFile(receipt, 'utf8'), startup = await readFile(file, 'utf8');
    calls.length = 0;
    const second = { ...options, workspace: platform === 'linux' ? '/fixtures/second' : 'C:\\second',
      launcher: platform === 'linux' ? '/fixtures/second/.dharma/bin/dharma' : 'C:\\second\\.dharma\\bin\\dharma.cmd',
      policy: platform === 'linux' ? '/fixtures/second/.dharma/approved-policy.json' : 'C:\\second\\.dharma\\approved-policy.json',
      preserveStandardAnchor: true };
    assert.equal((await enableRelayAutostart(second)).state, 'enabled');
    assert.equal(await readFile(receipt, 'utf8'), before);
    assert.equal(await readFile(file, 'utf8'), startup);
    assert.ok(!calls.some(call => call.includes('daemon-reload') || call.includes('Register-ScheduledTask')));
    await assert.rejects(enableRelayAutostart({ ...second, version: '0.2.120' }), /relay_runtime_upgrade_required/);
    assert.equal(await readFile(receipt, 'utf8'), before);
    assert.equal(await readFile(file, 'utf8'), startup);
    await writeFile(file, `${startup}# foreign\n`);
    await assert.rejects(enableRelayAutostart(second), /autostart_conflict/);
    assert.equal(await readFile(file, 'utf8'), `${startup}# foreign\n`);
    assert.ok(!calls.join('\n').includes(second.launcher));
  }
});

test('Windows task registration uses the enrolled user without an embedded password', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-autostart-'));
  const calls: string[] = [];
  const run = async (_file: string, args: string[]) => {
    const decoded = Buffer.from(args.at(-1) || '', 'base64').toString('utf16le');
    calls.push(decoded);
    return { stdout: decoded.includes("'exists'") ? 'absent\n'
      : decoded.includes('Get-ScheduledTask') ? 'enabled\n' : '' };
  };
  const options = {
    platform: 'win32' as const, home: join(root, 'dharma'), userHome: root,
    workspace: 'C:\\Work Space\\repo', launcher: 'C:\\Work Space\\repo\\.dharma\\bin\\dharma.cmd',
    policy: 'C:\\Work Space\\repo\\.dharma\\approved-policy.json', version: '0.2.102', run,
  };
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const script = await readFile(join(root, 'dharma', 'relay', 'autostart.ps1'), 'utf8');
  assert.match(script, /DHARMA_HOME/);
  assert.match(calls.join('\n'), /-LogonType Interactive\b/);
  assert.doesNotMatch(calls.join('\n'), /-Password|bootstrapGrant|--grant/);
  assert.equal((await disableRelayAutostart(options)).state, 'disabled');
  assert.match(calls.at(-1) || '', /Unregister-ScheduledTask/);
});

// A mocked Task Scheduler: no task exists before setup, and the registered task reads back enabled.
function windowsTaskRunner(calls: string[], legacyAction = () => false) {
  return async (_file: string, args: string[]) => {
    const decoded = Buffer.from(args.at(-1) || '', 'base64').toString('utf16le');
    calls.push(decoded);
    return { stdout: decoded.includes("'exists'") ? 'absent\n'
      : legacyAction() && decoded.includes("'legacy-action'") ? 'legacy-action\n'
      : decoded.includes('Get-ScheduledTask') ? 'enabled\n' : '' };
  };
}

function windowsTaskOptions(root: string, run: (file: string, args: string[]) => Promise<{ stdout: string }>) {
  return {
    platform: 'win32' as const, home: join(root, 'dharma'), userHome: root,
    workspace: 'C:\\first', launcher: 'C:\\first\\.dharma\\bin\\dharma.cmd',
    policy: 'C:\\first\\.dharma\\approved-policy.json', version: '0.2.119', run,
  };
}

const headlessActionVariables = (script: string) => "$system = Join-Path $env:SystemRoot 'System32'; "
  + "$headlessExecute = Join-Path $system 'conhost.exe'; "
  + `$headlessArguments = '--headless "' + (Join-Path $system 'WindowsPowerShell\\v1.0\\powershell.exe') + '" ' `
  + `+ '-NoProfile -NonInteractive -WindowStyle Hidden -File "${script}"'; `;

test('Windows task action starts PowerShell by absolute path without a visible console and replaces the earlier visible action', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-headless-'));
  const calls: string[] = [];
  let legacyAction = false;
  const options = windowsTaskOptions(root, windowsTaskRunner(calls, () => legacyAction));
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const registration = calls.find(call => call.includes('Register-ScheduledTask')) || '';
  const script = join(options.home, 'relay', 'autostart.ps1');
  // A headless console host: no window opens at logon, and none can be closed to stop the supervisor.
  // Both programs are absolute paths under the Windows directory. conhost would otherwise look for
  // powershell.exe in the task's working directory, the enrolled repository, before PATH.
  assert.ok(registration.includes(headlessActionVariables(script)));
  assert.ok(registration.includes("$action = New-ScheduledTaskAction -Execute $headlessExecute -Argument $headlessArguments -WorkingDirectory 'C:\\first'; "));
  assert.doesNotMatch(registration, /-Execute '|--headless powershell\.exe/);
  // The ownership guard accepts the headless action and the earlier visible one, so enrolled devices keep working.
  const guard = calls.find(call => call.includes('$headlessAction')) || '';
  assert.ok(guard.includes(headlessActionVariables(script)));
  assert.ok(guard.includes('$headlessAction = $actions.Count -eq 1 -and $actions[0].Execute -ceq $headlessExecute -and $actions[0].Arguments -ceq $headlessArguments; '));
  assert.ok(guard.includes(`$legacyAction = $actions.Count -eq 1 -and $actions[0].Execute -ceq 'powershell.exe' -and $actions[0].Arguments -ceq '-NoProfile -NonInteractive -File "${script}"'; `));

  // A preserved anchor whose task already has the headless action is left as it is.
  calls.length = 0;
  const second = { ...options, workspace: 'C:\\second', launcher: 'C:\\second\\.dharma\\bin\\dharma.cmd',
    policy: 'C:\\second\\.dharma\\approved-policy.json', preserveStandardAnchor: true };
  assert.equal((await enableRelayAutostart(second)).state, 'enabled');
  assert.ok(!calls.some(call => call.includes('Register-ScheduledTask')));

  // A preserved anchor whose task still has the earlier visible action is registered again with the headless one.
  calls.length = 0;
  legacyAction = true;
  assert.equal((await enableRelayAutostart(second)).state, 'enabled');
  const replaced = calls.find(call => call.includes('Register-ScheduledTask')) || '';
  assert.ok(replaced.includes("$action = New-ScheduledTaskAction -Execute $headlessExecute -Argument $headlessArguments -WorkingDirectory 'C:\\first'; "));
});

test('a Windows rollback registers the task action that the restored release owns', async () => {
  for (const [version, legacy] of [['0.2.225', true], ['0.2.226', true], ['0.2.227', false], ['0.3.0', false]] as const) {
    const root = await mkdtemp(join(tmpdir(), 'dharma-windows-rollback-'));
    const calls: string[] = [];
    const options = { ...windowsTaskOptions(root, windowsTaskRunner(calls)), version: '0.2.230' };
    assert.equal((await enableRelayAutostart(options)).state, 'enabled');
    calls.length = 0;
    assert.equal((await enableRelayAutostart({ ...options, version, restoreCodexHome: null })).state, 'enabled');
    const registration = calls.find(call => call.includes('Register-ScheduledTask')) || '';
    const script = join(options.home, 'relay', 'autostart.ps1');
    if (legacy) {
      // A release before the headless action owns only the earlier action and reports any other as a conflict.
      assert.ok(registration.includes(`$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
        + `-Argument '-NoProfile -NonInteractive -File "${script}"' -WorkingDirectory 'C:\\first'; `), version);
    } else {
      assert.ok(registration.includes('$action = New-ScheduledTaskAction -Execute $headlessExecute -Argument $headlessArguments '), version);
    }
  }
  // Setup and upgrade pass no restored provider context, so they always register the headless action.
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-upgrade-'));
  const calls: string[] = [];
  assert.equal((await enableRelayAutostart(windowsTaskOptions(root, windowsTaskRunner(calls)))).state, 'enabled');
  assert.ok((calls.find(call => call.includes('Register-ScheduledTask')) || '')
    .includes('$action = New-ScheduledTaskAction -Execute $headlessExecute -Argument $headlessArguments '));
});

// Runs a generated script in real Windows PowerShell against a synthetic task. Every ScheduledTasks
// command the script can call is replaced by a function first, so the machine's Task Scheduler is
// never read or changed.
function syntheticTaskRunner(task: object) {
  return async (_file: string, args: string[]) => {
    const script = Buffer.from(args.at(-1) || '', 'base64').toString('utf16le');
    const stubs = `$fixtureTask = ConvertFrom-Json '${JSON.stringify(task).replace(/'/g, "''")}'; `
      + 'function Get-ScheduledTask { $fixtureTask }; '
      + "function Export-ScheduledTask { '<Task><Principals><Principal><UserId>' "
      + "+ [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value + '</UserId></Principal></Principals></Task>' }; "
      + ['Register', 'Unregister', 'Start', 'Stop', 'Enable', 'Disable', 'Set']
        .map(verb => `function ${verb}-ScheduledTask { '${verb}-ScheduledTask' }; `).join('')
      + ['Action', 'Trigger', 'Principal', 'SettingsSet'].map(kind => `function New-ScheduledTask${kind} { $null }; `).join('');
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(stubs + script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`${result.stderr || result.error}`);
    return { stdout: result.stdout };
  };
}

test('the generated Windows task action and ownership guard run in real PowerShell', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-guard-'));
  const calls: string[] = [];
  const options = windowsTaskOptions(root, windowsTaskRunner(calls));
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const script = join(options.home, 'relay', 'autostart.ps1');
  const system = join(process.env.SystemRoot || '', 'System32');
  const headless = { Execute: join(system, 'conhost.exe'), WorkingDirectory: 'C:\\first',
    Arguments: `--headless "${join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')}" -NoProfile -NonInteractive -WindowStyle Hidden -File "${script}"` };
  const legacy = { Execute: 'powershell.exe', Arguments: `-NoProfile -NonInteractive -File "${script}"`, WorkingDirectory: 'C:\\first' };

  // The registered action names both programs by absolute path.
  const registration = calls.find(call => call.includes('Register-ScheduledTask')) || '';
  const variables = registration.slice(registration.indexOf('$system = '), registration.indexOf('$action = '));
  const printed = await syntheticTaskRunner({})('powershell.exe', ['-EncodedCommand',
    Buffer.from(`${variables}[Console]::Out.Write($headlessExecute + '|' + $headlessArguments)`, 'utf16le').toString('base64')]);
  assert.equal(printed.stdout, `${headless.Execute}|${headless.Arguments}`);
  assert.match(headless.Execute, /^[A-Za-z]:\\[^"]+\\System32\\conhost\.exe$/i);
  assert.match(headless.Arguments, /^--headless "[A-Za-z]:\\[^"]+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" /i);

  const task = (actions: object[]) => ({ TaskPath: '\\', State: 'Ready', Actions: actions });
  for (const action of [headless, legacy]) {
    const status = await relayAutostartStatus({ ...options, run: syntheticTaskRunner(task([action])) });
    assert.equal(status.state, 'enabled', action.Execute);
  }
  const foreign = [
    [{ ...headless, Arguments: `--headless powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -File "${script}"` }],
    [{ ...headless, Execute: 'conhost.exe' }],
    [{ ...headless, Arguments: `${headless.Arguments} -Command calc` }],
    [{ ...legacy, Arguments: headless.Arguments }],
    [{ ...legacy, Execute: join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe') }],
    [{ ...legacy, WorkingDirectory: 'C:\\other' }],
    [{ ...headless, WorkingDirectory: 'C:\\other' }],
    [headless, headless],
  ];
  const receipt = await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8');
  for (const actions of foreign) {
    const run = syntheticTaskRunner(task(actions));
    const status = await relayAutostartStatus({ ...options, run });
    assert.deepEqual([status.state, status.reason], ['unavailable', 'autostart_conflict'], JSON.stringify(actions));
    await assert.rejects(enableRelayAutostart({ ...options, run }), /autostart_conflict/);
    await assert.rejects(disableRelayAutostart({ ...options, run }), /autostart_conflict/);
    assert.equal(await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8'), receipt);
  }
});

// Starts a task action from Node with its argument text passed as it is and with piped standard
// handles, and waits for the marker file its client writes. Piped handles put the headless console
// host in pseudoconsole mode: it reads terminal input from its standard input and closes the
// console when that input ends, so the input pipe stays open until the client is done. Task
// Scheduler gives the action no standard handles; runTaskActionWithoutHandles covers that mode.
async function runTaskAction(execute: string, argumentsLine: string, cwd: string, marker: string) {
  const child = spawn(execute, [argumentsLine], { cwd, windowsHide: true, windowsVerbatimArguments: true });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  let exited = false;
  const exit = new Promise<number | null>((accept, reject) => {
    child.on('error', reject);
    child.on('close', code => { exited = true; accept(code); });
  });
  let content: string | null = null;
  for (let attempt = 0; attempt < 300 && content === null; attempt++) {
    content = await readFile(marker, 'utf8').catch(() => null);
    if (content === null) await new Promise(accept => setTimeout(accept, 100));
  }
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 30_000);
  const code = await exit.finally(() => clearTimeout(timer));
  return { content, code, exitedBeforeMarker: content === null && exited, output };
}

// Starts a task action through Win32_Process.Create, which gives the new process no standard
// handles and no console of a parent, as Task Scheduler does at logon. The client writes a
// heartbeat about once a second and then a done marker. The heartbeats are sampled while the
// console host is checked to be still running, and the host must exit once the client is done.
async function runTaskActionWithoutHandles(execute: string, argumentsLine: string, cwd: string, heartbeat: string, done: string) {
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const create = `$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ `
    + `CommandLine = ${literal(`"${execute}" ${argumentsLine}`)}; CurrentDirectory = ${literal(cwd)} }; `
    + 'if ($created.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($created.ReturnValue)" }; '
    + '[Console]::Out.Write($created.ProcessId)';
  const started = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(create, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  if (started.error || started.status !== 0) throw new Error(`${started.stderr || started.error}`);
  const pid = Number(started.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0, started.stdout);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const isDone = () => readFile(done, 'utf8').then(() => true, () => false);
  const beats: string[] = [];
  let finished = false;
  let hostStoppedEarly = false;
  try {
    for (const deadline = Date.now() + 60_000; !finished && !hostStoppedEarly && Date.now() < deadline;) {
      finished = await isDone();
      const beat = (await readFile(heartbeat, 'utf8').catch(() => '')).trim();
      if (beat && beat !== beats.at(-1)) beats.push(beat);
      if (!finished && !alive()) {
        finished = await isDone();
        hostStoppedEarly = !finished;
      }
      if (!finished) await new Promise(accept => setTimeout(accept, 200));
    }
    let hostExited = !alive();
    for (const deadline = Date.now() + 15_000; finished && !hostExited && Date.now() < deadline;) {
      await new Promise(accept => setTimeout(accept, 200));
      hostExited = !alive();
    }
    return { beats, finished, hostStoppedEarly, hostExited };
  } finally {
    if (alive()) process.kill(pid);
  }
}

// A client that stays alive for about ten seconds and writes a heartbeat about once a second.
function heartbeatScript(heartbeat: string, done: string, separator: string) {
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return [`for ($beat = 1; $beat -le 10; $beat++) { [System.IO.File]::WriteAllText(${literal(heartbeat)}, [string]$beat); Start-Sleep -Seconds 1 }`,
    `[System.IO.File]::WriteAllText(${literal(done)}, 'done')`, 'exit 0'].join(separator);
}

function assertHeartbeatSurvived(result: { beats: string[]; finished: boolean; hostStoppedEarly: boolean; hostExited: boolean }) {
  const detail = JSON.stringify(result);
  assert.equal(result.hostStoppedEarly, false, detail);
  assert.equal(result.finished, true, detail);
  assert.equal(result.beats.at(-1), '10', detail);
  assert.ok(result.beats.length >= 6, detail);
  const numbers = result.beats.map(Number);
  assert.ok(numbers.every((value, index) => index === 0 || value > numbers[index - 1]!), detail);
  assert.equal(result.hostExited, true, detail);
}

test('the registered Windows task action starts the startup script under the real headless console host', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-headless-run-'));
  const calls: string[] = [];
  const options = windowsTaskOptions(root, windowsTaskRunner(calls));
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const registration = calls.find(call => call.includes('Register-ScheduledTask')) || '';
  const variables = registration.slice(registration.indexOf('$system = '), registration.indexOf('$action = '));
  const printed = await syntheticTaskRunner({})('powershell.exe', ['-EncodedCommand',
    Buffer.from(`${variables}[Console]::Out.Write($headlessExecute + '|' + $headlessArguments)`, 'utf16le').toString('base64')]);
  const [execute, argumentsLine] = printed.stdout.split('|') as [string, string];
  // The real script starts the relay supervisor; a script that writes a marker takes its place at the same path.
  const marker = join(root, 'started.txt');
  await writeFile(join(options.home, 'relay', 'autostart.ps1'),
    `[System.IO.File]::WriteAllText('${marker.replace(/'/g, "''")}', 'started')\r\nexit 0\r\n`);
  const result = await runTaskAction(execute, argumentsLine, root, marker);
  assert.equal(result.content, 'started', JSON.stringify(result));
  assert.equal(result.code, 0, JSON.stringify(result));
});

test('the registered Windows task action keeps a long-running startup script alive with no standard handles', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-headless-handles-'));
  const calls: string[] = [];
  const options = windowsTaskOptions(root, windowsTaskRunner(calls));
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const registration = calls.find(call => call.includes('Register-ScheduledTask')) || '';
  const variables = registration.slice(registration.indexOf('$system = '), registration.indexOf('$action = '));
  const printed = await syntheticTaskRunner({})('powershell.exe', ['-EncodedCommand',
    Buffer.from(`${variables}[Console]::Out.Write($headlessExecute + '|' + $headlessArguments)`, 'utf16le').toString('base64')]);
  const [execute, argumentsLine] = printed.stdout.split('|') as [string, string];
  // The real script runs the relay supervisor for the whole session; a script that keeps running and writes a heartbeat takes its place.
  const heartbeat = join(root, 'heartbeat.txt');
  const done = join(root, 'done.txt');
  await writeFile(join(options.home, 'relay', 'autostart.ps1'), `${heartbeatScript(heartbeat, done, '\r\n')}\r\n`);
  assertHeartbeatSurvived(await runTaskActionWithoutHandles(execute, argumentsLine, root, heartbeat, done));
});

test('failed OS registration remains unavailable instead of reporting completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-failed-autostart-'));
  const options = {
    platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', '.dharma', 'bin', 'dharma'),
    policy: join(root, 'repo', '.dharma', 'approved-policy.json'), version: '0.2.102',
    run: async () => { throw new Error('No systemd user bus'); },
  };
  await assert.rejects(enableRelayAutostart(options), /^Error: systemd_user_unavailable: /);
  assert.equal((await relayAutostartStatus(options)).state, 'disabled');
});

test('a first Linux registration asks the user manager before writing and writes nothing when it does not answer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-unreachable-manager-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const calls: string[][] = [];
  let reachable = false;
  // The user manager's environment and its error output may hold exported secrets.
  const secret = 'OPENAI_API_KEY=sk-fixture-private-value';
  const options = {
    platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', '.dharma', 'bin', 'dharma'),
    policy: join(root, 'repo', '.dharma', 'approved-policy.json'), version: '0.2.238', wslHost: {context: async () => null},
    run: async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      // The failure a fresh VM showed when systemd --user was not running.
      if (!reachable) throw Object.assign(new Error(`Command failed: systemctl --user show-environment\n${secret}\n`
        + 'Failed to connect to bus: Process org.freedesktop.systemd1 exited with status 1'), {code: 1, stdout: secret, stderr: secret});
      return {stdout: args.includes('show-environment') ? `${secret}\n` : args.includes('is-enabled') ? 'enabled\n' : ''};
    },
  };
  await assert.rejects(enableRelayAutostart(options), (error: Error) => {
    assert.equal(error.message, 'systemd_user_unavailable: the systemd user manager did not answer; no startup entry was written.');
    // Native setup diagnostics read a fixed category from the cause, never the manager's text.
    assert.ok(error.cause instanceof Error);
    // Its own code first, so setup can name the fix; the startup classification stays beneath it.
    assert.equal(error.cause.message, 'setup_systemd_user_unavailable');
    assert.ok(error.cause.cause instanceof Error);
    assert.equal(error.cause.cause.message, 'setup_runtime_startup_unconfirmed');
    assert.doesNotMatch(JSON.stringify({message: error.message, cause: error.cause.message, stack: error.stack}), /sk-fixture/);
    assert.deepEqual(classifyCodexSetupFailure(new Error(`agent_fabric_onboarding_autostart: ${error.message}`, {cause: error}),
      'bootstrap'), {schema: 'dharma.codex-setup-failure-diagnostic/v1', stage: 'autostart',
      category: 'setup_systemd_user_unavailable'});
    return true;
  });
  assert.deepEqual(calls, [['systemctl', '--user', 'show-environment']], 'no reload, enable or start without a manager');
  await assert.rejects(readFile(join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service')), {code: 'ENOENT'});
  await assert.rejects(readFile(join(options.home, 'relay', 'autostart.json')), {code: 'ENOENT'});
  // Nothing was left behind, so a later setup from a working session registers normally.
  reachable = true; calls.length = 0;
  const enabled = await enableRelayAutostart(options);
  assert.equal(enabled.state, 'enabled');
  assert.deepEqual(calls.slice(0, 3), [['systemctl', '--user', 'show-environment'],
    ['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', 'dharma-agent-fabric.service']]);
  const written = await Promise.all([join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'),
    join(options.home, 'relay', 'autostart.json')].map(path => readFile(path, 'utf8')));
  assert.doesNotMatch(JSON.stringify({enabled, written}), /sk-fixture/, 'the manager environment is never kept');
});

test('setup removes an unfinished earlier Linux registration that its user manager never loaded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-unfinished-registration-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const calls: string[][] = [];
  let reachable = true;
  const options = {
    platform: 'linux' as const, home: join(root, 'dharma'), userHome: root, workspace: '/fixtures/repo',
    launcher: '/fixtures/repo/.dharma/bin/dharma', policy: '/fixtures/repo/.dharma/approved-policy.json',
    version: '0.2.238', wslHost: {context: async () => null},
    run: async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (!reachable) throw new Error('Failed to connect to bus: Process org.freedesktop.systemd1 exited with status 1');
      return {stdout: args.includes('is-enabled') ? 'enabled\n' : ''};
    },
  };
  // Earlier releases wrote these owned files, then stopped at daemon-reload before enabling the unit.
  await enableRelayAutostart(options);
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  const receipt = join(options.home, 'relay', 'autostart.json');
  const wantsDirectory = join(root, '.config', 'systemd', 'user', 'default.target.wants');
  const wanted = join(wantsDirectory, 'dharma-agent-fabric.service');
  const before = await Promise.all([unit, receipt].map(path => readFile(path, 'utf8')));
  const next = {...options, version: '0.2.239'};
  // An enabled unit is kept even when its manager does not answer here, as in a su shell.
  reachable = false; calls.length = 0;
  await mkdir(wantsDirectory, {recursive: true});
  await writeFile(wanted, '');
  await assert.rejects(startupPreflight(next), /relay_runtime_upgrade_required/);
  assert.deepEqual(calls, []);
  await rm(wanted);
  // A manager that answers keeps the supported upgrade path.
  reachable = true; calls.length = 0;
  await assert.rejects(startupPreflight(next), /relay_runtime_upgrade_required/);
  assert.deepEqual(await Promise.all([unit, receipt].map(path => readFile(path, 'utf8'))), before);
  // A unit that was never enabled under a manager that does not answer can never run: remove exactly it.
  reachable = false; calls.length = 0;
  await startupPreflight(next);
  assert.deepEqual(calls, [['systemctl', '--user', 'show-environment']]);
  await assert.rejects(readFile(unit), {code: 'ENOENT'});
  await assert.rejects(readFile(receipt), {code: 'ENOENT'});
  await assert.rejects(enableRelayAutostart(next), /^Error: systemd_user_unavailable: /);
  // A foreign or modified unit is never removed.
  reachable = true;
  await enableRelayAutostart(options);
  await writeFile(unit, `${before[0]}# local change\n`);
  reachable = false;
  await assert.rejects(startupPreflight(next), /autostart_conflict/);
  assert.equal(await readFile(unit, 'utf8'), `${before[0]}# local change\n`);
});

test('resume cleanup keeps each registration it cannot prove that a failed setup left', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-resume-cleanup-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  let home = 0;
  for (const [name, change] of [
    ['a failed setup left it', {removed: true}],
    ['the same version wrote it', {version: '0.2.238'}],
    ['it serves Demo repositories only', {policy: null}],
    ['another platform', {platform: 'darwin' as const}],
    ['its manager answers', {reachable: true}],
    ['a relay ran under it', {record: ['repositories', 'fixture', 'last-session-open.json']}],
    // Releases up to 0.2.119 wrote only this record.
    ['a relay of an older release ran under it', {record: ['last-successful-poll.json']}],
  ] as [string, {removed?: boolean; version?: string; policy?: null; platform?: NodeJS.Platform; reachable?: boolean;
    record?: string[]}][]) {
    const userHome = join(root, String(home++));
    let reachable = true;
    const options = {
      platform: 'linux' as const, home: join(userHome, 'dharma'), userHome, workspace: '/fixtures/repo',
      launcher: '/fixtures/repo/.dharma/bin/dharma',
      policy: change.policy === null ? null : '/fixtures/repo/.dharma/approved-policy.json',
      version: '0.2.238', wslHost: {context: async () => null},
      run: async (_file: string, args: string[]) => {
        if (!reachable) throw new Error('Failed to connect to bus');
        return {stdout: args.includes('is-enabled') ? 'enabled\n' : ''};
      },
    };
    await enableRelayAutostart(options);
    const paths = [join(userHome, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'),
      join(options.home, 'relay', 'autostart.json')];
    const files = () => Promise.all(paths.map(path => readFile(path, 'utf8').catch(() => null)));
    const before = await files();
    if (change.record) {
      const record = join(options.home, 'relay', ...change.record);
      await mkdir(join(record, '..'), {recursive: true});
      await writeFile(record, '{}');
    }
    reachable = change.reachable === true;
    const discarded = await startup.discardUnfinishedRelayStartup({...options,
      platform: change.platform ?? 'linux', version: change.version ?? '0.2.239'});
    assert.equal(discarded, change.removed === true, name);
    assert.deepEqual(await files(), change.removed ? [null, null] : before, name);
  }
});

test('registration refuses to replace an unmanaged user startup entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-autostart-conflict-'));
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  await mkdir(join(root, '.config', 'systemd', 'user'), { recursive: true });
  await writeFile(unit, '[Service]\nExecStart=/custom/relay\n');
  await assert.rejects(enableRelayAutostart({
    platform: 'linux', home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', 'dharma'),
    policy: join(root, 'repo', 'policy.json'), version: '0.2.102',
    run: async () => ({ stdout: '' }),
  }), /autostart_conflict/);
  assert.equal(await readFile(unit, 'utf8'), '[Service]\nExecStart=/custom/relay\n');
});

test('Windows registration refuses an existing task without an ownership receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-task-conflict-'));
  await assert.rejects(enableRelayAutostart({
    platform: 'win32', home: join(root, 'dharma'), userHome: root,
    workspace: 'C:\\Work', launcher: 'C:\\Work\\dharma.cmd',
    policy: 'C:\\Work\\policy.json', version: '0.2.102',
    run: async (_file, args) => ({ stdout: Buffer.from(args.at(-1) || '', 'base64').toString('utf16le')
      .includes('Get-ScheduledTask') ? 'exists\n' : '' }),
  }), /autostart_conflict/);
});

test('Demo-only startup has no fake policy or persistent credential on either OS', () => {
  const linux = linuxRelayUnit('/opt/test launcher', null, '/opt/workspace', '/opt/private-home');
  const windows = windowsRelayStartupScript("C:\\A's Repo\\dharma.cmd", null, 'C:\\Private Home');
  assert.match(linux, /relay supervise --demo-only\n/);
  assert.match(windows, /relay supervise --demo-only\r\n/);
  assert.match(windows, /A''s Repo/);
  assert.doesNotMatch(linux + windows, /--policy|--grant|token|password/);
});

test('Linux Demo-only enable, repeat and disable use one owned versioned registration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-demo-autostart-'));
  const calls: string[] = [];
  const options = { platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', 'dharma'),
    policy: null, version: '0.2.103', run: async (file: string, args: string[]) => {
      calls.push(`${file} ${args.join(' ')}`);
      return { stdout: args.includes('is-enabled') ? 'enabled\n' : '' };
    } };
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const receiptPath = join(options.home, 'relay', 'autostart.json');
  const first = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.equal(first.schema, 'dharma.relay-autostart/v2');
  assert.equal(first.mode, 'demo-only');
  assert.equal(first.policy, null);
  assert.doesNotMatch(JSON.stringify(first), /grant|token|credential/);
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  assert.deepEqual(JSON.parse(await readFile(receiptPath, 'utf8')), first);
  assert.equal((await disableRelayAutostart(options)).state, 'disabled');
  assert.equal(calls.filter(call => call.includes(' disable ')).length, 1);
});

test('Windows Demo-only registration reuses the same task and verifies its script', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-demo-task-'));
  const calls: string[] = [];
  const options = { platform: 'win32' as const, home: join(root, 'dharma'), userHome: root,
    workspace: 'C:\\Demo Repo', launcher: 'C:\\Demo Repo\\dharma.cmd', policy: null, version: '0.2.103',
    run: async (_file: string, args: string[]) => {
      const decoded = Buffer.from(args.at(-1) || '', 'base64').toString('utf16le');
      calls.push(decoded);
      return { stdout: decoded.includes("'exists'") ? 'absent\n'
        : decoded.includes('Get-ScheduledTask') ? 'enabled\n' : '' };
    } };
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const first = JSON.parse(await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8'));
  assert.equal((await enableRelayAutostart(options)).state, 'enabled');
  const second = JSON.parse(await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8'));
  assert.equal(second.taskName, first.taskName);
  assert.match(await readFile(join(options.home, 'relay', 'autostart.ps1'), 'utf8'), /relay supervise --demo-only/);
  assert.doesNotMatch(calls.join('\n'), /-Password|--grant/);
});

test('Demo enable preserves an existing standard policy and workspace rather than downgrading it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-demo-standard-preserved-'));
  const options = { platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'standard'), launcher: join(root, 'standard', 'dharma'),
    policy: join(root, 'standard', 'policy.json'), version: '0.2.102',
    run: async (_file: string, args: string[]) => ({ stdout: args.includes('is-enabled') ? 'enabled\n' : '' }) };
  await enableRelayAutostart(options);
  await enableRelayAutostart({ ...options, workspace: linuxWorkspace(root, 'demo'),
    launcher: join(root, 'demo', 'dharma'), policy: null, version: '0.2.103' });
  const receipt = JSON.parse(await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8'));
  assert.equal(receipt.schema, 'dharma.relay-autostart/v1');
  assert.equal(receipt.policy, options.policy);
  assert.equal(receipt.workspace, options.workspace);
  assert.equal(receipt.launcher, join(root, 'demo', 'dharma'));
  const unit = await readFile(join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'), 'utf8');
  assert.match(unit, /relay supervise --policy/);
  assert.doesNotMatch(unit, /--demo-only/);
});

test('Demo-only registration can be promoted to a standard enrollment without a competing service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-demo-standard-upgrade-'));
  const options = { platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', 'dharma'), policy: null, version: '0.2.103',
    run: async (_file: string, args: string[]) => ({ stdout: args.includes('is-enabled') ? 'enabled\n' : '' }) };
  await enableRelayAutostart(options);
  const policy = join(root, 'standard', 'policy.json');
  await enableRelayAutostart({ ...options, policy, workspace: linuxWorkspace(root, 'standard') });
  const receipt = JSON.parse(await readFile(join(options.home, 'relay', 'autostart.json'), 'utf8'));
  assert.equal(receipt.schema, 'dharma.relay-autostart/v1');
  assert.equal(receipt.policy, policy);
});

test('modified startup files cannot be reported enabled or removed through an old receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-tampered-'));
  const calls: string[][] = [];
  const options = { platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', 'dharma'), policy: null, version: '0.2.103',
    run: async (_file: string, args: string[]) => {
      calls.push(args); return { stdout: args.includes('is-enabled') ? 'enabled\n' : '' };
    } };
  await enableRelayAutostart(options);
  const unit = join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
  await writeFile(unit, '[Service]\nExecStart=/another/owner\n');
  calls.length = 0;
  assert.deepEqual(await relayAutostartStatus(options), { state: 'unavailable', backend: 'systemd-user',
    version: '0.2.103', reason: 'autostart_conflict' });
  await assert.rejects(disableRelayAutostart(options), /autostart_conflict/);
  assert.deepEqual(calls, []);
  assert.equal(await readFile(unit, 'utf8'), '[Service]\nExecStart=/another/owner\n');
});

test('invalid registration is unavailable and cannot be silently replaced or removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-startup-receipt-invalid-'));
  const home = join(root, 'dharma');
  await mkdir(join(home, 'relay'), { recursive: true });
  const receiptPath = join(home, 'relay', 'autostart.json');
  await writeFile(receiptPath, '{malformed-private');
  const options = { home, userHome: root, platform: 'linux' as const,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', 'dharma'), policy: null, version: '0.2.103',
    run: async () => { throw new Error('Must not query OS for invalid ownership'); } };
  assert.equal((await relayAutostartStatus(options)).reason, 'autostart_receipt_invalid');
  await assert.rejects(enableRelayAutostart(options), /autostart_receipt_invalid/);
  await assert.rejects(disableRelayAutostart(options), /autostart_receipt_invalid/);
  assert.equal(await readFile(receiptPath, 'utf8'), '{malformed-private');
});

test('start invokes the single owned service and refuses a modified startup file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-start-owned-'));
  const calls: string[][] = [];
  const options = { platform: 'linux' as const, home: join(root, 'dharma'), userHome: root,
    workspace: linuxWorkspace(root, 'repo'), launcher: join(root, 'repo', 'dharma'), policy: null, version: '0.2.103',
    run: async (_file: string, args: string[]) => {
      calls.push(args); return { stdout: args.includes('is-enabled') ? 'enabled\n' : '' };
    } };
  await enableRelayAutostart(options);
  assert.equal((await startRelayAutostart(options)).state, 'start_requested');
  assert.deepEqual(calls.at(-1), ['--user', 'start', 'dharma-agent-fabric.service']);
  await writeFile(join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service'), 'foreign');
  calls.length = 0;
  await assert.rejects(startRelayAutostart(options), /autostart_conflict/);
  assert.deepEqual(calls, []);
});

test('Windows owned operations guard the exact action, arguments, workspace and current user', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-start-task-owned-'));
  const commands: string[] = [];
  const options = { platform: 'win32' as const, home: join(root, 'dharma'), userHome: root,
    workspace: 'C:\\Demo Repo', launcher: 'C:\\Demo Repo\\dharma.cmd', policy: null, version: '0.2.103',
    run: async (_file: string, args: string[]) => {
      const decoded = Buffer.from(args.at(-1) || '', 'base64').toString('utf16le');
      commands.push(decoded);
      return { stdout: decoded.includes("'exists'") ? 'absent\n'
        : decoded.includes('Get-ScheduledTask') ? 'enabled\n' : '' };
    } };
  await enableRelayAutostart(options);
  await enableRelayAutostart(options);
  await startRelayAutostart(options);
  await disableRelayAutostart(options);
  for (const verb of ['Start-ScheduledTask', 'Unregister-ScheduledTask']) {
    const command = commands.find(value => value.includes(verb))!;
    assert.match(command, /Actions/);
    assert.match(command, /Arguments/);
    assert.match(command, /WorkingDirectory/);
    assert.match(command, /definition\.Task\.Principals\.Principal/);
    assert.match(command, /WindowsIdentity/);
    assert.match(command, /\[xml\]\(Export-ScheduledTask/);
    assert.match(command, /-TaskPath \$task\.TaskPath -ErrorAction Stop/);
    assert.match(command, /\$principals\.Count -eq 1 -and \$principals\[0\]\.UserId -eq \$identity\.User\.Value/);
    assert.match(command, /autostart_conflict/);
    assert.ok(command.indexOf('autostart_conflict') < command.indexOf(verb));
  }
});

test('relay autostart telemetry reports enabled, disabled and omits an unknown state (C8)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-c8-autostart-telemetry-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  let state = 'enabled';
  const options = {platform: 'linux' as const, home: join(root, 'device'), userHome: root,
    workspace: '/fixtures/repo', launcher: '/fixtures/repo/.dharma/bin/dharma',
    policy: '/fixtures/repo/.dharma/approved-policy.json', version: '0.2.217',
    wslHost: {context: async () => null}, run: async () => ({stdout: `${state}
`})};
  assert.equal(await relayAutostartTelemetry(options), false, 'No owned registration means autostart is not enabled');
  await enableRelayAutostart(options);
  assert.equal(await relayAutostartTelemetry(options), true);
  state = 'disabled';
  assert.equal(await relayAutostartTelemetry(options), false);
  await writeFile(join(options.home, 'relay', 'autostart.json'), '{"schema":"tampered"}');
  assert.equal(await relayAutostartTelemetry(options), undefined, 'An unreadable state is omitted, never reported');
  assert.equal(await relayAutostartTelemetry({...options, run: async () => { throw new Error('systemctl_missing'); }}),
    undefined, 'Telemetry never fails the caller');
});

function windowsPreflightFixture(root: string, scheduler: string) {
  const commands: string[] = [];
  return {commands, options: {platform: 'win32' as const, home: join(root, 'dharma'), userHome: root,
    workspace: 'C:\\Repo', launcher: 'C:\\Repo\\.dharma\\bin\\dharma.cmd',
    policy: 'C:\\Repo\\.dharma\\approved-policy.json', version: '0.2.220',
    run: async (_file: string, args: string[]) => {
      const decoded = Buffer.from(args.at(-1) || '', 'base64').toString('utf16le');
      commands.push(decoded);
      return {stdout: decoded.includes("'exists'") ? `${scheduler}\n` : decoded.includes('Get-ScheduledTask') ? 'enabled\n' : ''};
    }}};
}

test('Windows preflight names a leftover startup task and its fix before any approval or write', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-preflight-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const {options} = windowsPreflightFixture(root, 'exists');
  const conflict = (error: Error) => {
    assert.match(error.message, /^autostart_conflict: /);
    const task = error.message.match(/DharmaAgentFabric-[0-9a-f]{12}/)?.[0];
    assert.ok(task, 'the task must be named');
    assert.ok(error.message.includes(`Unregister-ScheduledTask -TaskName '${task}'`), 'the fix must be named');
    return true;
  };
  await assert.rejects(startupPreflight(options), conflict);
  await assert.rejects(enableRelayAutostart(options), conflict);
  await assert.rejects(readFile(join(options.home, 'relay', 'autostart.json')), {code: 'ENOENT'});
});

test('Windows preflight admits a clean user and an owned receipt, and reports an unreadable scheduler', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-windows-preflight-clean-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const f = windowsPreflightFixture(root, 'absent');
  await startupPreflight(f.options);
  assert.equal(f.commands.length, 1);
  await enableRelayAutostart(f.options);
  f.commands.length = 0;
  await startupPreflight(f.options);
  assert.deepEqual(f.commands, [], 'an existing receipt keeps the owned-task checks that already run later');
  const fresh = {...f.options, home: join(root, 'fresh'), run: async () => { throw new Error('private scheduler output'); }};
  await assert.rejects(startupPreflight(fresh), /^Error: task_scheduler_unavailable: /);
});

test('startup preflight failures report the real reason without private text', () => {
  const failure = Reflect.get(startup, 'startupPreflightFailure');
  assert.equal(typeof failure, 'function', 'setup must classify startup preflight failures');
  const task = 'DharmaAgentFabric-0123456789ab';
  const named = failure(new Error(`autostart_conflict: Windows startup task ${task} exists without this enrollment receipt. `
    + `If it is left over from an earlier setup, run Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false in PowerShell, then run setup again.`));
  assert.equal(named.code, 'autostart_conflict');
  assert.ok(named.message.includes(`Unregister-ScheduledTask -TaskName '${task}'`));
  assert.match(named.message, /setup has not redeemed authority or changed enrollment/);
  const foreign = failure(new Error('autostart_conflict: /private/path/unit.service'));
  assert.equal(foreign.code, 'autostart_conflict');
  assert.doesNotMatch(foreign.message, /private|Linux/);
  for (const [text, reason, wording] of [
    ['autostart_receipt_invalid: startup ownership could not be verified.', 'autostart_receipt_invalid', /autostart\.json/],
    ['platform_mismatch: the owned startup manager is unavailable.', 'platform_mismatch', /another operating system/],
    ['systemd_user_unavailable: the owned startup manager is unavailable.', 'systemd_user_unavailable', /systemd user manager/],
    ['launchd_user_unavailable: a non-root signed-in user is required.', 'launchd_user_unavailable', /launchd/],
    ['task_scheduler_unavailable: the Windows Task Scheduler could not be read.', 'task_scheduler_unavailable', /Task Scheduler/],
    ['container_startup_unavailable: /private/entry', 'container_startup_unavailable', /container/],
  ] as const) {
    const result = failure(new Error(text));
    assert.equal(result.code, 'startup_preflight_unavailable');
    assert.equal(result.reason, reason);
    assert.match(result.message, wording);
    assert.doesNotMatch(result.message, /private/);
  }
  const denied = failure(Object.assign(new Error('EACCES: /private/unit'), {code: 'EACCES'}));
  assert.equal(denied.reason, 'filesystem_EACCES');
  assert.doesNotMatch(denied.message, /private/);
  const unknown = failure(new Error('private unreadable path'));
  assert.equal(unknown.reason, 'unclassified');
  assert.doesNotMatch(unknown.message, /private/);
  assert.equal(failure(new Error('wsl_host_startup_unavailable: x')).code, 'wsl_host_startup_unavailable');
  assert.equal(failure(new Error('relay_runtime_upgrade_required: x')).code, 'relay_runtime_upgrade_required');
  assert.equal(failure(new Error('relay_workspace_conflict: x')).code, 'relay_workspace_conflict');
});

test('the setup preflight asks the systemd user manager only where Linux setup will register with it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-manager-preflight-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const preflight = (startup as unknown as Record<string, unknown>).systemdUserManagerUnavailable as
    (options: RelayAutostartOptions) => Promise<boolean>;
  assert.equal(typeof preflight, 'function', 'the systemd user manager preflight is absent');
  const calls: string[][] = [];
  const options = (answers: boolean, platform: NodeJS.Platform = 'linux'): RelayAutostartOptions => ({platform,
    home: join(root, 'dharma'), userHome: root, run: async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (!answers) throw new Error('Failed to connect to bus: No medium found');
      return {stdout: 'PRIVATE=value\n'};
    }});
  assert.equal(await preflight(options(false)), true);
  assert.equal(await preflight(options(true)), false);
  assert.deepEqual(calls, [['systemctl', '--user', 'show-environment'], ['systemctl', '--user', 'show-environment']]);
  for (const platform of ['darwin', 'win32'] as const) assert.equal(await preflight(options(false, platform)), false);
  assert.equal(calls.length, 2, 'other platforms do not ask a systemd manager');
});

// Codex's long-lived app-server keeps the environment it started with, often without XDG_RUNTIME_DIR.
test('systemctl --user calls get the user runtime directory only when it is unset and safely owned', async () => {
  const environment = (startup as unknown as Record<string, unknown>).systemdUserEnvironment as
    (source: NodeJS.ProcessEnv, uid: number | undefined, inspect?: (path: string) => Promise<unknown>) => Promise<NodeJS.ProcessEnv | undefined>;
  assert.equal(typeof environment, 'function', 'the systemd user environment helper is absent');
  const directory = (change: Record<string, unknown> = {}) => async (path: string) => {
    assert.equal(path, '/run/user/1000');
    return {isDirectory: () => true, isSymbolicLink: () => false, uid: 1000, mode: 0o40700, ...change};
  };
  const source = {PATH: '/usr/bin', HOME: '/home/member'};
  assert.deepEqual(await environment(source, 1000, directory()), {...source, XDG_RUNTIME_DIR: '/run/user/1000'});
  assert.deepEqual(source, {PATH: '/usr/bin', HOME: '/home/member'}, 'the caller environment is not changed');
  for (const change of [{uid: 1001}, {mode: 0o40755}, {mode: 0o40770}, {isDirectory: () => false},
    {isSymbolicLink: () => true}]) {
    assert.equal(await environment(source, 1000, directory(change)), undefined);
  }
  assert.equal(await environment(source, 1000, async () => {throw Object.assign(new Error('missing'), {code: 'ENOENT'});}), undefined);
  assert.equal(await environment(source, undefined, directory()), undefined);
  let inspected = false;
  assert.equal(await environment({...source, XDG_RUNTIME_DIR: '/run/user/elsewhere'}, 1000,
    async () => {inspected = true; return {};}), undefined, 'a set value is kept');
  assert.equal(inspected, false);
});

// The relay unit gets the user manager's environment: often /run/user/<uid>/bus, but an imported desktop or
// dbus-run-session bus too (dbus-update-activation-environment --systemd, systemctl --user import-environment).
test('the setup preflight probes the secure store on the user manager bus only when the caller uses another bus', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-unit-bus-preflight-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const preflight = (startup as unknown as Record<string, unknown>).systemdUserBusSecureStoreUnavailable as
    (options: RelayAutostartOptions & {env?: NodeJS.ProcessEnv; probe?: (env: NodeJS.ProcessEnv) => Promise<boolean>}) => Promise<boolean>;
  const probed: NodeJS.ProcessEnv[] = [];
  const imported = 'unix:path=/tmp/dbus-imported', guid = `,guid=${'a'.repeat(32)}`;
  const options = (input: {caller?: string; manager: string[] | null; healthy?: boolean; platform?: NodeJS.Platform}) => ({
    platform: input.platform ?? 'linux', uid: 1000, home: join(root, 'dharma'), userHome: root,
    env: {PATH: '/usr/bin', ...(input.caller === undefined ? {} : {DBUS_SESSION_BUS_ADDRESS: input.caller})},
    run: async (file: string, args: string[]) => {
      assert.deepEqual([file, ...args], ['systemctl', '--user', 'show-environment']);
      if (!input.manager) throw new Error('Failed to connect to bus');
      return {stdout: ['HOME=/home/member', ...input.manager, 'LANG=C.UTF-8'].join('\n') + '\n'};
    },
    probe: async (env: NodeJS.ProcessEnv) => {probed.push(env); return input.healthy ?? false;}});
  // The imported bus is the caller's own, which its preflight already probed: a working machine is not blocked.
  for (const caller of [imported, imported + guid]) {
    assert.equal(await preflight(options({caller, manager: [`DBUS_SESSION_BUS_ADDRESS=${imported}${guid}`,
      'XDG_RUNTIME_DIR=/run/user/1000']})), false);
  }
  assert.equal(probed.length, 0);
  // A mismatch is probed with the manager's own bus and runtime directory.
  assert.equal(await preflight(options({caller: 'unix:path=/tmp/dbus-private', manager: [`DBUS_SESSION_BUS_ADDRESS=${imported}`,
    'XDG_RUNTIME_DIR=/run/user/1000']})), true);
  assert.equal(await preflight(options({caller: 'unix:path=/tmp/dbus-private', healthy: true,
    manager: [`DBUS_SESSION_BUS_ADDRESS=${imported}`, 'XDG_RUNTIME_DIR=/run/user/1000']})), false);
  const managerBus = {PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: imported};
  assert.deepEqual(probed, [managerBus, managerBus]);
  // Only a manager without a bus falls back to the standard one.
  assert.equal(await preflight(options({manager: []})), true);
  assert.deepEqual(probed.at(-1), {PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'});
  // show-environment shell-quotes some values; a quoted value is not an address, so the check fails open.
  const before = probed.length;
  for (const manager of [[`DBUS_SESSION_BUS_ADDRESS='${imported};unix:path=/tmp/dbus-other'`],
    [`DBUS_SESSION_BUS_ADDRESS=$'${imported};unix:path=/tmp/dbus-other'`], [`DBUS_SESSION_BUS_ADDRESS="${imported}"`],
    [`DBUS_SESSION_BUS_ADDRESS=${imported}`, `XDG_RUNTIME_DIR='/run/user/1000'`]]) {
    assert.equal(await preflight(options({caller: 'unix:path=/tmp/dbus-private', manager})), false, manager.join(' '));
  }
  assert.equal(probed.length, before, 'a quoted manager value is never probed');
  // No manager: the manager preflight reports it; macOS and Windows are not asked.
  assert.equal(await preflight(options({caller: 'unix:path=/tmp/dbus-private', manager: null})), false);
  for (const platform of ['darwin', 'win32'] as const) assert.equal(await preflight(options({manager: [], platform})), false);
  assert.equal(probed.length, 3);
});

test('a supervised update changes only the version in the startup receipt, without the service manager', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'dharma-startup-version-'));
    try {
      const calls: string[] = [];
      const windows = windowsTaskRunner(calls);
      const run = async (file: string, args: string[]) => {
        if (platform === 'win32') return windows(file, args);
        calls.push(args.join(' '));
        return { stdout: args.includes('is-enabled') ? 'enabled\n' : args.includes('is-system-running') ? 'running\n' : '' };
      };
      const options = platform === 'win32' ? windowsTaskOptions(root, run) : {
        platform, home: join(root, 'dharma'), userHome: root, workspace: '/work/repo',
        launcher: '/work/repo/.dharma/bin/dharma', policy: '/work/repo/.dharma/approved-policy.json', version: '0.2.264', run,
      };
      await enableRelayAutostart(options);
      const receiptPath = join(options.home, 'relay', 'autostart.json');
      const before = JSON.parse(await readFile(receiptPath, 'utf8'));
      calls.length = 0;
      await startup.recordRelayAutostartVersion(options, '0.2.265');
      assert.deepEqual(JSON.parse(await readFile(receiptPath, 'utf8')), { ...before, version: '0.2.265' });
      assert.deepEqual(calls, [], 'the service manager would end the updater itself');

      const file = platform === 'win32' ? join(options.home, 'relay', 'autostart.ps1')
        : join(root, '.config', 'systemd', 'user', 'dharma-agent-fabric.service');
      await writeFile(file, 'changed by someone else');
      await assert.rejects(startup.recordRelayAutostartVersion(options, '0.2.266'), /autostart_conflict/);
      assert.equal(JSON.parse(await readFile(receiptPath, 'utf8')).version, '0.2.265');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('the host runs the same command as the registered startup entry', () => {
  const registration = { launcher: '/work/repo/.dharma/bin/dharma', policy: '/work/repo/.dharma/approved-policy.json', workspace: '/work/repo' };
  for (const backend of ['systemd-user', 'launchd-user'] as const) {
    assert.deepEqual(startup.relayStartupCommand({ ...registration, backend }, '/home/a/.dharma', {}), {
      file: registration.launcher, args: ['relay', 'supervise', '--policy', registration.policy], cwd: '/work/repo' });
  }
  assert.deepEqual(startup.relayStartupCommand({ ...registration, backend: 'windows-task', workspace: 'C:\\Work Space\\repo' },
    'C:\\Users\\a b\\.dharma', { SystemRoot: 'C:\\Windows' }), {
    file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', 'C:\\Users\\a b\\.dharma\\relay\\autostart.ps1'],
    cwd: 'C:\\Work Space\\repo' });
  assert.throws(() => startup.relayStartupCommand({ ...registration, backend: 'container-entrypoint' }, '/home/a/.dharma', {}),
    /^Error: relay_update_container_managed$/);
});
