import {rotor} from './rotors.js';
import {catback} from './dna.js';
import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from '../vendor/meshopt.js';

export async function loadMechanical() {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const mobile=matchMedia('(max-width: 900px), (pointer: coarse)').matches;
  const [main,repair]=await Promise.all([mobile?'mobile':'race','precision'].map(file=>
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
    if (stage === 1 && (num<=4 || (num>=107 && num<=108) || (num>=111 && num<=180))) system='brakes';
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
