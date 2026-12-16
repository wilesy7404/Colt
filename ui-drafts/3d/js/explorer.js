import {clusters,sections,joints,sectionOf} from './focus.js';
import {numbers,names,parents} from './catalog.js';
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
  family=i<95?'Hubs & bearings':i<181?'Uprights':i<217?'Upper arms':i<251?'Lower arms':i<273?'Compression rods':i<329?'Coilovers':i<349?'Tie rods & boots':i<377?'Rack & mounts':i<446?'Front subframe':'Stabilizer';
 }else if(stage===2){system='Rear suspension';family=i>=346&&i<387?'Stabilizer':i>=312&&i<346?'Dampers':i>=294&&i<312?'Springs & adjusters':i>=262&&i<294?'Spring arms':/hub|bearing|race|stud/i.test(label)?'Hubs & bearings':/arm|link|rod|ball/i.test(label)?'Arms & joints':'Carrier & hardware'}
 else if(stage===4){system='Drivetrain';family=i<22?'Differential':i<66?'Axles & CV joints':i<68?'Pinion flange':'Driveshaft & bolts'}
 else if(stage===5){system='Wheels & tires';family=['Wheels','Tires','Valve stems','Valve caps'][(i-1)%9]||'Lug nuts';corner=['LF','RF','LR','RR'][Math.floor((i-1)/9)]}
 else if(stage===7&&i>=608&&i<=645){system='Exhaust';family=/shield/i.test(label)?'Heat shields':'Manifolds & hardware'}
 else if(stage===7&&i>=158&&i<=195){system='Transmission';family=i<177?'Flywheel & pilot':'Clutch'}
 else if(stage===7){
  system='Engine';family=[
   [/NGK|spark plug/i,'Spark plugs'],[/ignition coil/i,'Ignition coils'],[/coil|plug tube/i,'Coil hardware'],[/alternator/i,'Alternator'],[/pulley|idler|belt/i,'Belt drive'],[/timing|sprocket|chain|tensioner/i,'Timing drive'],[/camshaft|cam cap|valve|lifter|tappet/i,'Valvetrain'],[/piston|rod bolt|connecting rod|wrist|control ring|second ring|top ring/i,'Pistons & rods'],[/crank|main bearing/i,'Crankshaft'],[/sump|oil|filter/i,'Lubrication'],[/plenum|intake|throttle|injector|fuel|collector/i,'Induction & fuel'],[/water|coolant|thermostat/i,'Cooling'],[/bolt|nut|stud|washer|screw/i,'Fasteners']].find(([re])=>re.test(label))?.[1]||'Block, heads & accessories';
 }else if(stage===8){system='Transmission';family=/fork|shift|selector/i.test(label)?'Shift mechanism':/gear|shaft|sync|hub|bearing/i.test(label)?'Gear train':/clutch|release/i.test(label)?'Release mechanism':/bolt|nut|stud|washer/i.test(label)?'Fasteners':'Case, cover & mounts'}
 else if(stage===9){system='Fuel';family=/electric pump/i.test(label)?'Pumps':/tank|strap|protector|filler/i.test(label)?'Tank & straps':'Module components'}
 else if(stage===10){system='Roll cage';family=/plate/i.test(label)?'Landing plates':'Tubes'}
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
 const families={'40206-CD005':'Rotors','43206-CD005':'Rotors','D1060-CD00C':'Brake pads','D4060-CD00B':'Brake pads','41218-12U26':'Pad hardware','44218-12U26':'Pad hardware','41129-12U26':'Bleeders','41120-12U25':'Caliper seals','GSP26-8UAS2':'TEIN coilovers'};
 for(const r of all){
  r.pn=r.id.startsWith('DNA-')?dna:numbers[r.id]||'';
  if(r.pn===dna)r.family='DNA cat-back';
  if(r.id.startsWith('LINK-'))r.family='Front connections';
  if(r.system==='Roll cage')r.family='CageKits road race cage';
  if(r.system==='Brakes'&&/caliper assy/i.test(names[r.pn]))r.family='Calipers';
  if(families[r.pn])r.family=families[r.pn];
  r.title=r.pn===dna?'DNA dual cat-back':names[r.pn]||r.label;
  if(r.id==='S8-0031')r.title='Z1 billet front cover';
  if(r.system==='Roll cage')r.title=r.family;
  const unknown=r.title.replace(/^(LH|RH|L|R|S) /,'').replace(/[- ]?\d+$/,'');
  r.key=r.pn||'review/'+r.system+'/'+r.family+'/'+unknown;
 }
 // Small brake hardware stays attached to its caliper in the viewer.
 for(const r of all){
  if(r.system==='Brakes'&& !['Rotors','Brake pads','Pad hardware','Dust shields','Mounting bolts','Calipers'].includes(r.family)){
   const housing=all.find(h=>h.corner===r.corner&&h.family==='Calipers'&&h.pn);
   if(housing){r.family='Calipers';r.pn=housing.pn;r.key=housing.key;r.title=housing.title}
  }
 }
 let section=0,position=0,groups=[],focus=new Set(),wideshot=false,targets=[];
 const hasCorners=()=>system==='Brakes'||system==='Wheels & tires';
 function openSystem(sys,r){
  system=sys;family=id='';corner=hasCorners()?r?.corner||'LF':'';
  section=position=0;wideshot=false;
  change(r);
 }
 // One SKU belongs to one menu section per system, even if it spans several meshes.
 const familyBySKU=new Map();
 for(const r of all){
  const k=r.system+'|'+r.key;
  if(!familyBySKU.has(k))familyBySKU.set(k,r.family);
  r.family=familyBySKU.get(k);
 }
 const add=orders(panel,all);
 const systems=['Brakes','Engine','Transmission','Drivetrain','Front suspension','Rear suspension','Steering','Wheels & tires','Fuel','Exhaust','Roll cage'];
 let system='',family='',corner='',id='',motion=null,chosen=[],box=null;
 const matches=r=>r.system===system&&(!corner||r.corner===corner)&&(!family||r.family===family)&&(!id||r.key===id);
 const unique=rows=>[...new Map(rows.map(r=>[r.key,r])).values()];
 function choose(g,key='',source){
  position=section=0;wideshot=false;
  family=g;id=key;
  const rows=unique(all.filter(matches));if(!id&&rows.length===1)id=rows[0].key;
  change(source);
 }
 function button(text,fn,cls='check-row',count){
  const b=document.createElement('button');b.className=cls;b.textContent=text;b.onclick=fn;
  if(count!=null){const n=document.createElement('b');n.textContent=count;b.append(n)}
  host.append(b);return b;
 }
 function hasSiblings(){return unique(all.filter(r=>r.system===system&&r.family===family&&(!corner||r.corner===corner))).length>1}
 function back(){
  if(panel.querySelector('dialog[open]'))return;
  position=0;wideshot=false;
  if(section){section=0;change();return}
  if(id&&hasSiblings())id='';
  else if(family){id='';family=''}
  else {system='';corner=''}
  change()
 }
 function render(){
  host.replaceChildren();panel.scrollTop=0;
  const selected=chosen[0];
  heading.textContent=section?sections[section]:id?selected.title:family||system||'Vehicle systems';
  hint.textContent=!system?'Tap a system or select it on the car.':id?'':system;
  hint.hidden=!!id||!family&&!!system;
  if(!system){
   for(const sys of systems)if(all.some(r=>r.system===sys))button(sys,()=>openSystem(sys),'check-row sys');
   return;
  }
  button('‹ '+(section?'DNA cat-back':id&&hasSiblings()?family:family?system:'All systems'),back,'return');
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
   const label=section>=5?joints[r.joint-1]+' · '+r.side:section?r.side+' side':'Location '+(position+1)+' of '+groups.length;
   element('span',nav,wideshot?'All locations':label);
   nav.append(button('›',()=>step(1),'step'));nav.lastChild.ariaLabel='Next location';
   nav.append(button(wideshot?'Close-up':'Show all',()=>{wideshot=!wideshot;change()},'focusMode'));
  }
  if(!family){
   const families=[...new Set(chosen.map(r=>r.family))].sort((a,b)=>a.localeCompare(b));
   const primary=system==='Brakes'?['Brake pads','Rotors','Calipers','Pad hardware']:system==='Exhaust'?['DNA cat-back','Manifolds & hardware','Front connections']:families.filter(f=>!/bolt|nut|hardware|fastener|shield|gasket|seal|clamp|washer|cap|clip|stud/i.test(f));
   const main=primary.filter(g=>families.includes(g)).slice(0,6);
   const rest=families.filter(g=>!main.includes(g));
   const list=g=>button(g,()=>choose(g),'check-row sys');
   main.forEach(list);
   if(rest.length&&main.length){
    const extra=element('details',host,'','secondary');
    element('summary',extra,'More parts');
    for(const g of rest)extra.append(list(g));
   }else rest.forEach(list);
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
    button('Add complete kit to list',()=>add(dna),'primary');vendor(host,dna);
   }
  }else if(id){
   const p=selected.pn;
   if(p){
    const kit=p===dna||p==='GSP26-8UAS2';
    element('div',host,kit?'KIT NUMBER':chosen.some(r=>parentIDs.has(r.id))?'NISSAN OEM · PARENT ASSEMBLY':'NISSAN OEM','pn-type');
    element('strong',host,p,'pn');
    if(!kit)element('p',host,'Check VIN and production date for fitment.','refs');
    if(p===dna)element('p',host,'Complete system · polished variant shown. Check tip option.','refs');
    button('Add to parts list',()=>add(p),'primary');vendor(host,p);
   }else element('p',host,'Part number unconfirmed. Check the installed part before ordering.','refs');
   button('All systems',()=>{system=family=corner=id='';change()},'check-row');
  }else{
   for(const r of unique(chosen).sort((a,b)=>Number(!!b.pn)-Number(!!a.pn)||a.title.localeCompare(b.title))){
    button(r.title,()=>choose(family,r.key),'check-row detail',r.pn||'Check');
   }
  }
 }
 const ghost=new T.MeshStandardMaterial({color:0x7c8794,roughness:.7,transparent:true,opacity:.062,depthWrite:false,side:T.FrontSide});
 function viewSection(n,source){section=n;position=0;wideshot=false;change(source)}
 function change(source){
  chosen=all.filter(r=>matches(r)&&(!section||sectionOf(r)===section));
  groups=[];
  if(section){
   const map=new Map();
   for(const r of chosen){
    const k=section>=5?r.joint+r.side:r.side;
    if(!map.has(k))map.set(k,[]);
    map.get(k).push(r);
   }
   groups=[...map.values()];
  }else if(!hasCorners()&&chosen.length>1&&id!==dna){
   groups=clusters(chosen).sort((a,b)=>b.length-a.length);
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
   const live=r&&focus.has(r),other=!isolated&&!id&&family&&r&&r.system===system&&(!corner||r.corner===corner);
   if(r&&(!system||live))targets.push(o);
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
  render();move(box,corner,section===6?'Bolt':section===5?'Joint':system);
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
  system=family=corner=id='';box=null;position=section=0;groups=[];wideshot=false;targets=draw.filter(d=>d.record).map(d=>d.o);
  for(const d of draw){d.o.visible=true;d.o.material=d.original;d.o.renderOrder=d.order;d.alpha=1;d.temp=null}
  motion?.forEach(m=>m.dispose());motion=null;render();
 }
 function hit(hits){
  for(const h of hits){
   const r=byMesh.get(h.object);
   if(!r||!h.object.visible||(system&&!matches(r)))continue;
   if(!system){openSystem(r.system,r);return true}
   else if(!family){corner=r.corner||corner;choose(r.family,'',r);return true}
   else if(id===dna&&!section){viewSection(sectionOf(r)||1,r);return true}
   else {id=r.key;corner=r.corner||corner;wideshot=false}
   change(r);return true;
  }
  return false;
 }
 render();
 targets=draw.filter(d=>d.record).map(d=>d.o);
 return {get targets(){return targets},get box(){return box},reset,hit,back,animate,all};
}
