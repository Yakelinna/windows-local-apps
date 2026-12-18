import {api} from './net.js';
import {analyzePitch,comparePitch} from './pitch.js';
import {enhanceVocals} from './vocals.js';
import {PitchChart} from './pitch-chart.js';
import {initLibrary} from './music-library.js';
import {initDetails,localDetails} from './song-details.js';
import {initGuide} from './song-guide.js';
import {capture,decodeFile,mono,wave,example,mapTime,RATE,MAX_SECONDS} from './song-audio.js';

const $=id=>document.getElementById(id);
const write=(id,value)=>$(id).textContent=value;
const clock=t=>String(Math.floor(t/60)).padStart(2,'0')+':'+String(Math.floor(t%60)).padStart(2,'0');
const stamp=t=>clock(t)+'.'+Math.floor(t*10)%10;
const sign=x=>x>0?'+'+x:String(x);
const percent=n=>Math.round(n*100)+'%';
const span=([a,b])=>stamp(a)+' – '+stamp(b);
const el=(tag,label)=>{const n=document.createElement(tag);n.textContent=label;return n;};
const empty='可拖入 MP3、WAV 或 M4A，最长 10 分钟。优先使用纯人声，伴奏和和声可能影响判断。';

export function initSinging({device,hasKey,setup,warn}){
  let chart,ref,take,match,scope,selection,job,finish,playing,ctx,frame,mark=0,saved=false;
  const section=$('songStudio'),shell=document.querySelector('.shell');
  const active=()=>!section.hidden;
  const total=()=>ref?.buffer.duration||take?.buffer.duration||0;
  const usable=()=>match?.stats.matchedSeconds>=.3 && match.stats.coverage>=.1;
  const target=()=>Number($('transpose').value);
  for(let i=-12;i<=12;i++)$('transpose').add(new Option(i?sign(i)+' 半音':'原调',String(i),!i,!i));
  const say=(s,error=false)=>{write('songStatus',s);$('songStatus').classList.toggle('error',error);};
  const progress=message=>fraction=>say(message+' · '+percent(fraction));
  const screen=t=>{details.sync(t);chart?.setTime(t);write('songTime',clock(t)+' / '+clock(total()));};
  function cue(t){stop();mark=t;screen(t);}
  const details=initDetails({warn,seek:t=>{
    if(job||!ref)return;
    const resume=playing&&($('playGuide').classList.contains('playing')?'guide':$('playTake').classList.contains('playing')?'mine':'ref');
    chart.setRange(null,null);selection=null;cue(t);
    if(resume)play(resume==='mine',resume==='guide');
  }});
  const guide=initGuide({task,say,stop,reference:()=>ref});
  const library=initLibrary({warn,supplement:details.cached,onChoose(song){
    if(job)return false;
    load(null,true,song);return true;
  }});
  $('songLibrary').onclick=()=>{stop();library.open();};
  function buttons(){
    const busy=!!job;
    for(const id of ['takeChoose','refChoose','refKind','transpose','octave','songDemo','resetSong','songLibrary','lyricChoose','songFind'])
      $(id).disabled=busy;
    guide.update(busy);
    $('songRec').disabled=busy&&!finish;
    $('songRec').classList.toggle('recording',!!finish);
    $('songRec').querySelector('span').textContent=finish?'结束录制':'录制';
    $('songRec').querySelector('use').setAttribute('href',finish?'#stop':'#mic');
    $('songCancel').hidden=!busy;
    $('playRef').disabled=!ref||busy;
    $('playTake').disabled=!take||busy;
    $('saveAudio').disabled=!take||take.demo||busy;
    $('songCoach').disabled=!take||take.demo||busy;
    $('songSave').disabled=!usable()||!ref?.digest||take?.demo||busy||saved;
    write('songSave',saved?'已保存':'保存本次数据');
    $('pitchView').inert=busy;
    $('songIssues').inert=busy;
  }
  function summary(){
    const s=match?.stats,metrics=$('songMetrics'),list=$('songIssues');
    metrics.replaceChildren();list.replaceChildren();
    const good=usable();
    for(const [label,value] of [['±50 音分内',good?percent(s.inTune):'—'],
      ['典型偏差',good?Math.round(s.medianAbsCents)+' 音分':'—'],['有效对比',s?s.matchedSeconds.toFixed(1)+' 秒':'—']]){
      const node=el('span',label);node.prepend(el('strong',value));metrics.append(node);
    }
    write('songQuality',!s?'对齐后按稳定有声片段统计，跳过无声和不可靠的部分。':
      !good?'能可靠比对的声音太少。请选同一段旋律，或改用清晰的人声。':
      '覆盖参考人声 '+percent(s.coverage)+' · 整体偏差中位数 '+sign(Math.round(s.biasCents))+' 音分'+
      (match.octave?' · 已匹配 '+sign(match.octave)+' 个八度':'')+(ref.mixed?' · 混音估计，仅供参考':''));
    if(!good||!match.issues.length){
      list.append(el('p',!match?'导入两条音轨后，可点击偏高或偏低的片段，切换回放并跟唱。':
        good?'可比较的部分没有发现持续明显的音高偏差。':'暂不判断跑调。'));
      return;
    }
    for(const issue of match.issues){
      const b=el('button','');
      b.append(el('span','▶  '+span([issue.start,issue.end])),
        el('strong',(issue.direction==='high'?'偏高 ':'偏低 ')+Math.abs(Math.round(issue.cents))+' 音分'));
      b.onclick=()=>{
        const a=Math.max(match.start,issue.start-.4),z=Math.min(match.end,issue.end+.4);
        chart.setRange(a,z);chart.zoomTo(a-1,z+1);select(a,z);play(true);
      };
      list.append(b);
    }
  }
  function paint(){
    for(const [id,item] of [['ref',ref],['take',take]]){
      write(id+'Name',item?.details?.title||item?.name||(id==='ref'?'原唱参考':'我的演唱'));
      write(id+'Desc',item?clock(item.buffer.duration)+' · '+(item.mixed?'混音人声估计':'单旋律分析'):
        id==='ref'?'导入歌曲或单独的人声轨':'戴耳机跟唱，或导入清唱录音');
    }
    chart?.setData(ref?.pitch||null,take?.pitch||null,match);
    chart?.setRange(...(selection||[null,null]));
    screen(mark);summary();buttons();
  }
  function select(a,b){
    selection=a==null?null:[a,b];cue(a||0);
    say(selection?'选中 '+span(selection)+'，可回放、循环或录制这一段。':'已恢复完整时间轴。');
  }
  async function task(fn){
    if(job)return;
    stop();const controller=job=new AbortController();buttons();
    try {await fn(controller.signal);}
    catch(err){
      if(controller.signal.aborted)say('操作已取消。');
      else say(({NotAllowedError:'麦克风访问被拒绝，请在浏览器和系统设置中允许声伴使用麦克风。',
        NotFoundError:'找不到可用的麦克风。',NotReadableError:'麦克风被占用或不可用。',OverconstrainedError:'所选麦克风不可用，请在设置中更换设备。'})[err.name]||err.message||'操作失败，请重试。',true);
    } finally {
      finish=null;job=null;
      if(ref)$('refKind').value=ref.mixed?'mix':'solo';
      if(match){$('transpose').value=String(match.transpose);$('octave').value=match.octaveMode;}
      buttons();
    }
  }
  async function track(item,mixed,signal){
    const {buffer}=item;
    const samples=mixed?await enhanceVocals(buffer.getChannelData(0),buffer.numberOfChannels>1?buffer.getChannelData(1):null,
      RATE,{signal,onProgress:progress('正在增强原曲人声')}):mono(buffer);
    const pitch=await analyzePitch(samples,RATE,{mixed,signal,onProgress:progress('正在提取音高')});
    if(!item.details&&!pitch.midi.some(m=>m>0))throw Error('没有检测到清晰的旋律。请检查音源和麦克风，再试一段有持续元音的录音。');
    return {...item,mixed,pitch};
  }
  async function apply(reference,recording,interval,signal){
    const [start,end]=interval||[0,reference?.buffer.duration];
    const octave=$('octave').value;
    const comparison=reference&&recording?await comparePitch(reference.pitch,recording.pitch,{
      start,end,transpose:target(),octave,signal,onProgress:progress('正在对齐两段旋律')
    }):null;
    signal.throwIfAborted();
    if(comparison)Object.assign(comparison,{id:crypto.randomUUID(),octaveMode:octave});
    const changed=ref?.buffer!==reference?.buffer;
    ref=reference;take=recording;match=comparison;scope=interval;saved=false;
    if(changed||!reference)selection=null;
    mark=interval?.[0]||0;
    $('songFeedback').hidden=true;
    if(changed){guide.reset();details.change(ref);}
    paint();
    if(changed)historyRows();
    if(comparison&&interval)chart.zoomTo(start-.5,end+.5);
    say(!comparison?(ref?'参考旋律已就绪。可以拖选片段跟唱，或导入对应的演唱。':'已绘制你的音高曲线。可导入同一段原唱进行比较。'):
      ref.demo&&take.demo&&!target()?'合成示例 · 第三个音偏低，第七个音偏高，点击下方片段试听。':
      (usable()?'对齐完成。':'两段旋律难以对齐。')+(ref.mixed?'混音增强无法完全分离乐器和和声，建议用纯人声复核。':'对比的是这次演唱与参考版本的差异。'));
  }
  function load(file,reference,song){
    if((!file&&!song)||job)return;
    task(async signal=>{
      if(song){
        say('正在从曲库读取歌曲…');
        const data=await api('song-file',{song:song.id},signal);
        file=new File([data],song.file);
      }
      say('正在解码音频…');
      const decoded=await decodeFile(file,signal);
      if(reference)decoded.details=await localDetails(file,song,signal);
      const item=await track(decoded,reference&&(!!song||$('refKind').value==='mix'),signal);
      const keep=(!ref||ref.digest===item.digest)&&!take?.demo;
      if(reference&&!keep&&take?.captured&&!take.exported&&
        !confirm('切换歌曲会清空当前麦克风录音。要继续吗？取消后可以先导出录音。')){
        say('保留了原曲和当前录音。');return;
      }
      await apply(reference?item:ref?.demo?null:ref,reference?(keep?take:null):item,
        !reference&&ref&&!ref.demo?selection:null,signal);
      if(reference&&!item.pitch.midi.some(m=>m>0))say('未找到清晰的参考旋律，仍可播放歌曲或跟唱。');
    });
  }
  for(const id of ['ref','take']){
    const input=$(id+'File'),area=$(id+'Drop');
    $(id+'Choose').onclick=()=>input.click();
    input.onchange=()=>{load(input.files[0],id==='ref');input.value='';};
    area.ondragover=e=>{e.preventDefault();area.classList.add('hover');};
    area.ondragleave=()=>area.classList.remove('hover');
    area.ondrop=e=>{e.preventDefault();area.classList.remove('hover');load(e.dataTransfer.files[0],id==='ref');};
  }
  $('refKind').onchange=()=>{if(ref)task(async signal=>apply(await track(ref,$('refKind').value==='mix',signal),take,scope,signal));};
  $('transpose').onchange=$('octave').onchange=()=>{if(match)task(signal=>apply(ref,take,scope,signal));};
  $('songDemo').onclick=()=>task(async signal=>{
    $('transpose').value='0';$('octave').value='auto';
    await apply(await track(example(false),false,signal),await track(example(true),false,signal),null,signal);
  });
  function stop(){
    cancelAnimationFrame(frame);
    if(playing){playing.onended=null;playing.stop();playing.disconnect();playing=null;}
    for(const id of ['playRef','playTake','playGuide'])$(id).classList.remove('playing');
    write('playGuide','▶ 试听伴奏');
    write('playRef','▶ 原唱');write('playTake','▶ 我的演唱');
  }
  function audio(){
    if(!ctx||ctx.state==='closed')ctx=new AudioContext();
    if(ctx.state==='suspended')ctx.resume().catch(()=>say('无法开始播放，请重试。',true));
    return ctx;
  }
  function takeRange(){
    if(!selection)return [0,take.buffer.duration];
    if(!match)return selection;
    const [a,b]=selection;
    if(a>=match.end||b<=match.start)return [0,0];
    return [a<=match.start?0:mapTime(match,a),b>=match.end?take.buffer.duration:Math.min(take.buffer.duration,mapTime(match,b)+match.hop)];
  }
  function play(mine,preview=false){
    const id=preview?'playGuide':mine?'playTake':'playRef',pause=$(id).classList.contains('playing');
    stop();if(pause)return;
    const buffer=preview?guide.current():(mine?take:ref).buffer,context=audio();
    let [a,b]=mine?takeRange():selection||[0,buffer.duration];
    b=Math.min(buffer.duration,b);
    if(!selection&&mark>0&&mark<total()-.1)a=mine?mapTime(match,mark):mark;
    if(b-a<.02)return say('选区不在这次演唱范围内，请清除选区或选择有演唱的位置。',true);
    const s=playing=context.createBufferSource();
    s.buffer=buffer;s.connect(context.destination);
    const loop=$('songLoop').checked;
    if(loop){s.loop=true;s.loopStart=a;s.loopEnd=b;}
    s.onended=()=>{if(playing===s){stop();screen(mark);}};
    const t=context.currentTime;
    if(loop)s.start(0,a);else s.start(0,a,b-a);
    $(id).classList.add('playing');write(id,'■ 停止');
    function tick(){
      if(playing!==s)return;
      const pos=a+((context.currentTime-t)%(b-a));
      screen(mine?mapTime(match,pos,true):pos);frame=requestAnimationFrame(tick);
    }
    tick();
  }
  $('playRef').onclick=()=>play(false);
  $('playTake').onclick=()=>play(true);
  $('playGuide').onclick=()=>play(false,true);
  $('songLoop').onchange=()=>{if(playing){
    const mine=$('playTake').classList.contains('playing'),preview=$('playGuide').classList.contains('playing');
    stop();play(mine,preview);
  }};
  $('songRec').onclick=()=>{
    if(finish){finish();return;}
    task(async signal=>{
      const context=audio(),backing=await guide.recording(signal);
      const [a,b]=ref?(selection||[0,ref.buffer.duration]):[0,backing?.duration||MAX_SECONDS];
      if(b-a<.3)throw Error('请至少选取 0.3 秒。');
      if(backing&&a>=backing.duration)throw Error('选区超出伴奏时长，请检查伴奏版本。');
      say('正在连接麦克风，请戴好耳机…');
      const recording=await capture(context,device(),backing,a,b,signal,
        done=>{finish=()=>{finish=null;buttons();done();};buttons();},
        elapsed=>{say('录制中  '+stamp(elapsed)+'  ·  点击结束录制后自动分析');screen(a+elapsed);});
      finish=null;buttons();
      const item=await track(recording,false,signal);
      item.captured=true;
      const end=Math.min(b,a+item.buffer.duration);
      const interval=ref&&(selection||end<b-.35)?[a,end]:null;
      await apply(ref,item,interval,signal);
      if(interval){selection=interval;chart.setRange(...interval);}
    });
  };
  $('songCancel').onclick=()=>job?.abort();
  $('saveAudio').onclick=()=>{
    const link=document.createElement('a');
    link.download='我的演唱-'+Date.now()+'.wav';
    link.href=URL.createObjectURL(new Blob([wave(mono(take.buffer))],{type:'audio/wav'}));
    link.click();take.exported=true;setTimeout(()=>URL.revokeObjectURL(link.href),10000);
  };
  function historyRows(items){
    const song=ref?.digest,rows=$('songRows');
    rows.replaceChildren();
    if(!song){rows.append(el('p','导入原唱文件，可查看同一首歌的练习数据。'));return;}
    if(!items){
      api('song-history',{action:'list',song}).then(r=>{if(song===ref?.digest&&!saved)historyRows(r.items);})
        .catch(()=>{if(song===ref?.digest)write('songRows','无法读取同曲历史。');});
      return;
    }
    if(!items.length)rows.append(el('p','点击保存，只记录曲目指纹和测量值，不含音频。'));
    for(const r of items)if(r&&Number.isFinite(r.inTune)){
      rows.append(el('p',new Date(r.date).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})+
        ' · '+span([r.start/1000,r.end/1000])+' · '+sign(r.shift)+' 半音 · ±50 内 '+r.inTune+'% · 典型偏差 '+r.median+' 音分'));
    }
  }
  $('songSave').onclick=()=>task(async signal=>{
    const s=match.stats;
    const {items}=await api('song-history',{action:'save',song:ref.digest,id:match.id,start:Math.round(match.start*1000),
      end:Math.round(match.end*1000),shift:match.transpose+12*match.octave,matched:Math.round(s.matchedSeconds*1000),
      median:Math.round(s.medianAbsCents),bias:Math.round(s.biasCents),inTune:Math.round(100*s.inTune),coverage:Math.round(100*s.coverage)},signal);
    saved=true;historyRows(items);$('songTrend').open=true;say('本次测量已保存在本机，可重新导入同一原唱查看。');
  });
  $('songCoach').onclick=()=>{
    if(!hasKey()){setup();return;}
    const [a,limit]=takeRange(),b=Math.min(limit,a+60);
    if(b-a<.5){say('请在演唱范围内选择至少半秒。',true);return;}
    if(!confirm('向 GPT-6.3 Astra 发送演唱录音 '+span([a,b])+' 和本地测量摘要？'+
      (limit>b?'本次只分析前 60 秒，可拖选其他片段。':'')+'不发送原唱，按 API 用量计费。'))return;
    task(async signal=>{
      say('Astra 正在听取选段…');
      let evidence='相对选段起点计时。没有可靠的参考对比，只点评可听到的表现。';
      if(usable()){
        const issues=match.issues.filter(i=>i.takeStart<b&&i.takeEnd>a).slice(0,10);
        evidence='测量为估计，'+(ref.mixed?'参考含伴奏，乐器可能干扰。':'参考为单旋律。')+
          '已调整参照 '+sign(match.transpose+match.octave*12)+' 半音。以下为选段内持续偏差（相对选段起点的秒数，正为高，负为低，单位音分），不代表一定唱错。'+
          (issues.map(i=>(Math.max(i.takeStart-a,0)).toFixed(2)+'–'+(Math.min(i.takeEnd,b)-a).toFixed(2)+' 秒 '+sign(Math.round(i.cents))).join('，')||'未发现可靠的持续偏差。');
      }
      const info=new TextEncoder().encode(evidence),clip=wave(mono(take.buffer,a,b));
      const packet=new Uint8Array(4+info.length+clip.byteLength);
      new DataView(packet.buffer).setUint32(0,info.length,true);
      packet.set(info,4);packet.set(new Uint8Array(clip),4+info.length);
      try{
        const result=await api('singing',packet.buffer,signal);
        $('songFeedback').hidden=false;
        write('songFeedback',result.summary+'\n\n'+result.practice+'\n\n演唱 '+span([a,b])+' · 输入 '+result.inputTokens+' / 输出 '+result.outputTokens+' token');
        say('点评完成，已显示在片段列表下方。');
      } finally {packet.fill(0);}
    });
  };
  $('resetSong').onclick=()=>{
    stop();ref=take=match=scope=selection=null;mark=0;saved=false;
    guide.reset();details.change(null);
    $('songFeedback').hidden=true;write('songFeedback','');$('songTrend').open=false;
    $('transpose').value='0';$('octave').value='auto';$('refKind').value='mix';
    paint();historyRows();say(empty);
  };
  $('songHelp').onclick=()=>$('songGuide').showModal();
  window.addEventListener('pagehide',()=>{job?.abort();details.cancel();stop();ctx?.close().catch(()=>{});});
  return {
    enter(){
      if(active())return;
      section.hidden=false;shell.classList.add('isSong');
      chart??=new PitchChart($('pitchView'),cue,select);
      paint();historyRows();
    },
    leave(){
      if(!active())return true;
      if(job){warn('请先结束录制或取消正在进行的操作。');return false;}
      stop();section.hidden=true;shell.classList.remove('isSong');
      if(ctx?.state==='running')ctx.suspend().catch(()=>{});
      return true;
    }
  };
}
