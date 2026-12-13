// Offline policy and persistence tests. No model or API requests.
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createStage,allowedArgs,template,sha,checkWindow} from '../scripts/hermes_stage.mjs';
import {digest} from '../scripts/hermes_intake.mjs';
for(const blocked of [false,true]){
const tid='bh-'+randomUUID().replaceAll('-','');
const w={sha:'1'.repeat(40),run_number:7,hosted:true,start:Math.floor(Date.now()/1000)-5,
  end:Math.floor(Date.now()/1000)+540,task_hash:sha(tid),allowed:[digest(template)]};
for(const bad of [{start:0},{end:w.start},{hosted:false},{allowed:[]},{sha:'wrong'},{task_hash:tid},{run_number:8}]){
  assert.throws(()=>checkWindow({...w,...bad},w.sha,7));
}
const root=mkdtempSync(join(tmpdir(),'stage-test-'));
const short='qq1040489334/personal-ai-cloud-execution-test',repo={full_name:short};
const actor={login:'github-actions[bot]'};
const run={id:1,run_number:2,run_attempt:1,head_sha:w.sha,head_branch:'main',event:'repository_dispatch',
  path:'.github/workflows/agent-dispatch.yml',repository:repo,head_repository:repo,actor,triggering_actor:actor,
  display_title:'personal-ai-task:'+tid,status:'completed',conclusion:'success',created_at:new Date().toISOString()};
let data,body,sends=0,work=0,queries=0;
const signal=new AbortController();
const stage=await createStage({root,window:w,signal:signal.signal,wait:async()=>{},
  github:{post:async(path,event)=>{assert.equal(path,'/repos/'+short+'/dispatches');body=event.client_payload;sends++;return new Response(null,{status:204})},
    get:async path=>{
      if(path.endsWith('/branches/main'))return {commit:{sha:w.sha}};
      if(path.includes('created=')){
        assert.ok(path.includes('%3A'));
        if(++queries===1)throw Error('transient read');
        return {workflow_runs:[run],total_count:1};
      }
      if(path.endsWith('/runs/1'))return run;
      if(path.endsWith('/attempts/1/jobs')){
        const common={run_id:1,run_attempt:1,head_sha:w.sha,status:'completed'};
        return {total_count:2,jobs:[{...common,id:10,name:'hermes-intake-'+body.contract_sha256,conclusion:'success',
          steps:[{name:'Verify isolated contract',status:'completed',conclusion:'success'}]},
          {...common,id:11,name:'cloud-agent-dispatch',conclusion:'skipped',steps:[]}]};
      }
      throw Error('unexpected read');
    }},
  consume:async c=>{
    work++;
    const k={task_id:tid,native_id:'t_1234abcd',run_id:1};
    const a={task_id:tid,runtime:'Hermes.AIAgent',role:'editor',attempt:1,session_id:'stub',turn_id:'offline',api_calls:1,
      subtask:tid+'/editor',operations:['lower'],content:'rain',sha256:sha('rain')};
    const history=[{event:'claimed',executor:'hermes'},{event:'assigned',...a},{event:'executed',...a},
      {event:'checked',verdict:'PASS',...a},{event:'aggregated',roles:['editor'],outputs:[a.sha256]},
      {event:'handoff',to:c.brain_source}].map(r=>({...r,...k}));
    data={...k,contract_sha256:digest(c),brain_source:c.brain_source,executor_identity:'hermes-internal',status:'PASS',
      tests:c.acceptance,closed:false,brain_review:'PENDING',artifacts:[a],evidence:{history},evidence_hash:'offline-only'};
    if(blocked){
      history.splice(2,4,{event:'bot_error',role:'editor',error_class:'ValueError',...k},
        {event:'blocked',to:c.brain_source,...k});
      Object.assign(data,{status:'BLOCKED',artifacts:[],reason:'INTERNAL_BOT_UNAVAILABLE: editor'});
    }
  },readReceipt:async()=>data});
const call=(session,name,args=undefined)=>stage.call({name,arguments:args??(name==='submit_task'?allowedArgs(tid):{task_id:tid}),
  _meta:{'openai/subject':'one','openai/session':session}}).then(r=>r.structuredContent);
try{
  await assert.rejects(call('a','mark_reviewed'));
  await assert.rejects(call('a','submit_task',{...allowedArgs(tid),brain_source:'any'}));
  await assert.rejects(call('a','submit_task',allowedArgs('bh-'+'0'.repeat(32))));
  await assert.rejects(call('a','submit_task',{...allowedArgs(tid),instructions:['lower OTHER']}));
  assert.equal(sends,0);
  const pair=await Promise.all([call('a','submit_task'),call('a','submit_task')]);
  assert.equal(pair.filter(x=>x.submitted).length,1);
  assert.equal(pair.filter(x=>x.idempotent).length,1);
  const first=await call('a','get_task_result');assert.deepEqual(first.execution_result_json,data);
  await stage.reconnect();
  await assert.rejects(call('b','get_task_result'),/SOURCE_MISMATCH/);
  await assert.rejects(call('b','submit_task'),/SOURCE_MISMATCH/);
  await assert.rejects(call('b','get_task_execution_status'),/SOURCE_MISMATCH/);
  assert.deepEqual((await call('a','get_task_result')).execution_result_json,data);
  assert.equal((await call('a','submit_task')).idempotent,true);
  assert.equal(work,1);assert.equal(sends,1);assert.equal(queries,2);
  const s=stage.summary();assert.equal(s.passed,!blocked);assert.ok(s.hasReceipt&&s.reconnected&&s.duplicate&&s.crossDenied);
  console.log('OFFLINE ONLY',s);
}finally{signal.abort();await stage.close()}
}
