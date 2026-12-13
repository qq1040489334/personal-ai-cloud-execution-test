// Isolated binding of the original gpt_task workflow. No default network, account or executor.
import {createHash} from 'node:crypto';
const repo='qq1040489334/personal-ai-cloud-execution-test';
const workflow='.github/workflows/agent-dispatch.yml';
const actor=repo.split('/')[0];
const id=n=>Number.isSafeInteger(n)&&n>0;
function requireProof(test,reason){if(!test)throw Error(reason)}
export const digest=c=>createHash('sha256').update(JSON.stringify(c,Object.keys(c).sort())).digest('hex');

export function verifyDispatch(event,window,bindings,time=Date.now()){
  const p=event?.client_payload, c=p?.task;
  requireProof(event?.event_type==='gpt_task' && Object.keys(event).length===2 && c &&
    Object.keys(p).length===2 && /^bh-[a-f0-9]{32}$/.test(c.task_id) &&
    /^lab:[A-Za-z0-9_-]{43}$/.test(c.brain_source) && c.route==='hermes-isolated-v1' &&
    c.risk_level==='LOW' && c.mode==='readonly' && Array.isArray(c.expected_files) &&
    !c.expected_files.length && digest(c)===p.contract_sha256,'INVALID_EVENT');
  const {task_id,brain_source,...template}=c;
  const bound=bindings.get(task_id), hash=digest(template);
  requireProof(bound?.source===brain_source && bound.template===hash && bindings.size<=8,'UNBOUND_ORDER');
  requireProof(/^[0-9a-f]{40}$/.test(window.sha) && id(window.start) && id(window.end) &&
    window.start*1000<=time && time<window.end*1000 && window.end-window.start<=1800 &&
    Array.isArray(window.allowed) && window.allowed.length<=8 && window.allowed.includes(hash),'WINDOW_DENIED');
  return c;
}

// The caller supplies authenticated GET responses from this workflow and attempt.
// No assertion about the native board, execution or Brain acceptance is made here.
export function verifyIntake(event,window,bindings,list,detail,jobs,time=Date.now()){
  const c=verifyDispatch(event,window,bindings,time);
  const sender=window.hosted===true?'github-actions[bot]':actor;
  const title='personal-ai-task:'+c.task_id;
  requireProof(Array.isArray(list?.workflow_runs) && list.total_count===list.workflow_runs.length &&
    list.total_count<=100 && !list.next,'INCOMPLETE_LOOKUP');
  const candidates=list.workflow_runs.filter(r=>r?.display_title===title);
  requireProof(candidates.length===1,'MISSING_OR_DUPLICATE_RUN');
  const run=candidates[0];
  for(const r of [run,detail]){
    const created=Date.parse(r?.created_at);
    requireProof(id(r?.id) && r.id===run.id && id(r.run_number) && r.run_number===run.run_number &&
      r.run_attempt===1 && r.head_sha===window.sha && r.head_branch==='main' &&
      r.actor?.login===sender && r.triggering_actor?.login===sender &&
      r.path===workflow && r.event==='repository_dispatch' && r.display_title===title &&
      r.repository?.full_name===repo && r.head_repository?.full_name===repo &&
      created>=window.start*1000 && created<window.end*1000 &&
      r.status==='completed' && r.conclusion==='success','UNVERIFIED_RUN');
  }
  requireProof(jobs?.total_count===2 && Array.isArray(jobs.jobs) && jobs.jobs.length===2 && !jobs.next &&
    jobs.jobs.every(j=>id(j.id) && j.run_id===run.id && j.run_attempt===1 && j.head_sha===window.sha &&
      j.status==='completed') && jobs.jobs[0].id!==jobs.jobs[1].id,'UNVERIFIED_JOB_SET');
  const gate=jobs.jobs.find(j=>j.name==='hermes-intake-'+digest(c));
  const old=jobs.jobs.find(j=>j.name==='cloud-agent-dispatch');
  requireProof(old?.conclusion==='skipped' && !old.steps?.length && gate?.conclusion==='success' &&
    gate.steps?.filter(s=>s.name==='Verify isolated contract' && s.status==='completed' &&
      s.conclusion==='success').length===1,'UNVERIFIED_INTAKE');
  return {task_id:c.task_id,contract_sha256:digest(c),id:run.id,run_number:run.run_number,
    run_attempt:1,path:workflow,repository_full_name:repo,event:run.event,display_title:title,
    head_sha:run.head_sha,actor:sender,job_id:gate.id,skipped_job_id:old.id,status:run.status,
    conclusion:run.conclusion,created_at:run.created_at,kind:'intake_only'};
}

