import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync,existsSync,mkdirSync,openSync,readFileSync,readdirSync,writeFileSync,writeSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {parseArgs} from 'node:util';

const store='production/store';
const customer=store+'/customer';
const carrier=store+'/carrier/windows';
const keeta=store+'/integrations/keeta';
const applications=['v2local','v2admin','customer','v2owner'].map(name=>store+'/'+name);
const testDependencies=['production',...applications];
const e2e='production/e2e';
const browserDependencies=[e2e,...testDependencies];
const extraCustomerTests=[
  'customer-epay-r1.checks.mjs',
  'menu-selection-transfer.checks.mjs',
  'payment-evidence-b1.checks.mjs',
  'payment-evidence-transport.checks.mjs',
  'product-display-names.checks.mjs',
  'unified-meal-entry.checks.mjs',
  'release-gate.test.mjs',
];
const npm=(name,cwd,...args)=>({name,cwd,args,npm:true});
const node=(name,cwd,...args)=>({name,cwd,args});
const storeTest=(name,...args)=>node(name,'.','production/tools/test-store.mjs',...args);
const installFlags=['--no-package-lock','--legacy-peer-deps','--ignore-scripts','--no-audit','--no-fund'];

const testSurfaces=['admin','pos','mobile','owner','customer'];
const buildSurfaces=[
  ['admin','v2admin','build'],
  ['pos','v2local','build'],
  ['mobile','v2local','mobile:build'],
  ['owner','v2owner','build'],
  ['customer','customer','build'],
];
const browserSurfaces=['mobile','owner','admin','customer','customer-full'];
const plans=Object.fromEntries([
  ...testSurfaces.map(surface=>['tests-'+surface,{
    deps:testDependencies,
    checks:[
      storeTest('Store tests',surface),
      ...(surface==='customer'?extraCustomerTests.map(file=>node(file,customer,'test/'+file)):[]),
    ],
  }]),
  ...buildSurfaces.map(([surface,dir,script])=>['build-'+surface,{
    deps:applications,
    checks:[
      ...(surface==='customer'?[npm('Customer typecheck',customer,'run','typecheck')]:[]),
      {...npm('Build',store+'/'+dir,'run',script),preview:surface==='customer'},
    ],
  }]),
  ...browserSurfaces.map(surface=>['browser-'+surface,{
    deps:browserDependencies,browser:true,
    ...(surface==='customer-full'?{setup:[npm('Install Customer Vitest',customer,'install','--no-save',...installFlags,'vitest@4.1.10')]}:{}),
    checks:surface==='customer-full'?
      [
        node('Customer presentation',customer,'node_modules/vitest/vitest.mjs','run','test/presentation-render.test.tsx','--maxWorkers=4'),
        npm('Complete Customer browser suite',customer,'run','test:visual','--','test/.*\\.spec\\.ts$','--workers=2','--reporter=line,json'),
      ]:
      [
        {...node('Browser network guard',e2e,'--test','test/network-policy.test.mjs'),requiredToContinue:true},
        {name:'Isolated E2E browser project',cwd:e2e,project:surface},
      ],
  }]),
  ['keeta',{
    checks:[npm('Keeta contracts',keeta,'test'),npm('Keeta source build',keeta,'run','build')],
  }],
  ['windows-carrier',{
    os:'windows-latest',
    setup:[npm('Install Windows Carrier dependencies',carrier,'ci','--ignore-scripts','--no-audit','--no-fund')],
    checks:[npm('Windows Carrier tests',carrier,'test'),npm('Windows build identity',carrier,'run','build:identity')],
  }],
]);

const {values:options}=parseArgs({options:{
  'source':{type:'string'},
  'sha':{type:'string'},
  'output':{type:'string'},
  'case':{type:'string'},
  'matrix':{type:'boolean'},
  'collect':{type:'boolean'},
  'install':{type:'boolean'},
}});
if(options.matrix){
  console.log(JSON.stringify({include:Object.entries(plans).map(([name,{os='ubuntu-24.04'}])=>({name,os}))}));
  process.exit(0);
}
if(!/^[a-f0-9]{40}$/.test(options.sha??'')||!options.output){
  throw Error('Provide --sha with the exact source commit and --output with an evidence directory.');
}
const expectedSha=options.sha;
const output=resolve(options.output);
const reportPath=name=>join(output,name+'.json');

