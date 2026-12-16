// Stable export IDs, independent of mesh order or catalog supersessions.
// A view can contain many meshes and share a kit number with other views.
import {numbers,names} from './catalog.js';
export const priority={
 Brakes:['Brake pads','Rotors','Calipers','Pad hardware'],
 Engine:['Alternator','Belt drive','Ignition coils','Spark plugs','Oil filter'],
 Transmission:['Clutch slave cylinder','Clutch disc','Shifter','Transmission mount'],
 Drivetrain:['Axles','Differential','Driveshaft','Driveshaft bolts'],
 'Front suspension':['Coilovers','Hubs & bearings','Lower arms','Upper arms','Compression rods','Stabilizer links'],
 'Rear suspension':['Dampers','Springs & adjusters','Hubs & bearings','Spring arms','Stabilizer links'],
 Steering:['Rack assembly','Inner tie rods','Outer tie rods','Power steering pump'],
 'Wheels & tires':['Tires','Wheels','Lug nuts','Valve stems'],
 Fuel:['Pump modules'],Exhaust:['DNA cat-back','O₂ sensors']
};
export const kit='GSP26-8UAS2';
export function track(r){
 const [s,n]=r.id.split('-'),i=+n,p=numbers[r.id]||'';
 const between=(a,b)=>i>=a&&i<=b;
 const side=r.box.min.z+r.box.max.z<0?'L':'R';
 const at=(family,pn=p,loc='',title=family,note='')=>Object.assign(r,{family,pn,loc,title,note,key:pn||family,hidden:false});
 const hardware=()=>at('Bolts & hardware',p,'',names[p]||r.label);
 const fast=/bolt(?! land)|washer|nut$|screw/i.test(r.label);
 const front=side+'F',rear=side+'R';
 r.hidden=true;r.key='';r.pn='';r.loc='';
 if(s==='DNA')return at('DNA cat-back','CBE-350Z-G35-D-T2','','DNA dual cat-back');
 if(s==='LINK'||s==='S10'){r.system='';return}
 if(s==='S1'&&i>=483){r.system='Brakes';r.corner=front}
 if(r.system==='Brakes'){
  if(['Rotors','Dust shields','Mounting bolts','Brake pads'].includes(r.family))return at(r.family,p,'',names[p]||r.family);
  if(r.family==='Pad shims')return at('Brake pads','D4060-CD00B','','Rear brake pad kit');
  if(['Retaining pins','Spring clips'].includes(r.family))return at('Pad hardware',s==='S1'?'41218-12U26':'44218-12U26','','Pad retaining hardware');
  const cal=(s==='S1'?'41':'44')+(r.corner[0]==='L'?'011':'001')+'-CD000';
  return at('Calipers',cal,'',names[cal]||'Brembo caliper');
 }
 if(s==='S5')return at(r.family==='Valve caps'?'Valve stems':r.family,p,'',names[p]||r.family);
 if(s==='S1'){
  if(i<=94)return at('Hubs & bearings','40202-AL56C',front,'Front hub & bearing assembly');
  if(between(281,328))return at('Coilovers',kit,front,'TEIN front coilover','Complete kit number. Original top mount shown for context.');
  if(between(273,280)||between(438,445))return;
  if(i>=329&&i<=330)return at('Inner tie rods','48521-CD025',front,'Inner tie rod','2003 catalog reference. Confirm rack version before ordering.');
  if(between(331,342))return at('Outer tie rods',side==='L'?'48640-AL585':'48520-AL525',front,'Outer tie rod');
  if(between(343,376))return at('Rack assembly','49200-CD005','','Steering rack assembly');
  if(between(463,480))return at('Stabilizer links',side==='L'?'54668-AL502':'54618-AL502',front,'Front stabilizer link');
  if(fast)return p&&hardware();
  if(i<181||between(243,250))return at('Uprights',side==='L'?'40015-AL550':'40014-AL550',front,'Front upright');
  if(i<217)return at('Upper arms',numbers['S1-0'+(side==='L'?181:182)],front,'Front upper arm');
  if(i<243||i>=481)return at('Lower arms',numbers['S1-0'+(side==='L'?217:218)],front,'Front lower arm');
  if(i<273)return at('Compression rods',numbers['S1-0'+(side==='L'?251:252)],front,'Compression rod');
  if(i<411)return at('Front subframe','54401-CD000');
  if(i<438)return at('Subframe brace','544B2-CD100');
  if(i===446)return at('Stabilizer bar','','','Front stabilizer bar','Nissan lists 54610-AM001 and 54610-CD700. Confirm by VIN before ordering.');
  if(p)return at('Stabilizer mounts',p,front,names[p]||r.label);
 }
 if(s==='S2'){
  if(between(152,167))return at('Hubs & bearings','',rear,'Rear hub & bearing assembly','Stage as a pressed spare. Hub 43202-AG000 and bearing 43210-AL505 are separate Nissan parts.',);
  if(between(294,311))return at('Springs & adjusters',kit,rear,'TEIN rear spring & adjuster','Kit number covers all four corners.');
  if(between(312,345))return at('Dampers',kit,rear,'TEIN rear damper','Complete kit number. Original upper mount shown for context.');
  if(between(385,386))return;
  if(between(367,384))return at('Stabilizer links',side==='L'?'54668-CD000':'54618-AL510',rear,'Rear stabilizer link');
  if(fast)return p&&hardware();
  if(i<68)return at('Rear subframe','55400-CD020');
  if(i<78||i>=387)return p&&at('Braces',p,'',names[p]||r.label);
  if(i<152)return at('Uprights',side==='L'?'43019-AL500':'43018-AL500',rear,'Rear upright');
  if(i<206)return at('Upper arms',side==='L'?'55502-AL505':'55501-AL505',rear,'Rear upper arm');
  if(i<234)return at('Lower links','551A0-AL500',rear,'Rear lower link');
  if(i<262)return at('Radius rods','55110-AL510',rear,'Rear radius rod');
  if(i<294)return at('Spring arms','551B0-AL500',rear,'Spring arm');
  if(i<349)return at('Stabilizer bar','56230-AM001','','Rear stabilizer bar');
  if(p&&p!=='55400-CD020')return at('Stabilizer mounts',p,rear,names[p]||r.label);
 }
 if(s==='S4'){
  if(i<=21||i===66||i===67)return at('Differential','38301-2C422','','R200V differential','Manual catalog reference. Confirm VLSD, ratio and supersession by VIN.');
  if(i<=39)return at('Axles',side==='L'?'39601-AM600':'39601-AR400',rear,'Rear CV axle assembly','Original Nissan reference. Availability may be limited.');
  if(i<=65)return p&&hardware();
  if(i<76)return at('Driveshaft bolts',p,'',names[p]||r.label);
  return at('Driveshaft','37000-CD000','','Carbon driveshaft');
 }
 if(s==='S7'){
  r.system='Engine';
  const bank=side==='L'?'Left bank':'Right bank';
  if(i===681||i===684||between(608,645)){
   r.system='Exhaust';
   if(i===681||i===684)return at('O₂ sensors',p,bank,'Upstream O₂ sensor');
   if(i===609||i===628)return at('Manifolds',p,bank,'Exhaust manifold');
   return;
  }
  if(between(158,195)){
   r.system='Transmission';
   if(between(160,168))return at('Flywheel','12310-CD001');
   if(between(177,182))return at('Clutch disc','30100-CD019');
   if(between(183,186))return at('Pressure plate','');
   return fast&&p&&hardware();
  }
  if(between(593,607)||i===124||i===125)return at('Alternator','23100-CD010','','Alternator assembly');
  if(i===128)return at('Belt drive',p,'','Alternator & power steering belt');
  if(i===122||i===123)return at('Belt drive','12303-AL501','','Crank pulley');
  if(i===126||i===127)return at('Belt drive','49586-AL500','','Power steering pulley');
  if(between(661,666))return at('Belt drive','21051-4P110','','Upper idler pulley');
  if(between(667,674))return at('Belt drive','','','Adjustable idler');
  if(i===130||i===675){r.system='Steering';return at('Power steering pump','49110-AM600')}
  if(i===135||i===136)return at('Oil filter','15208-65F00');
  if(i===21||i===41)return at('Valve covers',p,bank,'Valve cover');
  if(i===197||i===378)return at('Valve cover gaskets',p,bank,'Valve cover gasket');
  const cyl=r.label.match(/CYL\s*(\d)/i)?.[1];
  if(cyl&&/NGK/i.test(r.label))return at('Spark plugs','22401-5M015','Cylinder '+cyl,'NGK PLFR5A-11');
  if(cyl&&/ignition coil|coil protector|coil contact/i.test(r.label))return at('Ignition coils','22448-AL615','Cylinder '+cyl,'Ignition coil assembly');
  if(i===689)return at('Knock sensor',p);
  if(i===688)return at('Coolant temperature sensor',p);
  if(i===690)return at('Thermostat',p);
  if(i===700||i===701)return at('Starter','2330M-AM60ARW','','Starter assembly','Nissan remanufactured reference. Confirm the 6MT application.');
  if(i===68)return at('Throttle body',p);
  if([24,27,30,44,47,50,206,387].includes(i)&&p)return hardware();
 }
 if(s==='S8'){
  if(i===38||between(41,43))return at('Clutch slave cylinder','30620-CD010');
  if(i===110)return at('Transmission mount',p);
  if(i===106||i===107)return at('Shifter','32840-CD016');
  if(i===31)return at('Z1 billet front cover','');
  if(i===108||i===109)return at('Switches',p,'',r.label);
  if(i===14||i===16)return at('Fill & drain plugs',p,i===14?'Drain':'Fill','Transmission plug');
  if(i===35)return at('Clutch fork',p);
  if(fast&&p&&i<41)return hardware();
 }
 if(s==='S9'){
  if(between(5,18)||between(21,34))return at('Pump modules','',side==='L'?'Left saddle':'Right saddle','Fuel pump & module','Team dual-pump conversion. Match the installed module before ordering.');
  return at('Fuel tank','17202-CD010','','Saddle tank','Stock tank reference only. Straps and shields shown installed.');
 }
}
