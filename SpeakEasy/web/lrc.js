export function parseLyrics(text=''){
  const timed=[],plain=[];
  let offset=0,artist='',title='',album='';
  for(const raw of text.replace(/^\uFEFF/,'').split(/\r\n?|\n/)){
    const s=raw.trim().slice(0,1800);
    const tag=s.match(/^\[(ar|al|ti|offset|by|re|ve|length|au):(.+)\]$/i);
    if(tag){
      const value=tag[2].trim().slice(0,160);
      switch(tag[1].toLowerCase()){
        case 'ar': artist=value;break;
        case 'al': album=value;break;
        case 'ti': title=value;break;
        case 'offset': if(/^[+-]?\d{1,6}$/.test(value))offset=Number(value)/1000;break;
      }
      continue;
    }
    const stamps=/\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g;
    const label=s.replace(stamps,'').replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g,'').trim();
    if(!label)continue;
    plain.push(label);
    for(const m of s.matchAll(stamps)){
      timed.push({time:Number(m[1])*60+Number(m[2])+Number('0.'+(m[3]||'0')),label});
    }
    if(timed.length>=2500||plain.length>=2500)break;
  }
  const rows=[];
  for(const {time,label} of timed.sort((a,b)=>a.time-b.time)){
    const prev=rows.at(-1);
    if(prev&&prev.time===time-offset){
      if(prev.label!==label&&prev.label.length<500)prev.label+='  /  '+label;
    }else rows.push({time:time-offset,label});
  }
  return {rows,plain,artist,album,title};
}

export function atTime(rows,seconds){
  let lo=0,hi=rows.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(rows[mid].time<=seconds)lo=mid+1;
    else hi=mid;
  }
  return lo-1;
}