function latestReportPath(name){
  const prefix='morefun-pos-full-'+name+'-'+expectedSha+'-attempt-';
  let latestAttempt=0;
  let latestPath=reportPath(name);
  for(const directory of readdirSync(output,{withFileTypes:true})){
    if(!directory.isDirectory()||!directory.name.startsWith(prefix))continue;
    const rawAttempt=directory.name.slice(prefix.length);
    if(!/^[1-9]\d*$/.test(rawAttempt))continue;
    const attempt=Number(rawAttempt);
    if(!Number.isSafeInteger(attempt)||attempt<=latestAttempt)continue;
    latestAttempt=attempt;
    latestPath=join(output,directory.name,name+'.json');
  }
  return latestPath;
}

function collect(){
  const cases=Object.entries(plans).map(([name,plan])=>{
    const path=latestReportPath(name);
    if(!existsSync(path))return {name,passed:false,reason:'Result missing'};
    const evidence=JSON.parse(readFileSync(path,'utf8'));
    if(evidence.name!==name||evidence.sourceSha!==expectedSha)return {name,passed:false,reason:'Wrong source or check'};
    if(evidence.passed&&(!evidence.checkoutClean||!Array.isArray(evidence.commands)||
      plan.checks.some(check=>!evidence.commands.some(command=>command.name===check.name&&command.status==='passed'))||
      evidence.commands.some(command=>command.status!=='passed')||
      (plan.os&&evidence.platform!=='win32'))){
      return {name,passed:false,reason:'Incomplete result'};
    }
    return evidence;
  });
  const builderResult=process.env.BUILDER_CHECKS_RESULT;
  const passed=cases.every(result=>result.passed===true)&&(!builderResult||builderResult==='success');
  const report={sourceSha:expectedSha,passed,cases,...(builderResult?{builderResult}:{})};
  writeFileSync(join(output,'full-release-report.json'),JSON.stringify(report,null,2)+'\n');
  const status=cases.filter(result=>result.passed).length;
  console.log('Full release tests: '+status+'/'+cases.length+' passed for '+expectedSha);
  for(const result of cases.filter(result=>!result.passed))console.log(result.name+': '+(result.reason??'Failed'));
  return passed;
}
if(options.collect){
  mkdirSync(output,{recursive:true});
  process.exit(collect()?0:1);
}

if(!options.source||process.versions.node.split('.')[0]!=='24')throw Error('Provide --source and use Node 24.');
const source=resolve(options.source);
const evidenceLocation=relative(source,output);
const outsideSource=isAbsolute(evidenceLocation)||evidenceLocation==='..'||evidenceLocation.startsWith('..'+sep);
if(!outsideSource)throw Error('Keep evidence outside the source worktree.');
const git=(...args)=>execFileSync('git',args,{cwd:source,encoding:'utf8'}).trim();
if(git('rev-parse','HEAD')!==expectedSha||git('status','--porcelain')){
  throw Error('The source worktree must be clean at the requested commit.');
}
const selected=options.case??'all';
if(selected!=='all'&&!Object.hasOwn(plans,selected))throw Error('Unknown check: '+selected);

const npmCli=[
  process.env.npm_execpath,
  join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),
  join(dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js'),
].find(path=>path&&existsSync(path));
if(process.platform==='win32'&&!npmCli)throw Error('Use a Node 24 installation that includes npm.');

const env={...process.env,MFK_SOURCE_SHA:expectedSha,MFP_SOURCE_SHA:expectedSha};
delete env.MFP_CUSTOMER_RELEASE;
delete env.MFP_CUSTOMER_OWNER_LIVE_AUTHORITY;
delete env.MFP_CUSTOMER_ACCEPTANCE_PREVIEW;
const completedSetups=new Set();

function logBrowserFailures(name,reportFile){
  if(!existsSync(reportFile))return;
  const pending=[...JSON.parse(readFileSync(reportFile,'utf8')).suites];
  const failures=[];
  const checks=['toBeVisible','toBeHidden','toHaveCount','toHaveText','toContainText','toBeEnabled','toHaveAttribute','toHaveValue'];
  while(pending.length){
    const suite=pending.shift();
    pending.push(...(suite.suites??[]));
    for(const spec of suite.specs??[]){
      const unexpected=spec.tests.filter(test=>test.status==='unexpected');
      if(!unexpected.length)continue;
      const identity=spec.file.split(sep).join('/')+':'+spec.line+':'+spec.title;
      const id=createHash('sha256').update(identity).digest('hex').slice(0,16);
      const errors=unexpected.flatMap(test=>test.results.flatMap(result=>result.errors??[]));
      const check=checks.find(matcher=>errors.some(error=>error.message?.includes(matcher)))??null;
      const lines=new Set();
      for(const error of errors){
        const location=error.location;
        if(Number.isSafeInteger(location?.line)&&location.file?.replaceAll('\\','/').endsWith('/'+spec.file))lines.add(location.line);
        for(const frame of (error.stack??'').split('\n')){
          const frameLocation=frame.replaceAll('\\','/').match(/^(.*):(\d+):\d+\)?\s*$/);
          if(frameLocation?.[1].endsWith('/'+spec.file))lines.add(Number(frameLocation[2]));
        }
      }
      const timedOut=unexpected.some(test=>test.results.some(result=>result.status==='timedOut'));
      // Public logs only include hashes, numeric test lines, and allowlisted failure types.
      failures.push({id,check,timedOut,lines:[...lines]});
    }
  }
  if(failures.length)console.log(name+' browser failures: '+JSON.stringify(failures));
}

