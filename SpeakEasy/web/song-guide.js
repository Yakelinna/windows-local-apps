import {makeBacking} from './backing.js';
import {RATE,decodeFile} from './song-audio.js';
const $=id=>document.getElementById(id);

export function initGuide({task,say,stop,reference}){
  const mode=$('monitorRef'),file=$('guideFile'),hint=$('guideHint');
  let reduced,custom;
  function update(busy){
    const ref=reference();
    mode.disabled=busy;
    mode.querySelector('[value=backing]').disabled=!ref;
    const local=mode.value==='backing',other=mode.value==='custom';
    $('guideChoose').hidden=!other;
    $('guideChoose').disabled=busy;
    $('guideChoose').textContent=custom?'换伴奏':'选伴奏';
    $('playGuide').hidden=!local&&!other;
    $('playGuide').disabled=busy||!(local?reduced:custom);
    hint.textContent=local?'本机减弱立体声中央的人声。部分乐器可能变弱，和声、混响可能残留。请戴耳机试听。':
      other?(custom?'伴奏 · '+custom.name+'，从相同时间点播放，请确认与参考版本同步。':'请先选同版本、起点相同的纯伴奏音频。'):
      mode.value==='off'?'声伴只录麦克风。可戴耳机用 Apple Music 等另行播放伴奏，需自行同步。':'';
    hint.hidden=!hint.textContent;
  }
  function reset(){
    reduced=custom=null;
    if(mode.value!=='off')mode.value='original';
  }
  async function prepare(signal){
    const buffer=reference()?.buffer;
    if(!buffer)throw Error('请先从曲库选择或导入原唱。');
    say('正在制作练习伴奏…');
    const {left,right}=await makeBacking(buffer.getChannelData(0),
      buffer.numberOfChannels>1?buffer.getChannelData(1):null,RATE,{
        signal,onProgress:n=>say('正在降低原唱 · '+Math.round(n*100)+'%')
      });
    signal.throwIfAborted();
    reduced=new AudioBuffer({length:left.length,numberOfChannels:2,sampleRate:RATE});
    reduced.copyToChannel(left,0);reduced.copyToChannel(right,1);
    say('练习伴奏已就绪。请先试听，再戴耳机录制。');
  }
  mode.onchange=()=>{
    stop();
    if(mode.value==='backing'&&!reduced)task(prepare);
    else {
      update(false);
      if(mode.value==='custom'&&!custom)file.click();
      else say('已切换录制时的播放方式。');
    }
  };
  $('guideChoose').onclick=()=>file.click();
  file.onchange=()=>{
    const next=file.files[0];file.value='';
    if(next)task(async signal=>{
      say('正在读取独立伴奏…');
      const item=await decodeFile(next,signal);
      signal.throwIfAborted();
      custom=item;
      const difference=(reference()?.buffer.duration??item.buffer.duration)-item.buffer.duration;
      say(Math.abs(difference)>1?'伴奏和参考时长不一致，请试听检查起点及版本。':'独立伴奏已就绪，可试听后录制。');
    });
  };
  function current(){
    if(mode.value==='backing')return reduced;
    if(mode.value==='custom')return custom?.buffer;
    return mode.value==='off'?null:reference()?.buffer;
  }
  async function recording(signal){
    if(mode.value==='backing'&&!reduced)await prepare(signal);
    if(mode.value==='custom'&&!custom)throw Error('请先选择独立伴奏文件，或切换到外部伴奏。');
    return current();
  }
  return {update,reset,current,recording};
}
