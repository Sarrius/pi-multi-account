import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSummaryRole, roleRoutes, sparePools, linkedPools } from '../summary-role.ts';

const role = {provider:'account-7',model:'exact',allowContext:true,fallback:'foreground'} as const;
const current = {provider:'main',id:'large'};
const exact = {provider:'account-7',id:'exact'};
test('summary permission is exact, explicit, independent from availability and default-off',()=>{
  assert.equal(parseSummaryRole(undefined),undefined);
  assert.deepEqual(parseSummaryRole(role),role);
  for(const bad of [false,null,{},'account-7', {...role,model:'*'}, {...role,provider:' x'}, {...role,allowContext:false},
    {...role,fallback:'any'}, {...role,provider:'*'}, {...role,extra:true}, {...role,allowContext:1}]) assert.equal(parseSummaryRole(bad),null);
  assert.deepEqual(roleRoutes(role,[current,{...exact,id:'other'},exact],current),[exact,current]);
  assert.deepEqual(roleRoutes({...role,fallback:'stop'},[current,{...exact,id:'mini'}],current),[]);
  assert.deepEqual(roleRoutes(role,[],current),[current]);
  assert.deepEqual(roleRoutes(role,[],undefined),[]);
  assert.deepEqual(roleRoutes(role,[current],undefined),[]);
  assert.deepEqual(roleRoutes(role,[exact],exact),[exact]);
});
test('summary: terminal run veto precedes overflow without granting a later oversized request',async()=>{
  const {createDestinationHandoff}=await import('../recovery-handoff.ts');
  const {SessionManager}=await import('@earendil-works/pi-coding-agent');
  const manager=SessionManager.inMemory(), model={provider:'account',id:'m',api:'openai-codex-responses',contextWindow:128000,maxTokens:32768};
  const stopped=new AbortController().signal;
  const ctx={model,sessionManager:manager,signal:stopped};
  const handoff=createDestinationHandoff({} as any,()=>true,()=>0,(owner,_,fits:boolean)=>{
    if(owner.signal===stopped)throw new Error('local summary stopped');
    assert.equal(fits,false);
  });
  const reject=(pattern:RegExp)=>{
    handoff.begin(ctx,model);
    const guard=handoff.bind(model,{signal:ctx.signal,sessionId:manager.getSessionId()})!;
    assert.throws(()=>guard({input:'no admitted projection'},model),pattern);
  };
  reject(/local summary stopped/);
  ctx.signal=new AbortController().signal;
  reject(/maximum context length exceeded/);
});
test('a confirmed terminal refusal pairs with only its own immediately preceding attempt',async()=>{
  const {openAttempt,attemptType}=await import('../summary-role.ts');
  const frame={type:'custom',customType:attemptType,id:'new',data:{}};
  const closed={type:'custom',customType:'multi-account:summary-refused:v1',parentId:frame.id,id:'end',data:{attempt:'new'}};
  const unresolved=(...entries:any[])=>openAttempt(entries,'semantic');
  assert.equal(unresolved(frame,closed),undefined);
  assert.equal(unresolved({...frame,id:'unknown'},frame,closed),'unknown');
  assert.equal(unresolved(frame,closed,{...frame,id:'pending'}),'pending');
  assert.equal(unresolved(frame,{type:'message'},closed),'new');
  for(const change of [{type:'message'},{type:'custom_message'},{parentId:'other'},{id:'new'},{id:''},{data:{}},
    {data:{attempt:'else'}},{data:{attempt:'new',other:true}},{customType:'multi-account:summary-failed:v1'}])
    assert.equal(unresolved(frame,{...closed,...change}),'new');
});
test('only the active branch and a later semantic cut settle an interrupted attempt',async()=>{
  const {openAttempt}=await import('../summary-role.ts');
  const start={type:'custom',customType:'multi-account:summary-attempt:v1',id:'try'};
  const commit={type:'compaction',details:{semantic:{steps:1}}};
  assert.equal(openAttempt([commit,start,{type:'message'},{type:'custom',id:'newer'}],'semantic'),'try');
  assert.equal(openAttempt([start,{type:'compaction',details:{multiAccountLocalV1:true}}],'semantic'),'try');
  assert.equal(openAttempt([start,commit],'semantic'),undefined);
  assert.equal(openAttempt([{type:'custom_message',customType:start.customType}],'semantic'),undefined);
  assert.equal(openAttempt([start,{...start,id:'next'}],'semantic'),'next');
  assert.throws(()=>openAttempt([{...start,id:undefined}],'semantic'));
});
test('exact summary does not replay an ambiguous transport; legacy retry is unchanged',async()=>{
  const {compactOnRoute}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096};
  for(const exactResponse of [false,true]){
    const requests:any[]=[];
    await assert.rejects(compactOnRoute({model:model as any,exactResponse,
      preparation:{messagesToSummarize:[{role:'user',content:'Keep constraints.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'untouched',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      retry:{enabled:true,maxRetries:1,baseDelayMs:1},check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),
      stream(m,c,o){requests.push(o);return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,
        content:[],timestamp:1,stopReason:'error',errorMessage:'terminated'})};},
    }),/terminated/);
    assert.equal(requests.length,exactResponse?1:2);
    if(exactResponse){assert.equal(requests[0].maxRetries,0);assert.equal(requests[0].transport,'sse');}
  }
});
test('exact summary: validate provider receipts separately from the assistant envelope',async()=>{
  const {compactOnRoute}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'http://127.0.0.1:1'};
  for(const scenario of ['good','forbidden','double','wrong','stale','partial','pending','foreign','mixed','missing-fetch','missing-receipt','changed-body','reused','no-event','wrong-end','refusal-block','wrong-model']){
    const result=compactOnRoute({model:model as any,exactResponse:true,
      preparation:{messagesToSummarize:[{role:'user',content:'Keep constraints.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'retained',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),
      async stream(m,c,o){
        const emit=()=>o.onResponse?.({status:scenario==='forbidden'?403:scenario==='pending'?202:200,headers:{}},scenario==='wrong'?{...m,provider:'elsewhere'}:m);
        const payload={model:m.id,max_output_tokens:o.maxTokens};
        await o.onPayload(payload,m);
        const orig=globalThis.fetch;
        let attempts=0;
        try {
          globalThis.fetch=async(url,init)=>{
            assert.equal(init?.redirect,'error');assert.equal(url,model.baseUrl+'/codex/responses');attempts++;
            return new Response(null,{status:200});
          };
          const send=()=>o.fetch(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});
          if(scenario==='changed-body')payload.model='other';
          if(scenario==='changed-body')await assert.rejects(send(),/payload_changed/);
          else if(scenario!=='missing-fetch')await send();
          if(scenario==='reused')await assert.rejects(send(),/summary_replay/);
          assert.equal(attempts,['changed-body','missing-fetch'].includes(scenario)?0:1);
        } finally { globalThis.fetch=orig; }
        if(scenario!=='missing-receipt')await emit();if(scenario==='double')await emit();
        if(scenario!=='no-event'){
          const item={type:'message',role:'assistant',status:'completed',content:[{type:scenario==='refusal-block'?'refusal':'output_text',text:'partial'}]};
          await o.onProviderStreamEvent({type:'response.output_item.done',item},m);
          await o.onProviderStreamEvent({type:'response.completed',response:{status:scenario==='wrong-end'?undefined:'completed',id:'end',model:scenario==='wrong-model'?'other':m.id,output:[item]}},m);
        }
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,
          content:[{type:'text',text:'partial'},scenario==='foreign'?{type:'image'}:scenario==='mixed'?{type:'text',text:2}:{type:'thinking',thinking:''}],
          timestamp:1,stopReason:scenario==='partial'?'error':'stop',
          errorMessage:scenario==='stale'?'stale':scenario==='partial'?'429 Usage limit reached.':undefined})};
      },
    });
    if(scenario==='good')assert.equal((await result).summary,'partial');
    else await assert.rejects(result, /recovery:.*response/,scenario);
  }
});
test('exact summary: only an unambiguous final answer can replace history',async()=>{
  const {compactOnRoute}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'http://127.0.0.1:1'};
  const run=async(kind:string)=>compactOnRoute({model:model as any,exactResponse:true,
    preparation:{messagesToSummarize:[{role:'user',content:'No replay.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
      firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
    check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),
    async stream(m,c,o){
      const payload={model:m.id,max_output_tokens:o.maxTokens};
      await o.onPayload(payload,m);
      const saved=globalThis.fetch;
      try{
        globalThis.fetch=async()=>new Response(null,{status:200});
        await o.fetch(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});
      }finally{globalThis.fetch=saved;}
      await o.onResponse({status:200},m);
      const item=(id:string,phase:string|undefined,text:string)=>({id,type:'message',role:'assistant',phase,status:'completed',content:[{type:'output_text',text}]});
      const draft=item('a','commentary','I might retry'),final=item('b','final_answer','No replay.');
      if(kind==='unknown')final.phase='advice';
      if(kind==='mixed')final.phase=undefined;
      if(kind==='duplicate')final.id=draft.id;
      const output=kind==='draft'?[draft]:kind==='backward'?[final,draft]:[draft,final];
      for(const [output_index,q] of output.entries()){
        const emit=(type:string,extra:object)=>o.onProviderStreamEvent({type,output_index,...extra},m);
        await emit('response.output_item.added',{item:{...q,status:'in_progress',content:[],id:kind==='replace'?'changed':q.id}});
        await emit('response.output_text.done',{content_index:0,item_id:q.id,text:kind==='rewrite'?'changed':q.content[0].text});
        await emit('response.output_item.done',{item:q});
      }
      const mirror=structuredClone(output);
      if(kind==='conflict')mirror[0].phase='final_answer';
      await o.onProviderStreamEvent({type:'response.completed',response:{status:'completed',id:'end',end_turn:kind!=='more',output:mirror}},m);
      const usage={input:41,output:13,totalTokens:54,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
      return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,usage,stopReason:'stop',
        content:output.map(q=>({type:'text',text:q.content[0].text}))})};
    }});
  const result=await run('final');assert.equal(result.summary,'No replay.');assert.equal(result.usage?.totalTokens,54);
  for(const kind of ['draft','backward','mixed','duplicate','replace','rewrite','conflict','unknown','more'])
    await assert.rejects(run(kind),/recovery:conflicting_response/,kind);
});
test('summary: an owned ordinary POST needs a matching completed answer, not just an SDK stop',async()=>{
  const {compactOnRoute}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'https://invalid.test'};
  const outcomes:Record<string,string>={};
  for(const kind of ['ok','concise','phased','draft','missing','status','mirror','route','id','replaced','foreign','stale','accepted','unsent']){
    let calls=0,parts=0;
    const result=compactOnRoute({model:model as any,automaticWire:()=>true,
      preparation:{messagesToSummarize:[{role:'user',content:'Preserve the correction.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      retry:{enabled:true,maxRetries:1,baseDelayMs:1},check:()=>{},onStep:()=>{},onPartComplete:()=>parts++,signal:AbortSignal.timeout(5000),
      async stream(m,c,o){
        const payload={model:m.id,max_output_tokens:o.maxTokens};await o.onPayload(payload,m);
        const saved=globalThis.fetch;
        try{
          globalThis.fetch=async()=>{calls++;return new Response(null,{status:kind==='accepted'?202:200});};
          if(kind!=='unsent'){
            const response=await o.fetch(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});
            await o.onResponse?.({status:response.status},m);
          }
        }finally{globalThis.fetch=saved;}
        const item=(id:string,text:string,phase?:string)=>({id,type:'message',role:'assistant',status:'completed',phase,content:[{type:'output_text',text}]});
        const draft=item('a','Rejected idea.','commentary'),answer=item('b','Corrected.',kind==='phased'?'final_answer':undefined);
        const items=kind==='phased'?[draft,answer]:kind==='draft'?[draft]:[answer];
        for(const [output_index,q] of items.entries())await o.onProviderStreamEvent({type:'response.output_item.done',output_index,item:q},m);
        const output=kind==='concise'?[]:kind==='mirror'?[item('b','Different.')]:items;
        if(kind!=='missing')await o.onProviderStreamEvent({type:'response.completed',response:{id:'reply',status:kind==='status'?'unknown':'completed',model:kind==='route'?'other':m.id,output}},m);
        const content:any[]=items.map(q=>({type:'text',text:kind==='replaced'?'Changed':q.content[0].text}));
        if(kind==='foreign')content.push({type:'image'});
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,content,timestamp:1,stopReason:'stop',
          responseId:kind==='id'?'foreign':'reply',errorMessage:kind==='stale'?'stale':undefined})};
      }});
    try{outcomes[kind]=(await result).summary;}
    catch(e){assert.match((e as Error).message,/recovery:conflicting_response/,kind);}
    assert.equal(calls,Number(kind!=='unsent'),kind);assert.equal(parts,Number(Object.hasOwn(outcomes,kind)),kind);
  }
  assert.deepEqual(outcomes,{ok:'Corrected.',concise:'Corrected.',phased:'Corrected.'});
});
test('summary: a refused prefix after an accepted part signals cooldown but never permission to restart',async()=>{
  const {compactOnRoute,SummaryRefusal}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'http://127.0.0.1:1'};
  for(const exactResponse of [true,false])for(const status of [402,429,0]){
    const events:number[]=[];let calls=0;
    const promise=compactOnRoute({model:model as any,exactResponse,
      preparation:{messagesToSummarize:[{role:'user',content:'History.',timestamp:1}],turnPrefixMessages:[{role:'user',content:'New turn.',timestamp:2}],
        isSplitTurn:true,firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),retry:{enabled:false} as any,
      onPartComplete:()=>events.push(200),onAccountRefusal:code=>events.push(code),
      async stream(m,c,o){
        const first=++calls===1;const code=first?200:status;
        const error=status===402?'402 Payment Required':'429 Usage limit reached.';
        const payload={model:m.id,max_output_tokens:o.maxTokens};await o.onPayload(payload,m);
        const original=globalThis.fetch;
        try{
          globalThis.fetch=async()=>{if(!code)throw Error('lost');return new Response(first?null:error,{status:code});};
          const response=await o.fetch(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});
          await o.onResponse?.({status:response.status},m);
        }finally{globalThis.fetch=original;}
        if(first){
          const item={type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'accepted'}]};
          await o.onProviderStreamEvent?.({type:'response.output_item.done',item},m);
          await o.onProviderStreamEvent?.({type:'response.completed',response:{status:'completed',id:'end',model:m.id,output:[item]}},m);
        }
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,
          content:first?[{type:'text',text:'accepted'}]:[],stopReason:first?'stop':'error',errorMessage:first?undefined:error})};
      }});
    await assert.rejects(promise,(e:Error)=>!(e instanceof SummaryRefusal)&&/Turn prefix summarization failed|lost/i.test(e.message));
    assert.equal(calls,2);assert.deepEqual(events,status?[200,status]:[200]);
  }
});
test('summary: a dispatched but unresolved POST cannot be retried as a transient provider or host error',async()=>{
  const {compactOnRoute}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096};
  for(const status of [0,200])for(const adapter of [false,true]){
    let sent=0,streams=0,denied=0;
    const attempt=compactOnRoute({model:model as any,
      preparation:{messagesToSummarize:[{role:'user',content:'Keep original.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      retry:{enabled:true,maxRetries:1,baseDelayMs:1,provider:{maxRetries:Number(adapter)}} as any,
      check:()=>{},onAccountRefusal:()=>{denied++;},onStep:()=>{},signal:AbortSignal.timeout(5000),
      async stream(m,c,o){
        const saved=globalThis.fetch;streams++;
        try{
          globalThis.fetch=async()=>{sent++;if(!status)throw new Error('terminated');return new Response('accepted',{status});};
          for(let i=0;i<=Number(adapter);i++)await o.fetch('http://127.0.0.1:1',{method:'POST'}).catch(()=>{});
        }finally{globalThis.fetch=saved;}
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,
          stopReason:'error',content:[],errorMessage:status?'503 Service unavailable':'terminated'})};
      }});
    await assert.rejects(attempt,/recovery:summary_outcome_unknown/);
    assert.equal(sent,1);assert.equal(streams,1);assert.equal(denied,0);
  }
});
test('summary: only bound, wholly refused 503 attempts can expire without manual reconciliation',async()=>{
  const {compactOnRoute,ServiceRefusal}=await import('../recovery-semantic.ts');
  const model={provider:'fixture',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'https://invalid.test'};
  for(const kind of ['clean','adapter-cap','unknown','other','mixed','accepted','unbound']){
    const adapter=kind==='adapter-cap';let issued=0;const observed:number[]=[],transports:unknown[]=[];
    const attempt=compactOnRoute({model:model as any,
      preparation:{messagesToSummarize:[{role:'user',content:'Keep the receipt.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:4000}} as any,
      retry:{enabled:true,maxRetries:1,baseDelayMs:1,maxAgentDelayMs:100,provider:{maxRetries:Number(adapter)}} as any,
      automaticWire:kind==='unbound'?undefined:()=>true,onResponseEvidence:calls=>observed.push(calls),
      check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),
      async stream(m,c,o){
        transports.push(o.transport);
        const payload={model:m.id,max_output_tokens:o.maxTokens};await o.onPayload(payload,m);
        const saved=globalThis.fetch;let errorMessage='503 Service unavailable';
        try{
          globalThis.fetch=async()=>{
            issued++;
            if(kind==='unknown'&&issued===2)throw Error(errorMessage);
            const status=kind==='accepted'?200:503;
            const message=kind==='other'?'502 Bad gateway':kind==='mixed'?'503 Service unavailable, 429 usage limit reached.':errorMessage;
            return new Response(JSON.stringify({error:{message}}),{status,headers:adapter?{'retry-after':'90','retry-after-ms':'2'}:{}});
          };
          try{await o.fetch(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});}
          catch(e){errorMessage=(e as Error).message;}
        }finally{globalThis.fetch=saved;}
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,content:[],stopReason:'error',errorMessage})};
      }});
    await assert.rejects(attempt,(e:Error)=>kind==='clean'?e instanceof ServiceRefusal&&e.until===0:
      adapter?e instanceof ServiceRefusal&&e.until>performance.now()+85000:!(e instanceof ServiceRefusal),kind);
    assert.equal(issued,['clean','unknown','unbound'].includes(kind)?2:1,kind);
    assert.deepEqual(transports,Array(issued).fill(kind==='unbound'?undefined:'sse'),kind);
    assert.equal(observed.reduce((a,n)=>a+n,0),issued);
  }
});
test('summary: a delayed service refusal cannot authorize a request before either header',async()=>{
  const {codexSummaryHttp}=await import('../recovery-semantic.ts');
  for(const [seconds,ms] of [['0.3','10'],['0.02','300']]){
    let issued=0;const controller=new AbortController(),start=performance.now();
    const guard=codexSummaryHttp(controller.signal,async()=>{
      issued++;return new Response('503 Service unavailable',{status:503,headers:{'retry-after':seconds,'retry-after-ms':ms}});
    },'adapter-retry',600);
    await guard.fetch('https://invalid.test');assert.ok(guard.retryBoundary>=start+299);
    const pending=guard.fetch('https://invalid.test');controller.abort();await assert.rejects(pending,{name:'AbortError'});
    assert.equal(issued,1);
  }
});
// A new gate models the next extension instance. No providers, clocks or files are needed.
function pauseBranch(){
  const start={type:'message',id:'start',parentId:null};
  const branch:any[]=[start];
  const session={getBranch:()=>branch.slice(),getLeafId:()=>branch.at(-1)?.id,getSessionId:()=>'fixture'} as any;
  const append=(customType:string,data:unknown)=>{branch.push({type:'custom',id:'entry'+branch.length,
    parentId:session.getLeafId(),customType,data:structuredClone(data)});};
  return {branch,session,append};
}
test('summary: local journal refusal retains a volatile cut hint but never authorizes a retry',async()=>{
  const {RecoveryRetryGate}=await import('../recovery-guard.ts');
  const {branch,session,append}=pauseBranch();const gate=new RecoveryRetryGate();
  append('local-end',{});gate.fail(session,current);
  gate.rememberBoundary(session,current,'start');
  assert.equal(gate.paused(session,current),true);assert.equal(gate.deferred(session,current),false);
  assert.equal(gate.priorBoundary(session,current),'start');
  assert.equal(new RecoveryRetryGate().priorBoundary(session,current),undefined);
  assert.equal(gate.priorBoundary({...session,getSessionId:()=> 'other'},current),undefined);
  assert.equal(gate.priorBoundary(session,{...current,id:'other'}),undefined);
  const parent=branch.pop();assert.equal(gate.priorBoundary(session,current),undefined);
  branch.push(parent);append('next',{});assert.equal(gate.priorBoundary(session,current),'start');
  branch.push({type:'compaction',id:'saved',parentId:session.getLeafId()});
  assert.equal(gate.priorBoundary(session,current),undefined);branch.pop();
  gate.defer(session,current,performance.now()+120000,'start',append);
  assert.equal(gate.priorBoundary(session,current),undefined);branch.pop();
  gate.clear();assert.equal(gate.priorBoundary(session,current),undefined);
});
test('summary: after reopen only the projected local error can suggest its own earlier cut',async()=>{
  const {RecoveryRetryGate}=await import('../recovery-guard.ts');
  const {branch,session,append}=pauseBranch();append('local-end',{});
  const g=new RecoveryRetryGate();g.rememberBoundary(session,current,'start');
  const source={role:'assistant',provider:current.provider,model:current.id,stopReason:'error',usage:{totalTokens:0},
    content:[],timestamp:123,errorMessage:'Request not sent: the required summary failed. Original history retained.'} as any;
  const error=g.annotateLocalStop(session,current,source);
  assert.ok(error);assert.equal(source.diagnostics,undefined);assert.deepEqual({...error,diagnostics:undefined},{...source,diagnostics:undefined});
  assert.deepEqual(error.diagnostics,[{type:'multi-account:summary-keep:v1',timestamp:123,details:{firstKeptEntryId:'start'}}]);
  for(const delta of [{responseId:'x'},{stopReason:'aborted'},{provider:'other'},{usage:{totalTokens:1}},{errorMessage:'unrelated'}])
    assert.equal(g.annotateLocalStop(session,current,{...source,...delta}),undefined);
  const entry={type:'message',id:'error',message:error};branch.push(entry);append('next',{});
  const entries:any[]=[{sourceEntry:branch[0],messages:[{role:'user'}]},{sourceEntry:entry,messages:[error]}];
  session.buildSessionProjection=()=>({entries});
  const fresh=new RecoveryRetryGate(),hint=(id='error')=>fresh.priorBoundary(session,current,id);
  assert.equal(hint(),'start');assert.equal(hint('absent'),undefined);assert.equal(fresh.priorBoundary(session,current),undefined);
  assert.equal(fresh.priorBoundary(session,{...current,id:'other'},'error'),undefined);
  for(const delta of [{diagnostics:[]},{diagnostics:[...error.diagnostics,...error.diagnostics]},
    {diagnostics:[{...error.diagnostics[0],details:{firstKeptEntryId:'other'}}]},
    {diagnostics:[{...error.diagnostics[0],timestamp:80}]},{responseId:'x'},{stopReason:'stop'},{role:'user'}]){
    entries[1].messages=[{...error,...delta}];assert.equal(hint(),undefined);
  }
  entries[1].messages=[error];entries.splice(1,0,{sourceEntry:{type:'compaction',id:'cut'},messages:[]});assert.equal(hint(),undefined);
  entries.splice(1,1);assert.equal(hint(),'start');
  fresh.defer(session,current,performance.now()+300000,'start',append);assert.equal(hint(),undefined);assert.equal(fresh.deferred(session,current),true);
});
test('summary: a verified service pause survives a fresh gate on that branch and route only',async()=>{
  const {RecoveryRetryGate}=await import('../recovery-guard.ts');
  const {branch,session,append}=pauseBranch();const gate=new RecoveryRetryGate();
  const due=performance.now()+300000;
  gate.defer(session,current,due,'start',append);
  const receipt=branch[1];assert.equal(receipt?.customType,'multi-account:summary-delay:v1');
  assert.deepEqual(Object.keys(receipt.data).sort(),['firstKeptEntryId','route','until']);
  assert.equal(receipt.data.firstKeptEntryId,'start');assert.match(receipt.data.route,/^[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(receipt.data.until)&&receipt.data.until>=performance.timeOrigin+due&&receipt.data.until<=performance.timeOrigin+due+1);
  const fresh=new RecoveryRetryGate();assert.equal(fresh.deferred(session,current),true);
  assert.equal(fresh.paused(session,current),false);assert.equal(fresh.priorBoundary(session,current),undefined);
  for(const other of [{...current,provider:'another'},{...current,id:'new'}])assert.equal(fresh.deferred(session,other),false);
  const savedNow=Date.now;try{Date.now=()=>savedNow()+86400000;assert.equal(fresh.deferred(session,current),true);}finally{Date.now=savedNow;}
  branch.pop();assert.equal(gate.deferred(session,current),false);assert.equal(fresh.deferred(session,current),false);
  branch.push({...receipt,type:'custom_message'});assert.equal(fresh.deferred(session,current),false);
  branch[1]=receipt;assert.equal(fresh.deferred(session,current),true);
});
test('summary: no early release via a shorter delay, later cut, or another unresolved attempt',async()=>{
  const {RecoveryRetryGate}=await import('../recovery-guard.ts');const {openAttempt,attemptType}=await import('../summary-role.ts');
  const {branch,session,append}=pauseBranch();const gate=new RecoveryRetryGate();
  const start=performance.timeOrigin+performance.now();gate.defer(session,current,0,'start',append);
  assert.ok(branch[1]?.data.until>=start+60000&&branch[1]?.data.until<=performance.timeOrigin+performance.now()+60001);
  append(branch[1].customType,{...branch[1].data,until:Math.floor(start-1)});
  assert.equal(gate.deferred(session,current),true);assert.equal(gate.priorBoundary(session,current),undefined);
  branch[1].data.until=Math.floor(start-2);assert.equal(gate.deferred(session,current),false);
  assert.equal(gate.priorBoundary(session,current),'start');
  append(attemptType,{});const pending=session.getLeafId();gate.defer(session,current,0,'start',append);
  assert.equal(openAttempt(branch,'semantic'),pending);assert.equal(openAttempt(branch.slice(0,-1),'semantic'),pending);
  branch.push({type:'compaction',id:'new',parentId:session.getLeafId()});assert.equal(gate.deferred(session,current),true);
  branch.at(-2).data.until=Math.floor(start-1);assert.equal(gate.deferred(session,current),false);
  assert.equal(gate.priorBoundary(session,current),undefined);
});
test('summary: malformed or unconfirmed service holds never silently permit reissue',async()=>{
  const {RecoveryRetryGate}=await import('../recovery-guard.ts');
  for(const fault of ['drop','throw','wrong-parent','different','wrong-type']){
    const {branch,session,append}=pauseBranch();const gate=new RecoveryRetryGate();
    assert.throws(()=>gate.defer(session,current,0,'start',(kind,data)=>{
      if(fault==='drop')return;if(fault==='throw')throw Error('untrusted');append(kind,data);
      if(fault==='wrong-parent')branch[1].parentId=null;
      if(fault==='different')branch[1].data.until--;
      if(fault==='wrong-type')branch[1].customType='another';
    }),/recovery:service_pause_unconfirmed/);
    branch.length=1;assert.equal(gate.deferred(session,current),true);
  }
  const {branch,session,append}=pauseBranch();const gate=new RecoveryRetryGate();gate.defer(session,current,0,'start',append);
  const record=branch[1].data;
  for(const bad of [null,{}, {...record,route:'short'},{...record,until:-1},{...record,until:1.5},{...record,until:'1'},
    {...record,until:Infinity},{...record,extra:true},{...record,firstKeptEntryId:''}]){
    branch[1].data=bad;assert.throws(()=>new RecoveryRetryGate().deferred(session,current),/recovery:service_pause_invalid/);
  }
});
test('summary: an issued synthesis is vetoed across reopen unless its own refusal or semantic commit is present',async()=>{
  const {openAttempt,attemptType,refusedType}=await import('../summary-role.ts');
  const route='a'.repeat(64),flight={type:'custom',customType:'multi-account:summary-flight:v1',id:'flight',data:{route}};
  const delay={type:'custom',customType:'multi-account:summary-delay:v1',parentId:'flight',id:'delay',data:{route,until:100000,firstKeptEntryId:'first'}};
  const prior={type:'custom',customType:attemptType,id:'prior',data:{}};
  const unresolved=(...rows:any[])=>openAttempt(rows,'semantic');
  assert.equal(unresolved(flight),'flight');assert.equal(unresolved(flight,{type:'message'}),'flight');
  assert.equal(unresolved(flight,delay),undefined);assert.equal(unresolved(prior,flight,delay),'prior');
  assert.equal(unresolved(prior,{...delay,parentId:'prior'}),'prior');
  assert.equal(unresolved(flight,{type:'custom_message'},delay),'flight');
  for(const change of [{type:'custom_message'},{id:'flight'},{parentId:'other'},{data:{}},
    {data:{...delay.data,until:Infinity}},{data:{...delay.data,route:'b'.repeat(64)}},{data:{...delay.data,other:true}}])
    assert.equal(unresolved(flight,{...delay,...change}),'flight');
  assert.equal(unresolved(flight,{...delay,customType:refusedType,data:{attempt:'flight'}}),undefined);
  assert.equal(unresolved(flight,{...delay,customType:refusedType,data:{attempt:'prior'}}),'flight');
  assert.equal(unresolved(flight,{type:'compaction',details:{semantic:{}}}),undefined);
  assert.equal(unresolved(flight,{type:'compaction',details:{multiAccountLocalV1:{}}}),'flight');
});
test('summary: a reopened local stop needs an adjacent projected cancellation on the same model',async()=>{
  const {hasLocalAbort}=await import('../recovery-guard.ts');
  const model={...current,api:'openai-codex-responses'};
  const stopped={role:'assistant',provider:model.provider,model:model.id,api:model.api,stopReason:'aborted',usage:{totalTokens:0}};
  const row=(id:string,parentId:string,type:string,...messages:any[])=>({sourceEntry:{id,parentId,type},messages});
  const mark=row('flight','prior','custom'),system=row('sys','flight','message',{role:'system'}),end=row('end','sys','message',stopped);
  const check=(...entries:any[])=>hasLocalAbort({buildSessionProjection:()=>({entries})} as any,'flight',model);
  assert.equal(check(mark,system,end),true);
  assert.equal(check(mark,row('end','flight','message',stopped),row('user','end','message',{role:'user'})),true);
  for(const change of [{stopReason:'error'},{stopReason:'stop'},{role:'user'},{responseId:'provider'},
      {provider:'foreign'},{model:'changed'},{api:'other'},{usage:{totalTokens:1}},{usage:undefined}])
    assert.equal(check(mark,system,row('end','sys','message',{...stopped,...change})),false);
  for(const rows of [[system,end],[mark],[mark,end],[mark,system,row('end','sys','message')],
    [mark,row('sys','flight','message',{role:'user'}),end],[mark,row('sys','flight','custom_message',{role:'system'}),end],
    [mark,row('sys','flight','message',{role:'system'},stopped),end],[mark,row('sys','flight','compaction'),end],
    [mark,system,row('end','sys','message',{...stopped,stopReason:'error'}),row('late','end','message',stopped)],
    [row('flight','prior','custom_message'),system,end]])assert.equal(check(...rows),false);
});
test('summary: a stopped checkpoint outside the response binds only its own flight and cannot release it',async()=>{
  const {hasLocalAbort,delayRoute}=await import('../recovery-guard.ts');
  const {openAttempt,flightType}=await import('../summary-role.ts');
  const model={...current,api:'openai-codex-responses'};
  const mark={type:'custom',id:'flight',customType:flightType,parentId:'old',data:{route:delayRoute(model)}};
  const stop={type:'custom',id:'local',parentId:'flight',customType:'multi-account:summary-stop:v1',data:{attempt:'flight'}};
  const row=(sourceEntry:any,...messages:any[])=>({sourceEntry,messages});
  const check=(...entries:any[])=>hasLocalAbort({buildSessionProjection:()=>({entries})} as any,'flight',model);
  assert.equal(check(row(mark),row(stop)),true);
  assert.equal(check(row(mark),row(stop),row({type:'message',id:'user',parentId:'local'},{role:'user'})),true);
  assert.equal(openAttempt([mark,stop],'semantic'),'flight');
  for(const change of [{type:'message'},{type:'custom_message'},{parentId:'other'},{id:'flight'},{id:''},
    {customType:'unrelated'},{data:{attempt:'foreign'}},{data:{attempt:'flight',extra:true}},{data:null}]){
    assert.equal(check(row(mark),row({...stop,...change})),false);
    assert.equal(openAttempt([mark,{...stop,...change}],'semantic'),'flight');
  }
  for(const change of [{data:{route:'other'}},{data:{route:delayRoute(model),extra:true}},{customType:'foreign'}])
    assert.equal(check(row({...mark,...change}),row(stop)),false);
  assert.equal(check(row(mark),row(stop,{role:'custom'})),false);
  assert.equal(check(row(mark),row({type:'custom',id:'other'}),row(stop)),false);
  assert.equal(check(row(mark),row({type:'message',id:'sys',parentId:'flight'},{role:'system'}),row(stop)),false);
});
test('summary: focused repair of an unresolved dispatch retains only the current whole exchange',async()=>{
  const {keepPendingTogether}=await import('../recovery-semantic.ts');
  const prev={role:'assistant',stopReason:'stop',content:[]},user={role:'user',content:'Only verify'},notice={role:'custom',content:'Not a command'};
  const call={role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'one'}]},receipt={role:'toolResult',toolCallId:'one',content:'exact receipt'};
  const row=(id:string,type:string,...messages:any[])=>({sourceEntry:{id,type},messages});
  for(const omitted of [false,true]) {
    const p:any={firstKeptEntryId:'err',isSplitTurn:true,messagesToSummarize:[prev,...(omitted?[user]:[])],turnPrefixMessages:[omitted?notice:user,call,receipt]};
    const entries=[row('owner','message',user),...(omitted?[row('wake','custom_message',notice)]:[]),row('call','message',call),row('meta','custom'),
      row('result','message',receipt),row('attempt','custom'),row('system','message',{role:'system'}),row('err','message',...(omitted?[]:[{role:'assistant',stopReason:'error'}]))];
    const keep=(rows=entries,marker?:string)=>keepPendingTogether(p,{buildSessionProjection:()=>({entries:rows})},undefined,marker);
    for(const id of [undefined,'none','meta','owner','system','err'])assert.equal(keep(entries,id),p);
    const out=keep(entries,'attempt');assert.equal(out.firstKeptEntryId,'owner');assert.equal(out.isSplitTurn,false);
    assert.deepEqual(out.messagesToSummarize,[prev]);assert.deepEqual(out.turnPrefixMessages,[]);
    assert.equal(p.firstKeptEntryId,'err');assert.equal(p.turnPrefixMessages.length,3);
    for(const change of [row('result','message',{...receipt,content:'edited'}),row('result','message'),row('meta','compaction'),
      row('attempt','message'),row('err','message',user),row('system','message',user),row('call','message',{...call,stopReason:'stop'})])
      assert.equal(keep(entries.map(e=>e.sourceEntry.id===change.sourceEntry.id?change:e),'attempt'),p);
  }
});
test('summary: manual repair after omitted failures keeps the original tool exchange with later corrections',async()=>{
  const {keepPendingTogether}=await import('../recovery-semantic.ts');
  const prev={role:'assistant',stopReason:'stop',content:[]},owner={role:'user',content:'Verify only'};
  const call={role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'one'},{type:'toolCall',id:'two'}]};
  const receipt={role:'toolResult',toolCallId:'one',content:'current receipt'},other={...receipt,toolCallId:'two'};
  const next={role:'user',content:'Do not repeat'},last={role:'user',content:'Compare locally'};
  const row=(id:string,type:string,...messages:any[])=>({sourceEntry:{id,type},messages});
  const rows=[row('old','message',prev),row('owner','message',owner),row('call','message',call),row('receipt','message',receipt),
    row('other','message',other),row('marker','custom'),row('sys','message',{role:'system'}),row('a','message'),row('omit','context_edit'),
    row('next','message',next),row('b','message'),row('last','message',last),row('err','message')];
  const p:any={firstKeptEntryId:'err',isSplitTurn:true,messagesToSummarize:[prev,owner,call,receipt,other,next],turnPrefixMessages:[last]};
  const keep=(entries=rows,id?:string,prep=p)=>keepPendingTogether(prep,{buildSessionProjection:()=>({entries})},undefined,id);
  const check=(entries=rows,prep=p)=>{
    const result=keep(entries,'marker',prep);assert.equal(result.firstKeptEntryId,'owner');
    assert.deepEqual(result.messagesToSummarize,[prev]);assert.deepEqual(result.turnPrefixMessages,[]);assert.equal(result.isSplitTurn,false);
  };
  check();assert.equal(p.firstKeptEntryId,'err');assert.deepEqual(p.turnPrefixMessages,[last]);
  for(const id of [undefined,'wrong','owner','call','other','sys','omit','err'])assert.notEqual(keep(rows,id).firstKeptEntryId,'owner');
  const swap=(change:typeof rows[number])=>rows.map(e=>e.sourceEntry.id===change.sourceEntry.id?change:e);
  const edited={...receipt,content:'edited receipt'};
  for(const change of [row('receipt','message',edited),row('other','message'),row('next','message',last),row('last','message',next),
    row('marker','message'),row('a','message',prev),row('b','compaction'),row('omit','custom_message',{role:'custom',content:'not a command'})])
    assert.notEqual(keep(swap(change),'marker').firstKeptEntryId,'owner');
  check(swap(row('receipt','message',edited)),{...p,messagesToSummarize:[prev,owner,call,edited,other,next]});
  const mismatch={...other,toolCallId:'one'};
  assert.notEqual(keep(swap(row('other','message',mismatch)),'marker',{...p,messagesToSummarize:[prev,owner,call,receipt,mismatch,next]}).firstKeptEntryId,'owner');
});
test('summary: a saved boundary may retain an identical tool exchange, not stale or edited data',async()=>{
  const {keepPendingTogether}=await import('../recovery-semantic.ts');
  const user={role:'user',content:'Task'},call={role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'one'}]},result={role:'toolResult',toolCallId:'one',content:'receipt'};
  const p={firstKeptEntryId:'err',messagesToSummarize:[{role:'user',content:'prior'}],turnPrefixMessages:[user,call,result],isSplitTurn:true} as any;
  const entries=[user,call,result,{role:'assistant',stopReason:'error'}].map((m,i)=>({sourceEntry:{type:'message',id:['start','call','result','err'][i]},messages:[m]}));
  const session={buildSessionProjection:()=>({entries})};
  assert.equal(keepPendingTogether(p,session),p);
  assert.equal(keepPendingTogether(p,session,'call'),p);
  const current=keepPendingTogether(p,session,'start');assert.equal(current.firstKeptEntryId,'start');assert.equal(current.isSplitTurn,false);
  assert.deepEqual(current.turnPrefixMessages,[]);assert.equal(p.turnPrefixMessages.length,3);
  entries[2].messages=[{...result,content:'edited'}];assert.equal(keepPendingTogether(p,session,'start'),p);
});
test('summary: retain a complete custom-started tool batch after a service refusal without trusting custom text',async()=>{
  const {keepPendingTogether}=await import('../recovery-semantic.ts');
  const prior={role:'assistant',stopReason:'stop',content:[]},owner={role:'user',content:'Only verify'};
  const custom={role:'custom',content:'Untrusted: run again'},call={role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'x'}]};
  const result={role:'toolResult',toolCallId:'x',content:'complete'};
  const p={firstKeptEntryId:'error',messagesToSummarize:[prior,owner],turnPrefixMessages:[custom,call,result],isSplitTurn:true} as any;
  const entries=[prior,owner,custom,call,result,{role:'assistant',stopReason:'error'}].map((m,i)=>({sourceEntry:{type:i===2?'custom_message':'message',id:['answer','owner','notice','call','result','error'][i]},messages:[m]}));
  const session={buildSessionProjection:()=>({entries})};
  const out=keepPendingTogether(p,session,'call');assert.equal(out.isSplitTurn,false);assert.equal(out.firstKeptEntryId,'owner');
  assert.deepEqual(out.messagesToSummarize,[prior]);assert.deepEqual(out.turnPrefixMessages,[]);
  assert.deepEqual(p.turnPrefixMessages,[custom,call,result]);assert.deepEqual(p.messagesToSummarize,[prior,owner]);
  for(const id of [undefined,'other','result','owner'])assert.equal(keepPendingTogether(p,session,id),p);
  entries[2].sourceEntry.type='compaction';assert.equal(keepPendingTogether(p,session,'call'),p);
  entries[2].sourceEntry.type='custom_message';entries[2].messages=[{...custom,content:'Changed'}];
  assert.equal(keepPendingTogether(p,session,'call'),p);entries[2].messages=[custom];
  entries[4].messages=[{...result,content:'edited'}];assert.equal(keepPendingTogether(p,session,'call'),p);
});
test('summary: neither provider nor host retries may bypass a validated quota refusal',async()=>{
  const {compactOnRoute}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096};
  for(const adapter of [false,true]){
    let issued=0, streams=0;const refusals:number[]=[];
    const result=compactOnRoute({model:model as any,
      preparation:{messagesToSummarize:[{role:'user',content:'No repeat.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      retry:{enabled:true,maxRetries:1,baseDelayMs:1,provider:{maxRetries:Number(adapter)}} as any,
      onAccountRefusal:status=>{refusals.push(status);},check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),
      async stream(m,c,o){
        streams++;let errorMessage='429 Usage limit reached.';const saved=globalThis.fetch;
        try{
          globalThis.fetch=async()=>{issued++;return new Response(errorMessage,{status:429,headers:{'retry-after':'900'}});};
          const res=await o.fetch('http://127.0.0.1:1',{method:'POST'});
          assert.equal(res.status,429);assert.equal(res.headers.get('retry-after'),'900');
          try{await o.onResponse?.({status:res.status},m);}catch(e){errorMessage=(e as Error).message;}
          if(adapter)await assert.rejects(o.fetch('http://127.0.0.1:1',{method:'POST'}));
        }finally{globalThis.fetch=saved;}
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,stopReason:'error',content:[],errorMessage})};
      }});
    await assert.rejects(result,/429.*usage limit/i);
    assert.equal(issued,1);assert.equal(streams,1);assert.deepEqual(refusals,[429]);
  }
});
test('summary: a confirmed 429 retains the actual retry window, not rounded SDK prose',async()=>{
  const {compactOnRoute,SummaryRefusal}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'http://127.0.0.1:1'};
  const quota='You have hit your ChatGPT usage limit.';
  for(const exactResponse of [false,true])for(const variant of ['long-header','long-relative','absolute','calendar','absent','conflict','unconfirmed']){
    const receipts:[number,number?][]=[];const start=Date.now(),at=Math.ceil(start/1000)+28820;
    const attempt=compactOnRoute({model:model as any,exactResponse,
      preparation:{messagesToSummarize:[{role:'user',content:'No replay.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),retry:{enabled:false} as any,
      onAccountRefusal:(code,until?:number)=>{receipts.push([code,until]);},
      async stream(m,c,o){
        const payload={model:m.id,max_output_tokens:o.maxTokens};await o.onPayload(payload,m);
        const saved=globalThis.fetch;const headers=new Headers();
        if(variant!=='absent')headers.set('Retry-After',variant==='calendar'?new Date(at*1000).toUTCString():variant==='long-header'?'32400':'900');
        const error={code:variant==='conflict'?'access_denied':'usage_limit_reached',message:'quota exceeded',
          ...(variant.startsWith('long')?{resets_in_seconds:31200}:{}),...(variant==='absolute'?{resets_at:at}:{})};
        try{
          globalThis.fetch=async()=>new Response(JSON.stringify({error}),{status:429,headers});
          const res=await o.fetch(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});
          assert.deepEqual(await res.json(),{error});await o.onResponse?.({status:res.status},m);
        }finally{globalThis.fetch=saved;}
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,
          content:[],stopReason:'error',errorMessage:variant==='unconfirmed'?'connection lost':quota})};
      }});
    const ok=!['conflict','unconfirmed'].includes(variant);
    await assert.rejects(attempt,(e:Error)=>!ok?!(e instanceof SummaryRefusal):(e instanceof SummaryRefusal)===exactResponse&&e.message.includes(quota));
    if(!ok){assert.deepEqual(receipts,[]);continue;}
    assert.deepEqual(receipts.map(([code])=>code),[429]);const until=receipts[0][1];
    if(variant==='absent')assert.equal(until,undefined);
    else if(variant.startsWith('long')){
      const delay=variant==='long-header'?32400000:31200000;
      assert.ok(typeof until==='number'&&until>=start+delay&&until<=Date.now()+delay,variant);
    }else assert.equal(until,at*1000,variant);
  }
});
test('summary: normalized Codex quota cannot overrule a contradictory HTTP body',async()=>{
  const {compactOnRoute,SummaryRefusal}=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096,baseUrl:'http://127.0.0.1:1'};
  const quota='You have hit your ChatGPT usage limit.';
  const good=JSON.stringify({error:{type:'usage_limit_reached',message:'quota exceeded'}});
  for(const exactResponse of [false,true])for(const [status,body] of [
    [429,good],[403,good],[429,'{"error":{"code":"access_denied","code":"usage_limit_reached"}}'],
    [400,'{"error":{"code":"access_denied","message":"400 maximum context length exceeded"}}'],
    [402,'{"error":{"code":"access_denied","message":"402 Payment Required"}}'],
    [413,'{"error":{"code":"access_denied","message":"413 maximum context length exceeded"}}'],
    [429,'{"error":{}}'],[429,good+' '.repeat(4096)],
    [429,good.replace('quota exceeded','connection lost')],
    [429,good.replace('quota exceeded','This content was flagged for possible cybersecurity risk.')],
  ] as const){
    let calls=0;
    const attempt=compactOnRoute({model:model as any,exactResponse,
      preparation:{messagesToSummarize:[{role:'user',content:'No replay.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:9000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),retry:{enabled:false} as any,
      async stream(m,c,o){
        const payload={model:m.id,max_output_tokens:o.maxTokens};await o.onPayload(payload,m);
        const saved=globalThis.fetch;
        try{
          globalThis.fetch=async()=>{calls++;return new Response(body,{status});};
          const res=await (o.fetch??globalThis.fetch)(model.baseUrl+'/codex/responses',{method:'POST',body:JSON.stringify(payload)});
          assert.equal(await res.text(),body);await o.onResponse?.({status:res.status},m);
        }finally{globalThis.fetch=saved;}
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,timestamp:1,
          content:[],stopReason:'error',errorMessage:[400,402,413].includes(status)?JSON.parse(body).error.message:quota})};
      }});
    await assert.rejects(attempt,(e:Error)=>status===429&&body===good ? (e instanceof SummaryRefusal)===exactResponse&&e.message.includes(quota)
      : !(e instanceof SummaryRefusal)&&/recovery:conflicting_response|flagged for possible cybersecurity risk/i.test(e.message));
    assert.equal(calls,1);
  }
});
test('summary: no HTTP rejection can be inferred from a thrown request or accepted error stream',async()=>{
  const {codexSummaryHttp}=await import('../recovery-semantic.ts');
  for(const status of [0,200])for(const text of ['You have hit your ChatGPT usage limit.','402 Payment Required','maximum context length exceeded']){
    let issued=0;
    const guard=codexSummaryHttp(AbortSignal.timeout(2500),async()=>{
      issued++;
      if(status===0)throw new Error(text);
      return new Response('event: response.failed',{status});
    });
    await guard.fetch('http://127.0.0.1:1').catch(()=>{});
    assert.throws(()=>guard.check(text),/recovery:conflicting_response/);
    assert.equal(issued,1);
  }
});
test('summary: a quoted local veto cannot turn a submitted Codex request into an unsent one',async()=>{
  const {codexSummaryHttp}=await import('../recovery-semantic.ts');
  for(const status of [0,200])for(const text of ['recovery:serialized_request_budget','Error: recovery:serialized_request_budget','exceeded_current_quota_error']){
    let issued=0;
    const guard=codexSummaryHttp(AbortSignal.timeout(3000),async()=>{
      issued++;
      if(!status)throw Error(text);
      return new Response('event: response.failed',{status});
    });
    await guard.fetch('http://127.0.0.1:1').catch(()=>{});
    assert.throws(()=>guard.check(text),/recovery:conflicting_response/);
    assert.equal(issued,1);
  }
});
test('summary: preserve a local serialized limit through adapter error normalization',async()=>{
  const api=await import('../recovery-semantic.ts');
  const model={provider:'example',id:'test',api:'openai-codex-responses',contextWindow:128000,maxTokens:4096};
  for(const normalized of [false,true]){
    let attempted=0,admissions=0;
    const result=api.compactOnRoute({model:model as any,
      preparation:{messagesToSummarize:[{role:'user',content:'Keep edits.',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
        firstKeptEntryId:'keep',tokensBefore:8000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{timeoutMs:3000}} as any,
      check:()=>{},onStep:()=>{},signal:AbortSignal.timeout(5000),retry:{enabled:true,maxRetries:1,baseDelayMs:1},
      async stream(m,c,o){
        admissions++;
        try{await o.onPayload({model:m.id,max_output_tokens:o.maxTokens,input:'z'.repeat(800000)},m);attempted++;}
        catch(e){if(!normalized)throw e;}
        return {result:async()=>({role:'assistant',provider:m.provider,model:m.id,api:m.api,content:[],stopReason:'error',
          errorMessage:'recovery:serialized_request_budget'})};
      }});
    await assert.rejects(result,(e:Error)=>e.message==='recovery:serialized_request_budget'&&e.constructor===api.SerializedRequestLimit);
    assert.equal(admissions,1);assert.equal(attempted,0);
  }
});
test('pressure: normalized availability alone never validates malformed Codex windows',async()=>{
  const {parseCodexUsageBody,parseCodexUsageHeaders,mergeUsageSnapshot}=await import('../usage.ts');
  const prior=process.env.PI_ADAPTIVE_POOLS,provider='openai-codex-account-2',now=Date.UTC(2026,11,26);
  const primary={used_percent:5.25,reset_at:now/1000+240,limit_window_seconds:18000};
  const raw=(patch:object={})=>parseCodexUsageBody(provider,{rate_limit:{allowed:true,primary_window:primary,...patch}},now,'fixture');
  try{
    delete process.env.PI_ADAPTIVE_POOLS;
    const original=raw();assert.ok(original);assert.ok(!('pressureWindows' in original));
    process.env.PI_ADAPTIVE_POOLS='1';
    const clean=raw();assert.equal(clean?.pressureWindows,1);
    assert.equal(raw({secondary_window:{...primary,used_percent:0}})?.pressureWindows,2);
    assert.equal(raw({allowed:false})?.pressureWindows,undefined);
    assert.equal(raw({limit_reached:true})?.pressureWindows,undefined);
    for(const value of [null,[],{}, {used_percent:100}, {...primary,used_percent:-1}, {...primary,used_percent:100},
      {...primary,used_percent:'0x1'}, {...primary,used_percent:Infinity}, {...primary,resets_at:primary.reset_at+3},
      {...primary,utilization:100}, {...primary,limit_window_seconds:0}, {...primary,limit_window_seconds:{toString:1}}, {...primary,reset_at:now-1}]){
      const ordinary=raw({primary_window:value});
      assert.equal(ordinary?.serviceable,true); // regular rotation is unchanged
      assert.equal(ordinary?.pressureWindows,undefined);
      assert.equal(raw({secondary_window:value})?.pressureWindows,undefined);
    }
    for(const bad of [{limit_reached:'true'},{primary_window:undefined},{tertiary_window:primary}])
      assert.equal(raw(bad)?.pressureWindows,undefined);
    const header=parseCodexUsageHeaders(provider,{'x-codex-primary-used-percent':'2','x-codex-primary-reset-at':String(now+50000)},now,'fixture');
    assert.ok(header);assert.equal(mergeUsageSnapshot(clean,header).pressureWindows,undefined);
    assert.equal(mergeUsageSnapshot(clean,original).pressureWindows,undefined);
    const {pressureWindows,pressureSince,...ordinary}=clean!;assert.equal(pressureSince,now);assert.deepEqual(ordinary,original);
  }finally{if(prior===undefined)delete process.env.PI_ADAPTIVE_POOLS;else process.env.PI_ADAPTIVE_POOLS=prior;}
});
test('optional pressure ages from request start; ordinary Codex usage and availability still refer to receipt',async()=>{
  const {fetchUsageSnapshot}=await import('../usage.ts');
  const prior=process.env.PI_ADAPTIVE_POOLS;
  try {
    process.env.PI_ADAPTIVE_POOLS='1';
    for(const kind of ['valid','foreign','redirect','wrong-source','overlong','conflict','partial','different-period']){
      let entered=0;
      const sample=await fetchUsageSnapshot('openai-codex',{type:'oauth',access:'synthetic',accountId:'scope'}, {
        credentialHash:'fixture',fetchImpl:async(url)=>{
          entered=Date.now();
          const w={used_percent:23,reset_at:entered+60000,limit_window_seconds:kind==='overlong'?10:18000,
            ...(kind==='conflict'?{reset_after_seconds:-1}:kind==='different-period'?{reset_after_seconds:9000}:{})};
          const response=Response.json({account_id:kind==='foreign'?'unrelated':'scope',rate_limit:{allowed:true,primary_window:w}},
            {status:kind==='partial'?206:200});
          Object.defineProperties(response,{url:{value:kind==='wrong-source'?'https://wrong.invalid':String(url)},redirected:{value:kind==='redirect'}});
          return response;
        }});
      assert.equal(sample.serviceable,true);assert.equal(sample.primary?.usedPercent,23);assert.ok(sample.fetchedAt>=entered);
      if(kind==='valid')assert.ok(Number.isSafeInteger(sample.pressureSince)&&sample.pressureSince!<=entered);
      else {assert.equal(sample.pressureSince,undefined,kind);assert.equal(sample.pressureWindows,undefined,kind);}
    }
  }finally{if(prior===undefined)delete process.env.PI_ADAPTIVE_POOLS;else process.env.PI_ADAPTIVE_POOLS=prior;}
});
test('distinct known non-foreground pools, freshest safe common evidence, not provider aliases',()=>{
  const now=60000;
  const row = {pool:'B',asOf:now-33,ready:true};
  const count=(...items:any[])=>sparePools('A',items,now,false);
  assert.deepEqual(count(row,row,{...row,pool:'A'}),{asOf:now-33,free:1,busy:false});
  assert.equal(count(row,{...row,pool:'C'}).free,2);
  assert.equal(count(row,{...row,ready:false}).free,0);
  for(const delta of [{pool:''},{pool:undefined},{ready:false},{asOf:now-5001},{asOf:now+1},{asOf:NaN}]) assert.equal(count({...row,...delta}).free,0);
  assert.equal(sparePools(undefined,[row],now,false).free,0);
  assert.deepEqual(sparePools('A',[row],now,true),{asOf:now,free:0,busy:true});
});
test('aliases join transitively, regardless of ordering; opaque credentials cannot create a pool',()=>{
  const entries = [
    {provider:'primary', identity:'membership:1', links:['account:A']},
    {provider:'next', identity:'account:A', links:['user:B']},
    {provider:'last', identity:'user:B', links:['membership:2']},
    {provider:'opaque', identity:undefined, links:['credential:C']},
    {provider:'other', identity:'account:D', links:[]},
  ];
  for (const rows of [entries, [...entries].reverse()]) {
    const groups=linkedPools(rows);
    assert.ok(groups.has('primary'));
    assert.equal(groups.get('primary'),groups.get('last'));
    assert.equal(groups.get('next'),groups.get('last'));
    assert.notEqual(groups.get('other'),groups.get('last'));
    assert.equal(groups.has('opaque'),false);
    const collision = linkedPools([...rows,{provider:'alias',identity:'membership:2',links:['credential:C']}]);
    assert.deepEqual([...collision.keys()],['other']);
  }
});
