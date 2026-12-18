import {api} from './net.js';
import {Practice} from './practice.js';
import {mountOrb} from './orb.js';
import {Notebook} from './study.js';
import {initMemory} from './memory.js';
import {initSinging} from './singing.js';

const $=id=>document.getElementById(id);
const text=(id,value)=>$(id).textContent=value;
const hide=(id,hidden=true)=>$(id).hidden=hidden;
const press=(id,value)=>$(id).setAttribute('aria-pressed',String(value));
const sample={
  daily:['How was your day?', 'What do you do on weekends?', 'I picked up a new hobby recently.'],
  cafe:['Could I get a latte to go?', 'What would you recommend?', 'Could I have it with oat milk?'],
  travel:['How do I get to the train station?', 'Is the museum within walking distance?', 'Where can I buy a ticket?'],
  office:['Can we go over the plan together?', 'I have a quick update for the team.', 'Could we move the meeting to Friday?'],
  interview:['Thanks for inviting me today.', 'Let me tell you about my last project.', 'I work well under pressure.'],
  custom:['Let’s talk about something new.', 'Can I tell you a little about it?']
};
const voices=Array.from($('voice').options).map(o=>o.text);
const clock=seconds=>[Math.floor(seconds/60),Math.floor(seconds%60)].map(n=>String(n).padStart(2,'0')).join(':');
const option=id=>$(id).selectedOptions[0].text;
let solo=false,auto=true,available=false,key='none',pendingStart=false;
let scene='daily',subject='',line=0,session=null,began=0,standby=false;
let last={count:0,input:0,output:0,live:0},lanes={},lastStatus='',speech='';
let mic='',leaving=false;
let savedVoice=0,soloAccent=0;
const choices=[{scene:'daily',line:0,subject:''},{scene:'daily',line:0,subject:''}];
const accent=()=>['halo','vesper'].includes($('voice').value)?'UK':'US';

function warn(message='') { text('alertText',message); hide('alert',!message); }
const book=new Notebook(warn,(r)=>{
  if(session||solo||r.mode!=='live')return;
  const a=r.reviews[0];
  if (!a) {
    text('emptyTitle','没有可用的原声分析');
    text('emptyText',r.overviewNote||'可以在学习记录中查看已保存的文字。');
    return;
  }
  last.count=1;last.input=a.inputTokens;last.output=a.outputTokens;
  hide('empty');hide('cards',false);
  const summary=card({tip:a.tip},'整体听感 · '+a.seconds.toFixed(0)+' 秒原声');
  if(a.detail)summary.append(element('p',a.detail));
  const more=element('button','查看完整复盘  ›','link');
  more.onclick=()=>book.open(r.id);
  summary.append(more);
  $('cards').replaceChildren(summary);
});
$('dismiss').onclick=()=>warn();
initMemory();
document.querySelectorAll('.close').forEach(button=>button.onclick=()=>button.closest('dialog').close());

function right(review) {
  press('reviews',review); press('captions',!review);
  hide('reviewPanel',!review); hide('captionPanel',review);
  if (!review) $('words').scrollTop=$('words').scrollHeight;
}
$('reviews').onclick=()=>right(true);
$('captions').onclick=()=>right(false);

function updateAuto() {
  const on=auto||solo;
  $('auto').setAttribute('aria-checked',String(on));
  hide('auto',solo);
  text('autoLabel',solo?'原声跟练':'通话后分析原声');
  text('autoDetail',solo?'GPT-6.3 Astra · 分段听取麦克风原声':on?'GPT-6.3 Astra · 结束后统一分析，最多一次':'已关闭 · 本次不保留待分析语音');
  text('reviewLabel',solo?'发音点评':'通话复盘');
  hide('example',!solo);
  text('emptyTitle',solo?'等你说第一句英语':on?'先聊，结束后再复盘':'只保存对话文字');
  text('emptyText',solo?'说完后稍停一下。这里会显示发音建议和一句跟读练习。':
    on?'点击结束后，Astra 会从整场发言中总结发音、重音和节奏的特点。':'开启后会从当前时刻开始收集原声。关闭即丢弃暂存的声音。');
  text('modelLine',solo?'仅 GPT-6.3 Astra 按用量计费':auto?'GPT-Live 1.1 与 GPT-6.3 Astra 分别计费':'仅 GPT-Live 1.1 按时长计费');
}
$('auto').onclick=()=>{
  auto=!auto;
  updateAuto();
  session?.setAuto(auto);
};

