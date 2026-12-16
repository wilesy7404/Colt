// Partition disconnected runs along the largest clear gap. Do not move the parts.
export function clusters(records) {
 if(records.length<2)return [records];
 let split=null,best=0;
 for(const axis of ['x','y','z']){
  const sorted=[...records].sort((a,b)=>a.box.min[axis]-b.box.min[axis]);
  const span=Math.max(...sorted.map(r=>r.box.max[axis]))-sorted[0].box.min[axis];
  let hi=sorted[0].box.max[axis];
  for(let i=1;i<sorted.length;i++){
   const gap=sorted[i].box.min[axis]-hi;
   if(gap>Math.max(.035,span*.16,best)){
    best=gap;split=[sorted.slice(0,i),sorted.slice(i)];
   }
   hi=Math.max(hi,sorted[i].box.max[axis]);
  }
 }
 return split?split.flatMap(clusters):[records];
}
export const sections=['Complete kit','Inlets & flex pipes','Resonators','Midpipes','Mufflers & tips','Gaskets','Bolts & nuts'];
export const joints=['Inlet','Flex to resonator','Resonator to midpipe','Midpipe to muffler'];
export function sectionOf(r){
 if(r.family!=='DNA cat-back')return 0;
 return r.hardware==='Gaskets'?5:r.hardware==='Fasteners'?6:r.section;
}
