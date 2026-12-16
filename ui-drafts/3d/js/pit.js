// Display values are manual observations. No sensor feed or automatic clearance.
const modes=['Pre-race','Endurance','HPDE / TT'];
const corners=['LF','RF','LR','RR'],long=['Left front','Right front','Left rear','Right rear'];
const store='dm.z33.inspections.v1'+(window.raceScope||'');
const blank=()=>({created:new Date().toISOString(),values:{},states:{}});
const field=(key,label,unit='',step='any')=>({key,label,unit,step});
const text=(key,label)=>field(key,label,'','text');
function plan(mode,custom=window.raceTeam?.checks||[]){
 const pre=mode===0,fast=mode===1,sections=[];
 function group(name,category,checks,fields=[],role=''){
  const items=checks.map(label=>({label,category,key:name+' / '+label}));
  sections.push({name,items,fields,role});
 }
 const gauge=(k,l,u)=>field(k,l,u);
 const info=[text('event','Track / event'),text('run','Session / stint'),text('driver',fast?'Driver in':'Driver'),text('tech','Crew chief / tech'),field('laps','Laps','laps'),field('hours','Engine time','h'),text('surface','Track conditions'),field('ambient','Air','°F'),field('track','Track','°F'),text('set','Tire set ID'),field('cycles','Heat cycles','cycles'),text('rules','Series / pit rules')];
 const fuel=[field('fuelIn','Fuel on arrival','gal'),field('fuelAdd','Added','gal'),field('fuelOut','Fuel at departure','gal'),text('grade','Fuel type')];
 const feedback=[text('feedback','Driver report'),text('warnings','Warnings / codes'),text('balance','Entry / mid / exit'),text('fix','Work done / next action')];
 if(fast){
  group('Box call','',['Stop plan, crew roles and event rules confirmed','Driver report received • faults relayed'],[], 'Chief');
  group('Fuel','fuel',['Fuel plan and required fire cover confirmed','Fuel service complete or skipped per plan','Cap secured • no spill or leak'],[], 'Fuel lead');
  group('Driver','',['Harness, head restraint and net checked','Radio check • door latched'],[], 'Cockpit');
  group('Walkaround','wheels',['Tires and wheels clear • wheel work verified','No fresh leaks, smoke or loose panels','Windshield and cooling openings clear'],[], 'Crew');
  group('Release check','',['Crew, tools and equipment clear','Pit timing and exit lane checked'],[], 'Chief');
  group('Stop log','',[],[text('driver','Driver in'),text('out','Driver out'),field('fuelAdd','Fuel added','gal'),...corners.map(c=>field(c+'hot',c+' hot','psi')),text('work','Tires / work done'),text('feedback','Driver report'),text('run','Stint'),text('event','Track / event'),text('tech','Crew chief'),text('rules','Event rules / minimum time')]);
  return sections;
 }
 if(pre)group('Event & setup','',['Event tech requirements reviewed','Previous faults and repairs reviewed'],info);
 else {
  group('Hot readings','wheels',['Hot readings recorded or exceptions noted'],corners.flatMap(c=>[field(c+'hot',c+' hot','psi'),...['Inner','Middle','Outer'].map(z=>field(c+'temp'+z,c+' '+z,'°F')),field(c+'brakeTemp',c+' rotor','°F')]));
  group('Driver debrief','',['Faults, pedal feel and vibration reviewed','Data and lap notes saved'],[...feedback,text('lap','Best lap'),text('change','Next setup change'),...info]);
 }
 corners.forEach((c,i)=>{
  const wheel=(k,l,u)=>gauge(c+k,l,u);
  const tyre=[wheel(pre?'cold':'out',pre?'Cold pressure':'Next out','psi'),...['Inner','Middle','Outer'].map(z=>wheel('tread'+z,z+' tread','mm')),wheel('torque','Lug torque','lb-ft'),text(c+'tire','Tire ID / compound'),text(c+'autel','Autel report ID')];
  const brake=[wheel('inPad','Inner lining','mm'),wheel('outPad','Outer lining','mm'),wheel('disc','Rotor thickness','mm'),wheel('wear','Autel disc wear','mm'),wheel('tir','Lateral runout','mm TIR'),wheel('dtv','Thickness variation','mm'),text(c+'tool','Runout tool / method'),text(c+'brake','Pad / rotor ID')];
  group(c+' · '+long[i],'wheels',['Tread, shoulders and sidewalls','Wheel, valve and lug condition','Wheel fastening verified'],tyre);
  const g=sections.at(-1);
  g.corner=c;g.brake=brake;
  for(const label of ['Visible pads and retaining hardware','Rotor faces, cracks and heat marks','Caliper, hose and leakage'])g.items.push({key:c+' / '+label,label,category:i<2?'front-brakes':'rear-brakes'});
  for(const label of ['Hub play and noise','Linkage, boots and damper condition'])g.items.push({key:c+' / '+label,label,category:i<2?'front-suspension':'rear-suspension'});
  if(pre)g.setup=[wheel('height','Ride height','mm'),wheel('camber','Camber','°'),wheel('toe','Toe','°'),wheel('weight','Corner weight','lb'),text(c+'datum','Ride height datum')];
 });
 group('Brakes & clutch','front-brakes',['Pedal feel and travel','Brake fluid level and condition','Clutch operation, fluid and slave','Accessible hard lines and unions'],[text('brFluid','Brake fluid / date'),text('clFluid','Clutch fluid / date'),field('moisture','Fluid moisture','%'),field('boiling','Tested boiling point','°F'),field('brAdd','Brake top-up','mL'),field('clAdd','Clutch top-up','mL')]);
 group('Engine & cooling','engine',['Engine oil level and condition','Oil filter, sandwich plate and cooler connections','Coolant level and visible leaks','Radiator, ducting, hoses and clamps','Fans, belt and pulleys','Intake and throttle return','Battery restraint and terminals','Faults and warning lights reviewed'],[text('oil','Oil product / grade'),text('coolant','Coolant mix'),field('oilAdd','Oil added','qt'),field('waterAdd','Coolant added','qt'),field('offV','Battery off','V'),field('onV','Charging','V'),field('rpm','Test speed','rpm'),field('oilP','Oil pressure','psi'),field('oilT','Oil temp','°F'),field('waterT','Coolant temp','°F'),field('maxT','Peak coolant','°F'),field('maxOil','Peak oil temp','°F'),field('minOil','Min running oil','psi'),text('codes','Scan / DTCs')]);
 group('Fuel system','fuel',['Both pump modules and pickup behavior','Visible lines, filler and cap','No fuel odor or leaks'],[...fuel,field('pressure','Fuel pressure','psi'),text('pump','Pump / starvation notes')]);
 group('Steering & chassis','front-suspension',['Steering play, assist and fluid','Rack, tie rods and accessible mounts','Front subframe, arms and sway links'],[text('ps','Steering fluid'),field('psAdd','Top-up','mL')]);
 group('Rear chassis','rear-suspension',['Rear subframe and differential mounts','Springs, adjusters and sway links','Underbody and accessible witness marks']);
 group('Driveline','drivetrain',['Shifting and abnormal vibration','Gearbox, differential and seals','Driveshaft and CV boots'],[text('gear','Gear oil / last change'),text('diff','Diff oil / last change'),field('gearT','Gearbox temp','°F'),field('diffT','Diff temp','°F')]);
 group('Exhaust & body','exhaust',['Flanges, hangers and heat shields','Splitter, panels and wing secure','Hood and hatch latched','Glass, mirrors and lights']);
 group('Cockpit & safety','',['Seat, mounts and cage padding','Harness condition, dates and anchors','Window net and release','Fire system status and inspection date','Master switch and safety labels','Pedals clear • no loose objects','Helmet, head restraint and personal gear','Tow points and vehicle numbers','Radio, transponder and data logger'],[text('dates','Equipment expiry dates'),text('radio','Channel / transponder')]);
 group('Final review','',['Issues reviewed with crew chief','Driver brief and event tech complete','Vehicle and pit area clear'],[...(pre?feedback:[]),text('chief','Reviewed by')]);
 if(pre&&custom.length)group('Team checks','',custom);
 return sections;
}

