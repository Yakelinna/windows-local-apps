// Local melody aid, not isolated vocal stems. A 24 kHz input gives 11.7 Hz
// bins. Keep the original mid-channel phase and soften every suppression mask.
const N=2048, H=N/2, BINS=H+1, BANDS=48, BLOCK=64*H;
const EPS=1e-12;
const windowFn=new Float32Array(N), reverse=new Uint16Array(N);
const cos=new Float32Array(H), sin=new Float32Array(H);
for(let i=0;i<N;i++) {
  // Squared sine windows at 50% overlap sum to one.
  windowFn[i]=Math.sin(Math.PI*(i+.5)/N);
  reverse[i]=(reverse[i>>1]>>1)|((i&1)*H);
  if(i<H) {cos[i]=Math.cos(2*Math.PI*i/N);sin[i]=-Math.sin(2*Math.PI*i/N);}
}

function fft(re,im) {
  for(let i=0;i<N;i++) {
    const j=reverse[i];
    if(j>i) {
      const a=re[j],b=im[j];
      re[j]=re[i]; im[j]=im[i]; re[i]=a; im[i]=b;
    }
  }
  for(let step=1;step<N;step*=2) {
    const stride=H/step;
    for(let base=0;base<N;base+=step*2) {
      for(let i=base,j=i+step,k=0;i<base+step;i++,j++,k+=stride) {
        const r=re[j]*cos[k]-im[j]*sin[k], s=re[j]*sin[k]+im[j]*cos[k];
        re[j]=re[i]-r; im[j]=im[i]-s;
        re[i]+=r; im[i]+=s;
      }
    }
  }
}

const median3=(a,b,c)=>Math.max(Math.min(a,b),Math.min(Math.max(a,b),c));
const median5=(a,b,c,d,e)=>median3(
  Math.max(Math.min(a,b),Math.min(c,d)),Math.min(Math.max(a,b),Math.max(c,d)),e);
const unit=x=>Math.max(0,Math.min(1,x));
const bins=()=>new Float32Array(BINS);

// Retain two frames of look-ahead for percussion and a bounded history of
// magnitudes for repeating music. None of the arrays grow with song duration.
export class VocalProcessor {
  constructor(rate) {
    this.frames=0; this.received=0; this.emitted=0;
    this.re=new Float32Array(N); this.im=new Float32Array(N);
    this.prevMid=new Float32Array(H); this.prevSide=new Float32Array(H);
    this.tail=new Float32Array(H);
    this.spectra=Array.from({length:5},()=>({real:bins(),imag:bins(),side:bins(),peak:0,solo:0}));
    const fps=rate/H;
    this.history=Array.from({length:Math.ceil(fps*8)+3},
      ()=>({power:bins(),signature:new Float32Array(BANDS)}));
    this.distance=Math.ceil(.85*fps);
    this.spacing=Math.ceil(.45*fps);
    this.scores=new Float32Array(this.history.length);
    this.band=new Uint8Array(BINS); this.tone=bins(); this.mask=bins();
    this.voiceLo=Math.ceil(65*N/rate); this.voiceHi=Math.floor(750*N/rate);
    for(let k=0;k<BINS;k++) {
      const hz=k*rate/N;
      this.band[k]=Math.min(BANDS-1,Math.floor(BANDS*Math.log1p(hz/300)/Math.log1p(rate/600)));
      // Preserve low fundamentals. Roll off sub-bass and high cymbal noise.
      this.tone[k]=unit((hz-28)/47)*(1-.86*unit((hz-4100)/4800));
    }
  }