function setSample() {
  const custom=scene==='custom';
  const s=custom&&solo?subject:sample[scene][line];
  text('prompt','“'+s+'”');
  $('prompt').classList.toggle('long',s.length>48);
  text('sceneName',custom?(solo?'自选句子':subject):option('scene'));
  $('shuffle').title=custom?'编辑内容':'换一句';
  $('shuffle').setAttribute('aria-label',$('shuffle').title);
  $('shuffle').querySelector('use').setAttribute('href',custom?'#gear':'#refresh');
}
function setControls() {
  text('voiceName',option('voice')); text('paceName',option('pace'));
  hide('paceWrap',solo);
}
function changeMode(next) {
  if(!songs.leave())return;
  press('songMode',false);
  if (solo!==next) text('time','00:00');
  choices[Number(solo)]={scene,line,subject};
  if (solo) soloAccent=$('voice').selectedIndex; else savedVoice=$('voice').selectedIndex;
  solo=next;
  ({scene,line,subject}=choices[Number(solo)]);
  $('scene').value=scene;
  $('scene').lastElementChild.text=solo?'自选句子…':'自定义话题…';
  document.querySelector('.studio').classList.toggle('reading',solo);
  press('liveMode',!solo); press('soloMode',solo);
  hide('captions',solo);
  right(solo);
  hide('empty',false);hide('cards');hide('count');
  for(const [i,opt] of Array.from($('voice').options).entries()) {
    opt.hidden=solo && i%2===1;
    opt.text=solo?(i<2?'美式发音参考':'英式发音参考'):voices[i];
  }
  $('voice').selectedIndex=solo?soloAccent:savedVoice;
  $('voice').setAttribute('aria-label',solo?'发音参考':'陪练音色');
  setControls(); updateAuto(); idle();
}
function idle(ended=false) {
  hide('switchMic');hide('saved');
  hide('start',false);hide('end');hide('silence');hide('play');hide('shuffle',false);hide('hint',false);
  text('startText',solo?'开始跟练':'开始对话');
  text('status',ended?'本次练习已结束':solo?'试着读一读这句话':'准备好开口了吗？');
  setSample();
  text('hint',solo?'可自由朗读，Astra 只回复文字':'点击开始后开麦，随时可以插话');
}
$('liveMode').onclick=()=>changeMode(false);
$('soloMode').onclick=()=>changeMode(true);
const songs=initSinging({device:()=>mic,hasKey:()=>!['none','broken'].includes(key),setup:()=>setup(),warn});
$('songMode').onclick=()=>{
  if(session)return;
  press('songMode',true);press('liveMode',false);press('soloMode',false);warn();songs.enter();
};
$('shuffle').onclick=()=>{
  if(scene==='custom') {editTopic();return;}
  line=(line+1)%sample[scene].length; setSample();
};
$('voice').onchange=$('pace').onchange=setControls;
function editTopic() {
  text('topicTitle',solo?'自选句子':'自定义话题');
  text('topicLabel',solo?'想练习哪一句英语？':'想和陪练聊什么？');
  text('topicInfo',solo?'仅在本机显示，Astra 将根据录音点评。':'话题会随对话发给 GPT-Live。');
  text('useTopic',solo?'使用句子':'使用话题');
  $('subject').placeholder=solo?'例如，Could we meet on Thursday?':'例如，向新同事介绍我住的城市';
  $('subject').value=subject;
  $('topic').showModal(); $('subject').focus();
}
$('scene').onchange=()=>{
  if($('scene').value==='custom') {
    editTopic();
  } else {scene=$('scene').value; line=0;setSample();}
};
$('topic').onclose=()=>{$('scene').value=scene;};
$('useTopic').onclick=()=>{
  if (!$('subject').value.trim()) { $('subject').focus();return; }
  subject=$('subject').value.trim();scene='custom'; line=0;
  $('topic').close();setSample();
};
$('subject').onkeydown=e=>{ if (e.key==='Enter'&&!e.isComposing) $('useTopic').click(); };