// Keep extra readings in their corresponding section.
function essentials(groups){
 const compact=[];
 const pick=(name,indices)=>{const g=groups.find(x=>x.name===name);return indices.map(i=>g.items[i])};
 compact.push({...groups[0],name:'Session',fields:groups[0].fields.filter(f=>['event','run','tech','set'].includes(f.key)),items:pick('Event & setup',[0,1])});
 for(const g of groups.filter(g=>g.corner)){
  compact.push({...g,fields:g.fields.slice(0,2).filter(f=>f.key.endsWith('cold')).concat(g.fields[4]),brake:g.brake.slice(0,2),items:[g.items[0],g.items[2],g.items[3]],extra:[...g.fields.slice(1,4),...g.brake.slice(2)]});
 }
 compact.push({name:'Walkaround',fields:[],items:[...pick('Engine & cooling',[0,1,2]),...pick('Fuel system',[2]),...pick('Brakes & clutch',[0,1]),...pick('Steering & chassis',[0])]});
 compact.push({name:'Driver & release',fields:[],items:[...pick('Cockpit & safety',[1,3,5]),...pick('Final review',[0,1,2]),...(groups.find(g=>g.name==='Team checks')?.items||[])]});
 return compact;
}
const driverFields=[['driver','Driver name'],['weight','Suited weight · lb'],['seat','Seat / insert'],['mirrors','Mirror marks'],['belts','Harness notes'],['radio','Radio / cooling']];
const tips=[
 ['Before measuring','Use the same level spot, cold pressures, fuel load and driver weight. Record the fuel and driver. Straighten the wheels and settle the suspension. Repeat under the same conditions.'],
 ['Ride height · tape measure','Measure vertically from the wheel center to a marked fender lip. Record mm and the exact mark for each corner. This tracks changes at that corner, not ground clearance.'],
 ['Camber · gauge','Zero a camber gauge per its instructions. Reference the wheel rim, not the tire sidewall. Record signed degrees. Top tilted inward is negative.'],
 ['Toe · alignment report','Copy individual toe for each wheel in degrees. Use positive for toe-in and negative for toe-out. Leave blank if you only have total toe or a reading in mm.'],
 ['Corner weight · scales','Use four zeroed, level pads with the driver in gear or equivalent ballast. Record each pad in lb. Do not guess from total vehicle weight.']
];
function allRuns(db){
 const current=[db.runs,...Object.values(db.parked||{})];
 return [...current.flatMap(list=>list.map((r,m)=>({...r,m}))),...db.history];
}
export function inspections(host,onChange){
 let db={runs:modes.map(blank),history:[],mode:0},saved=true,view=null,clock;
 try{db=JSON.parse(localStorage.getItem(store))||db}catch{saved=false}
 const el=(p,tag,label='',cls='')=>{const e=document.createElement(tag);e.className=cls;e.textContent=label;p.append(e);return e};
 function button(p,label,action,cls=''){const b=el(p,'button',label,cls);b.type='button';b.onclick=action;return b}
 const records=()=>allRuns(db);
 const allFields=g=>[...g.fields,...g.extra||[],...g.brake||[],...g.setup||[]];
 db.drivers??=[];
 let mode,run,groups,items,status,saveLabel,update;
 function save(){
  try{localStorage.setItem(store,JSON.stringify(db));saved=true}catch{saved=false}
  saveLabel.textContent=saved?'Saved on this browser':'Not saved • export now';
 }
 function health(){
  const result={};
  for(const {category,key} of plan(mode).flatMap(g=>g.items)){
   if(!category)continue;
   const s=run.states[key]||'open',v=s==='skip'?'open':s;
   const rank={ok:1,open:2,watch:3,fail:4};
   if(!result[category]||rank[v]>rank[result[category]])result[category]=v;
  }
  return Object.fromEntries(['engine','drivetrain','front-suspension','rear-suspension','front-brakes','rear-brakes','fuel','exhaust','wheels'].map(k=>[k,result[k]==='open'?'nodata':result[k]||'nodata']));
 }
 function exportCSV(){
  const lines=[['Mode','Started','Track','Session','Section','Item','Value','Unit','Status','Notes']];
  for(const r of records()){
   const v=r.values;
   const row=(...data)=>lines.push([modes[r.m],r.created,v.event,v.run,...data]);
   if(r.profile)for(const [k,label] of driverFields)if(k!=='driver'&&r.profile[k])row('Driver preset',label,r.profile[k]);
   for(const g of plan(r.m,r.custom||[])){
    for(const f of allFields(g))if(v[f.key])row(g.name,f.label,v[f.key],f.unit);
    for(const i of g.items)row(g.name,i.label,'','',r.states[i.key]||'open',v[i.key]);
    if(v[g.name])row(g.name,'Notes',v[g.name]);
   }
   if(r.start)row('Timer','Elapsed',Math.floor(((r.end||Date.now())-r.start)/1000),'s');
  }
  const content=lines.map(line=>line.map(v=>{let t=String(v??'');if(/^\s*[=+@-]/.test(t)&&!Number.isFinite(Number(t)))t="'"+t;return '"'+t.replaceAll('"','""')+'"'}).join(',')).join('\r\n');
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\uFEFF',content],{type:'text/csv;charset=utf-8'}));a.download='DM-Racing-inspections.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000);
 }
 function draw(){
  clearInterval(clock);host.replaceChildren();host.scrollTop=0;
  mode=view?.m??db.mode;run=view||db.runs[mode];const custom=view?run.custom||[]:[...new Set([...(window.raceTeam?.checks||[]),...Object.keys(run.states).filter(k=>k.startsWith('Team checks / ')).map(k=>k.slice(14))])];
  if(!view)run.custom=custom;
  const complete=plan(mode,custom),pre=mode===0&&!view;
  groups=pre?essentials(complete):complete;items=groups.flatMap(g=>g.items);
  const hidden=pre?complete.flatMap(g=>g.items).filter(i=>!items.includes(i)):[];
  const fast=mode===1,v=run.values;host.classList.toggle('quickStop',fast);
  const tabs=el(host,'div','','pitTabs');
  modes.forEach((label,m)=>{const b=button(tabs,label,()=>{db.mode=m;view=null;save();draw()});b.setAttribute('aria-pressed',String(mode===m))});
  button(host,event.name+'  ·  Calendar',window.openCalendar,'raceLink');
  const head=el(host,'div','','pitHead');
  el(head,'h2',view?'Saved record':['Pre-race inspection','Quick stop','Between sessions'][mode]);
  const tools=el(head,'div','','pitTools');
  if(view)button(tools,'Back to current',()=>{view=null;draw()});
  else button(tools,mode?'New stop':'New baseline',()=>{
   if(!saved)return alert('Storage unavailable. Export this record first.');
   if(Object.values(run.states).includes('fail'))return alert('Resolve or reassess active holds before archiving.');
   if(run.start&&!run.end)return alert('Stop the timer first.');
   if(!confirm('Archive this record and start a blank '+modes[mode]+' checklist?'))return;
   db.history.unshift({...run,m:mode});db.runs[mode]=newRecord();save();draw();
  });
  const stamp=r=>new Date(r.created).toLocaleString([], {month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'});
  const meta=el(host,'div','','pitMeta');el(meta,'span',stamp(run));saveLabel=el(meta,'span',view?'Read only':saved?'On this browser':'Storage unavailable');
  const past=el(host,'details','','pitPast');
  el(past,'summary','History & export');
  button(past,'Export all CSV',exportCSV);
  for(const r of db.history.filter(r=>r.eventId===db.current))button(past,[modes[r.m],stamp(r),r.values.event,r.values.run].filter(Boolean).join(' · '),()=>{view=r;draw()});
  if(!db.history.some(r=>r.eventId===db.current))el(past,'p','New stops archive the current checklist. Each mode keeps its own record.');
  if(fast){
   const timer=el(host,'div','','pitTimer');
   const time=el(timer,'strong');
   function tick(){const seconds=run.start?Math.max(0,Math.floor(((run.end||Date.now())-run.start)/1000)):0;time.textContent=[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':')}
   tick();if(run.start&&!run.end)clock=setInterval(tick,500);
   if(!view&&!run.end)button(timer,run.start?'Stop timer':'Start timer',()=>{run[run.start?'end':'start']=Date.now();save();draw()});
   else el(timer,'span','Stop time');
  }
  const baseline=mode===0?db.history.find(r=>r.m===0&&r.eventId===run.eventId&&r.created<run.created):
   run.baseline?records().find(r=>r.m===0&&r.created===run.baseline):db.runs[0];
  const base=baseline?.values||{};
  function touch(){
   run.updated=new Date().toISOString();
   if(mode===2&&!run.baseline)run.baseline=baseline?.created;
  }
  el(host,'p',pre?'Extra readings are optional. N/V means not verified.':fast?'Follow event fueling and crew rules. Only the crew chief signals release.':mode===0?'No disassembly. Leave inaccessible readings blank and mark the check N/V. Autel wear and dial indicator runout are separate.':'Capture hot pressures and temperatures first. Recheck wear against the pre-race readings.','pitNote');
  if(!fast&&baseline&&Object.keys(base).length)el(host,'p',(mode?'Pre-race':'Previous')+' · '+stamp(baseline)+' '+(base.event||''),'pitNote');
  status=el(host,'div','','pitStatus');const report=el(host,'div','','pitAlerts');
  function jump(key){
   const line=[...host.querySelectorAll('.pitLine')].find(l=>l.dataset.check===key);
   if(!line)return;
   line.closest('.pitBlock').open=true;line.closest('details').open=true;
   line.scrollIntoView({block:'center'});
   line.querySelector('button').focus({preventScroll:true});
  }
  const next=button(status,'Next open',()=>jump(items.find(i=>!run.states[i.key])?.key));
  const counts=el(status,'span');
  const refs=[],comparisons=[];
  function input(parent,f){
   const label=el(parent,'label',f.label+(f.unit?' · '+f.unit:'')),i=el(label,'input');
   i.type=f.step==='text'?'text':'number';if(i.type==='number'){i.step='any';i.inputMode='decimal'}
   i.value=v[f.key]??'';i.readOnly=!!view;i.autocomplete='off';i.dataset.reading=f.key;
   const comp=el(label,'small');
   const compare=()=>{comp.textContent='';
    if(!fast&&f.unit&&base[f.key]&&baseline!==run&&!(v.event&&base.event&&v.event!==base.event)){
     const d=Number(i.value)-Number(base[f.key]);
     comp.textContent=(mode?'Pre ':'Prior ')+base[f.key]+(i.value?' · Δ '+(d>0?'+':'')+Number(d.toFixed(3)):'');
    }
   };
   comparisons.push(compare);compare();
   i.oninput=()=>{touch();(run.times??={})[f.key]=run.updated;v[f.key]=i.value;if(f.key==='event'||f.key.endsWith('weight'))comparisons.forEach(cb=>cb());else compare();save();update(false)};
  }
  function fields(parent,list){
   const grid=el(parent,'div','','pitGrid');
   list.forEach(f=>input(grid,f));
  }
  function presets(){
   const card=el(host,'details','','pitBlock driverCard');
   const title=el(card,'summary',mode===1?'Incoming driver':'Driver preset');
   el(title,'b',v.driver||'Select');
   if(!view&&db.drivers.length){
    const select=el(card,'select');select.setAttribute('aria-label','Choose driver');
    el(select,'option','Load a saved driver…').value='';
    db.drivers.forEach((d,i)=>el(select,'option',d.driver).value=i);
    select.onchange=()=>{
     if(select.value==='')return;
     setDriver(db.drivers[select.value]);draw();
    };
   }
   function setDriver(data){
    v.driver=data.driver;run.profile={...data};save();
   }
   const grid=el(card,'div','','pitGrid'),inputs={};
   for(const [k,label] of driverFields){
    const i=el(el(grid,'label',label),'input');
    i.value=k==='driver'?v.driver||'':run.profile?.[k]||'';i.readOnly=!!view;
    if(k==='weight'){i.type='number';i.min='0';i.step='any'}
    inputs[k]=i;
   }
   if(view)return;
   const msg=el(card,'p','Load a driver or save a name and optional preferences. Verify fit every swap.','pitNote');
   button(card,'Save & use driver',()=>{
    const data=Object.fromEntries(driverFields.map(([k])=>[k,inputs[k].value.trim()]));
    if(!data.driver||!inputs.weight.validity.valid){msg.textContent='Enter a name and check the weight.';return}
    const i=db.drivers.findIndex(d=>d.driver.toLowerCase()===data.driver.toLowerCase());
    if(i>=0&&!confirm('Update the saved preset for '+data.driver+'?'))return;
    db.drivers[i<0?db.drivers.length:i]=data;setDriver(data);draw();
   });
   button(card,'New driver',()=>{for(const i of Object.values(inputs))i.value='';inputs.driver.focus()});
  }
  presets();
  if(mode===0){
   const guide=el(host,'details','','pitBlock guide');
   el(guide,'summary','How to measure setup');
   for(const [label,tip] of tips){el(guide,'strong',label);el(guide,'p',tip,'pitNote')}
   const result=el(guide,'p','','pitNote');
   const recalc=()=>{
    const w=corners.map(c=>Number(v[c+'weight']));
    result.textContent=w.every(x=>x>0)?'Total '+w.reduce((a,b)=>a+b,0).toFixed(1)+' lb · RF + LR crossweight '+(100*(w[1]+w[2])/w.reduce((a,b)=>a+b,0)).toFixed(1)+'%':'Enter all four weights to see total and crossweight.';
   };
   recalc();comparisons.push(recalc);
  }
  if(pre){
   const used=new Set(groups.flatMap(allFields).map(f=>f.key));
   for(const [index,g] of groups.entries()){
    const sources=index===0?[complete[0]]:g.corner?[complete[index]]:
     complete.slice(5).filter(src=>(['Cockpit & safety','Final review'].includes(src.name))===(index===6));
    g.more=sources.map(src=>({name:src.name,fields:allFields(src).filter(f=>!used.has(f.key)&&f.key!=='driver'),items:src.items.filter(i=>hidden.includes(i))}));
   }
  }
  for(const [index,g] of groups.entries()){
   const card=el(host,'details','','pitBlock');card.open=fast?!!g.items.length:index===0;
   const title=el(card,'summary');el(title,'span',g.name);const badge=el(title,'b');refs.push({g,badge,card});
   if(g.role)el(card,'small',g.role,'pitRole');
   if(g.corner)el(card,'h4','Wheel & tire');
   if(g.fields.length)fields(card,g.fields.filter(f=>f.key!=='driver'));
   if(g.brake){el(card,'h4','Brakes');fields(card,g.brake)}
   if(g.extra){const d=el(card,'details');el(d,'summary','Tread & rotor readings');fields(d,g.extra)}
   if(g.setup){const setup=el(card,'details');el(setup,'summary','Setup readings');fields(setup,g.setup);el(setup,'p',tips[1][1],'pitNote')}
   function check(card,item){
    const line=el(card,'div','','pitLine'),k=item.key;line.dataset.check=k;
    el(line,'span',item.label);
    const choices=el(line,'div','','pitChoices');
    const note=el(line,'input');note.placeholder='Finding / corrective action';note.setAttribute('aria-label',item.label+' notes');note.value=v[k]||'';note.readOnly=!!view;note.oninput=()=>{v[k]=note.value;save()};
    function refresh(){
     for(const b of choices.children)b.setAttribute('aria-pressed',String(run.states[k]===b.dataset.state));
     note.hidden=!['watch','fail','skip'].includes(run.states[k])&&!note.value;
    }
    const opts=fast?[['ok','Done'],['fail','Hold']]:[['ok','OK'],['watch','Watch'],['fail','Hold'],['skip','N/V']];
    for(const [state,name] of opts){
     const b=button(choices,name,()=>{touch();if(run.states[k]===state)delete run.states[k];else run.states[k]=state;refresh();save();update(true)});
     b.dataset.state=state;b.disabled=!!view;b.setAttribute('aria-label',item.label+' • '+name);
    }
    refresh();
   }
   for(const item of g.items)check(card,item);
   if(pre){
    const more=el(card,'details');el(more,'summary','More checks & notes');
    for(const src of g.more){
     if(g.more.length>1)el(more,'h4',src.name);
     if(src.fields.length)fields(more,src.fields);
     for(const item of src.items)check(more,item);
     input(more,text(src.name,'Notes'));
    }
   }else if(!fast||!g.items.length)input(card,text(g.name,'Notes'));
  }
  update=paint=>{
   const count=(list,s)=>list.filter(i=>run.states[i.key]===s).length;
   const open=items.filter(i=>!run.states[i.key]).length;
   const holds=count([...items,...hidden],'fail'),watch=count([...items,...hidden],'watch'),skip=count(items,'skip');
   status.dataset.level=holds?'fail':watch||skip?'watch':'open';
   next.hidden=!!view||open===0;counts.textContent=[open+' open',count(items,'ok')+' done',holds+' hold',!fast&&watch+' watch',!fast&&skip+' N/V'].filter(Boolean).join(' · ');
   report.replaceChildren();
   for(const i of hidden)if(['watch','fail'].includes(run.states[i.key]))button(report,(run.states[i.key]==='fail'?'Hold':'Watch')+' · '+i.key,()=>{const b=[...host.querySelectorAll('.pitLine')].find(x=>x.dataset.check===i.key);if(b){b.closest('.pitBlock').open=true;b.closest('details').open=true;b.scrollIntoView({block:'center'})}});

   for(const {g,badge,card} of refs){
    const done=g.items.filter(i=>run.states[i.key]).length;
    const readings=allFields(g).filter(f=>v[f.key]).length;
    badge.textContent=g.items.length?done+'/'+g.items.length:readings+' logged';
    badge.dataset.level=count(g.items,'fail')?'fail':count(g.items,'watch')||count(g.items,'skip')?'watch':'open';
    for(const i of g.items)if(run.states[i.key]==='fail')button(report,'Hold · '+g.name+' · '+i.label,()=>jump(i.key));
   }
   if(!view)db.runs.forEach((other,m)=>{
    if(m===mode)return;
    for(const [k,s] of Object.entries(other.states))if(s==='fail')button(report,modes[m]+' hold · '+k,()=>tabs.children[m].click());
   });
   if(paint)onChange(health());
  };
  el(host,'p','N/V = not verified. Measurements are manual. Counts do not authorize release.','pitNote');
  update(true);
 }
 let event;
 function newRecord(){const r=blank();r.eventId=event.id;r.values.event=event.name;return r}
 function select(id){
  const dates=window.raceDates;
  event=dates.find(e=>e.id===id)||dates.find(e=>e.id===db.current)||dates[0];
  if(!event){clearInterval(clock);host.replaceChildren();return}
  if(event.id!==db.current){
   db.parked??={};
   if(db.current||db.runs.some(r=>Object.keys(r.values).length||Object.keys(r.states).length))db.parked[db.current||'legacy']=db.runs;
   db.runs=db.parked[event.id]||modes.map(newRecord);
   delete db.parked[event.id];db.current=event.id;db.mode=0;
  }
  view=null;draw();
 }
 window.addEventListener('race-week',()=>select());
 window.addEventListener('open-race',e=>select(e.detail));
 window.showRaceHistory=(dlg,panel)=>{
  panel('Inspection history');
  button(dlg,'‹ Calendar',window.openCalendar);
  button(dlg,'Export all CSV',exportCSV,'action');
  const rows=records().filter(r=>Object.keys(r.states).length||Object.keys(r.values).some(k=>k!=='event'&&r.values[k])||r.start).sort((a,b)=>b.created.localeCompare(a.created));
  if(!rows.length)el(dlg,'p','No recorded inspections on this device.');
  for(const r of rows){
   const d=el(dlg,'details');
   el(d,'summary',[r.values.event,modes[r.m],new Date(r.created).toLocaleDateString(),r.values.run].filter(Boolean).join(' · '));
   for(const g of plan(r.m,r.custom||[])){
    const lines=[];
    for(const f of allFields(g))if(r.values[f.key])lines.push(f.label+' · '+r.values[f.key]+' '+f.unit);
    for(const i of g.items)if(r.states[i.key]||r.values[i.key])lines.push([i.label,({fail:'Hold',watch:'Watch',ok:'OK',skip:'N/V'})[r.states[i.key]],r.values[i.key]].filter(Boolean).join(' · '));
    if(r.values[g.name])lines.push(r.values[g.name]);
    if(lines.length){el(d,'h3',g.name);for(const l of lines)el(d,'p',l,'fine')}
   }
  }
 };
 select();
}

// Derive diagram readings at display time. Never write inspection data into
// the replacement log or copy a transient draft on every keystroke.
export function measuredHistory(){
 const db=JSON.parse(localStorage.getItem(store)||'null');
 if(!db)return [];
 const rows=[];
 for(const r of allRuns(db)){
  const v=r.values;
  for(const [i,c] of corners.entries()){
   function add(sys,title,fields){
    const details=fields.filter(([key])=>v[c+key]).map(([key,label,unit='mm'])=>label+' '+v[c+key]+' '+unit).join(' · ');
    if(!details)return;
    const at=r.times?.[c+fields.find(([key])=>v[c+key])[0]]||r.updated||r.created,dt=new Date(at);
    const date=new Date(dt-dt.getTimezoneOffset()*60000).toISOString().slice(0,10);
    rows.push({at,date,sys,title,where:long[i],action:modes[r.m]+' check',details});
   }
   add('Brakes','Brake pads',[['inPad','Inner'],['outPad','Outer']]);
   add('Brakes','Rotors',[['disc','Rotor'],['wear','Disc wear'],['tir','Runout'],['dtv','Variation']]);
   add('Wheels & tires','Tires',[['cold','Cold','psi'],['hot','Hot','psi'],['out','Out','psi'],['treadInner','Inner'],['treadMiddle','Middle'],['treadOuter','Outer']]);
  }
 }
 return rows.sort((a,b)=>b.at.localeCompare(a.at));
}
