import test from 'node:test';
import assert from 'node:assert/strict';
import {assertChannelKeyScope,planChannelKeyBindings} from './channel-key-binding.js';
const identified=(pairs)=>({ok:true,channels:pairs.map(([channelId,tokenId])=>({channelId,slots:[{state:'identified',matches:[{stationId:'up',tokenId}]}]}))});
const rule=(id,tokenId,ids)=>({id,upstreamStationId:'up',tokenId,channels:ids.map(channelId=>({channelId}))});
test('选错 Key、缺来源、旧快照均不接受；正确整组才通过',()=>{
 const data=identified([[1,335],[22,335],[42,334]]);
 assert.throws(()=>assertChannelKeyScope(data,{stationId:'up',tokenId:334},[1]),{code:'SOURCE_BINDING_UNCONFIRMED'});
 assert.throws(()=>assertChannelKeyScope(data,{stationId:'up',tokenId:335},[22]),{code:'COST_COVERAGE_UNKNOWN'});
 assert.throws(()=>assertChannelKeyScope({...data,stale:true},{stationId:'up',tokenId:335},[1,22]),{code:'SOURCE_BINDING_UNCONFIRMED'});
 assert.doesNotThrow(()=>assertChannelKeyScope(data,{stationId:'up',tokenId:335},[1,22]));
});
test('复现渠道1错归334：自动移入335，334其余渠道保留；未开启的新Key不启动',()=>{
 const rules=[rule('old',334,[1,42]),rule('target',335,[22])];
 const plan=planChannelKeyBindings(rules,identified([[1,335],[22,335],[41,334],[42,334],[56,788]]),[1]);
 assert.equal(plan.changed,true);
 assert.deepEqual(plan.groups.map(g=>[g.ref.tokenId,g.channelIds]).sort((a,b)=>a[0]-b[0]),[[334,[41,42]],[335,[1,22]]]);
 assert.equal(plan.affected.length,2);
});
test('重新绑定已有Key并入现有整组，不报占用，也不遗漏另一渠道',()=>{
 const plan=planChannelKeyBindings([rule('target',335,[22])],identified([[1,335],[22,335]]),[1]);
 assert.equal(plan.changed,true);assert.deepEqual(plan.groups.map(g=>g.channelIds),[[1,22]]);
});
test('整组内部换Key时按实际配置拆组，其余渠道不会一起换错',()=>{
 const plan=planChannelKeyBindings([rule('group',335,[1,22])],identified([[1,334],[22,335],[42,334]]),[1]);
 assert.deepEqual(plan.groups.map(g=>[g.ref.tokenId,g.channelIds]),[[334,[1,42]],[335,[22]]]);
});
test('未核实的组不沿用旧关系；相同关系重复提交不创建新版本',()=>{
 const rules=[rule('group',335,[1,22])];
 assert.throws(()=>planChannelKeyBindings(rules,identified([[1,335]]),[1]),{code:'SOURCE_BINDING_UNCONFIRMED'});
 assert.equal(planChannelKeyBindings(rules,identified([[22,335],[1,335]]),[1]).changed,false);
});
test("两个已有渠道互换 Key 时同时释放原来的两个组", () => {
  const plan = planChannelKeyBindings([rule("a", 9, [1]), rule("b", 20, [2])], identified([[1, 20], [2, 9]]), [1]);
  assert.deepEqual(plan.affected.map((group) => group.id).sort(), ["a", "b"]);
  assert.deepEqual(plan.groups.map((group) => [group.ref.tokenId, group.channelIds]), [[20, [1]], [9, [2]]]);
});
