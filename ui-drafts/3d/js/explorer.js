import {track,priority} from './track.js';
import {service,fluidMenu,brakeReading} from './service.js';
import {sections,joints,sectionOf} from './focus.js';
import {parents} from './catalog.js';
import {orders,element,vendor} from './orders.js';
import * as T from 'three';
const brake=(i,front)=>{
 const map=front?[
 ['Rotors',1],['Dust shields',3],['Mounting bolts',107,111],['Pistons',113,119,137,143],['Dust boots',115,121,139,145],['Brake pads',129,131,153,155],['Bleeders',133,157],['Bleeder caps',135,159],['Retaining pins',165,173],['Bridge bolts',167,175],['Spring clips',177],['Crossover tubes',179]
 ]:[
 ['Rotors',1],['Pistons',3,13],['Dust boots',5,15],['Piston seals',7,17],['Brake pads',9,19],['Pad shims',11,21],['Mounting bolts',23,33],['Retaining pins',29,39],['Spring clips',31,41,43],['Bleeders',47,51],['Bleeder caps',49,53]
 ];
 return map.find(row=>row.includes(i%2?i:i-1))?.[0]||'Calipers';
};
function identify(o){
 const m=o.userData,id=m.team_id;
 if(!id)return null;
 const [s,n]=id.split('-'),i=Number(n),stage=Number(s.slice(1));
 let label=(m.label||o.name).split('|')[0].replace(/^S\d+-\d+\s*/,'').trimStart().replace(/^\d+[_ ]/,'').replace(/_/g,' ').replace(/([a-z])([A-Z])/g,'$1 $2').trim();
 label=label.replace(/^\d+ /,'');
 let system,family,corner='';
 if(s==='DNA'||s==='LINK'){system='Exhaust';family=m.family}
 else if(m.system==='brakes'){
  system='Brakes';family=brake(i,stage===1);corner=(i%2?'L':'R')+(stage===1?'F':'R');
 }else if(stage===1){
  system=i>=329&&i<=376?'Steering':'Front suspension';
 }else if(stage===2)system='Rear suspension';
 else if(stage===4)system='Drivetrain';
 else if(stage===5){system='Wheels & tires';family=['Wheels','Tires','Valve stems','Valve caps'][(i-1)%9]||'Lug nuts';corner=['LF','RF','LR','RR'][Math.floor((i-1)/9)]}
 else system=({7:'Engine',8:'Transmission',9:'Fuel',10:'Roll cage'})[stage];
 if(!system)throw Error('Unmapped '+id);
 return {id,system,family,corner,label,section:m.section,joint:m.joint,side:m.side,hardware:m.family,ref:m.ref||m.reference||''};
}
export function explorer(root,move){
 const host=document.querySelector('#systems'),panel=document.querySelector('#overview'),heading=panel.querySelector('h2'),hint=panel.querySelector('p');
 const items=new Map(),draw=[],byMesh=new Map();
 root.updateMatrixWorld(true);
 root.traverse(o=>{
  if(!o.isMesh&&!o.isLine)return;
  const info=identify(o);
  if(info){
   if(!items.has(info.id))items.set(info.id,{...info,box:new T.Box3()});
   const record=items.get(info.id);
   record.box.expandByObject(o,true);byMesh.set(o,record);
  }
  if(o.visible)draw.push({o,record:byMesh.get(o),original:o.material,order:o.renderOrder});
 });
 const all=[...items.values()];
 const parentIDs=new Set(parents);
 const dna='CBE-350Z-G35-D-T2';
 for(const r of all)track(r);
 const rearParts=[{pn:'43202-AG000',title:'Rear hub'},{pn:'43210-AL505',title:'Rear bearing'}];
 const active=all.filter(r=>!r.hidden);
 let section=0,position=0,groups=[],focus=new Set(),wideshot=false,targets=[];
 const hasCorners=()=>system==='Brakes'||system==='Wheels & tires';
 function openSystem(sys,r){
  system=sys;family=id='';corner=hasCorners()?r?.corner||'LF':'';
  section=position=0;wideshot=false;
  change(r);
 }
 const add=orders(panel,active.concat(rearParts));
 
 let system='',family='',corner='',id='',motion=null,chosen=[],box=null;
 const matches=r=>(!family||!r.hidden)&&r.system===system&&(!corner||r.corner===corner)&&(!family||r.family===family)&&(!id||r.key===id);
 const unique=rows=>[...new Map(rows.map(r=>[r.key,r])).values()];
 function choose(g,key='',source){
  position=section=0;wideshot=false;
  family=g;id=key;
  const rows=unique(active.filter(matches));
  if(!id&&rows.length===1)id=rows[0].key;
  change(source);
 }
 function button(text,fn,cls='check-row',count){
  const b=document.createElement('button');b.className=cls;b.textContent=text;b.onclick=fn;
  if(count!=null){const n=document.createElement('b');n.textContent=count;b.append(n)}
  host.append(b);return b;
 }
 function hasSiblings(){return unique(active.filter(r=>r.system===system&&r.family===family&&(!corner||r.corner===corner))).length>1}
 function back(){
  if(panel.querySelector('dialog[open]'))return;
  position=0;wideshot=false;
  if(section){section=0;change();return}
  if(id&&hasSiblings())id='';
  else if(family){id='';family=''}
  else {system='';corner=''}
  change()
 }
 function grid(parent=host){return element('div',parent,'','sectionGrid dashGrid')}
 function card(parent,label,fn,number,sub=''){
  const b=button('',fn,'blockPart dashCard');
  parent.append(b);
  element('small',b,number);
  const title=element('span',b,label);
  if(sub)element('span',b,sub,'subtitle');
  return title;
 }
 function dashboard(){
  const quick=grid();quick.classList.add('quick');
  card(quick,'Tires',()=>openSystem('Wheels & tires'),'01','Wheels & service');
  card(quick,'Fuel',()=>openSystem('Fuel'),'02','Pumps & fuel log');
  card(quick,'Telemetry',()=>document.getElementById('tab-tel').click(),'03','Sample readings');
  card(quick,'Brakes',()=>openSystem('Brakes'),'04','Wear & history');
  for(const [label,systems] of [['Powertrain',['Engine','Transmission','Drivetrain','Exhaust']],['Handling',['Front suspension','Rear suspension','Steering']]]){
   element('h3',host,label,'dashGroup');
   const section=grid();
   systems.forEach((sys,i)=>card(section,sys,()=>openSystem(sys),String(i+1).padStart(2,'0')));
  }
  button('About this model',()=>document.getElementById('about').showModal(),'about-link');
 }
 function render(){
  host.replaceChildren();panel.scrollTop=0;
  const selected=focus.values().next().value||chosen[0];
  const detail=id||family&&!wideshot&&unique([...focus]).length===1;
  const where=({LF:'Left front',RF:'Right front',LR:'Left rear',RR:'Right rear'})[corner||selected?.loc]||selected?.loc||'';
  heading.textContent=section?sections[section]:detail?selected.title:family||system||'Driver dashboard';
  hint.textContent=!system?'350Z   /   Trackside':id?'':system;
  hint.hidden=!!detail||!family&&!!system;
  if(!system){
   dashboard();
   return;
  }
  button('‹ '+(section?'DNA cat-back':id&&hasSiblings()?family:family?system:'All systems'),back,'return');
  if(!family){
   fluidMenu(host,system);
   if(system==='Fuel')host.querySelector('.fluidMenu').open=true;
  }
  if(hasCorners()){
   const row=element('div',host,'','corners');
   for(const c of ['LF','RF','LR','RR','']){
    const btn=button(c||'All',()=>{corner=c;position=0;if(family)choose(family);else change()},'corner');
    btn.disabled=!all.some(r=>r.system===system&&(!family||r.family===family)&&(!c||r.corner===c));
    btn.setAttribute('aria-pressed',String(c===corner));row.append(btn);
   }
  }
  if(groups.length>1){
   const nav=element('div',host,'','focusNav');
   const step=n=>{position=(position+n+groups.length)%groups.length;wideshot=false;change()};
   nav.append(button('‹',()=>step(-1),'step'));nav.firstChild.ariaLabel='Previous location';
   const r=groups[position][0];
   const label=section>=5?joints[r.joint-1]+' · '+r.side:section?r.side+' side':where;
   element('span',nav,wideshot?'All locations':label);
   nav.append(button('›',()=>step(1),'step'));nav.lastChild.ariaLabel='Next location';
   nav.append(button(wideshot?'Close-up':'Show all',()=>{wideshot=!wideshot;change()},'focusMode'));
  }
  if(!family){
   const families=[...new Set(chosen.filter(r=>!r.hidden).map(r=>r.family))].sort((a,b)=>a.localeCompare(b));
   const main=priority[system].filter(g=>families.includes(g));
   const rest=families.filter(g=>!main.includes(g));
   function cards(parent,entries,offset){
    if(!entries.length)return;
    const group=grid(parent);
    entries.forEach((g,i)=>{
     const title=card(group,g,()=>choose(g),String(offset+i+1).padStart(2,'0'));
     if(system==='Brakes')brakeReading(title,g,corner);
    });
   }
   cards(host,main,0);
   if(rest.length&&main.length){
    const extra=element('details',host,'','secondary');
    element('summary',extra,'More parts');
    cards(extra,rest,main.length);
   }else cards(host,rest,0);
  }else if(id===dna){
   if(section>=5){
    const gasket=section===5;
    element('p',host,gasket?'8 two-bolt gaskets shown · 1 per flange joint.':'16 bolts and 16 nuts shown · 2 pairs per joint.','refs');
    element('strong',host,'Included with the DNA kit','hardware-title');
    element('p',host,'No separate DNA number verified. Confirm sizing before ordering loose hardware.','refs');
    const refs=element('details',host,'','secondary');
    element('summary',refs,'Factory references only');
    element('p',refs,gasket?'Nissan 20692-1E810, 20691-0P600 and 20692-65J00 are stock exhaust gaskets. DNA flange fit is unverified.':'Nissan 20606-AF400 and 20606-5L70A are stock special bolts. DNA flange fit is unverified.','refs');
    const link=element('a',refs,'Nissan exhaust diagram','supplier');
    link.href='https://www.nissanpartsdeal.com/parts-list/2003-nissan-350z/exhaust_cooling/exhaust_tube_muffler.html';link.target='_blank';link.rel='noopener';
    vendor(host,dna);
   }else if(section){
    element('p',host,'Section '+section+' of 4 · supplied with the complete kit.','refs');
    const row=element('div',host,'','corners');
    for(let n=1;n<=4;n++){
     const b=button('0'+n,()=>viewSection(n),'corner');b.setAttribute('aria-pressed',String(n===section));b.ariaLabel=sections[n];row.append(b);
    }
    button('Gaskets',()=>viewSection(5),'check-row sys');button('Bolts & nuts',()=>viewSection(6),'check-row sys');
   }else{
    element('strong',host,dna,'pn');
    const grid=element('div',host,'','sectionGrid');
    sections.slice(1).forEach((name,i)=>{
     const b=button(name,()=>viewSection(i+1),'blockPart');grid.append(b);
     b.prepend(element('small',document.createDocumentFragment(),i<4?'0'+(i+1):'HARDWARE'));
    });
    button('Add complete kit to list',()=>add(dna),'primary');vendor(host,dna);service(host,system,family);
   }
  }else if(detail){
   const p=selected.pn;
   if(selected.note)element('p',host,selected.note,'refs');
   if(family==='Hubs & bearings'&&system==='Rear suspension'){
    for(const part of rearParts)button('Add '+part.title.toLowerCase(),()=>add(part.pn),'check-row detail',part.pn);
   }else
   if(p){
    const kit=p===dna||p==='GSP26-8UAS2';
    element('div',host,kit?'KIT NUMBER':chosen.some(r=>parentIDs.has(r.id))?'NISSAN OEM · PARENT ASSEMBLY':'NISSAN OEM','pn-type');
    element('strong',host,p,'pn');
    if(!kit)element('p',host,'Catalog reference · confirm VIN fitment.','refs');
    if(p===dna)element('p',host,'Complete system · polished variant shown. Check tip option.','refs');
    button('Add to parts list',()=>add(p),'primary');vendor(host,p);
   }else if(!selected.note)element('p',host,'Reference view · no confirmed order number.','refs');
   if(!wideshot)service(host,system,family==='Bolts & hardware'||hasSiblings()?selected.title:family,where);
   button('All systems',()=>{system=family=corner=id='';change()},'check-row');
  }else{
   for(const r of unique([...focus]).sort((a,b)=>Number(!!b.pn)-Number(!!a.pn)||a.title.localeCompare(b.title))){
    button(r.title,()=>choose(family,r.key,r),'check-row detail',r.pn||'');
   }
  }
 }
 const ghost=new T.MeshStandardMaterial({color:0x7c8794,roughness:.7,transparent:true,opacity:.062,depthWrite:false,side:T.FrontSide});
 function viewSection(n,source){section=n;position=0;wideshot=false;change(source)}
 function change(source){
  chosen=system?all.filter(r=>matches(r)&&(!section||sectionOf(r)===section)):[];
  groups=[];
  if(section){
   const map=new Map();
   for(const r of chosen){
    const k=section>=5?r.joint+r.side:r.side;
    if(!map.has(k))map.set(k,[]);
    map.get(k).push(r);
   }
   groups=[...map.values()];
  }else if(family&&chosen.every(r=>r.loc)&&family!=='Bolts & hardware'){
   const places=[...new Set(chosen.map(r=>r.loc))].sort();
   groups=places.map(loc=>chosen.filter(r=>r.loc===loc));
  }
  if(source)position=groups.findIndex(g=>g.includes(source));
  if(position<0||position>=groups.length)position=0;
  focus=new Set(groups.length>1&&!wideshot?groups[position]:chosen);
  box=system?new T.Box3():null;for(const r of focus)box.union(r.box);
  targets=[];
  const isolated=groups.length>1&&!wideshot;
  const fades=new Map();
  for(const d of draw){
   const {o,record:r,original:mat}=d;
   const drive=family==='Belt drive'&&!id&&['S7-0124','S7-0125'].includes(r?.id);
   const live=drive||r&&focus.has(r),other=!isolated&&family&&system==='Brakes'&&r&&r.system===system&&(!corner||r.corner===corner)&&!live;
   if(r&&r.system&&(!system||live&&!r.hidden))targets.push(o);
   d.to=!system||live?1:other ? .062 : 0;
   d.from=d.alpha??1;
   // Do not turn thousands of opaque pieces into overlapping transparent surfaces.
   if(r&&(d.to===0||d.to===1&&d.from===0))d.from=d.to;
   d.alpha=d.from;
   d.final=d.to===1?mat:ghost;
   o.visible=d.from>0||d.to>0;o.renderOrder=live?0:d.order;
   if(!o.visible||d.from===d.to){o.material=d.final;d.temp=null;continue}
   const key=mat.uuid+':'+d.from+':'+d.to;
   if(!fades.has(key)){
    const m=mat.clone();m.transparent=true;m.forceSinglePass=true;m.depthWrite=false;fades.set(key,m);
   }
   d.temp=fades.get(key);o.material=d.temp;
  }
  motion?.forEach(m=>m.dispose());motion=fades;
  render();move(box,corner,section===6?'Bolt':section===5?'Joint':family==='Alternator'?'Alternator':family==='Belt drive'?'Accessory':family==='Stabilizer links'?'Links':family==='Lower arms'?'Arms':system);
 }
 function animate(t){
  if(!motion)return;
  for(const d of draw){
   if(!d.temp)continue;
   d.alpha=T.MathUtils.lerp(d.from,d.to,t);
   const m=d.temp;
   if(m.uniforms?.uOpacity)m.uniforms.uOpacity.value=d.alpha*d.original.uniforms.uOpacity.value;
   else m.opacity=d.original.opacity*d.alpha;
   if(t>=1){d.o.visible=d.to>0;d.o.material=d.final;d.temp=null}
  }
  if(t>=1){motion.forEach(m=>m.dispose());motion=null}
 }
 function reset(){
  system=family=corner=id='';box=null;position=section=0;groups=[];wideshot=false;targets=draw.filter(d=>d.record?.system).map(d=>d.o);
  for(const d of draw){d.o.visible=true;d.o.material=d.original;d.o.renderOrder=d.order;d.alpha=1;d.temp=null}
  motion?.forEach(m=>m.dispose());motion=null;render();
 }
 function hit(hits){
  for(const h of hits){
   const r=byMesh.get(h.object);
   if(family==='Belt drive'&&['S7-0124','S7-0125'].includes(r?.id)){choose('Alternator');return true}
   if(!r?.system||!h.object.visible||(system&&!matches(r)))continue;
   if(!system){openSystem(r.system,r);return true}
   else if(r.hidden)continue;
   else if(!family){corner=r.corner||corner;choose(r.family,'',r);return true}
   else if(id===dna&&!section){viewSection(sectionOf(r)||1,r);return true}
   else {if(!r.loc||!groups.length||unique(groups.find(g=>g.includes(r))||[]).length>1)id=r.key;corner=r.corner||corner;wideshot=false}
   change(r);return true;
  }
  return false;
 }
 render();
 targets=draw.filter(d=>d.record?.system).map(d=>d.o);
 return {get targets(){return targets},get box(){return box},reset,hit,back,animate,all};
}
