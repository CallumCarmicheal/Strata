import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveVram, supportsVramRecheck } from '../server/native-vram-live.mjs';

const card={index:0,vram_gb:24};
function metrics(free){
 return {engine:{vram_idle_resize:true,vram_elastic:1},hardware:{gpu_mem_total:24*1024**3,gpu_mem_used:24*1024**3-free*1024**2}};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('live requests use the startup ceiling and convert a zero target into maximum reserve',async()=>{
 const calls=[];
 const live=createLiveVram({maxGiB:12,card,changed:()=>{},resize:async body=>{
  calls.push(body);
  return {status:'ok',vram_free_mib:body.reserve_mib};
 }});
 assert.throws(()=>live.request(13),/0 to 12 GiB/);
 live.request(8);
 assert.equal(live.state().pendingGiB,8);
 await settle();
 live.request(12);
 await settle();
 live.request(0);
 await settle();
 assert.deepEqual(calls.map(x=>x.reserve_mib),[16384,12288,24576]);
 assert.ok(calls.every(x=>x.wait_for_idle));
 assert.equal(live.state().appliedGiB,0);
});

test('pressure queues shedding once, ignores a cleared condition and does not grow the cache again automatically',async()=>{
 const calls=[];
 const live=createLiveVram({maxGiB:12,card,changed:()=>{},resize:async body=>{
  calls.push(body);
  return calls.length===1?{status:'skipped',reason:'GPU pressure cleared'}:{status:'ok',vram_free_mib:17000};
 }});
 live.poll(metrics(1500));
 live.poll(metrics(1500));
 await settle();
 assert.equal(calls.length,1);
 assert.equal(live.state().appliedGiB,12);
 live.poll(metrics(1000));
 await settle();
 assert.deepEqual(calls[1],{reserve_mib:24576,wait_for_idle:true,below_free_mib:2048});
 assert.equal(live.state().appliedGiB,0);
 assert.equal(live.state().source,'pressure');
 assert.equal(live.state().reserveMet,false);
 live.poll(metrics(10000));
 assert.equal(calls.length,2);
});

test('a recheck grows toward the load ceiling after pressure, with one operation pending',async()=>{
 const calls=[];
 const live=createLiveVram({maxGiB:14.5,card,changed:()=>{},resize:async body=>{
  calls.push(body);
  if(calls.length===1)return {status:'ok',vram_free_mib:16000};
  if(calls.length===2)return {status:'skipped',reason:'not enough free VRAM'};
  return {status:'ok',grew:true,vram_free_mib:2700,expert_slots:1500,expert_slots_full:2038};
 }});
 assert.equal(supportsVramRecheck(metrics(5120)),false);
 const ready=metrics(5120);
 ready.engine.vram_grow_only=1;
 assert.equal(supportsVramRecheck(ready),true);
 live.poll(metrics(1500));
 await settle();
 assert.equal(live.state().appliedGiB,0);
 live.request(undefined,true);
 assert.equal(live.state().pendingGiB,14.5);
 assert.throws(()=>live.request(undefined,true),/already queued/);
 await settle();
 assert.equal(live.state().recheckResult,'no-room');
 assert.equal(live.state().appliedGiB,0);
 live.request(undefined,true);
 await settle();
 assert.deepEqual(calls[2],{reserve_mib:9728,wait_for_idle:true,grow_only:true});
 assert.equal(live.state().appliedGiB,14.5);
 assert.equal(live.state().recheckResult,'grew');
 assert.equal(live.state().reserveMet,null);
});
