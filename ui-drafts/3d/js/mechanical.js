import {rotor} from './rotors.js';
import {catback} from './dna.js';
import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from '../vendor/meshopt.js';

export async function loadMechanical() {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  // Use full-resolution service geometry on touch screens too.
  const [main,repair]=await Promise.all(['race','precision'].map(file=>
    loader.loadAsync(new URL('../models/'+file+'.glb',import.meta.url).href)));
  const replacements=new Map(repair.scene.children.map(n=>[n.userData.team_id,n]));
  for(const n of [...main.scene.children]){
    const full=replacements.get(n.userData.team_id);
    if(full){main.scene.remove(n);main.scene.add(full)}
  }
  return main.scene;
}

export function install(THREE, model, inner, hubs, callouts, replaced) {
  // Map the two axle midpoints with a single similarity transform.
  const front = hubs.lf.clone().lerp(hubs.rf, .5);
  const rear = hubs.lr.clone().lerp(hubs.rr, .5);
  const axis = front.clone().sub(rear);
  const scale = axis.length() / 2.65;
  model.scale.setScalar(scale);
  model.position.copy(front);
  model.quaternion.setFromUnitVectors(new THREE.Vector3(1,0,0), axis.normalize());
  model.name = 'Z33-Mechanical';
  const ids = new Set();
  const targets = {};
  model.traverse(node => {
    const meta = node.userData;
    if (!meta.team_id || !meta.stage) return;

    const stage = Number(meta.stage);
    const name = node.name;
    let system = ({1:'suspension',2:'suspension',3:'brakes',4:'drivetrain',5:'wheels',7:'engine',8:'drivetrain',9:'fuel'})[stage];
    const num=Number(meta.team_id.split('-')[1]);
    if(stage===1 && num<=2)rotor(node,num===1);
    serviceDetail(THREE,node,stage,num);
    if (stage === 1 && (num<=4 || (num>=107 && num<=108) || (num>=111 && num<=180) || num>=483)) system='brakes';
    if (stage===7 && num>=608 && num<=645) system='exhaust';
    let category = system;
    if (system === 'suspension' || system === 'brakes') category = (stage === 1 ? 'front-' : 'rear-') + system;
    const corner = name.match(/_(FL|FR|RL|RR)_/)?.[1];
    const part = stage === 5 ? ({FL:'lf',FR:'rf',RL:'lr',RR:'rr'})[corner] : system;
    if (stage === 8 && !targets.drivetrain) targets.drivetrain = node;
    if (stage === 9 && !targets.fuel) targets.fuel = node;
    node.traverse(mesh => {
      if (!mesh.isMesh) return;
      ids.add(meta.team_id);
      Object.assign(mesh.userData, {team_id:meta.team_id, category, system, part, inner:true,
        solidMat:mesh.material, baseMat:mesh.material, cage:stage===10});
      mesh.userData.ref=meta.part_number||meta.reference||meta.pn; mesh.userData.label=name;
    });
  });
  if (ids.size !== 1957) throw new Error('Incomplete mechanical assembly');
  targets.exhaust=catback(THREE,model);
  for (const old of replaced) inner.remove(old);
  Object.assign(callouts, targets);
  inner.add(model);
  inner.updateWorldMatrix(true,true);
  model.userData.parts = ids.size;
  document.documentElement.dataset.mechanical = ids.size;
}

// Dimensions follow the estimated model envelope. The lathed faces avoid
// collapsed facets on small circular parts in the compressed meshes.
function serviceDetail(T,node,stage,i){
 const alt=stage===7&&(i===124||i===125);
 const link=stage===1&&[465,466,473,474].includes(i)||stage===2&&[369,370,377,378].includes(i);
 if(!alt&&!link)return;
 node.clear();
 const steel=new T.MeshStandardMaterial({color:0x676e76,roughness:.46,metalness:.45});
 const dark=new T.MeshStandardMaterial({color:0x252a31,roughness:.55,metalness:.23});
 const rubber=new T.MeshStandardMaterial({color:0x1e2023,roughness:.86});
 const axis=alt?1:stage===1?-1:0;
 function lathe(points,mat,segments=72){
  const geo=new T.LatheGeometry(points.map(([r,a])=>new T.Vector2(r/1000,a/1000)),segments);
  const mesh=new T.Mesh(geo,mat);
  if(axis)mesh.rotation.z=-axis*Math.PI/2;
  else mesh.rotation.x=Math.sign(-node.position.z)*Math.PI/2;
  mat.side=T.DoubleSide;node.add(mesh);
 }
 if(alt&&i===124){
  const edge=[[8,-36],[16,-36],[16,-10],[30,-10],[32,-12],[32,-10]];
  for(let k=0;k<6;k++)edge.push([30,-8.4+3.2*k],[32,-6.8+3.2*k]);
  lathe([...edge,[32,13],[30,13],[28,11],[26,0],[18,0],[16,6],[8,6],[8,-36]],dark,112);
  lathe([[0,-3],[8,-3],[8,16],[7,17],[0,17]],steel);
 }else if(alt){
  lathe([[8,-5],[15,-5],[15,-3],[13,-3],[13,3],[11,4],[8,4],[8,-5]],steel,6);
 }else{
  lathe([[0,-12],[9,-12],[13,-10],[14,-7],[14,4],[13,7],[10,8],[0,8]],steel);
  lathe([[0,-12.3],[8,-12.3],[9,-11],[0,-11]],dark);
  lathe([[6,6],[12,6],[13,8],[13,9],[11,10],[12,12],[11,14],[8,16],[8,18],[5,18],[5,6]],rubber);
  lathe([[6,16],[8.2,16],[8.2,17],[6,17]],steel);
 }
}
