import {waveHeader} from './segments.js';

export const RATE=24000, MAX_SECONDS=600;
const checkDuration=duration=>{
  if(duration<.3||duration>MAX_SECONDS+.001)throw Error('请选择 0.3 秒至 10 分钟的音频。');
};
export async function decodeFile(file,signal) {
  if(!file.size||file.size>128*1024*1024)throw Error('音频文件为空或大于 128 MB。');
  const bytes=await file.arrayBuffer();
  signal.throwIfAborted();
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  const digest=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
  let buffer;
  try{buffer=await new OfflineAudioContext(2,1,RATE).decodeAudioData(bytes);}
  catch{throw Error('无法解码，请改用浏览器支持的 WAV、MP3 或 M4A 文件。');}
  signal.throwIfAborted();
  checkDuration(buffer.duration);
  return {buffer,digest,name:file.name};
}

export function mono(buffer,from=0,to=buffer.duration){
  const a=Math.max(0,Math.round(from*RATE)), b=Math.min(buffer.length,Math.round(to*RATE));
  const samples=new Float32Array(Math.max(0,b-a));
  for(let channel=0;channel<buffer.numberOfChannels;channel++){
    const pcm=buffer.getChannelData(channel);
    for(let i=0;i<samples.length;i++)samples[i]+=pcm[a+i]/buffer.numberOfChannels;
  }
  return samples;
}

export function wave(samples){
  const buffer=new ArrayBuffer(44+samples.length*2);
  waveHeader(buffer,RATE,samples.length);
  const pcm=new Int16Array(buffer,44);
  for(let i=0;i<samples.length;i++)pcm[i]=Math.round(32767*Math.min(1,Math.max(-1,samples[i])));
  return buffer;
}

export async function capture(context,device,guide,from,to,signal,onStart,onTime){
  signal.throwIfAborted();
  const requesting=navigator.mediaDevices.getUserMedia({audio:{
    deviceId:device?{exact:device}:undefined,channelCount:1,noiseSuppression:false,
    echoCancellation:false,autoGainControl:false
  }});
  const stream=await new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    requesting.then(value=>{
      if(signal.aborted)value.getTracks().forEach(t=>t.stop());
      else resolve(value);
    },reject).finally(()=>signal.removeEventListener('abort',abort));
  });
  let node,source,silence,backing,clock,timeout,drain,ended;
  const release=()=>{
    clearInterval(clock);clearTimeout(timeout);clearTimeout(drain);
    if(backing){backing.onended=null;try{backing.stop();}catch{} backing.disconnect();}
    node?.disconnect(); source?.disconnect();silence?.disconnect();
    for(const track of stream.getTracks())track.stop();
  };
  const clips=[];
  try{
    signal.throwIfAborted();
    await context.audioWorklet.addModule('./song-tap.js');
    signal.throwIfAborted();
    source=context.createMediaStreamSource(stream);
    node=new AudioWorkletNode(context,'singing-capture');
    silence=context.createGain();silence.gain.value=0;
    source.connect(node).connect(silence).connect(context.destination);
    if(guide){
      backing=context.createBufferSource();backing.buffer=guide;
      const gain=context.createGain();gain.gain.value=.56;
      backing.connect(gain).connect(context.destination);
    }
    await new Promise((resolve,reject)=>{
      let stopping=false;
      const stop=()=>{
        if(stopping)return;
        stopping=true;
        clearInterval(clock);
        node.port.postMessage('finish');
        drain=setTimeout(resolve,350);
      };
      node.port.onmessage=({data})=>{if(data)clips.push(data);else resolve();};
      node.onprocessorerror=()=>reject(Error('麦克风采集失败，请重新录制。'));
      ended=()=>reject(signal.reason);
      signal.addEventListener('abort',ended,{once:true});
      stream.getAudioTracks()[0].onended=()=>reject(Error('麦克风连接中断。'));
      const start=context.currentTime;
      if(backing)backing.start(0,from,to-from);
      onStart(stop);
      clock=setInterval(()=>onTime(Math.min(to-from,context.currentTime-start)),80);
      timeout=setTimeout(stop,(to-from)*1000);
    });
  } finally {
    if(ended)signal.removeEventListener('abort',ended);
    release();
  }
  signal.throwIfAborted();
  const frames=clips.reduce((n,c)=>n+c.length,0), seconds=Math.min(frames/context.sampleRate,to-from);
  checkDuration(seconds);
  const offline=new OfflineAudioContext(1,Math.round(seconds*RATE),RATE);
  const input=offline.createBuffer(1,frames,context.sampleRate);
  let p=0;
  for(const block of clips){input.copyToChannel(block,0,p);p+=block.length;}
  clips.length=0;
  const sourceNode=offline.createBufferSource(); sourceNode.buffer=input;
  sourceNode.connect(offline.destination);sourceNode.start();
  return {buffer:await offline.startRendering(),name:'麦克风录音'};
}

// Original ascending / descending phrase with two controlled deviations.
export function example(take){
  const notes=[60,62,64,67,69,67,64,62,60];
  const b=new AudioBuffer({length:Math.round(RATE*7.6),numberOfChannels:1,sampleRate:RATE});
  const pcm=b.getChannelData(0);
  let phase=0;
  for(let i=0;i<pcm.length;i++){
    const t=i/RATE,index=Math.floor(t/.8),u=t% .8;
    if(index>=notes.length||u<.07||u>.76)continue;
    const semitones=notes[index]+(take? (index===2?-.85:index===6?.73:0)+.05*Math.sin(t*29):0);
    phase+=2*Math.PI*440*2**((semitones-69)/12)/RATE;
    pcm[i]=Math.min(1,(u-.07)*12,(.76-u)*16)*(.28*Math.sin(phase)+.1*Math.sin(phase*2)+.08*Math.sin(phase*3));
  }
  return {name:take?'示例 · 两处音高偏移':'示例 · 原创练声旋律',demo:true,buffer:b};
}

// Map selections and playback cursors through the alignment, including tempo changes.
export function mapTime(c,t,inverse=false){
  if(!c||!c.times.length)return t;
  const x=inverse?c.takeTimes:c.times,y=inverse?c.times:c.takeTimes;
  let lo=0,hi=x.length-1;
  if(t<=x[0])return y[0];
  if(t>=x[hi])return y[hi];
  while(hi-lo>1){const m=(lo+hi)>>1;if(x[m]<=t)lo=m;else hi=m;}
  return y[lo]+(t-x[lo])*(y[hi]-y[lo])/(x[hi]-x[lo]||1);
}
