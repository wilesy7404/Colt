import {raceWeek,scheduled,displayDate} from './calendar.js';
const server=location.pathname.startsWith('/race/');
const entry=document.querySelector('#entry'),dlg=document.querySelector('#account');
const defaults={team:'DM Racing',car:'350Z',brief:'',checks:[]};
let token=server?sessionStorage.getItem('dm.session'):'',user,team;
function el(parent,tag,label='',cls=''){
 const n=document.createElement(tag);n.textContent=label;n.className=cls;parent.append(n);return n;
}
function btn(parent,title,fn,cls=''){
 const b=el(parent,'button',title,cls);b.type='button';b.onclick=fn;return b;
}
function input(form,label,key,type='text',value='',max=80){
 const n=el(el(form,'label',label),type==='textarea'?'textarea':'input');
 n.name=key;n.maxLength=max;n.value=value;
 if(type!=='textarea')n.type=type;
 if(type==='password')n.autocomplete=key==='newPassword'?'new-password':'current-password';
 if(key==='username')n.autocomplete='username';
 n.required=type!=='textarea';return n;
}
function submit(f,title,fn){
 const msg=el(f,'p','','notice');msg.role='status';const b=el(f,'button',title,'action');
 f.onsubmit=async e=>{
  e.preventDefault();b.disabled=true;msg.textContent='';
  try{await fn(Object.fromEntries(new FormData(f)));msg.textContent='Saved.'}
  catch(err){msg.textContent=err.message}
  finally{b.disabled=false}
 };
}
async function api(path,method='GET',data){
 const headers={'Content-Type':'application/json'};
 if(token)headers.Authorization='Bearer '+token;
 const r=await fetch('/api/'+path,{method,headers,body:data?JSON.stringify(data):undefined,cache:'no-store'});
 const result=await r.json();
 if(!r.ok){
  if(token&&r.status===401&&path!=='me/password'){sessionStorage.removeItem('dm.session');location.reload()}
  throw Error(result.message||'Request failed.');
 }
 return result;
}
function previewSettings(){
 try{return JSON.parse(localStorage.getItem('dm.preview.team'))||defaults}catch{return defaults}
}
async function enter(){
 team=server?await api('dashboard'):previewSettings();
 window.raceTeam=team;window.raceScope=server?'.'+user.id:'';
 const prefs='dm.display'+window.raceScope;
 let choice={};
 try{choice=JSON.parse(localStorage.getItem(prefs))||{}}catch{}
 document.body.classList.toggle('largeTargets',!!choice.large);
 if(team.brief){const note=el(document.querySelector('#overview'),'p',team.brief,'teamBrief');document.querySelector('#systems').before(note)}
 const mode=document.querySelector('#mode-note');
 const brand=()=>{if(document.body.dataset.mode==='overview')mode.textContent=team.team+' / '+team.car};
 new MutationObserver(brand).observe(document.body,{attributes:true,attributeFilter:['data-mode']});brand();
 document.querySelector('#settings').onclick=()=>{settings();dlg.showModal()};
 document.body.classList.remove('locked');
 document.querySelector('#signIn').remove();
 const calendarKey='dm.preview.events.v1';
 const canEdit=user.role==='administrator';
 let events=[],vehicle,week,available=false;
 const tab=document.querySelector('#tab-pre');
 window.raceDates=[];
 async function refreshCalendar(){
  week=raceWeek();
  try{
   if(server){
    if(!vehicle){
     const cars=(await api('vehicles')).vehicles;
     vehicle=cars.find(c=>/350z/i.test(c.model))||cars[0];
    }
    events=(await api('events')).events.filter(e=>e.vehicleId===vehicle?.id);
   }else events=JSON.parse(localStorage.getItem(calendarKey)||'[]');
   available=true;
  }catch{available=false}
  const dates=scheduled(events,week);
  const changed=JSON.stringify(dates)!==JSON.stringify(window.raceDates);
  window.raceDates=dates;
  tab.querySelector('span').textContent=dates.length?'Checks':'Calendar';
  if(changed)window.dispatchEvent(new Event('race-week'));
 }
 function calendar(){
  panel('Race calendar');
  el(dlg,'p',available?'Checks appear Monday through Sunday, Dallas time.':'Could not refresh the calendar. Showing last known dates.','fine');
  if(!server)el(dlg,'p','Preview calendar · This browser only','eyebrow');
  const lines=events.filter(e=>e.startsOn).sort((a,b)=>a.startsOn.localeCompare(b.startsOn));
  if(!lines.length)el(dlg,'p','No track days scheduled.');
  const history=el(dlg,'details');el(history,'summary','Past events');
  async function commit(event,data){
   if(server){
    if(event)await api('events/'+encodeURIComponent(event.id)+'/dates','POST',data);
    else await api('events','POST',{...data,vehicleId:vehicle.id});
   }else{
    const next=event?events.map(e=>e.id===event.id?{...e,...data}:e):[...events,{...data,id:crypto.randomUUID()}];
    localStorage.setItem(calendarKey,JSON.stringify(next));
   }
   await refreshCalendar();calendar();
  }
  function datesForm(parent,event){
   const f=el(parent,'form');
   if(!event){
    input(f,'Event / track','name','text','',80);
    const type=el(el(f,'label','Driving activity'),'select');type.name='series';
    for(const label of ['Endurance','HPDE','Time trial','Test day','Race'])el(type,'option',label);
   }
   const start=input(f,'First day','startsOn','date',event?.startsOn||'');
   const end=input(f,'Last day (optional)','endsOn','date',event?.endsOn||'');end.required=false;
   start.onchange=()=>{end.min=start.value};
   submit(f,event?'Save dates':'Schedule event',async data=>{
    data.endsOn ||= data.startsOn;
    if(data.endsOn<data.startsOn||(!event&&!data.name.trim()))throw Error('Check event name and dates.');
    await commit(event,data);
   });
  }
  for(const event of lines){
   const active=window.raceDates.some(e=>e.id===event.id);
   const row=el((event.endsOn||event.startsOn)<week.start?history:dlg,'section','','raceDate');
   el(row,'small',[active?'THIS WEEK':'',event.series].filter(Boolean).join(' · '),'eyebrow');
   el(row,'h3',event.name);
   el(row,'p',displayDate(event.startsOn)+(event.endsOn&&event.endsOn!==event.startsOn?' – '+displayDate(event.endsOn):''),'fine');
   if(active)btn(row,'Open checks',()=>{dlg.close();window.dispatchEvent(new CustomEvent('open-race',{detail:event.id}))},'action');
   if(canEdit){
    const edit=el(row,'details');el(edit,'summary','Change dates');datesForm(edit,event);
    btn(edit,'Remove from calendar',async()=>{
     if(!confirm('Remove these dates? Saved inspections will remain.'))return;
     try{await commit(event,{startsOn:null,endsOn:null})}catch(e){el(edit,'p',e.message,'notice')}
    });
   }
  }
  history.hidden=history.children.length===1;
  if(canEdit){el(dlg,'h3','Add track day');datesForm(dlg)}
  btn(dlg,'Inspection history',()=>window.showRaceHistory(dlg,panel),'wide');
 }
 window.openCalendar=()=>{calendar();if(!dlg.open)dlg.showModal()};
 await refreshCalendar();
 setInterval(refreshCalendar,60000);
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshCalendar()});
 window.addEventListener('storage',e=>{if(e.key===calendarKey)refreshCalendar()});
 await import('./app.js');
 if(choice.start==='pre'&&window.raceDates.length)document.querySelector('#tab-pre').click();
 if(server){
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
  setInterval(()=>api('me').catch(()=>{}),60000);
 }
 function panel(title){
  dlg.replaceChildren();const h=el(dlg,'div','','accountTop');el(h,'h2',title);
  btn(h,'Close',()=>dlg.close());dlg.scrollTop=0;
 }
 function settings(){
  panel('Settings');
  el(dlg,'p',user.displayName+' · '+(server?user.role==='administrator'?'Administrator':'Crew':'Preview only'),'eyebrow');
  if(!server){
   const adminView=user.role==='administrator';
   btn(dlg,adminView?'Switch to crew preview':'Switch to admin preview',()=>{
    sessionStorage.setItem('dm.nextPreview',adminView?'race_day':'administrator');
    location.reload();
   },'action');
  }
  btn(dlg,'Race calendar',calendar,'wide');
  if(user.role==='administrator')btn(dlg,'Admin panel',admin,'action');
  el(dlg,'h3','On this device');
  const f=el(dlg,'form'),s=el(el(f,'label','Opening screen'),'select');
  for(const [id,label] of [['overview','Dashboard'],['pre','Checks during race week']])el(s,'option',label).value=id;
  s.value=choice.start||'overview';
  const l=el(f,'label','Larger touch targets','toggle'),c=el(l,'input');c.type='checkbox';c.checked=!!choice.large;
  submit(f,'Save preferences',()=>{
   choice={start:s.value,large:c.checked};localStorage.setItem(prefs,JSON.stringify(choice));
   document.body.classList.toggle('largeTargets',c.checked);
  });
  if(server){
   const d=el(dlg,'details');el(d,'summary','Change password');
   const form=el(d,'form');input(form,'Current password','currentPassword','password','','256');
   input(form,'New password','newPassword','password','',256).minLength=8;
   submit(form,'Update password',async data=>{await api('me/password','POST',data);form.reset()});
  }
  el(dlg,'p','Inspection logs, driver presets and parts lists stay on this browser.','fine');
  const error=el(dlg,'p','','notice');
  btn(dlg,server?'Sign out':'Exit preview',async()=>{
   try{if(server)await api('session','DELETE')}
   catch{error.textContent='Sign-out failed. Reconnect and retry.';return}
   sessionStorage.removeItem('dm.session');sessionStorage.removeItem('dm.previewRole');location.reload();
  },'wide');
 }
 async function admin(){
  panel('Admin panel');btn(dlg,'‹ Settings',settings);
  el(dlg,'p',server?'Team changes apply when crew reload.':'Preview · Changes stay on this device.','fine');
  const f=el(dlg,'form');input(f,'Team name','team','text',team.team,48);input(f,'Car number / label','car','text',team.car,32);
  input(f,'Team briefing','brief','textarea',team.brief,300);
  input(f,'Additional pre-race checks · one per line','checks','textarea',team.checks.join('\n'),1211).rows=5;
  submit(f,'Save team settings',async data=>{
   data.checks=[...new Set(data.checks.split('\n').map(x=>x.trim()).filter(Boolean))];
   if(data.checks.length>12||data.checks.some(x=>x.length>100))throw Error('Use up to 12 lines, 100 characters each.');
   if(server)await api('dashboard','POST',data);else localStorage.setItem('dm.preview.team',JSON.stringify(data));
   if(!server)sessionStorage.setItem("dm.resumeAdmin","1");
   location.reload();
  });
  el(dlg,'h3','Crew accounts');
  if(!server){el(dlg,'p','Account management is available on the team server.','fine');return}
  const people=el(dlg,'div');
  const d=el(dlg,'details');el(d,'summary','Add crew member');
  const form=el(d,'form');input(form,'Display name','displayName');input(form,'Username','username');
  input(form,'Initial password','newPassword','password','',256).minLength=8;
  submit(form,'Create crew account',async data=>{
   await api('users','POST',{username:data.username,displayName:data.displayName,password:data.newPassword,role:'race_day'});
   form.reset();await admin()
  });
  try{for(const u of (await api('users')).users)el(people,'p',u.displayName+' · '+u.username+' · '+(u.role==='administrator'?'Admin':'Crew'))}
  catch(err){people.textContent=err.message}
 }
}
async function start(){
 if(token){
  try{user=(await api('me')).user;await enter();return}
  catch{sessionStorage.removeItem('dm.session');token=''}
 }
 const f=el(entry,'form');
 const name=input(f,'Username','username');
 name.autocapitalize='none';name.spellcheck=false;
 const password=input(f,'Password','password','password','',256);
 if(server){
  const wrap=el(f,'div','','reveal');
  wrap.append(password.parentElement);
  const show=btn(wrap,'Show',()=>{
   const hidden=password.type==='password';
   password.type=hidden?'text':'password';
   show.textContent=hidden?'Hide':'Show';
   show.setAttribute('aria-label',hidden?'Hide password':'Show password');
  });
  show.setAttribute('aria-label','Show password');
  document.addEventListener('visibilitychange',()=>{
   if(document.hidden&&password.type==='text')show.click();
  });
 }
 if(!server){
  // Hosted demo has no authentication endpoint. Keep credentials off this page.
  f.onsubmit=e=>e.preventDefault();
  for(const field of f.elements)field.disabled=true;
  btn(f,'Sign in',()=>{},'action').disabled=true;
  const note=el(entry,'p','Sign-in is available on the team server.','fine');
  const demo=role=>{
   user={displayName:role==='administrator'?'Admin':'Crew',role};
   enter();
  };
  const next=sessionStorage.getItem('dm.nextPreview');
  if(['race_day','administrator'].includes(next)){
   sessionStorage.removeItem('dm.nextPreview');demo(next);return;
  }
  const preview=el(entry,'div');preview.hidden=true;
  const toggle=btn(entry,'Team preview',()=>{
   note.hidden=true;preview.hidden=false;toggle.hidden=true;f.hidden=true;
   document.querySelector('#signIn h1').textContent='Team preview';
   preview.querySelector('button').focus();
  },'wide');
  el(preview,'p','Preview changes stay on this iPad.','fine');
  btn(preview,'Preview as admin',()=>demo('administrator'),'action');
  btn(preview,'Preview as crew',()=>demo('race_day'),'wide');
  btn(preview,'Back to sign in',()=>{
   preview.hidden=true;toggle.hidden=false;f.hidden=false;note.hidden=false;
   document.querySelector('#signIn h1').textContent='Sign in';toggle.focus();
  },'wide backLogin');
  return;
 }
 submit(f,'Sign in',async data=>{
  const result=await api('session','POST',data);
  token=result.token;user=result.user;sessionStorage.setItem('dm.session',token);await enter();
 });
}
start();
