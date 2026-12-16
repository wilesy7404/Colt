import {measuredHistory} from './pit.js';
import {element as el} from './orders.js';
const motul='Motul · confirm the exact product and DOT grade on the bottle.';
const fluids={
 Brakes:[['Brake fluid',motul]],
 Engine:[['Engine oil','NISMO · Nissan prefers SAE 5W-30 for the stock VQ35DE. Confirm the race fill.'],['Coolant','Confirm the team mix and event rules.']],
 Transmission:[['Clutch fluid',motul],['Gearbox oil','Confirm the installed 6MT fluid.']],
 Drivetrain:[['Differential oil','Confirm the team fill for the R200V.']],
 Steering:[['Power steering fluid','Confirm the team fill.']],
 Fuel:[['Race fuel','Confirm fuel type with the team.']]
};
const key='dm.z33.track.history.v1'+(window.raceScope||'');
function read(){const rows=JSON.parse(localStorage.getItem(key)||'[]');return rows.sort((a,b)=>b.date.localeCompare(a.date))}
function historyRows(){return [...read(),...measuredHistory()].sort((a,b)=>b.date.localeCompare(a.date))}
function btn(host,title,fn){
 const b=el('button',host,title,'logBtn');b.type='button';b.onclick=fn;return b;
}
function form(host,sys,title,where,refresh){
 const dlg=el('dialog',document.body,'','order-sheet logForm');
 dlg.onclose=()=>dlg.remove();
 const f=el('form',dlg,'');
 const bar=el('div',f,'','order-top');el('h2',bar,'Log service');btn(bar,'Cancel',()=>dlg.close());
 el('p',f,[sys,title,where].filter(Boolean).join(' · '));
 const field=(label,type='text')=>{
  const l=el('label',f,label);const input=el('input',l,'');input.type=type;input.maxLength=300;return input;
 };
 const date=field('Service date','date'),now=new Date();
 date.value=date.max=new Date(now-now.getTimezoneOffset()*60000).toISOString().slice(0,10);date.required=true;
 const action=el('select',el('label',f,'Work performed'),'');
 for(const a of ['Inspected','Replaced','Changed fluid','Topped up','Repaired'])el('option',action,a);
 const mm=title==='Brake pads'?['Inner pad','Outer pad']:title==='Rotors'?['Rotor thickness']:[];
 const fields=mm.map(t=>{const i=field(t+' (mm)','number');i.min=0;i.step='0.01';return i});
 const note=field(mm.length?'Notes':'Reading, fluid or notes');
 const error=el('p',f,'');el('button',f,'Save on this device','primary').type='submit';
 f.onsubmit=e=>{
  e.preventDefault();
  const details=fields.map((i,j)=>i.value?mm[j]+' '+i.value+' mm':'').concat(note.value.trim()).filter(Boolean).join(' · ');
  try{localStorage.setItem(key,JSON.stringify([{sys,title,where,date:date.value,action:action.value,details},...read()]))}
  catch{error.textContent='Unable to save. Check browser storage.';return}
  dlg.close();refresh();
 };
 dlg.showModal();
}
export function service(host,sys,title,where='',fluid=false){
 const root=el('section',host,'','service');
 function update(){
  root.replaceChildren();
  let rows;
  try{rows=historyRows().filter(r=>r.sys===sys&&r.title===title&&(!where||r.where===where))}
  catch{el('p',root,'History unavailable on this browser.');return}
  const bar=el('div',root,'','serviceBar');
  el('strong',bar,fluid?title:'Service history');
  const allCorners=['Brakes','Wheels & tires'].includes(sys)&&!where&&!fluid;
  if(!allCorners)btn(bar,'+ Log',()=>form(host,sys,title,where,update));
  if(allCorners)el('p',root,'Select one corner to log work.');
  const last=rows.find(r=>['Changed fluid','Replaced'].includes(r.action));
  if(last)el('b',root,'Last change · '+last.date+(last.where?' · '+last.where:''));
  if(!rows.length)el('p',root,'No entries on this device.');
  rows.forEach((r,i)=>{
   if(i===1){const more=el('details',root,'');el('summary',more,'Earlier records ('+(rows.length-1)+')')}
   el('p',i?root.querySelector('details'):root,[r.date,r.where,r.action,r.details].filter(Boolean).join(' · '));
  });
 }
 update();
}
export function fluidMenu(host,sys){
 if(!fluids[sys])return;
 const d=el('details',host,'','fluidMenu');el('summary',d,'Fluids');
 for(const [name,text] of fluids[sys]){
  service(d,sys,name,'',true);el('p',d,text,'refs');
 }
}

// Latest reading for the selected corner, directly on the diagram menu.
export function brakeReading(host,title,corner){
 if(!corner||!['Brake pads','Rotors'].includes(title))return;
 const where={LF:'Left front',RF:'Right front',LR:'Left rear',RR:'Right rear'}[corner];
 try{
  const rows=historyRows().filter(r=>r.sys==='Brakes'&&r.title===title&&r.where===where);
  if(!rows.length)return;
  const last=rows.find(r=>r.action==='Replaced');
  const reading=rows.find(r=>r.details?.includes(' mm')&&(!last||r.date>=last.date));
  const t=[last?'Changed '+last.date:'',reading?reading.details.split(' · ').filter(v=>v.endsWith(' mm')).join(' · '):''].filter(Boolean);
  if(t.length)el('small',host,t.join(' · '),'reading');
 }catch{}
}
