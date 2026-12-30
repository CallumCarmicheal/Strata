const PRESSURE_FREE_MIB = 2048;
const RECOVERED_FREE_MIB = 3072;
const MIB = 1024 ** 2;

export const supportsLiveVram = metrics => metrics?.engine?.vram_idle_resize === true && [1, '1', true].includes(metrics.engine.vram_elastic);
export const supportsVramRecheck = metrics => supportsLiveVram(metrics) && [1, '1', true].includes(metrics.engine.vram_grow_only);

function freeMiB(hardware, index) {
 const gpus=hardware?.gpus;
 const card=gpus?.length===1?gpus[0]:gpus?.find(gpu=>gpu.index===index);
 const total=card?.mem_total??(!gpus?.length?hardware?.gpu_mem_total:undefined);
 const used=card?.mem_used??(!gpus?.length?hardware?.gpu_mem_used:undefined);
 return Number.isFinite(total)&&total>0&&Number.isFinite(used)&&used>=0?Math.max(0,(total-used)/MIB):null;
}

/** Hold one resize at a time. Automatically shed under pressure, then wait for the user to request a grow. */
export function createLiveVram({maxGiB,card,resize,changed}) {
 const controller=new AbortController();
 let appliedGiB=maxGiB,pendingGiB=null,pressure=false,source='startup',error=null,freeAfterMiB=null,reserveMet=null,recheckResult=null;

 async function apply(targetGiB,mode) {
  const automatic=mode==='pressure';
  const recheck=mode==='recheck';
  pendingGiB=targetGiB;
  error=null;
  recheckResult=null;
  if(recheck)reserveMet=null;
  changed();
  // The endpoint takes memory to keep free: 0 GiB for Strata asks to free as much cache as possible.
  const reserveMiB=Math.max(0,Math.ceil(card.vram_gb*1024)-Math.floor(targetGiB*1024));
  try{
   const result=await resize({reserve_mib:reserveMiB,wait_for_idle:true,
    ...(automatic?{below_free_mib:PRESSURE_FREE_MIB}:recheck?{grow_only:true}:{})},controller.signal);
   if(result?.status==='skipped'&&automatic){
    if(result.reason==='GPU pressure cleared')pressure=false;
    return;
   }
   if(result?.status==='skipped'&&recheck){
    recheckResult=result.reason==='VRAM reading unavailable'?'unavailable':'no-room';
    return;
   }
   if(result?.status!=='ok')throw new Error('The engine did not report a live VRAM change.');
   appliedGiB=targetGiB;
   source=mode;
   freeAfterMiB=Number.isFinite(result.vram_free_mib)?result.vram_free_mib:null;
   if(recheck){
    if(result.grew)pressure=false;
    recheckResult=result.grew?'grew':result.expert_slots===result.expert_slots_full?'full':'no-room';
   }else{
    reserveMet=freeAfterMiB===null?null:freeAfterMiB>=reserveMiB;
   }
  }catch(failure){
   if(!controller.signal.aborted){
    error=failure.message;
    if(automatic&&failure.status===409)pressure=false;
   }
  }finally{
   pendingGiB=null;
   if(!controller.signal.aborted)changed();
  }
 }

 function request(targetGiB,recheck=false) {
  if(recheck)targetGiB=maxGiB;
  if(typeof targetGiB!=='number'||!Number.isFinite(targetGiB)||targetGiB<0||targetGiB>maxGiB){
   throw new Error(`Choose a live VRAM target from 0 to ${maxGiB} GiB.`);
  }
  if(pendingGiB!==null)throw new Error('A VRAM adjustment is already queued.');
  void apply(targetGiB,recheck?'recheck':'manual');
 }

 function poll(metrics) {
  if(controller.signal.aborted||!supportsLiveVram(metrics))return;
  const free=freeMiB(metrics.hardware,card.index);
  if(free===null)return;
  if(free>=RECOVERED_FREE_MIB)pressure=false;
  if(free>PRESSURE_FREE_MIB||pressure||appliedGiB===0||pendingGiB!==null)return;
  pressure=true;
  void apply(0,'pressure');
 }

 return {request,poll,close:()=>controller.abort(),state:()=>({appliedGiB,pendingGiB,source,error,freeAfterMiB,reserveMet,recheckResult})};
}
