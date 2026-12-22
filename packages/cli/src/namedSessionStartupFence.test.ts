import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {compileFunction} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import * as cli from './index.js';
import * as service from './namedSessionService.js';
import {waitForNamedSessionStartup} from './namedSessionStartup.js';

const {acquireNamedSessionStartupAdmission}=cli;

const sessionIdentity={organizationId:'org_fixture',deviceId:'device',workspaceId:'workspace',repositoryBindingId:'binding',endpointId:'endpoint'};

async function caller(overrides:Record<string,unknown>={}){
  const source=await readFile(new URL('../src/index.ts',import.meta.url),'utf8');
  const ast=ts.createSourceFile('index.ts',source,ts.ScriptTarget.Latest,true);
  const node=ast.statements.find(value=>ts.isFunctionDeclaration(value)&&value.name?.text==='namedSessionCommand')!;
  const compiled=ts.transpileModule(node.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.CommonJS}});
  const calls:string[]=[],identity=sessionIdentity;
  let held=false,enabled=false;
  const deps:Record<string,unknown>={process:{platform:'linux',execPath:'/fixture/node',env:{},once:()=>{},removeListener:()=>{}},
    relayChildEnvironment:()=>({}),
    relayProcessState:async()=>'stopped',relayStartsNamedSessions:async()=>false,readNamedSessionStartFailure:async()=>undefined,
    namedSessionReadinessDiagnosticRequested:()=>false,currentBootstrapHostScope:()=>undefined,
    currentAcceptedSetupSessionScope:()=>undefined,currentNamedSessionChildOwner:()=>undefined,
    dharmaHome:()=>'/fixture/home',required:(flags:Map<string,unknown>,name:string)=>flags.get(name),resolve,
    configPath:()=>'/fixture/home/device.json',
    namedSessionPaths:()=>({root:'/fixture/home/sessions/new-name'}),
    acquireNamedSessionStartupAdmission:async()=>{held=true;calls.push('acquire');return async()=>{assert.equal(held,true);held=false;calls.push('release');};},
    registry:async()=>[{path:'/fixture/repo',...identity}],readDeviceConfig:async()=>identity,
    assertBootstrapHostSource:async()=>{},repositoryRoleScope:()=>identity,
    readNamedSession:async()=>({identity,enabled:false}),verifyNamedSessionVisibleSkill:()=>{},
    verifyAgentFabricSkillInstallation:async()=>({}),repositorySharedReady:async()=>({}),
    namedSessionRequest:async()=>{throw Error('stopped');},
    saveNamedSession:async()=>{assert.equal(held,true);enabled=true;calls.push('enable');},
    fileURLToPath:()=>'/fixture/index.js',
    spawn:()=>{assert.equal(held,false,'parent must release before child can acquire');calls.push('spawn');return {on:()=>{},unref:()=>{}};},
    observeNamedSessionStartupChild:()=>({readFailure:()=>null,dispose:()=>calls.push('dispose')}),
    waitForNamedSessionStartup:async()=>{assert.equal(held,false);calls.push('wait');return {ok:true};},
    mkdir:async()=>{assert.equal(held,true);calls.push('mkdir');},
    openBootstrapVault:async()=>{assert.equal(held,true);calls.push('vault');throw Error('FIXTURE_VAULT_STOP');},
    namedSessionStartupPhaseError:(_phase:string,error:Error)=>error,...overrides};
  const run=compileFunction(compiled.outputText.replaceAll('import.meta.url','"file:///fixture/index.js"')+'\nreturn namedSessionCommand;',
    ['exports',...Object.keys(deps)])({},...Object.values(deps)) as (action:string,flags:Map<string,string|boolean>)=>Promise<unknown>;
  return {calls,run,enabled:()=>enabled,held:()=>held,flags:new Map<string,string|boolean>([['name','new-name'],['workspace-id','workspace'],['apply',true]])};
}