  analyse(left,right,start,t) {
    const {re,im,prevMid,prevSide}=this;
    for(let i=0;i<H;i++) {
      const k=start+i;
      const l=k<left.length && Number.isFinite(left[k])?left[k]:0;
      const r=right && k<right.length && Number.isFinite(right[k])?right[k]:l;
      re[i]=prevMid[i]*windowFn[i]; im[i]=prevSide[i]*windowFn[i];
      prevMid[i]=(l+r)*.5; prevSide[i]=(l-r)*.5;
      re[i+H]=prevMid[i]*windowFn[i+H]; im[i+H]=prevSide[i]*windowFn[i+H];
    }
    // One complex transform holds two real signals, mid and side.
    fft(re,im);
    const current=this.spectra[t%5];
    const {real,imag,side}=current;
    const {power,signature}=this.history[t%this.history.length];
    signature.fill(0);
    let midEnergy=EPS, peak=0;
    for(let k=0;k<BINS;k++) {
      const mirror=(N-k)%N;
      const a=(re[k]+re[mirror])*.5, b=(im[k]-im[mirror])*.5;
      const c=(im[k]+im[mirror])*.5, d=(re[mirror]-re[k])*.5;
      real[k]=a; imag[k]=b; power[k]=a*a+b*b; side[k]=c*c+d*d;
      midEnergy+=power[k];
      if(power[k]>power[peak]) peak=k;
      // Accompaniment in the side field is a useful guide to repeated bars.
      signature[this.band[k]]+=power[k]+8*side[k];
    }
    // An isolated held note has no other accompaniment to subtract. In
    // particular, a pure humming tone may have almost no upper harmonics.
    current.peak=peak;
    current.solo=peak>=this.voiceLo && peak<=this.voiceHi
      ? unit(((power[peak-1]+power[peak]+power[peak+1])/midEnergy-.62)/.30) : 0;
    let energy=EPS;
    for(let k=0;k<BANDS;k++) energy+=signature[k];
    for(let k=0;k<BANDS;k++) signature[k]=Math.sqrt(signature[k]/energy);
  }

  // REPET-SIM style background estimate. Ignore adjacent frames and take
  // three well-separated matches, so one held syllable is less likely to win.
  matches(t,signature) {
    const {history,scores,distance,spacing}=this, n=history.length;
    const last=Math.min(t,n-3);
    if(last<distance+2*spacing) return null;
    for(let lag=distance;lag<=last;lag++) {
      const other=history[(t-lag)%n].signature;
      let score=0;
      for(let k=0;k<BANDS;k++) score+=other[k]*signature[k];
      scores[lag]=score;
    }
    const powers=[];
    let strength=0;
    for(let pass=0;pass<3;pass++) {
      let best=.36, index=-1;
      for(let lag=distance;lag<=last;lag++) {
        if(scores[lag]>best) {best=scores[lag];index=lag;}
      }
      if(index<0) return null;
      powers.push(history[(t-index)%n].power);
      scores.fill(0,Math.max(0,index-spacing+1),index+spacing);
      strength=unit((best-.36)/.38);
    }
    return {powers,strength:strength*unit((t-distance-2*spacing+1)/12)};
  }

  synthesize(t,out,offset) {
    const {history,re,im,mask,tail}=this, n=history.length;
    const {real,imag,side,peak,solo}=this.spectra[t%5];
    const {power,signature}=history[t%n];
    const older=history[Math.max(0,t-2)%n].power, before=history[Math.max(0,t-1)%n].power;
    const after=history[(t+1)%n].power, later=history[(t+2)%n].power;
    const match=this.matches(t,signature);
    for(let k=0;k<BINS;k++) {
      const m=power[k];
      const center=.09+.91*m/(m+6*side[k]+EPS);
      // Horizontal continuity vs vertical broadband energy (soft HPSS).
      const sustain=median5(older[k],before[k],m,after[k],later[k])+.08*m;
      const burst=k>=4 && k<=H-4?median5(power[k-4],power[k-2],m,power[k+2],power[k+4]):0;
      const harmonic=.2+.8*sustain/(sustain+1.8*burst+EPS);
      let varying=1;
      if(match) {
        const p=match.powers;
        const repeated=median3(p[0][k],p[1][k],p[2][k]);
        // A moving or sustained sung fundamental often has strong overtones.
        // Do not aggressively subtract it just because the chorus repeats.
        let protect=0;
        if(k>=this.voiceLo && k<=this.voiceHi) {
          const a=2*k,b=3*k;
          const overtones=Math.max(power[a-1],power[a],power[a+1],power[b-1],power[b],power[b+1]);
          protect=unit(overtones/(.12*m+EPS));
        }
        const attenuation=(.66-.43*protect)*match.strength*unit(repeated/(m+EPS));
        varying=1-attenuation*(Math.abs(k-peak)<=3?1-solo:1);
      }
      mask[k]=center*harmonic*varying*this.tone[k];
    }
    for(let k=0;k<BINS;k++) {
      const gain=k>0 && k<H ? .75*mask[k]+.125*(mask[k-1]+mask[k+1]) : mask[k];
      re[k]=real[k]*gain; im[k]=-imag[k]*gain;
      if(k>0 && k<H) {re[N-k]=re[k];im[N-k]=-im[k];}
    }
    // Inverse via conjugation. Only its real part is needed.
    fft(re,im);
    for(let i=0;i<H;i++) {
      if(t>0) out[offset+i]=tail[i]+re[i]*windowFn[i]/N;
      tail[i]=re[i+H]*windowFn[i+H]/N;
    }
  }