// The Worker owns registration and the D1 reservation. The pre-bound slots hold
// only the transient intake state. There is no second consumer or retry queue.
export function intakeBinding({window,bindings,github,consume,readReceipt,signal,wait}){
  const base='/repos/'+repo, stop=()=>signal.aborted || Date.now()>=window.end*1000;
  const response=(code)=>new Response(null,{status:code});
  const reply=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
  const pause=wait??(()=>new Promise(resolve=>setTimeout(resolve,2500)));
  async function pin(){
    if(window.hosted===true){
      const head=await github.get(base+'/branches/main');
      requireProof(!stop() && head.commit?.sha===window.sha && bindings.size===1 &&
        window.allowed.length===1 && createHash('sha256').update([...bindings.keys()][0]).digest('hex')===window.task_hash,'PIN_CHANGED');
      return; // The intake job independently checks the live repository variable and pinned hash.
    }
    const [head,variable]=await Promise.all([github.get(base+'/branches/main'),
      github.get(base+'/actions/variables/HERMES_ISOLATED')]);
    const v=JSON.parse(variable.value);
    requireProof(!stop() && head.commit?.sha===window.sha && variable.name==='HERMES_ISOLATED' &&
      v.sha===window.sha && v.start===window.start && v.end===window.end &&
      JSON.stringify(v.allowed)===JSON.stringify(window.allowed),'PIN_CHANGED');
  }
  async function observe(event,slot){
    const task=event.client_payload.task;
    const since=encodeURIComponent('>='+new Date(window.start*1000).toISOString());
    const lookup=base+'/actions/workflows/agent-dispatch.yml/runs?event=repository_dispatch&per_page=100&created='+since;
    for(let n=0;n<48 && !stop();n++){
      let list;
      try { list=await github.get(lookup); } catch (e) {
        if(!window.hosted)throw e;
        await pause();continue; // Retry a read only.
      }
      requireProof(Array.isArray(list.workflow_runs) && list.total_count===list.workflow_runs.length &&
        !list.next && list.total_count<=100,'INCOMPLETE_LOOKUP');
      const found=list.workflow_runs.filter(r=>r.display_title==='personal-ai-task:'+task.task_id);
      requireProof(found.length<2,'DUPLICATE_RUN');
      const run=found[0];
      if (!run || run.status!=='completed') { await pause();continue; }
      requireProof(id(run.id) && run.run_attempt===1,'BAD_ATTEMPT');
      const resource=base+'/actions/runs/'+run.id;
      let detail,jobs;
      try { [detail,jobs]=await Promise.all([github.get(resource),github.get(resource+'/attempts/1/jobs')]); }
      catch(e){ if(!window.hosted)throw e;await pause();continue; }
      if(window.hosted && jobs?.total_count<2){await pause();continue;}
      await pin();
      slot.run=verifyIntake(event,window,bindings,list,detail,jobs);
      slot.phase='INTAKE_VERIFIED';
      requireProof(!stop(),'CLOSED');
      // Only a verified original POST reaches this line. A failed/lost response
      // may still have a committed native receipt and must not restart execution.
      await consume(task,slot.run,signal);
      return;
    }
    throw Error('INTAKE_TIMEOUT');
  }
  return async request=>{
    if(stop())return response(403);
    if(request.method==='POST' && request.url==='https://local.invalid/dispatches'){
      let event,task,slot;
      try {
        event=await request.json();
        task=verifyDispatch(event,window,bindings);
        slot=bindings.get(task.task_id);
        if(slot.phase)return response(409);
        slot.phase='REGISTERED';
        await pin();
        verifyDispatch(event,window,bindings);
      } catch { if(slot)slot.phase='BLOCKED';return response(403); }
      slot.task=task;
      let res;
      try {
        res=await github.post(base+'/dispatches',event);
        if(res.status!==204){slot.phase='RECONCILE';return response(502);}
      } catch {
        // An interrupted response can hide an accepted dispatch. Never repeat the POST.
        slot.phase='RECONCILE';
        if(window.hosted)slot.pending=observe(event,slot).catch(()=>{slot.phase='RECONCILE'});
        return response(502);
      }
      slot.phase='INTAKE_PENDING';
      slot.pending=observe(event,slot).catch(()=>{
        slot.phase=slot.run?'RECONCILE':'BLOCKED';
      });
      return new Response(null,{status:204,headers:{'x-github-request-id':res.headers.get('x-github-request-id')??''}});
    }
    const task_id=request.url.match(/^https:\/\/local\.invalid\/results\/(bh-[a-f0-9]{32})$/)?.[1];
    const slot=task_id && bindings.get(task_id);
    if(request.method!=='GET' || !slot?.phase)return response(404);
    const {run,phase}=slot;
    if(!run)return reply({task_id,phase,reason:phase==='BLOCKED'?'INTAKE_NOT_VERIFIED':
      phase==='RECONCILE'?'DELIVERY_UNKNOWN_DO_NOT_RESEND':null});
    try {
      const data=await readReceipt(slot.task,run);
      if(data?.kind==='native_progress')
        return reply({task_id,run,phase:phase==='RECONCILE'?'RECONCILE':'RUNNING',progress:data});
      if(data)return reply({task_id,run,data});
    } catch {return reply({task_id,run,phase:'RECONCILE',reason:'CHECK_NATIVE_RECORD_ONLY'});}
    return reply({task_id,run,phase,reason:phase==='RECONCILE'?'CHECK_NATIVE_RECORD_ONLY':null});
  };
}