test('actual start and direct serve refuse maintenance contention before registration, spawn or vault',async()=>{
  for(const action of ['start','serve']){
    const f=await caller({acquireNamedSessionStartupAdmission:async()=>{throw Error('STARTUP_FENCED');},
      registry:async()=>{throw Error('REGISTRY_REACHED_BEFORE_FENCE');}});
    await assert.rejects(f.run(action,f.flags),/STARTUP_FENCED/);assert.deepEqual(f.calls,[]);
  }
});
test('actual start serializes disabled enablement and releases admission before child fork and wait',async()=>{
  const f=await caller();assert.deepEqual(await f.run('start',f.flags),{ok:true});
  assert.equal(f.enabled(),true);assert.equal(f.held(),false);
  assert.deepEqual(f.calls,['acquire','enable','release','spawn','wait','dispose']);
});
test('direct serve holds startup admission before private vault access and releases on failure',async()=>{
  const f=await caller();await assert.rejects(f.run('serve',f.flags),/FIXTURE_VAULT_STOP/);
  assert.deepEqual(f.calls,['acquire','mkdir','vault','release']);assert.equal(f.held(),false);
});
test('early scope failure releases startup admission without starting or touching the vault',async()=>{
  const f=await caller({registry:async()=>[]});await assert.rejects(f.run('start',f.flags),/named_session_scope_mismatch/);
  assert.deepEqual(f.calls,['acquire','release']);assert.equal(f.held(),false);
});
test('actual direct serve hands home-wide admission to its service lock before provider startup',async()=>{
  const effects:string[]=[];
  const f=await caller({openBootstrapVault:async()=>({close:async()=>{effects.push('vault-close');}}),
    acquirePidLock:async()=>{effects.push('service-lock');return async()=>{effects.push('service-release');};},
    assertNamedSessionStartupRegistration:()=>{effects.push('registration-recheck');},
    admitSignedRequests:(client:unknown)=>client,
    AgentFabricClient:{open:async()=>{assert.equal(f.held(),false);effects.push('provider-boundary');throw Error('FIXTURE_PROVIDER_STOP');}},
    namedSessionStartupPhaseError:(_phase:string,error:Error)=>error});
  await assert.rejects(f.run('serve',f.flags),/FIXTURE_PROVIDER_STOP/);
  assert.deepEqual(f.calls,['acquire','mkdir','release']);
  assert.deepEqual(effects,['service-lock','registration-recheck','provider-boundary','vault-close','service-release']);
});
test('a new-name start releases admission before spawn and direct child admission owns the next phase',async()=>{
  const f=await caller({readNamedSession:async()=>null});
  assert.deepEqual(await f.run('start',f.flags),{ok:true});assert.equal(f.enabled(),false);
  assert.deepEqual(f.calls,['acquire','release','spawn','wait','dispose']);
});
test('a registered session start leaves the process to the running relay, which setup later requires as its owner',async()=>{
  for(const enabled of [false,true]){
    let observed=false;
    // The supervisor starts sessions, also while its receiver is between two starts.
    const f=await caller({relayStartsNamedSessions:async()=>true,readNamedSession:async()=>({identity:sessionIdentity,enabled}),
      waitForNamedSessionStartup:async(input:{observe():Promise<unknown>;readFailure():unknown})=>{
        assert.equal(f.held(),false,'the relay needs this admission to start the session');f.calls.push('wait');
        await assert.rejects(input.observe(),/stopped/);assert.equal(input.readFailure(),undefined);observed=true;return {ok:true};}});
    assert.deepEqual(await f.run('start',f.flags),{ok:true});assert.equal(observed,true);
    assert.deepEqual(f.calls,enabled?['acquire','release','wait']:['acquire','enable','release','wait']);
  }
});
test('a start the running relay cannot make still starts its own process',async()=>{
  const own=['acquire','enable','release','spawn','wait','dispose'];
  // A receiver without a supervisor, such as a foreground relay start, never starts a session.
  const receiverOnly=await caller({relayProcessState:async()=>'running'});
  await receiverOnly.run('start',receiverOnly.flags);assert.deepEqual(receiverOnly.calls,own);
  for(const budget of ['session-budget-cents','turn-budget-cents']){
    const f=await caller({relayStartsNamedSessions:async()=>true});f.flags.set(budget,'50');
    await f.run('start',f.flags);assert.deepEqual(f.calls,own,budget);
  }
  const unregistered=await caller({relayStartsNamedSessions:async()=>true,readNamedSession:async()=>null});
  await unregistered.run('start',unregistered.flags);
  assert.deepEqual(unregistered.calls,['acquire','release','spawn','wait','dispose']);
});
test('the relay supervisor starts the process itself while its relay is running',async()=>{
  let owned=0;
  const f=await caller({relayStartsNamedSessions:async()=>true,readNamedSession:async()=>({identity:sessionIdentity,enabled:true}),
    currentNamedSessionChildOwner:()=>({spawn:async(_name:string,start:()=>unknown)=>{owned++;return start();}})});
  await f.run('start',f.flags);
  assert.equal(owned,1);assert.deepEqual(f.calls,['acquire','release','spawn','wait','dispose']);
});
test('a start left to the relay names the failure the relay meets after the command began',async()=>{
  const since:number[]=[],before=Date.now(),code='named_session_startup_provider_authentication_required';
  const f=await caller({relayStartsNamedSessions:async()=>true,
    readNamedSessionStartFailure:async(_home:string,_name:string,at:number)=>{since.push(at);return since.length>1?code:undefined;},
    waitForNamedSessionStartup:(input:Parameters<typeof waitForNamedSessionStartup>[0])=>waitForNamedSessionStartup({...input,maximumWaitMs:3000})});
  await assert.rejects(f.run('start',f.flags),(error:Error)=>{assert.equal(error.message,code);return true;});
  assert.equal(since.length,2);assert(since.every(at=>at===since[0]&&at>=before));
});
test('the relay records only a fixed start failure, and only a later one is read',async()=>{
  const {recordNamedSessionStartFailure:record,readNamedSessionStartFailure:read}=service as unknown as {
    recordNamedSessionStartFailure(home:string,name:string,error:unknown):Promise<void>;
    readNamedSessionStartFailure(home:string,name:string,since:number):Promise<string|undefined>};
  assert.equal(typeof record,'function');assert.equal(typeof read,'function');
  const home=await realpath(await mkdtemp(resolve(process.platform==='darwin'?'/tmp':tmpdir(),'start-failure-')));
  try{
    const folder=resolve(home,'sessions','reviewer');await mkdir(folder,{recursive:true,mode:0o700});
    const began=Date.now(),code='named_session_startup_sandbox_unqualified';
    assert.equal(await read(home,'reviewer',began),undefined);
    await record(home,'reviewer',Error('private-canary'));
    assert.equal(await read(home,'reviewer',began),undefined);
    await record(home,'reviewer',Error(code));
    assert.equal(await read(home,'reviewer',began),code);
    assert.equal(await read(home,'reviewer',Date.now()+60_000),undefined);
    await writeFile(resolve(folder,'start-failure.json'),JSON.stringify({code:'private-canary',at:Date.now()}));
    assert.equal(await read(home,'reviewer',began),undefined);
  }finally{await rm(home,{recursive:true,force:true});}
});
test('only a live supervisor of standard repositories starts named sessions',async()=>{
  const starts=(cli as unknown as {relayStartsNamedSessions(home:string):Promise<boolean>}).relayStartsNamedSessions;
  assert.equal(typeof starts,'function');
  const home=await realpath(await mkdtemp(resolve(tmpdir(),'relay-starts-')));
  try{
    const put=(name:string,value:unknown)=>writeFile(resolve(home,'relay',name),typeof value==='string'?value:JSON.stringify(value));
    await mkdir(resolve(home,'relay'),{mode:0o700});
    await put('relay.pid',`${process.pid}\n`);
    assert.equal(await starts(home),false,'receiver only');
    await put('supervisor.pid',`${process.pid}\n`);
    assert.equal(await starts(home),false,'no binding');
    await put('supervisor-workspace.json',{pid:process.pid,standardRepositories:false});
    assert.equal(await starts(home),false,'demo only');
    await put('supervisor-workspace.json',{pid:process.pid+1,standardRepositories:true});
    assert.equal(await starts(home),false,'binding of another supervisor');
    await put('supervisor-workspace.json',{pid:process.pid,standardRepositories:true});
    assert.equal(await starts(home),true);
    await rm(resolve(home,'relay','relay.pid'));
    assert.equal(await starts(home),true,'receiver between two starts');
  }finally{await rm(home,{recursive:true,force:true});}
});
test('a session start waits for a short startup operation of the relay instead of failing',async()=>{
  const home=await realpath(await mkdtemp(resolve(tmpdir(),'startup-admission-')));
  try{
    const relay=await acquireNamedSessionStartupAdmission(home);
    const waiting=acquireNamedSessionStartupAdmission(home).then(release=>({release}),(error:Error)=>({error}));
    await new Promise(done=>setTimeout(done,1500));await relay();
    const result=await waiting;
    assert.equal('error' in result?result.error.message:null,null);
    if('release' in result)await result.release();
  }finally{await rm(home,{recursive:true,force:true});}
});
test('only the relay supervisor\'s own retry gives up its startup admission quickly',async()=>{
  const waits:unknown[][]=[];
  const refused=async(...args:unknown[])=>{waits.push(args);throw Error('STARTUP_FENCED');};
  const owner={spawn:async()=>{throw Error('UNEXPECTED_SPAWN');}};
  for(const [supervisor,setup] of [[undefined,undefined],[owner,undefined],[owner,{request:{}}]]){
    const f=await caller({acquireNamedSessionStartupAdmission:refused,currentNamedSessionChildOwner:()=>supervisor,
      currentAcceptedSetupSessionScope:()=>setup&&{...setup,step:(operation:()=>Promise<unknown>)=>operation()}});
    await assert.rejects(f.run('start',f.flags),/STARTUP_FENCED/);
  }
  assert.deepEqual(waits,[[],['/fixture/home',250],[]]);
});
test('a setup withdrawn while its start takes the startup admission still releases it',async()=>{
  const f=await caller({currentNamedSessionChildOwner:()=>({spawn:async()=>{throw Error('UNEXPECTED_SPAWN');}}),
    currentAcceptedSetupSessionScope:()=>({request:{},step:async(operation:()=>Promise<unknown>)=>{
      await operation();throw Error('SETUP_WITHDRAWN');}})});
  await assert.rejects(f.run('start',f.flags),/SETUP_WITHDRAWN/);
  assert.deepEqual(f.calls,['acquire','release']);assert.equal(f.held(),false);
});
