import test from 'node:test';
import assert from 'node:assert/strict';
import {createReconciliationModule} from './reconciliation.js';
import {verifyChannelKeyScope} from './key-binding.js';
import {MemoryReconciliationRepository} from './test-support/reconciliation-memory-repository.js';
import {canonicalBillingKey} from '../lib/reconciliation-scope-policy.js';
import {resetOwnSelfShare} from '../lib/providers.js';
const snapshot=pairs=>({ok:true,etag:'"source-proof"',confirmedAtMs:1700000000000,channels:pairs.map(([channelId,tokenId])=>({channelId,slots:[{state:'identified',matches:[{stationId:'up',tokenId,via:'fingerprint'}]}]}))});
async function fixture(t,pairs,rules){
 resetOwnSelfShare();
 const stations=[{id:'own',isOwn:true,type:'newapi',baseUrl:'https://binding-own.test',accessToken:'admin'},{id:'up',type:'newapi',baseUrl:'https://binding-up.test',accessToken:'pat',accountUse:'only_mine'}];
 const state={snapshot:snapshot(pairs)};
 t.mock.method(globalThis,'fetch',async input=>{
  const u=new URL(input),tokens=[334,335,367].map(id=>({id,user_id:1,name:'key-'+id,status:1,group:'g'}));
  if(u.pathname==='/api/status')return Response.json({success:true,data:{quota_per_unit:500000}});
  if(u.pathname==='/api/user/self')return Response.json({success:true,data:{id:1,role:100}});
  if(u.pathname==='/api/user/self/groups')return Response.json({success:true,data:{g:{ratio:1}}});
  if(u.pathname==='/api/token/')return Response.json({success:true,data:{total:tokens.length,items:tokens}});
  if(u.pathname==='/api/channel/')return Response.json({success:true,data:{total:pairs.length,items:pairs.map(([id])=>({id,name:'channel-'+id,status:1,base_url:'https://binding-up.test'}))}});
  throw Error('unexpected '+u.pathname);
 });
 const repository=new MemoryReconciliationRepository();
 for(const [tokenId,ids]of rules)await repository.createRule({upstreamStationId:'up',ownStationId:'own',tokenId,tokenName:'key-'+tokenId,fixedGroup:'g',timezone:'Asia/Shanghai',enabled:true,billingPolicy:'immediate',canonicalKey:canonicalBillingKey(stations[1],{accountId:'1'},tokenId),costCoverage:'complete',coverageDeclaration:{answer:'none'},channels:ids.map(channelId=>({channelId,name:'channel-'+channelId}))});
 const rt={pool:{query:async()=>[[]]},store:{list:()=>stations,get:id=>stations.find(s=>s.id===id),settings:{}}};
 const module=createReconciliationModule(rt,{repository,ownLogIngest:false,identifyKeyBindings:async()=>state.snapshot});
 return{rt,module,repository,state};
}
test('未接通实际Key读取时不能保存绑定依据',async()=>{
 await assert.rejects(verifyChannelKeyScope({},{id:'own'},{stationId:'up',tokenId:335},[1]),{code:'SOURCE_BINDING_UNCONFIRMED'});
});
test('错选已有Key不写数据；正确重绑合并整组并保存来源',async t=>{
 const f=await fixture(t,[[1,335],[22,335]],[[334,[1]],[335,[22]]]);
 await assert.rejects(f.module.rebindCurrentKey({ownStationId:'own',channelId:1,upstreamStationId:'up',tokenId:334}),{code:'CHANNEL_KEY_MISMATCH'});
 assert.equal((await f.repository.listRules()).length,2);
 const result=await f.module.rebindCurrentKey({ownStationId:'own',channelId:1,upstreamStationId:'up',tokenId:335});
 const rules=await f.repository.listRules();assert.equal(rules.length,1);assert.equal(rules[0].id,result.ruleId);
 assert.equal(rules[0].tokenId,335);assert.deepEqual(rules[0].channels.map(c=>c.channelId).sort((a,b)=>a-b),[1,22]);
 assert.deepEqual(rules[0].keyVerification.channelIds,[1,22]);assert.equal(rules[0].keyVerification.source,'own_channel_keys');
 assert.equal((await f.repository.listRules({includeArchived:true})).filter(r=>r.archivedAt).length,2);
 const again=await f.module.rebindCurrentKey({ownStationId:'own',channelId:1,tokenId:335});assert.equal(again.changed,false);
});
test('拆组只移动实际换Key的渠道，其余渠道仍归原Key',async t=>{
 const f=await fixture(t,[[1,334],[22,335],[42,334]],[[335,[1,22]],[334,[42]]]);
 await f.module.rebindCurrentKey({ownStationId:'own',channelId:1,tokenId:334});
 const rules=await f.repository.listRules();
 assert.deepEqual(rules.map(r=>[r.tokenId,r.channels.map(c=>c.channelId).sort((a,b)=>a-b)]).sort((a,b)=>a[0]-b[0]),[[334,[1,42]],[335,[22]]]);
});
test('实际Key读取失败时透传具体原因且保留原关系，不能提交旧猜测',async t=>{
 const f=await fixture(t,[[1,335]],[[334,[1]]]);f.state.snapshot={ok:false,code:'KEY_AGENT_UNAVAILABLE'};
 await assert.rejects(f.module.rebindCurrentKey({ownStationId:'own',channelId:1,tokenId:335}),{code:'KEY_AGENT_UNAVAILABLE'});
 f.state.snapshot={ok:false,code:'KEY_AGENT_UNAUTHORIZED'};
 await assert.rejects(f.module.rebindCurrentKey({ownStationId:'own',channelId:1,tokenId:335}),{code:'KEY_AGENT_UNAUTHORIZED'});
 f.state.snapshot={ok:true,stale:false,channels:[{channelId:1,slots:[{state:'ambiguous',matches:[]}]}],revealIssues:[{upstreamStationId:'up',code:'KEY_REVEAL_DENIED',channelIds:[1]}]};
 await assert.rejects(f.module.rebindCurrentKey({ownStationId:'own',channelId:1,tokenId:335}),{code:'KEY_REVEAL_DENIED'});
 assert.equal((await f.repository.listRules())[0].tokenId,334);
});
