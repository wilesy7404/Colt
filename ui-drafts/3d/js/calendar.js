// Use local calendar days, independent of device zone and DST transitions.
export function raceWeek(now=new Date()){
 const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
 const date=new Date(today+'T00:00:00Z');
 const monday=date.getTime()-((date.getUTCDay()+6)%7)*86400000;
 const day=n=>new Date(monday+n*86400000).toISOString().slice(0,10);
 return {start:day(0),end:day(6),today};
}
export function scheduled(events,week){
 return events.filter(e=>e.startsOn&&e.startsOn<=week.end&&(e.endsOn||e.startsOn)>=week.start)
  .sort((a,b)=>a.startsOn.localeCompare(b.startsOn));
}
export function displayDate(day){
 return new Date(day+'T00:00:00Z').toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
}
