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
 await import('./app.js');
 if(choice.start==='pre')document.querySelector('#tab-pre').click();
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
  if(user.role==='administrator')btn(dlg,'Admin panel',admin,'action');
  el(dlg,'h3','On this device');
  const f=el(dlg,'form'),s=el(el(f,'label','Opening screen'),'select');
  for(const [id,label] of [['overview','Dashboard'],['pre','Checks']])el(s,'option',label).value=id;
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
 if(!server){
  document.querySelector('#signIn h1').textContent='Team preview';
  el(entry,'p','Explore the dashboard without a password. Real accounts require the team server.','fine');
  const demo=role=>{sessionStorage.setItem('dm.previewRole',role);user={displayName:role==='administrator'?'Admin':'Crew',role};enter()};
  const previewRole=sessionStorage.getItem('dm.previewRole');if(['administrator','race_day'].includes(previewRole)){demo(previewRole);return}
  btn(entry,'Preview as admin',()=>demo('administrator'),'action');
  btn(entry,'Preview as crew',()=>demo('race_day'),'wide');return;
 }
 if(token){
  try{user=(await api('me')).user;await enter();return}
  catch{sessionStorage.removeItem('dm.session');token=''}
 }
 const f=el(entry,'form');input(f,'Username','username');input(f,'Password','password','password','',256);
 submit(f,'Sign in',async data=>{
  const result=await api('session','POST',data);
  token=result.token;user=result.user;sessionStorage.setItem('dm.session',token);await enter();
 });
}
start();
