import assert from 'node:assert/strict';
import test from 'node:test';
import {Worker as NodeWorker} from 'node:worker_threads';
import {enhanceVocals} from '../web/vocals.js';

const rate=24000, tau=2*Math.PI;
const mono=(left,right)=>left.map((v,i)=>(v+right[i])/2);

// Controlled mixture: a moving center melody, repeating keyboard, two hard-
// panned instruments, low bass and synthetic broadband percussion. No files.
function mixture(seconds=12) {
  const size=rate*seconds, allocate=()=>new Float32Array(size);
  const left=allocate(), right=allocate(), fundamental=allocate(), keys=allocate();
  const panL=allocate(), panR=allocate(), drums=allocate(), bass=allocate();
  const notes=[182,216,244,203,271,330,197,283,243,224];
  let phase=0,seed=44;
  for(let i=0;i<size;i++) {
    const t=i/rate, f=notes[Math.floor(t*3)%notes.length];
    phase+=tau*f*(1+.012*Math.sin(tau*5*t))/rate;
    fundamental[i]=.16*Math.sin(phase);
    const voice=fundamental[i]+.08*Math.sin(phase*2)+.04*Math.sin(phase*3);
    keys[i]=.15*Math.sin(tau*(Math.floor(t*4)%2?660:740)*t);
    panL[i]=.24*Math.sin(tau*510*t);
    panR[i]=.21*Math.sin(tau*905*t);
    seed=(seed*1664525+1013904223)>>>0;
    drums[i]=.45*(seed/2147483648-1)*Math.exp(-48*(t%.5));
    bass[i]=.13*Math.sin(tau*40*t);
    left[i]=voice+keys[i]+panL[i]+drums[i]+bass[i];
    right[i]=voice+keys[i]+panR[i]+drums[i]+bass[i];
  }
  return {left,right,parts:{fundamental,keys,panL,panR,drums,bass}};
}

// Linear projection on the known, synchronized component, after warm-up.
function projection(sound,part,begin=rate*3) {
  let cross=0,energy=0;
  for(let i=begin;i<sound.length;i++) {
    cross+=sound[i]*part[i];energy+=part[i]*part[i];
  }
  return cross/energy;
}

test('moving fundamental survives stereo and mono masking', async t=>{
  const {left,right,parts}=mixture(),mid=mono(left,right);
  const originalL=left.slice(), originalR=right.slice();
  for(const stereo of [true,false]) {
    const start=performance.now();
    const out=stereo?await enhanceVocals(left,right,rate):await enhanceVocals(mid,null,rate);
    const ms=performance.now()-start;
    assert.ok(out instanceof Float32Array);
    assert.equal(out.length,left.length);
    assert.ok(out.every(Number.isFinite));
    const ratios={};
    for(const [name,part] of Object.entries(parts)) {
      ratios[name]=Math.abs(projection(out,part)/projection(mid,part));
    }
    t.diagnostic((stereo?'stereo':'mono')+' 12s in '+ms.toFixed(0)+'ms, relative projections '+
      Object.entries(ratios).map(([key,value])=>key+'='+value.toFixed(3)).join(' '));
    assert.ok(ratios.fundamental>.65);
    assert.ok(ratios.keys<.5 && ratios.bass<.2);
    assert.ok(ratios.drums<.24);
    if (stereo) assert.ok(ratios.panL<.18 && ratios.panR<.18);
  }
  assert.deepEqual(left,originalL);
  assert.deepEqual(right,originalR);
});

test('isolated low and high sustained notes keep their level, phase and block alignment',async()=>{
  for(const hz of [80,200,470]) {
    const x=Float32Array.from({length:rate*6+173},(_,i)=>.24*Math.sin(tau*hz*i/rate));
    const y=await enhanceVocals(x,null,rate);
    assert.equal(y.length,x.length);
    assert.ok(projection(y,x)>.89);
    for(let i=65536;i<x.length;i+=65536)
      assert.ok(projection(y.subarray(i-1000,i+1000),x.subarray(i-1000,i+1000),0)>.89);
    assert.ok(projection(y.subarray(-1000),x.subarray(-1000),0)>.70);
  }
});

