const key='dm.z33.parts.v1'+(window.raceScope||'');
const direct={
 'D1060-CD00C':'https://parts.nissanusa.com/parts/nissan-disc-brake-pad-set-d1060cd00c',
 'D4060-CD00B':'https://parts.nissanusa.com/parts/nissan-disc-brake-pad-set-d4060cd00b',
 '40206-CD005':'https://parts.nissanusa.com/parts/nissan-disc-brake-rotor-40206cd005',
 'CBE-350Z-G35-D-T2':'https://shop.redline360.com/products/dna-exhaust-nissan-350z-g35-03-09-catback-stainless-or-burnt-tip',
 'GSP26-8UAS2':'https://www.z1motorsports.com/nfs/tein/tein-street-basis-coilovers-350z-g35-p-5401.html'
};
function url(pn){return direct[pn]||'https://parts.nissanusa.com/search?search_str='+encodeURIComponent(pn)}
export function element(tag,parent,text,cls=''){
 const el=document.createElement(tag);el.className=cls;el.textContent=text;parent.append(el);return el;
}
function btn(parent,text,fn,cls=''){
 const b=element('button',parent,text,cls);b.type='button';b.onclick=fn;return b;
}
export function vendor(host,pn){
 const a=element('a',host,direct[pn]?'View supplier':'Search Nissan','supplier');
 a.href=url(pn);a.target='_blank';a.rel='noopener noreferrer';
}
export function orders(panel,records){
 const parts=new Map(records.filter(r=>r.pn).map(r=>[r.pn,r.title]));
 let saved=true,list=new Map();
 try{
  for(const [p,q] of JSON.parse(localStorage.getItem(key)||'[]'))if(parts.has(p)&&Number.isInteger(q)&&q>0&&q<=999)list.set(p,q);
 }catch{saved=false}
 const dialog=element('dialog',panel,'','order-sheet');
 const bar=element('div',panel,'','order-bar');panel.prepend(bar);
 const launch=btn(bar,'',()=>{render();dialog.showModal()},'list-open');
 function count(){launch.textContent='Parts list ('+list.size+')'}
 function persist(){
  try{localStorage.setItem(key,JSON.stringify([...list]));saved=true}catch{saved=false}
  count();
 }
 function csv(){
  const rows=[['Part number','Part','Order quantity','Supplier lookup'],...[...list].map(([p,q])=>[p,parts.get(p),q,url(p)])];
  const data=rows.map(row=>row.map(s=>'"'+String(s).replaceAll('"','""')+'"').join(',')).join('\r\n');
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([data],{type:'text/csv'}));a.download='DM-Racing-Parts.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
 }
 function render(){
  dialog.replaceChildren();const top=element('div',dialog,'','order-top');
  element('h2',top,'Parts list');btn(top,'Done',()=>dialog.close());
  element('p',dialog,saved?'Saved on this browser. Check VIN, fitment and kit contents before ordering.':'Storage unavailable. Export your list before closing this page.');
  if(!list.size)element('p',dialog,'Choose a part in Overview to start a list.');
  for(const [p,q] of list){
   const row=element('section',dialog,'','order-row');
   element('strong',row,p);element('div',row,parts.get(p));
   const line=element('div',row,'','qty');
   const change=n=>{list.set(p,n);persist();render()};
   const minus=btn(line,'−',()=>change(q-1));minus.disabled=q<=1;minus.ariaLabel='Decrease '+p;
   element('b',line,q);
   const plus=btn(line,'+',()=>change(q+1));plus.disabled=q>=999;plus.ariaLabel='Increase '+p;
   btn(line,'Remove',()=>{list.delete(p);persist();render()});
   vendor(row,p);
  }
  if(list.size)btn(dialog,'Export CSV',csv,'primary');
 }
 count();
 return pn=>{
  if(!list.has(pn)){list.set(pn,1);persist()}
  render();dialog.showModal();
 };
}
