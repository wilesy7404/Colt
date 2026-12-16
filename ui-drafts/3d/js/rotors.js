import * as T from 'three';
// Generate at display time, independent of mesh simplification and quantization.
// Local +Z faces outboard. Both cheeks meet the internal vanes at their edges.
export function rotor(node, left){
 node.clear();
 const group=new T.Group();
 group.scale.setScalar(.001);
 if(left)group.rotation.y=Math.PI;
 node.add(group);
 const steel=new T.MeshStandardMaterial({color:0xa6aaae,roughness:.56,metalness:.38,side:T.DoubleSide});
 const cast=new T.MeshStandardMaterial({color:0x676d72,roughness:.7,metalness:.24,side:T.DoubleSide});
 function add(geometry,material){
  const mesh=new T.Mesh(geometry,material);group.add(mesh);return mesh;
 }
 function ring(r,R,front,depth,holes=false){
  const disk=new T.Shape();disk.absarc(0,0,R,0,2*Math.PI,false);
  function hole(x,y,r){const p=new T.Path();p.absarc(x,y,r,0,2*Math.PI,true);disk.holes.push(p)}
  hole(0,0,r);
  if(holes)for(let i=0;i<5;i++){const t=i*2*Math.PI/5;hole(57.15*Math.cos(t),57.15*Math.sin(t),7.6)}
  add(new T.ExtrudeGeometry(disk,{depth,bevelEnabled:false,curveSegments:80}),holes?cast:steel).position.z=front-depth;
 }
 ring(34,82,0,8,true);
 ring(91,162,-19,8);
 ring(98,162,-41,8);
 const hat=new T.LatheGeometry([[82,0],[88,-5],[91,-19],[91,-27],[86,-24],[80,-8],[82,-8]].map(p=>new T.Vector2(...p)),160);
 add(hat,cast).rotation.x=Math.PI/2;
 const vane=new T.BoxGeometry(61,4,14);
 for(let i=0;i<48;i++){
  const angle=i*Math.PI/24,m=add(vane,cast);m.rotation.z=angle;
  m.position.set(128.5*Math.cos(angle),128.5*Math.sin(angle),-34);
 }
}