function setKey(value) {
  key=value;
  const configured=key!=='none' && key!=='broken';
  text('keyState',configured?(key==='stored'?'已记住密钥':'已配置密钥'):'配置密钥');
  $('credentials').classList.toggle('ready',configured);
  $('credentials').title=$('keyState').textContent;
  text('memory',({stored:'已在当前 Windows 账户下保存。',memory:'正在使用临时密钥。',env:'正在使用服务端环境变量。',
    broken:'无法解密已保存的密钥，请重新输入或清除。',none:'取消勾选则新密钥只在本次运行中有效。'})[key]);
  $('secret').placeholder=configured?'留空继续使用现有密钥':'粘贴自己的项目密钥';
  text('forget',key==='memory'?'清除临时密钥':'清除已保存密钥');
  hide('forget',!['memory','stored','broken'].includes(key));
}
async function devices(target='device',grant=false) {
  let stream;
  const help=target==='device'?'micHelp':'activeMicHelp';
  try {
    if(grant)stream=await navigator.mediaDevices.getUserMedia({audio:true});
    const list=await navigator.mediaDevices.enumerateDevices();
    const select=$(target);
    const available=list.filter(d=>d.kind==='audioinput'&&d.deviceId&&!['default','communications'].includes(d.deviceId));
    select.replaceChildren(new Option('系统默认麦克风',''));
    for(const [i,d] of available.entries())select.add(new Option(d.label||'麦克风 '+(i+1),d.deviceId));
    select.value=mic;
    if (select.selectedIndex<0) select.value='';
    if(target==='device') {
      text('findMics',available.length?'刷新设备':'授权并列出设备');
      text(help,available.length?'已识别 '+available.length+' 个输入设备，练习时也可切换。':'授权时会短暂打开麦克风以识别设备，不录音、不上传。');
    }
  } catch {text(help,'无法识别设备，请检查麦克风连接和浏览器权限。');}
  finally {stream?.getTracks().forEach(t=>t.stop());}
}
$('findMics').onclick=async()=>{
  $('findMics').disabled=true;
  await devices('device',$('device').options.length<2);
  $('findMics').disabled=false;
};
$('switchMic').onclick=()=>{
  text('activeMicHelp','切换后继续当前练习。建议说完一句再换，以免截断发音片段。');
  $('micDialog').showModal();devices('activeDevice');
};
$('refreshMics').onclick=()=>devices('activeDevice');
$('applyMic').onclick=async()=>{
  const call=session, choice=$('activeDevice').value;
  $('applyMic').disabled=true;
  try {
    if(call) await call.changeMic(choice);
    if(call===session && call?.phase==='open')mic=choice;
    $('micDialog').close();
  } catch(err) {text('activeMicHelp',err.message);}
  finally {$('applyMic').disabled=false;}
};
function setup(start=false) {
  warn(); pendingStart=start;
  text('setupTitle',start?'先连接 OpenAI':'练习设置');
  text('save',start?'保存并开始':'完成');
  hide('formError'); setKey(key); devices();
  text('policy',(solo?'麦克风录音将分段发送给 GPT-6.3 Astra 点评。':
    '麦克风语音将实时发送给 GPT-Live 1.1。'+(auto?'点击结束后，向 GPT-6.3 Astra 发送一次合并原声，另计费用。':''))+
    '语音会话与 Codex 分开。本机保存文字记录。'+(book.automatic?'练习后由 Codex 读取记录生成报告。':'')+'请勿让浏览器保存密钥。');
  $('setup').showModal();
  if(!$('songStudio').hidden)text('policy','唱歌练习的音高检测在本机运行，无需密钥。仅在你确认请求 Astra 点评时上传选定的演唱和测量摘要。麦克风选择从下一次录制生效。');
  if (key==='none') $('secret').focus();
}
$('credentials').onclick=$('settings').onclick=()=>setup();
$('setup').onclose=()=>{$('secret').value='';};
function formError(msg) {hide('formError',false);text('formError',msg);}
$('save').onclick=async()=>{
  const value=$('secret').value.trim();
  if (!value && pendingStart && ['none','broken'].includes(key)) {formError('请先输入自己的 OpenAI API Key。');return;}
  $('save').disabled=true;
  try {
    if(value) setKey((await api('key',{key:value,remember:$('remember').checked?'yes':'no'})).key);
    mic=$('device').value;
    if (!$('setup').open) return;
    $('secret').value='';
    $('setup').close();
    if (pendingStart) start();
  } catch(err) {formError(err.message);}
  finally { $('save').disabled=false; }
};
$('secret').onkeydown=e=>{ if(e.key==='Enter'&&!e.isComposing) $('save').click(); };
$('forget').onclick=async()=>{
  try {setKey((await api('key',{key:''})).key); $('secret').value='';hide('formError');}
  catch(err){formError(err.message);}
};