function runCase(name,plan){
  const logDir=join(output,'logs',name);
  mkdirSync(logDir,{recursive:true});
  const commands=[];
  function run(command){
    const {name:label,cwd,args,preview,project}=command;
    const commandDirectory=resolve(source,cwd);
    // Legacy relative screenshots must resolve under the evidence directory.
    const workingDirectory=project?join(logDir,'browser-artifacts'):commandDirectory;
    let commandArgs=args;
    if(project){
      mkdirSync(workingDirectory,{recursive:true});
      commandArgs=[
        join(commandDirectory,'node_modules/@playwright/test/cli.js'),
        'test','--config='+join(commandDirectory,'playwright.config.ts'),'--project='+project,
        '--output='+join(workingDirectory,'results'),
      ];
    }
    const log=openSync(join(logDir,String(commands.length+1)+'.log'),'w');
    const useNpm=command.npm;
    const executable=useNpm&&!npmCli?'npm':process.execPath;
    const parameters=useNpm&&npmCli?[npmCli,...commandArgs]:commandArgs;
    const start=Date.now();
    const customerBrowser=name==='browser-customer-full'&&label==='Complete Customer browser suite';
    const reportFile=customerBrowser?join(logDir,'customer-browser-results.json'):join(commandDirectory,'artifacts','results.json');
    const commandEnv=preview?{...env,MFP_CUSTOMER_ACCEPTANCE_PREVIEW:'1'}:env;
    try{
      const child=spawnSync(executable,parameters,{
        cwd:workingDirectory,
        env:customerBrowser?{...commandEnv,PLAYWRIGHT_JSON_OUTPUT_FILE:reportFile}:commandEnv,
        stdio:['ignore',log,log],
        timeout:40*60*1000,
      });
      if(child.error)writeSync(log,String(child.error)+'\n');
      const passed=child.status===0&&!child.error;
      commands.push({name:label,status:passed?'passed':'failed',exitCode:child.status,elapsedMs:Date.now()-start});
      console.log(name+' / '+label+': '+(passed?'PASS':'FAIL'));
      if(!passed&&(project||customerBrowser))logBrowserFailures(name,reportFile);
      return passed;
    }finally{
      closeSync(log);
    }
  }
  const setup=options.install?[
    ...(plan.deps??[]).map(dir=>npm('Install '+dir,'.','install','--prefix',dir,...installFlags)),
    ...(plan.browser&&!env.PLAYWRIGHT_CHANNEL?[
      node('Install Chromium','.','production/e2e/node_modules/@playwright/test/cli.js','install',
        ...(process.platform==='linux'&&process.env.GITHUB_ACTIONS==='true'?['--with-deps']:[]),'chromium'),
    ]:[]),
    ...(plan.setup??[]),
  ]:[];
  const available=(!plan.os||process.platform==='win32')&&setup.every(command=>{
    if(completedSetups.has(command.name))return true;
    const passed=run(command);
    if(passed)completedSetups.add(command.name);
    return passed;
  });
  let ready=available;
  for(const check of plan.checks){
    if(!ready){
      commands.push({name:check.name,status:'blocked'});
      continue;
    }
    const passed=run(check);
    if(check.requiredToContinue)ready=passed;
  }
  const clean=git('rev-parse','HEAD')===expectedSha&&!git('status','--porcelain');
  const passed=available&&clean&&commands.every(command=>command.status==='passed');
  const report={name,sourceSha:expectedSha,passed,node:process.version,platform:process.platform,checkoutClean:clean,commands};
  if(!available)report.reason='Platform or dependencies';
  if(!clean)report.reason='Source checkout changed during validation';
  writeFileSync(reportPath(name),JSON.stringify(report,null,2)+'\n');
  return passed;
}

if(selected==='all'){
  for(const [name,plan] of Object.entries(plans))runCase(name,plan);
  process.exit(collect()?0:1);
}
process.exit(runCase(selected,plans[selected])?0:1);
