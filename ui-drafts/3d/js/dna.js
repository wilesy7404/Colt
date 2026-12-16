// Dimensions in millimeters. Vehicle datum is front axle, positive X forward.
// Redline360 CBE-350Z-G35-D-T2 imagery. See FIT.md for estimated dimensions.
export function catback(T, parent, tipOD=88.9) {
 const group=new T.Group();group.name='DNA cat-back';parent.add(group);
 const silver=new T.MeshStandardMaterial({color:0xbec1c3,metalness:.74,roughness:.3,side:T.DoubleSide});
 const dark=new T.MeshStandardMaterial({color:0x35383a,metalness:.5,roughness:.5,side:T.DoubleSide});
 const V=(x,y,z)=>new T.Vector3(x,y,z).multiplyScalar(.001);
 let serial=0,side,section,joint;
 function mesh(label,part,geo,mat=silver){
  const o=new T.Mesh(geo,mat);group.add(o);o.name=side+' '+label;
  o.userData={stage:11,section,joint,side,team_id:'DNA-'+String(++serial).padStart(3,'0'),category:'exhaust',system:'exhaust',part:'exhaust',inner:true,solidMat:mat,baseMat:mat,family:part,reference:'CBE-350Z-G35-D-T2 (kit)'};
  return o;
 }
 function pipe(label,part,pts,r=30.15){
  const path=new T.CatmullRomCurve3(pts.map(p=>V(...p)));
  return mesh(label,part,new T.TubeGeometry(path,Math.max(8,pts.length*5),r/1000,24,false));
 }
 // Sweep a turned profile. The last tip rings are tilted together for a slash cut.
 function shell(label,part,a,b,profile,mat=silver,n=40){
  const p=V(...a),axis=V(...b).sub(p).normalize(),q=new T.Vector3(0,1,0).cross(axis).normalize(),h=axis.clone().cross(q),vs=[],ix=[];
  profile.forEach(([x,r,k=0],j)=>{
   for(let i=0;i<n;i++){
    const t=i*2*Math.PI/n,u=j*n+i,v=j*n+(i+1)%n;
    vs.push(...p.clone().addScaledVector(axis,(x+k*r*Math.sin(t))*.001).addScaledVector(q,r*.001*Math.cos(t)).addScaledVector(h,r*.001*Math.sin(t)).toArray());
    if(j)ix.push(u-n,v-n,u,u,v-n,v);
   }
  });
  const geo=new T.BufferGeometry();geo.setAttribute('position',new T.Float32BufferAttribute(vs,3));geo.setIndex(ix);geo.computeVertexNormals();return mesh(label,part,geo,mat);
 }
 for(const s of [-1,1]){
  side=s<0?'LH':'RH';
  const pt=(x,y,z)=>[-x,y,z*s];
  const turn=(label,part,x,y,z,pr,mat,n)=>shell(label,part,pt(x,y,z),pt(x+1,y,z),pr,mat,n);
  const line=(label,part,points,r)=>pipe(label,part,points.map(p=>pt(...p)),r);
  section=1;joint=0;
  line('inlet bend','Inlet pipes',[[850,-150,258],[922,-163,258],[1020,-182,205],[1135,-186,100],[1240,-188,64],[1340,-188,64]]);
  const a=pt(966,-174,238),b=pt(1100,-185,125);
  shell('braided flex','Flex sections',a,b,[[0,31],[4,38],[17,38],[20,36],...Array.from({length:41},(_,i)=>[21+i*2.45,38+(i%2)*2]),[122,36],[125,38],[139,38],[142,30]],dark);
  section=2;joint=0;
  line('resonator core','Resonators',[[1340,-188,64],[1850,-188,64]]);
  turn('resonator','Resonators',1380,-188,64,[[0,30],[12,32],[32,48],[39,49],[343,49],[349,48],[370,32],[380,30]]);
  section=3;joint=0;
  line('center tube','Midpipes',[[1850,-188,64],[2070,-190,64],[2220,-199,103],[2440,-207,154],[2620,-211,166],[2840,-193,167]]);
  section=4;joint=0;
  line('rear elbow','Rear bends',[[2840,-193,167],[2900,-175,166],[2954,-151,189],[3000,-134,238]]);
  const start=pt(3000,-134,238),end=pt(3170,-134,511);
  shell('silencer','Mufflers',start,end,[[0,30],[16,31],[26,45],[43,76],[47,79],[52,80],[56,78],[264,78],[267,80],[272,79],[277,76],[297,43],[305,31],[322,30]]);
  line('outlet elbow','Rear bends',[[3170,-134,511],[3210,-134,561],[3254,-134,585],[3330,-134,585],[3380,-134,585]]);
  const R=tipOD/2;
  turn('rolled outlet','Tips',3350,-134,585,[[0,30],[6,33],[30,R-1],[35,R],[187,R,.28],[190,R-1,.28],[191,R-3,.28],[190,R-5,.28],[187,R-6,.28],[179,R-6,.28]],silver,64);
  turn('tip liner','Tips',3350,-134,585,[[180,R-6,.28],[40,R-6],[12,28],[0,28]],dark,64);
  for(const [x,y,z] of [[850,-150,258],[1340,-188,64],[1850,-188,64],[2840,-193,167]]){
   joint=[850,1340,1850,2840].indexOf(x)+1;
   for(const k of [-1,0,1]){
    section=k===0?0:joint-(k===1?0:1);
    // rounded diamond around the bore
    const d=new T.Shape();d.moveTo(-.052,.014);d.lineTo(-.016,.036);d.quadraticCurveTo(0,.043,.016,.036);d.lineTo(.052,.014);d.quadraticCurveTo(.067,0,.052,-.014);d.lineTo(.016,-.036);d.quadraticCurveTo(0,-.043,-.016,-.036);d.lineTo(-.052,-.014);d.quadraticCurveTo(-.067,0,-.052,.014);
    for(const h of [-.046,0,.046]){const hole=new T.Path();hole.absarc(h,0,h?.0056:.028,0,Math.PI*2);d.holes.push(hole)}
    const m=mesh(k?'flange':'seal',k?'Flanges':'Gaskets',new T.ExtrudeGeometry(d,{depth:k?.008:.002,bevelEnabled:false,curveSegments:12}),k?silver:dark);
    m.rotation.y=Math.PI/2;m.position.copy(V(...pt(x+(k===1?9:k===0?1:-1),y,z)));
   }
   section=0;
   for(const j of [-46,46]){
    turn('joint bolt','Fasteners',x,y,z+j,[[-15,7.5],[-14,8],[-10,8],[-9,7],[-9,4.9],[19,4.9],[20,4.1]],silver,6);
    turn('joint nut','Fasteners',x,y,z+j,[[9,8],[16,8],[16,5],[9,5]],dark,6);
   }
  }
  for(const [x,y,z] of [[1830,-188,64],[2920,-165,169],[3240,-134,584]]){
   joint=0;section=x===1830?2:4;
   line('bent hanger','Hangers',[[x,y+23,z],[x,y+56,z+12],[x-6,y+91,z+24],[x-12,y+102,z+41],[x-12,y+102,z+94]],5);
  }
 }
 // Approximate upstream connections, distinct from the DNA hardware.
 for(const s of [-1,1]){
  side=s<0?'LH':'RH';
  const a=[-350,82,255*s],b=[-705,-141,258*s];
  const down=pipe('front pipe','Front pipes',[a,[-425,30,256*s],[-595,-80,258*s],b,[-775,-150,258*s],[-850,-150,258*s]],28);
  const cat=shell('converter','Converters',a,b,[[66,28],[80,30],[116,53],[124,56],[130,55],[302,55],[306,56],[314,54],[351,30],[360,28]]);
  for(const obj of [down,cat]){
   obj.userData.team_id='LINK-'+obj.userData.team_id.slice(4);
   obj.userData.reference='Estimated connection · upstream of kit';
  }
 }
 return group;
}