function element(tag,txt,cls='') {
  const el=document.createElement(tag);
  el.textContent=txt; el.className=cls;
  return el;
}
function card(data,meta) {
  const root=element('article','','card');
  if(meta) root.append(element('small',meta));
  if(data.quote) root.append(element('h3','“'+data.quote+'”'));
  root.append(element('p',data.tip));
  if(data.drill) {
    const drill=element('div','','drill');
    drill.append(element('small','试着跟读'),document.createTextNode(data.drill));
    root.append(drill);
  }
  return root;
}
$('demoCard').append(card({quote:'a cup of coffee',tip:'coffee 的两个音节听起来差不多重。试着把第一个音节稍微拉长，第二个读得轻一些。',drill:'A cup of COFfee, please.'}));
$('example').onclick=()=>$('demo').showModal();
function billing() {
  text('usage','最近一次练习  ·  Live 已报告 '+last.live+' 秒'+(last.unconfirmed?'（结束未确认）':'')+
    '\n已收到 '+last.count+' 条点评  ·  输入 '+last.input+' / 输出 '+last.output+' token');
  $('pricing').showModal();
}
$('cost').onclick=document.querySelector('.billing').onclick=billing;

function caption(ev) {
  const user=ev.type.includes('input_transcript');
  const ts=ev.start_ms ?? Date.now()-began;
  const words=$('words');
  const follow=words.scrollTop+words.clientHeight>=words.scrollHeight-40;
  hide('captionEmpty');
  let curr=lanes[user];
  // Punctuation may arrive well after a word. Keep the original deltas, but
  // don't let a late period hide a speaker change or split a contraction.
  const punctuation=/^[\s.,;:!?…。，、；：！？'’”")\]）】」』]*$/u.test(ev.delta);
  const boundary=curr && (ts-curr.end>1550 || (ts-curr.end>350&&curr.body.textContent.length>220) ||
    (lanes[!user]?.end>curr.end && ts>=lanes[!user].end));
  const suffix=boundary && (
    (/[a-z]$/i.test(curr.body.textContent) && /^(?:['’](?:d|m|s|re|ve|ll|t)|n['’]t)\b/i.test(ev.delta)) ||
    (/[a-z]['’]$/i.test(curr.body.textContent) && /^(?:d|m|s|re|ve|ll|t)\b/i.test(ev.delta)));
  if (!curr || (boundary && !punctuation && !suffix)) {
    const row=element('div','',user?'line learner':'line');
    curr=lanes[user]={body:element('p',''),end:ts};
    row.append(element('small',(user?'你':'陪练')+'  ·  '+clock(ts/1000)),curr.body);
    row.dataset.at=ts;
    const after=Array.from(words.children).findLast(n=>+n.dataset.at<=ts);
    if(after) after.after(row); else words.prepend(row);
  }
  if(!punctuation)curr.end=Math.max(curr.end,ts,ev.end_ms??ts);
  curr.body.append(document.createTextNode(ev.delta));
  book.caption(curr,user,ts,ev.delta);
  if (follow) words.scrollTop=words.scrollHeight;
  if(!user) {
    speech=curr.body.textContent;
    if(speech.length>90) speech='…'+speech.slice(-85);
    if (!session.muted) text('prompt',speech);
  }
}

function locked(value) {
  for(const id of ['settings','credentials','liveMode','soloMode','songMode','scene','pace','voice']) $(id).disabled=value;
  $('start').disabled=value||!available;
}
function activeTitle(label) {
  if(lastStatus!==label) {text('status',label); lastStatus=label;}
}
function show(event,data) {
  switch(event) {
    case 'progress': text('hint',data);break;
    case 'warning': warn(data);break;
    case 'ready':
      began=Date.now(); standby=!solo;lastStatus='';
      book.begin({mode:solo?'solo':'live',scene:solo&&scene==='custom'?'自选句子':session.cfg.scene,
        voice:option('voice'),pace:solo?'':option('pace')},began);
      hide('switchMic',false);
      hide('silence',false); text('endText',solo?'结束跟练':'结束对话');
      show('muted',false);
      if(solo) {hide('shuffle',false);text('hint','说完停顿一下，等点评出现后再结束');}
      else text('hint','GPT-Live 1.1 · 直接开口，随时插话');
      break;
    case 'standby': standby=data;break;
    case 'muted':
      press('silence',data);
      $('silence').querySelector('use').setAttribute('href',data?'#mute':'#mic');
      $('silence').title=data?'取消静音':'静音';
      $('silence').setAttribute('aria-label',$('silence').title);
      if(solo) hide('shuffle',data);
      if(data) {
        activeTitle('麦克风已静音');
        text('prompt',solo?'点击麦克风继续跟练':'实时连接仍在计费');
      } else {
        activeTitle(solo?'请开始朗读':'我在听');
        setSample(); if(speech&&!solo)text('prompt',speech);
      }
      break;
    case 'caption': caption(data);break;
    case 'queue':
      hide('queue',!data);text('queue',data?'Astra 正在听取原声…'+(data>1?'  另有 '+(data-1)+' 段等待中':''):'');break;
    case 'review':
      book.review(data);
      last.count++; last.input+=data.inputTokens;last.output+=data.outputTokens;
      hide('empty');hide('cards',false);hide('count',false);text('count',last.count);
      $('cards').prepend(card(data,(data.focus||'第 '+last.count+' 段')+'   ·   '+clock((data.at-began)/1000)));
      while ($('cards').children.length>3) $('cards').lastElementChild.remove();
      $('cards').scrollTop=0;
      break;
    case 'autoOff':auto=false;updateAuto();warn('已关闭原声分析。'+data);break;
    case 'usage':last.live=data;book.usage(data);break;
    case 'blocked':hide('play',!data);hide('hint',data);break;
    case 'closing':
      $('micDialog').close();hide('switchMic');book.closing(session.skipped);
      $('end').disabled=true; hide('silence');hide('play');hide('hint',false);
      text('status','正在结束'); text('hint','已关闭麦克风，正在等待通话结束确认');text('endText','正在结束');break;
    case 'stopped':
      last.unconfirmed=data.unconfirmed;
      for(const meta of $('cards').querySelectorAll('article > small')) meta.prepend('上次练习  ·  ');
      session=null;locked(false);idle(!!began);
      $('auto').disabled=false;
      if(!solo&&began) {
        text('emptyTitle',data.overview?'正在整理整体听感':'本次没有提交原声');
        text('emptyText',data.overview?'通话已结束，可以继续使用声伴。':'已收到的字幕可在「学习记录」中查看。');
      }
      const saving=book.end(data.unconfirmed,leaving,data.overview,data.accent);
      if(saving) {
        // Keep the receipt / backup action attached to this session until
        // the local host acknowledges it. Cloud analysis continues separately.
        locked(true);
        saving.finally(()=>{if(!session)locked(false);});
      }
      if (data.reason||data.unconfirmed) warn(data.reason||'已断开本地连接，云端最终用量未确认。');
      break;
  }
}

function start() {
  if(session || !available) return;
  if(['none','broken'].includes(key)) {setup(true);return;}
  book.reset();hide('saved');updateAuto();right(solo);
  warn();locked(true);speech='';lanes={};began=0;
  last={count:0,input:0,output:0,live:0};
  $('cards').replaceChildren();$('words').replaceChildren();
  hide('cards');hide('count');hide('empty',false);hide('captionEmpty',false);
  hide('start');hide('end',false);hide('shuffle');$('end').disabled=false;
  text('endText','取消');text('time','00:00');text('status','正在准备');
  text('hint',solo?'正在准备音频处理…':'正在建立实时连接…');
  session=new Practice({solo,auto:auto||solo,device:mic,scene:scene==='custom'?subject:option('scene'),
    voice:$('voice').value,pace:$('pace').value,accent:accent()},$('remote'),show);
  session.begin();
}
$('start').onclick=start;
$('end').onclick=()=>{
  $('end').disabled=true;$('auto').disabled=true;hide('silence');hide('switchMic');
  session?.finishPractice();
};
$('silence').onclick=()=>session?.mute();
$('play').onclick=()=>session?.resumeSound();

let talking=0;
mountOrb($('orb'),()=>{
  if(session?.phase!=='open') return null;
  const micLevel=session.muted?0:session.localLevel();
  const remote=session.remoteLevel?.()||0;
  const now=performance.now();
  if(remote>.045) talking=now+430;
  if(!session.muted) activeTitle(solo?'正在听你朗读':talking>now?'陪练正在说话':standby?'请开口，唤醒对话':'我在听');
  return Math.max(micLevel,remote);
});
setInterval(()=>{
  if(session?.phase==='open')text('time',clock((Date.now()-began)/1000));
},500);
async function ping() {
  if (leaving) return;
  try {
    const info=await api('state');
    if(!available) {available=true;locked(!!session);warn();}
    setKey(info.key);
  } catch(error) {
    available=false;
    session?.stop(error.message);
    $('start').disabled=true;
    warn(error.message);
  }
}
window.addEventListener('pagehide',()=>{
  leaving=true;
  session?.stop('',true);
  api('leave').catch(()=>{});
});
window.addEventListener('pageshow',event=>{ if(event.persisted){leaving=false;ping();} });
changeMode(false);
ping();
setInterval(ping,10000);
