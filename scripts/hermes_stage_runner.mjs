// Integration test host. No public listener, no HTTP path for changing the task or recovering identities.
import {createStage,checkWindow} from './hermes_stage.mjs';
import {spawn,execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {writeFileSync,readFileSync,existsSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';

const env=process.env,repo='qq1040489334/personal-ai-cloud-execution-test';
const test=process.argv[2]==='--check';
assert.equal(env.GITHUB_REPOSITORY,repo);assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');
assert.equal(env.GITHUB_REF,'refs/heads/main');assert.equal(env.GITHUB_ACTOR,repo.split('/')[0]);
assert.equal(env.GITHUB_RUN_ATTEMPT,'1');assert.equal(env.STAGE_HOST,'github-hosted');
assert.equal(process.platform,'linux');assert.equal(process.arch,'x64');
const root=join(env.RUNNER_TEMP,'hermes-stage'),code=env.GITHUB_WORKSPACE,native=join(root,'native');
const secret=env.TUNNEL_KEY,id=env.TUNNEL_ID,token=env.GH_JOB_TOKEN;
delete env.TUNNEL_KEY;delete env.TUNNEL_ID;delete env.GH_JOB_TOKEN;
const base='/repos/'+repo, host='http://127.0.0.1:11643',model='granite3.3:2b';
const signal=new AbortController(),events=[];
let stage,client,ollama,server,reason='BEGIN',evidence,port,window;
const baseEnv={PATH:env.PATH,LANG:'C.UTF-8',HOME:root,TMPDIR:root};
const safe={...baseEnv,HOME:native,HERMES_HOME:native,BH_ISOLATED_ROOT:native,
  HERMES_NO_UPDATE_CHECK:'1',HERMES_DISABLE_LAZY_INSTALLS:'1',PYTHONPATH:[code+'/scripts',code+'/src',root+'/agent'].join(':'),
  PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1',HF_HUB_OFFLINE:'1',
  HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',
  OLLAMA_HOST:host,OLLAMA_NO_CLOUD:'1',BH_MODEL:model};
const python=root+'/agent/.venv/bin/python',entry=code+'/scripts/hermes_internal.py';
const write=(path,v)=>writeFileSync(path,JSON.stringify(v,null,2),{mode:0o600});
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const store=(n,x)=>write(join(evidence,n+'.json'),x);
function mark(event,extra={}){
  events.push({at:new Date().toISOString(),event,...extra});store('transport',events);
  console.log(event);
}
function checkActive(){assert.ok(!signal.signal.aborted && Date.now()<window.end*1000-10000)}
const api=async(path,data)=>{
  checkActive();
  const lookup=base+'/actions/workflows/agent-dispatch.yml/runs?event=repository_dispatch&per_page=100&created='+encodeURIComponent('>='+new Date(window.start*1000).toISOString());
  assert.ok(data?path===base+'/dispatches':path===base+'/branches/main'||path===lookup||
    path.startsWith(base+'/')&&/^\/actions\/runs\/[1-9]\d*(\/attempts\/1\/jobs)?$/.test(path.slice(base.length)));
  const r=await fetch('https://api.github.com'+path,{method:data?'POST':'GET',redirect:'error',
    headers:{authorization:'Bearer '+token,'user-agent':'hermes-synthetic-stage','content-type':'application/json',
      accept:'application/vnd.github+json','x-github-api-version':'2022-11-28'},
    body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(10000)});
  if(data){mark('GITHUB_DISPATCH_RESPONSE',{status:r.status,request:r.headers.get('x-github-request-id')});return r}
  assert.equal(r.status,200);
  const v=await r.json();if(r.headers.get('link')?.includes('rel="next"'))v.next=true;
  return v;
};
const opts={cwd:native,env:safe,stdio:['ignore','pipe','ignore'],timeout:8000};
const file=join(native,'contract.json');
async function consume(c,run){
  checkActive();assert.equal(run.task_id,c.task_id);
  writeFileSync(file,JSON.stringify(c),{flag:'wx',mode:0o600});
  mark('HERMES_INVOKED',{github_run:run.id});
  await new Promise((resolve,reject)=>{
    const child=spawn(python,['-B',entry,file,join(native,'export.json')],{...opts,stdio:'ignore',signal:signal.signal,timeout:110000});
    child.once('error',reject);child.once('exit',v=>{mark('HERMES_EXIT',{code:v});if(v===0)resolve();else reject(Error('BOT_EXIT'))});
  });
}
async function readReceipt(c,run){
  assert.equal(c.task_id,run.task_id);
  if(!existsSync(join(native,'board.db')))return null;
  const data=JSON.parse(execFileSync(python,['-B',entry,'--observe',file],opts));
  if(data && data.kind!=='native_progress')store('native-receipt',data);
  return data;
}
async function stop(p){
  if(p && p.exitCode===null && !p.signalCode){
    try{process.kill(-p.pid,'SIGTERM')}catch{}
    for(let n=0;n<30&&p.exitCode===null&&!p.signalCode;n++)await sleep(100);
    try{process.kill(-p.pid,'SIGKILL')}catch{}
  }
}
async function ready(p,url,secs){
  for(let n=0;n<secs*2;n++){
    if(p.exitCode!==null||p.signalCode)throw Error('PROCESS_STOPPED');
    try{const r=await fetch(url,{signal:AbortSignal.timeout(1500)});if(r.ok)return}catch{}
    await sleep(500);
  }
  throw Error('NOT_READY');
}
async function startTunnel(url,epoch){
  checkActive();
  const hp=join(root,'health-'+epoch);
  client=spawn(root+'/transport/tunnel-client',['run','--control-plane.api-key','env:CONTROL_PLANE_API_KEY',
    '--health.listen-addr','127.0.0.1:0','--health.url-file',hp,'--log.format','json','--log.level','warn',
    '--tracing.enabled=false','--admin-ui.enabled=false'],{detached:true,stdio:'ignore',cwd:root+'/transport',
      env:{...baseEnv,MCP_SERVER_URL:url,CONTROL_PLANE_API_KEY:secret,CONTROL_PLANE_TUNNEL_ID:id}});
  for(let n=0;n<90&&!existsSync(hp)&&client.exitCode===null;n++)await sleep(200);
  const endpoint=readFileSync(hp,'utf8').trim().replace(/\/$/,'');assert.match(endpoint,/^http:\/\/127\.0\.0\.1:\d+$/);
  await ready(client,endpoint+'/readyz',45);
  mark('TUNNEL_READY',{epoch,pid:client.pid});
}
const path='/'+randomBytes(36).toString('hex')+'/mcp';
async function mcp(req,res){
  const send=(code,data)=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(data?JSON.stringify(data):undefined)};
  if(req.socket.remoteAddress!=='127.0.0.1'||req.method!=='POST'||req.url!==path)return send(404);
  let id=null;
  try{
    checkActive();
    const chunks=[];let count=0;
    for await(const b of req){count+=b.length;if(count>32768)return send(413);chunks.push(b)}
    const m=JSON.parse(Buffer.concat(chunks).toString());
    if(!m||m.jsonrpc!=='2.0'||Array.isArray(m))return send(400);
    if(m.method==='notifications/initialized')return send(202);
    if(!['string','number'].includes(typeof m.id))return send(400);
    id=m.id;
    const ok=result=>send(200,{jsonrpc:'2.0',id,result});
    if(m.method==='initialize')return ok({protocolVersion:['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(m.params?.protocolVersion)?m.params.protocolVersion:'2025-06-18',
      capabilities:{tools:{listChanged:false}},serverInfo:{name:'execution-v2-staging',version:'1.0.0'}});
    if(m.method==='ping')return ok({});
    if(m.method==='tools/list')return ok({tools:stage.list()});
    if(m.method==='tools/call')return ok(await stage.call(m.params));
    throw Error('UNKNOWN');
  }catch(e){
    const safeError=['TEMPLATE_DENIED','SOURCE_MISMATCH_OR_UNKNOWN','NOT_APPROVED','TOO_LATE','MISSING_BINDING','WORKER_DENIED','WORKER_ERROR','CLOSED'].includes(e.message)?e.message:'UNAVAILABLE_DO_NOT_RESEND';
    return send(200,{jsonrpc:'2.0',id,error:{code:-32602,message:safeError}});
  }
}
function boardProof(){
  const data=JSON.parse(execFileSync(python,['-B','-c',[
    'import sqlite3,json','db=sqlite3.connect("file:board.db?mode=ro",uri=True)',
    'db.execute("pragma query_only=on")','db.row_factory=sqlite3.Row',
    'print(json.dumps({k:list(map(dict,db.execute(q))) for k,q in {"cards":"select id,status,idempotency_key from tasks","runs":"select id,status,profile,task_id from task_runs"}.items()}))'
  ].join('\n')],opts));
  store('board',data);
  const r=read(join(evidence,'native-receipt.json'));
  assert.equal(data.cards.length,1);assert.equal(data.runs.length,1);
  assert.equal(data.cards[0].idempotency_key,r.task_id);assert.equal(data.cards[0].id,r.native_id);
  assert.equal(data.runs[0].task_id,r.native_id);assert.equal(data.runs[0].id,r.run_id);
  assert.equal(data.runs[0].profile,'hermes');
  assert.equal(data.runs[0].status,r.status==='BLOCKED'?'blocked':'review');
}
async function checkContext(){
  const ps=await fetch(host+'/api/ps',{signal:AbortSignal.timeout(5000)});
  assert.ok(ps.ok);
  const {models}=await ps.json();
  assert.equal(models.length,1);assert.equal(models[0].name,model);
  const n=models[0].context_length;
  assert.ok(Number.isSafeInteger(n)&&n>=65536&&n<=131072);
  console.log('VERIFIED_MODEL_CONTEXT',model,n);
  return n;
}
async function execute(){
  if(test){
    assert.ok(!secret&&!token&&!id&&!env.HERMES_ISOLATED);
    console.log('NO_LIVE_CREDENTIALS');
  }else{
    assert.ok(secret&&token&&/^tunnel_[A-Za-z0-9_-]{8,128}$/.test(id));
    window=JSON.parse(env.HERMES_ISOLATED);
    checkWindow(window,env.GITHUB_SHA,Number(env.GITHUB_RUN_NUMBER));
    assert.ok(window.end*1000-Date.now()>260000);
  }
  reason='MODEL';
  ollama=spawn(root+'/bin/ollama',['serve'],{detached:true,cwd:root,stdio:'ignore',env:{...baseEnv,
    OLLAMA_HOST:host,OLLAMA_MODELS:root+'/models',OLLAMA_NO_CLOUD:'1',OLLAMA_NUM_PARALLEL:'1',OLLAMA_CONTEXT_LENGTH:'65536',OLLAMA_KEEP_ALIVE:'25m'}});
  await ready(ollama,host+'/api/version',20);
  const warm=await fetch(host+'/api/generate',{method:'POST',body:JSON.stringify({model,stream:false,keep_alive:'25m'}),signal:AbortSignal.timeout(60000)});
  assert.ok(warm.ok);assert.ok((await warm.json()).done);
  const context=await checkContext();
  if(test){
    // Exercise the real editor without creating a task, a board, a tunnel or a receipt.
    reason='EDITOR_SELF_TEST';
    const probe=execFileSync(python,['-B','-c',[
      'from hermes_internal import ask_bot, inspect_output',
      'from agent.model_metadata import MINIMUM_CONTEXT_LENGTH',
      'assert MINIMUM_CONTEXT_LENGTH <= '+context,
      'a=ask_bot("model-check","editor",{"lower":"BLUE"},"")',
      'assert inspect_output(a,{"lower":"blue"})[0]=="PASS"',
      'assert a["api_calls"]==1 and a["runtime"]=="Hermes.AIAgent"',
      'print("EDITOR_SELF_TEST_OK")'
    ].join('\n')],{...opts,timeout:100000,encoding:'utf8'});
    assert.ok(probe.includes('EDITOR_SELF_TEST_OK'));
    assert.ok(!existsSync(join(native,'board.db')));
    await checkContext();
    console.log('EDITOR_SELF_TEST_OK');
    return;
  }
  reason='WORKER';
  stage=await createStage({root,window,github:{get:p=>api(p),post:api},consume,readReceipt,signal:signal.signal});
  evidence=join(root,'evidence');
  store('window',window);
  mark('LINUX_READY',{hosted:env.STAGE_HOST,sha:env.GITHUB_SHA,stage_run:env.GITHUB_RUN_ID,
    stage_number:Number(env.GITHUB_RUN_NUMBER),os:process.platform,model,context});
  server=createServer(mcp);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  port=server.address().port;
  const url='http://127.0.0.1:'+port+path;
  reason='FIRST_TUNNEL';
  await startTunnel(url,1);
  reason='WAIT_ORIGINAL';
  while(Date.now()<window.end*1000-20000){
    assert.equal(client.exitCode,null);
    const s=stage.summary();
    if(s.epoch===1&&s.hasReceipt){
      // Allow the original read to leave the tunnel before forcing a new transport.
      await sleep(9000);reason='REOPEN';
      await stop(client);mark('DISCONNECTED',{epoch:1,pid:client.pid});
      await stage.reconnect();mark('LEDGER_REOPENED');
      await startTunnel(url,2);
      reason='WAIT_SAME_TASK';
    }else if(s.epoch===2&&s.reconnected&&s.crossDenied&&s.duplicate){
      await sleep(10000);
      reason='POSTCONDITIONS';boardProof();
      assert.ok(s.passed);
      assert.equal(s.postCount,1);assert.equal(s.consumeCount,1);
      const q=base+'/actions/workflows/agent-dispatch.yml/runs?event=repository_dispatch&per_page=100&created='+encodeURIComponent('>='+new Date(window.start*1000).toISOString());
      const v=await api(q),intake=read(join(evidence,'intake.json'));
      assert.ok(!v.next&&v.total_count===v.workflow_runs.length);
      const found=v.workflow_runs.filter(x=>x.display_title===intake.display_title);
      assert.equal(found.length,1);assert.equal(found[0].id,intake.id);assert.equal(found[0].run_attempt,1);
      mark('CLOUD_ASSERTIONS_OK',{run:intake.id,matchingRuns:found.length,posts:s.postCount,consumers:s.consumeCount});
      return;
    }
    await sleep(600);
  }
  throw Error('WINDOW_ENDED');
}
try{await execute()}catch(e){
  console.error('STAGE_BLOCKED',reason,e.name,e.stack?.split('\n')[1]?.match(/:\d+:\d+/)?.[0]??'');
  process.exitCode=1;
}finally{
  signal.abort();server?.closeAllConnections();server?.close();await stop(client);await stop(ollama);
  if(stage)await stage.close();
  if(evidence)mark('CLOSED',{outcome:process.exitCode===1?'BLOCKED':'PASS'});
}