  push(left,right,final) {
    // Non-final blocks are whole hops. Three zero hops at EOF cover the
    // overlap tail and look-ahead, without adding delay to the returned sound.
    this.received+=left.length;
    const hops=Math.ceil(left.length/H)+(final?3:0);
    const out=new Float32Array(hops*H);
    let used=0;
    for(let i=0;i<hops;i++) {
      const frame=this.frames++;
      this.analyse(left,right,i*H,frame);
      if(frame>=2) this.synthesize(frame-2,out,used);
      if(frame>=3) used+=H;
    }
    const count=Math.min(used,this.received-this.emitted);
    this.emitted+=count;
    return out.subarray(0,count);
  }
}

function processBlock(worker,left,right,rate,final,signal) {
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal?.addEventListener('abort',abort,{once:true});
    const done=()=>signal?.removeEventListener('abort',abort);
    worker.onmessage=({data})=>{
      done();
      if(data instanceof Float32Array) resolve(data);
      else reject(new Error('人声增强失败，请检查音频格式。'));
    };
    worker.onerror=worker.onmessageerror=()=>{
      done(); reject(new Error('无法运行人声增强，请重新打开应用。'));
    };
    try {
      worker.postMessage({left,right,rate,final},right?[left.buffer,right.buffer]:[left.buffer]);
    } catch(error) {done();reject(error);}
  });
}

// Process bounded, transferable copies. The caller retains both original
// channels for playback. onProgress receives a fraction from 0 to 1.
export async function enhanceVocals(left,right,sampleRate,{signal,onProgress}={}) {
  signal?.throwIfAborted();
  if(!(left instanceof Float32Array) ||
      (right!=null && (!(right instanceof Float32Array) || left.length!==right.length)))
    throw new TypeError('请提供等长的左右声道，或单声道音频。');
  if(!Number.isInteger(sampleRate) || sampleRate<8000 || sampleRate>48000)
    throw new RangeError('音频采样率应在 8 至 48 kHz 之间。');
  if(left.length>600*sampleRate) throw new RangeError('人声增强最多支持 10 分钟音频。');
  const output=new Float32Array(left.length);
  onProgress?.(0);
  signal?.throwIfAborted();
  if(!left.length) {onProgress?.(1);return output;}
  const worker=typeof Worker==='function'?
    new Worker(new URL('./vocals-worker.js',import.meta.url),{type:'module'}):null;
  const processor=worker?null:new VocalProcessor(sampleRate);
  let offset=0;
  try {
    for(let start=0;start<left.length;start+=BLOCK) {
      const end=Math.min(start+BLOCK,left.length), final=end===left.length;
      let chunk;
      if(worker) {
        chunk=await processBlock(worker,left.slice(start,end),right?.slice(start,end)??null,sampleRate,final,signal);
      } else {
        // Also usable in a non-browser runtime for offline tests.
        await new Promise(resolve=>setTimeout(resolve,0));
        signal?.throwIfAborted();
        chunk=processor.push(left.subarray(start,end),right?.subarray(start,end),final);
      }
      signal?.throwIfAborted();
      output.set(chunk,offset);
      offset+=chunk.length;
      onProgress?.(end/left.length);
      signal?.throwIfAborted();
    }
    if(offset!==left.length) throw new Error('人声增强未能完整处理音频。');
    return output;
  } finally {worker?.terminate();}
}