test('empty, short, exact block, opposite phase and malformed input',async()=>{
  for(const n of [0,1,500,1024,65536,65537]) {
    const y=await enhanceVocals(new Float32Array(n),null,rate);
    assert.equal(y.length,n);
    assert.ok(y.every(v=>v===0));
  }
  const one=Float32Array.from({length:rate},(_,i)=>Math.sin(i*.08)*.2);
  const side=await enhanceVocals(one,one.map(v=>-v),rate);
  assert.ok(side.every(v=>Math.abs(v)<1e-6));
  await assert.rejects(enhanceVocals(one,one.subarray(1),rate),TypeError);
  await assert.rejects(enhanceVocals(one,null,0),RangeError);
  await assert.rejects(enhanceVocals(new Float32Array(600*8000+1),null,8000),RangeError);
});

// Bridge only the browser Worker API. The actual production worker and
// transferable ArrayBuffers execute on another thread, without a microphone.
const bridge=[
  "import {parentPort,workerData} from 'node:worker_threads';",
  "globalThis.self={postMessage:(data,list)=>parentPort.postMessage(data,list)};",
  "await import(workerData);",
  "parentPort.on('message',data=>self.onmessage({data}));"
].join('\n');
class BrowserWorker {
  static running=0;
  constructor(url,{type}) {
    assert.equal(type,'module');
    this.thread=new NodeWorker(new URL('data:text/javascript,'+encodeURIComponent(bridge)),{workerData:url.href});
    BrowserWorker.running++;
    this.thread.on('message',data=>this.onmessage({data}));
    this.thread.on('error',e=>this.onerror(e));
  }
  postMessage(msg,transfer){this.thread.postMessage(msg,transfer);}
  terminate(){BrowserWorker.running--;this.thread.terminate();}
}

test('worker is identical to local DSP, progress is monotonic and abort terminates it',async t=>{
  const {left,right}=mixture(7),reference=await enhanceVocals(left,right,rate);
  const snapshot=left.slice();
  const prior=globalThis.Worker;
  globalThis.Worker=BrowserWorker;
  try {
    const progress=[];
    const actual=await enhanceVocals(left,right,rate,{onProgress:v=>progress.push(v)});
    assert.deepEqual(actual,reference);
    assert.deepEqual(left,snapshot);
    assert.equal(right.length,7*rate);
    assert.equal(progress[0],0);
    assert.equal(progress.at(-1),1);
    assert.ok(progress.length>2 && progress.slice(1).every((v,i)=>v>progress[i]));
    assert.equal(BrowserWorker.running,0);
    const c=new AbortController();
    const pending=enhanceVocals(left,null,rate,{signal:c.signal});
    assert.equal(BrowserWorker.running,1);
    c.abort();
    await assert.rejects(pending,{name:'AbortError'});
    await assert.rejects(enhanceVocals(left,null,rate,{signal:c.signal}),{name:'AbortError'});
    const later=new AbortController();
    await assert.rejects(enhanceVocals(left,null,rate,{
      signal:later.signal,onProgress:v=>{if(v>0) later.abort();}
    }),{name:'AbortError'});
    assert.equal(BrowserWorker.running,0);
    assert.deepEqual(left,snapshot);
    if(process.env.SPEAKEASY_LONG_TEST==='1') {
      const L=new Float32Array(600*rate), R=new Float32Array(L.length);
      for(let i=0;i<L.length;i+=left.length) {
        L.set(left.subarray(0,L.length-i),i); R.set(right.subarray(0,R.length-i),i);
      }
      const begin=performance.now();
      const full=await enhanceVocals(L,R,rate);
      t.diagnostic('10 minutes of stereo at 24 kHz in '+((performance.now()-begin)/1000).toFixed(2)+
        's, process peak RSS '+Math.ceil(process.resourceUsage().maxRSS/1024)+' MiB');
      assert.equal(full.length,L.length);
      assert.ok(full.every(Number.isFinite));
      assert.equal(BrowserWorker.running,0);
    }
  } finally {
    if(prior===undefined) delete globalThis.Worker; else globalThis.Worker=prior;
  }
});
