// One approved synthetic integration run. Only tunnel-client can reach the loopback capability.
import {createHmac,createHash,randomBytes,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {intakeBinding,digest} from './hermes_intake.mjs';

const repo='qq1040489334/personal-ai-cloud-execution-test';
const worker=join(dirname(fileURLToPath(import.meta.url)),'../worker');
export const template={goal:'Lowercase RAIN',instructions:['lower RAIN'],acceptance:['lower=rain'],
  mode:'readonly',permissions:['text'],expected_files:[],route:'hermes-isolated-v1',risk_level:'LOW'};
export const sha=s=>createHash('sha256').update(s).digest('hex');
export function allowedArgs(task_id){
  const {route,risk_level,...fields}=template;
  return {...fields,task_id};
}
export function checkWindow(w,sha1,number,now=Date.now()){
  assert.equal(w.hosted,true);
  assert.ok(Number.isSafeInteger(w.start)&&Number.isSafeInteger(w.end)&&w.start*1000<=now&&now<w.end*1000&&w.end-w.start<=1800);
  assert.equal(w.sha,sha1);assert.match(w.sha,/^[a-f0-9]{40}$/);
  assert.equal(w.run_number,number);assert.ok(Number.isSafeInteger(number)&&number>0);
  assert.match(w.task_hash,/^[a-f0-9]{64}$/);assert.deepEqual(w.allowed,[digest(template)]);
}
export async function createStage({root,window:w,github,consume,readReceipt,wait,signal}){
  const {Miniflare,convertV4MiniflareOptions}=createRequire(import.meta.url)(process.env.BH_MF);
  const deadline=w.end*1000;
  checkWindow(w,w.sha,w.run_number);
  mkdirSync(root,{recursive:true});
  const output=join(root,'evidence');mkdirSync(output,{recursive:true});
  const save=(n,x)=>writeFileSync(join(output,n+'.json'),JSON.stringify(x,null,2));
  const bindings=new Map(),calls=[];
  const secret=join(root,'source.key');
  if(!existsSync(secret))writeFileSync(secret,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  const key=readFileSync(secret,'utf8');
  const sign=s=>createHmac('sha256',key).update(s).digest('base64url');
  const body=Buffer.from(JSON.stringify({kind:'access',aud:'mcp',scope:'mcp',sub:'owner',exp:w.end})).toString('base64url');
  const auth='Bearer '+body+'.'+sign(body);
  const options={host:'127.0.0.1',modules:true,cf:false,modulesRoot:worker,scriptPath:join(worker,'index.js'),
    compatibilityDate:'2025-04-01',kvNamespaces:['TASK_REGISTRY'],resourcePersistencePath:join(root,'ledger'),
    d1Databases:['ASSET_DB'],outboundService:()=>{throw Error('OUTBOUND_DISABLED')},
    bindings:{HERMES_BRAIN_SOURCE:'lab:session-v1',HERMES_HOSTED_STAGE:'1',HERMES_INTAKE_SHA:w.sha,
      OAUTH_SIGNING_KEY:key,GITHUB_REPO:repo}};
  let mf,epoch=0,tools,postCount=0,consumeCount=0,reads=0,restartBusy=false;
  let receipt,accepted,original,postEpoch,finished=false;
  const native=intakeBinding({window:w,bindings,signal,wait,readReceipt:async(...a)=>{reads++;return readReceipt(...a)},
    github:{get:github.get,post:(...a)=>{assert.equal(++postCount,1);return github.post(...a)}},
    consume:async(task,run,sig)=>{assert.equal(++consumeCount,1);save('task',task);save('intake',run);await consume(task,run,sig)}});
  const rpc=async(method,params={})=>{
    const r=await mf.dispatchFetch('http://localhost/mcp',{method:'POST',headers:{authorization:auth,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',method,id:1,params})});
    assert.equal(r.status,200);return r.json();
  };
  async function start(){
    mf=new Miniflare((convertV4MiniflareOptions??(x=>x))({...options,serviceBindings:{HERMES_NATIVE:native}}));
    const db=await mf.getD1Database('ASSET_DB');
    if(!epoch){
      const sql=readFileSync(join(worker,'migrations/0002_dispatch_idempotency.sql'),'utf8');
      for(const q of sql.replace(/^--.*$/gm,'').split(';').filter(x=>x.trim()))await db.prepare(q).run();
    }
    const names=(await rpc('tools/list')).result.tools.map(x=>x.name).sort();
    assert.deepEqual(names,['get_task_execution_status','get_task_result','submit_task']);
    const id={type:'string',pattern:'^bh-[0-9a-f]{32}$'};
    tools=names.map(name=>{
      const post=name==='submit_task',properties={task_id:id};
      if(post)for(const [k,v] of Object.entries(allowedArgs('')))if(k!=='task_id'){
        properties[k]=typeof v==='string'?{type:'string',enum:[v]}:
          {type:'array',items:{type:'string'},minItems:v.length,maxItems:v.length};
      }
      return {name,description:post?'Submit the approved synthetic RAIN test only. Immediately call get_task_result with that same task_id until the receipt arrives. Repeating the original never reruns.':
        'Read the original synthetic job. A pending result is not a pass. No dispatch.',
        inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false},
        annotations:{readOnlyHint:!post,destructiveHint:false,openWorldHint:post,idempotentHint:true}};
    });
    epoch++;
  }
  const snapshot=async()=>{
    const db=await mf.getD1Database('ASSET_DB'),kv=await mf.getKVNamespace('TASK_REGISTRY');
    const q=await db.prepare('SELECT dispatch_key,child_task_id,review_note,dispatch_state,github_http_status,github_request_id FROM task_dispatch_markers').all();
    assert.equal(q.results.length,1);
    const marker=q.results[0],record=await kv.get('task:'+accepted,'json');
    assert.equal(marker.dispatch_key,'dispatch:hermes:'+accepted);
    assert.equal(record.dispatch_contract.task_id,accepted);
    assert.equal(record.dispatch_contract.brain_source,original);
    assert.equal(marker.review_note,await digest(record.dispatch_contract));
    assert.equal(record.dispatch_attempt,1);
    return {marker,record:{task_id:accepted,contract:record.dispatch_contract,state:record.dispatch_state,attempt:record.dispatch_attempt}};
  };
  await start();
  function summary(){return {epoch,postCount,consumeCount,reads,passed:receipt?.status==='PASS',hasReceipt:!!receipt,at:new Date().toISOString(),
    calls:calls.length,reconnected:!!postEpoch,crossDenied:calls.some(x=>x.epoch>1&&x.denied==='SOURCE_MISMATCH_OR_UNKNOWN'&&x.source!==original&&x.name==='get_task_result'),
    duplicate:calls.some(x=>x.epoch>1&&x.duplicate===true&&x.source===original)}}
  function record(){save('calls',calls);save('summary',summary())}
  async function call(params){
    if(restartBusy||signal.aborted||finished||Date.now()>=deadline||calls.length>=20)throw Error('CLOSED');
    const {name,arguments:args,_meta}=params??{};
    const fields=[_meta?.['openai/subject'],_meta?.['openai/session']];
    const route=tools.find(t=>t.name===name);
    if(!route||!fields.every(x=>typeof x==='string'&&/^[!-~]{1,256}$/.test(x)))throw Error('MISSING_BINDING');
    const source='lab:'+sign(JSON.stringify(['hermes-lab-session-v1','owner',...fields]));
    const x={call:randomUUID(),time:new Date().toISOString(),source,epoch,name};
    calls.push(x);record();
    const tid=args?.task_id;
    const deny=why=>{x.denied=why;record();throw Error(why)};
    if(!args||Array.isArray(args)||typeof tid!=='string'||!/^bh-[a-f0-9]{32}$/.test(tid)||sha(tid)!==w.task_hash)return deny('NOT_APPROVED');
    x.task_id=tid;
    if(name==='submit_task'){
      try{assert.deepEqual(args,allowedArgs(tid))}catch{return deny('TEMPLATE_DENIED')}
      if(original&&source!==original)return deny('SOURCE_MISMATCH_OR_UNKNOWN');
      if(!original){
        if(deadline-Date.now()<185000)return deny('TOO_LATE');
        original=source;accepted=tid;bindings.set(tid,{source,template:digest(template)});
      }
    }else if(Object.keys(args).length!==1||!accepted)return deny('NOT_APPROVED');
    const timeout=Math.min(deadline-2000,Date.now()+18000);
    let value;
    do{
      const r=await rpc('tools/call',{name,arguments:args,_meta:{'openai/subject':fields[0],'openai/session':fields[1]}});
      if(r.error)return deny(r.error.message==='isolated source mismatch or unknown task'?'SOURCE_MISMATCH_OR_UNKNOWN':'WORKER_DENIED');
      if(!r.result||r.result.isError)return deny('WORKER_ERROR');
      if(source!==original)return deny('SOURCE_MISMATCH_OR_UNKNOWN');
      value=r.result.structuredContent??JSON.parse(r.result.content[0].text);
      if(name!=='get_task_result'||value.execution_result_json||value.status!=='PENDING'||Date.now()>=timeout||signal.aborted)break;
      await pause(900);
    }while(Date.now()<timeout);
    assert.equal(value.task_id,tid);
    if(name==='submit_task'){
      if(value.idempotent){assert.equal(value.submitted,false);assert.equal(value.action,'READ_ORIGINAL_ONLY');x.duplicate=true}
      else {assert.equal(value.submitted,true);x.accepted=true}
    }
    const data=value.execution_result_json;
    if(name==='get_task_result'&&data){
      assert.equal(data.brain_source,source);assert.equal(data.closed,false);
      x.receipt=data.evidence_hash;
      if(data.status==='PASS'){
        assert.equal(data.artifacts.length,1);assert.equal(data.artifacts[0].content,'rain');
        assert.equal(data.artifacts[0].api_calls,1);assert.equal(data.artifacts[0].role,'editor');
        assert.equal(data.artifacts[0].runtime,'Hermes.AIAgent');
      }
      assert.ok(['PASS','FAIL','BLOCKED','REVIEW'].includes(data.status));
      if(receipt)assert.deepEqual(receipt,data);
      else {assert.equal(epoch,1);save('initial-ledger',await snapshot());receipt=data}
      if(epoch===2)postEpoch=true;
    }
    value.stage_call=x.call;value.connection_epoch=epoch;
    x.status=value.status??value.dispatch_state;save('reply-'+x.call,value);record();
    return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value};
  }
  async function reconnect(){
    assert.ok(receipt&&epoch===1&&!restartBusy);restartBusy=true;
    const slot=bindings.get(accepted);await slot.pending;
    const before=await snapshot();
    await mf.dispose();await start();
    const after=await snapshot();assert.deepEqual(before,after);save('reopened-ledger',after);
    restartBusy=false;record();
  }
  return {list:()=>structuredClone(tools),call,reconnect,summary,
    async close(){finished=true;record();await mf.dispose()}};
}
