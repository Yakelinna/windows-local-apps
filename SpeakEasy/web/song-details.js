import {api} from './net.js';
import {parseLyrics,atTime} from './lrc.js';
const $=id=>document.getElementById(id);
const write=(id,text)=>$(id).textContent=text;
const source=text=>write('songSource',text);
const request=(action,args,signal)=>api('library',{action,...args},signal);

export async function localDetails(file,song,signal){
  if(song)return {...await request('info',{song:song.id},signal),id:song.id,version:song.version};
  const tags=await api('file-tags',await file.slice(0,16*1024*1024).arrayBuffer(),signal);
  const name=file.name.replace(/\.[^.]+$/,'');
  const parts=name.match(/^(.+?) - (.+)$/);
  return {...tags,title:tags.title||parts?.[2]||name,artist:tags.artist||parts?.[1]||''};
}

export function initDetails({seek,warn}){
  const box=$('lyricLines'),auto=$('autoMetadata');
  // Keep successful matches in memory only. A changed file must be matched again.
  const matches=new Map();
  const cached=song=>song?.id&&matches.get(song.id)?.version===song.version?matches.get(song.id):null;
  function remember(result,edited){
    if(!info?.id)return;
    matches.delete(info.id);
    const entry={version:info.version,title:info.title,artist:info.artist,album:info.album,
      cover:result.cover,lyrics:result.lyrics,source:result.source,edited};
    matches.set(info.id,entry);
    let length=0;
    for(const value of matches.values())length+=value.cover.length+value.lyrics.length;
    while(matches.size>64||length>12*1024*1024){
      const key=matches.keys().next().value,old=matches.get(key);
      length-=old.cover.length+old.lyrics.length;matches.delete(key);
    }
  }
  let info,lyrics,seconds,now=0,index=-2,offset=0,pending,manual=false,local='',generation=0;
  const ready=request('settings').then(r=>auto.checked=r.online).catch(()=>{});
  function cancel(){pending?.abort();pending=null;}
  function sync(t){
    now=t;
    if(!lyrics?.rows.length)return;
    const next=atTime(lyrics.rows,t-offset);
    if(next===index)return;
    const smooth=Math.abs(index-next)===1&&index>=0;
    box.children[index]?.classList.remove('current');
    index=next;
    const node=box.children[next];
    node?.classList.add('current');
    const top=node?node.offsetTop-(box.clientHeight-node.offsetHeight)/2:0;
    box.scrollTo({top,behavior:smooth?'smooth':'instant'});
  }
  function draw(){
    const img=$('songCover');
    if(info.cover)img.src=info.cover;else img.removeAttribute('src');
    img.hidden=!info.cover;
    write('refName',info.title);
    write('songAuthor',info.artist||'未知歌手');
    $('songComposer').hidden=!info.composer;
    write('songComposer',info.composer?'作曲 · '+info.composer:'');
    $('songComposer').title=info.composer||'';
    write('songAlbum',info.album||'');
    $('songAlbum').title=info.album||'';
    $('songAuthor').title=info.artist||'';
    $('refName').title=info.title;
  }
  function display(text){
    lyrics=parseLyrics(text);
    info.artist||=lyrics.artist;
    info.album||=lyrics.album;
    const timed=lyrics.rows.length>0;
    box.replaceChildren();
    box.classList.toggle('timed',timed);
    $('lyricShift').hidden=!timed;
    index=-2;offset=0;write('lyricOffset','0.0 秒');
    if(timed){
      for(const {time,label} of lyrics.rows){
        const line=document.createElement('button');
        line.textContent=label;line.title=label;
        line.onclick=()=>seek(Math.min(seconds,Math.max(0,time+offset)));
        box.append(line);
      }
    }else if(lyrics.plain.length){
      box.textContent=lyrics.plain.join('\n');box.scrollTop=0;
    }else box.textContent='暂无歌词，可导入同名 LRC 或匹配歌曲资料';
    draw();sync(now);
  }
  function shift(change){
    offset=Math.max(-30,Math.min(30,offset+change));
    write('lyricOffset',(offset>0?'+':'')+offset.toFixed(1)+' 秒');sync(now);
  }
  $('lyricEarlier').onclick=()=>shift(-.5);
  $('lyricLater').onclick=()=>shift(.5);
  $('lyricChoose').onclick=()=>$('lyricFile').click();
  $('lyricFile').onchange=async e=>{
    const file=e.target.files[0],selected=info;e.target.value='';
    if(!file||!selected)return;
    if(file.size>524288)return warn('歌词文件过大，请选择 512 KB 以内的 LRC。');
    try{
      const bytes=await file.arrayBuffer();
      if(selected!==info)return;
      const head=new Uint8Array(bytes);
      let text;
      try{text=new TextDecoder(head[0]===255&&head[1]===254?'utf-16le':'utf-8',{fatal:true}).decode(bytes);}
      catch{text=new TextDecoder('gb18030').decode(bytes);}
      if(!parseLyrics(text).plain.length)throw Error();
      manual=true;display(text);
      local=lyrics.rows.length?'已导入同步歌词':'普通歌词 · 手动滚动';
      source(local);
    }catch{warn('没有读到歌词，请检查 LRC 文件。');}
  };
  async function find(override){
    cancel();
    if(!info||(!override&&!auto.checked))return;
    const cover=!!override||!info.cover,needText=!!override||(!manual&&!lyrics.rows.length);
    if(!needText&&!cover&&info.artist)return;
    const controller=pending=new AbortController();
    source('正在匹配歌曲资料…');
    const query=override||info;
    try{
      const data=await request('lookup',{
        title:query.title.slice(0,160),artist:query.artist.slice(0,160),album:info.album?.slice(0,160)||'',
        seconds:String(Math.round(seconds)),lyrics:needText?'yes':'no',cover:cover?'yes':'no',
        once:override?'yes':'no'
      },controller.signal);
      if(controller!==pending)return;
      if(data.source){
        info.artist=data.artist||info.artist;
        info.album=data.album||info.album;
        if(override)info.title=override.title;
        if(data.cover)info.cover=data.cover;
        if(data.lyrics&&(!manual||override)&&(override||!lyrics.rows.length)){
          if(override||!lyrics.plain.length||parseLyrics(data.lyrics).rows.length){
            manual=false;display(data.lyrics);
          }
        }
        draw();
        local=data.source;
        remember(data,!!override);
        if(lyrics.plain.length&&!lyrics.rows.length)local+=' · 无时间轴';
      }
      source(data.source?local+(data.error?' · 部分服务暂不可用':''):data.error?'服务暂不可用，可导入 LRC':'未匹配到同版本，可手动调整');
      $('songSource').title=$('songSource').textContent;
    }catch(error){if(controller===pending)source('暂时无法匹配，可导入 LRC');}
    finally{if(pending===controller)pending=null;}
  }
  auto.onchange=async()=>{
    const enabled=auto.checked;
    if(enabled&&!confirm('开启后，每次选歌会用歌名、歌手查询歌词与封面，并在本机核对时长。没有标签时会用文件名推断歌名。仅查询 LRCLIB、MusicBrainz 和 Cover Art Archive，不发送路径或音频。设置保存在本机，随时可关闭。')){auto.checked=false;return;}
    cancel();auto.disabled=true;
    try{
      await request('auto',{enabled:enabled?'yes':'no'});
      if(enabled)find();else source(local);
    }catch(error){auto.checked=!enabled;warn(error.message);}
    finally{auto.disabled=false;}
  };
  $('songFind').onclick=()=>{
    $('lookupName').value=info.title;
    $('lookupArtist').value=info.artist;
    $('lookupDialog').showModal();
  };
  $('doLookup').onclick=()=>{
    const title=$('lookupName').value.trim();
    if(!title){$('lookupName').focus();return;}
    $('lookupDialog').close();
    find({title,artist:$('lookupArtist').value.trim()});
  };
  function change(item){
    cancel();generation++;
    info=item?.details;lyrics=null;manual=false;now=0;
    $('lyricsPanel').hidden=!info;
    $('songCover').hidden=true;$('songCover').removeAttribute('src');
    $('refName').removeAttribute('title');
    if(!info){
      box.replaceChildren();source('');write('songAuthor','');write('songAlbum','');write('songComposer','');return;
    }
    seconds=item.buffer.duration;
    const extra=cached(info);
    if(extra){
      info.title=extra.title||info.title;
      info.artist=extra.artist||info.artist;
      info.album=extra.album||info.album;
      if(extra.cover&&(extra.edited||!info.cover))info.cover=extra.cover;
      if(extra.lyrics&&(extra.edited||!info.lyrics||
        (!parseLyrics(info.lyrics).rows.length&&parseLyrics(extra.lyrics).rows.length)))info.lyrics=extra.lyrics;
    }
    display(info.lyrics||'');
    local=extra?.source||(lyrics.rows.length?'本地同步歌词':lyrics.plain.length?'普通歌词 · 手动滚动':'本地资料');
    source(local);
    $('songSource').title=local;
    const current=generation;
    ready.then(()=>{if(!extra&&current===generation)find();});
  }
  return {change,sync,cancel,cached};
}
