import {api} from './net.js';
import {LongAudio} from './long-audio.js';

function gather(pc, signal) {
  return new Promise((resolve,reject)=>{
    const id = setTimeout(()=>finish(new Error('连接准备超时，请检查网络是否允许 WebRTC。')),10000);
    const check = ()=>{ if (pc.iceGatheringState === 'complete') finish(); };
    const abort = ()=>finish(signal.reason);
    function finish(err) {
      clearTimeout(id);
      pc.removeEventListener('icegatheringstatechange',check);
      signal.removeEventListener('abort',abort);
      if (err) reject(err); else resolve();
    }
    pc.addEventListener('icegatheringstatechange',check);
    signal.addEventListener('abort',abort,{once:true});
    if (signal.aborted) abort(); else check();
  });
}

function describe(err, stage) {
  const friendly = {
    NotAllowedError:'麦克风访问被拒绝。请允许浏览器和 Windows 使用麦克风后重试。',
    NotFoundError:'没有找到麦克风，请检查设备连接。',
    OverconstrainedError:'所选麦克风不可用，请在设置中切换为系统默认。',
    NotReadableError:'无法读取麦克风，请确认设备没有被其他程序独占。',
    SecurityError:'浏览器安全设置阻止了麦克风，请从声伴程序重新打开。',
    OperationError:'WebRTC 连接失败，请检查浏览器和网络设置。'
  };
  return friendly[err.name] || (err.status || stage==='request' ? err.message :
    stage==='audio' ? '无法启动音频处理，请使用新版 Edge 或 Chrome。' :
    stage==='mic' ? '无法启动麦克风，请检查设备与权限。' : '无法建立实时语音连接，请检查网络和 WebRTC 设置。');
}

function meter(context, source) {
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  const samples = new Float32Array(analyser.fftSize);
  source.connect(analyser);
  return () => {
    analyser.getFloatTimeDomainData(samples);
    let power = 0;
    for (const x of samples) power += x*x;
    return Math.min(1,Math.sqrt(power/samples.length)*8);
  };
}

export class Practice {
  constructor(config, audio, show) {
    this.cfg = config;
    this.audio = audio;
    this.show = show;
    this.phase = 'connecting';
    this.life = new AbortController();
    this.clips = [];
    this.generation = 0;
    this.prior = '';
    this.auto = config.auto;
    this.muted = false;
    this.started = false;
    this.finalized = false;
    this.usage = 0;
    this.skipped = 0;
    this.long = new LongAudio();
  }

  capture(device) {
    return navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,
      autoGainControl:true,channelCount:1,...(device?{deviceId:{exact:device}}:{})}});
  }
  watch(track) {
    track.onended = ()=>{if (track===this.track) this.stop('麦克风已断开，请检查设备。');};
    track.onmute = ()=>{
      if (track===this.track && !this.muted && this.phase==='open') this.show('warning','设备暂时没有提供音频，请检查麦克风。');
    };
    track.onunmute = ()=>{if (track===this.track && this.phase==='open') this.show('warning','');};
  }
  async changeMic(device) {
    if(this.phase!=='open'||this.switching||device===this.cfg.device)return;
    this.switching=true;
    let next;
    try {
      next=await this.capture(device);
      this.life.signal.throwIfAborted();
      const track=next.getAudioTracks()[0];
      track.enabled=false;
      const source=this.context.createMediaStreamSource(next);
      const level=meter(this.context,source);
      if(this.sender) await this.sender.replaceTrack(track);
      this.life.signal.throwIfAborted();
      const old=this.stream;
      this.source.disconnect();
      this.source=source;this.localLevel=level;
      this.stream=next;this.track=track;this.cfg.device=device;
      this.watch(track);
      old.getTracks().forEach(t=>t.stop());
      this.record();
      if(this.worklet) source.connect(this.worklet);
      track.enabled=!this.muted;
      next=null;
    } catch(err) {
      if(!this.life.signal.aborted) throw new Error(describe(err,'mic'));
    } finally {
      next?.getTracks().forEach(t=>t.stop());
      this.switching=false;
    }
  }

  async begin() {
    let stage = 'audio';
    const {solo,device,scene,pace,voice} = this.cfg;
    const {signal} = this.life;
    try {
      this.context = new AudioContext();
      await this.context.resume();
      signal.throwIfAborted();
      stage = 'mic';
      this.show('progress','正在申请麦克风权限…');
      const stream = await this.capture(device);
      // The browser's permission dialog can outlive a cancelled session.
      if (signal.aborted) { stream.getTracks().forEach(t=>t.stop()); return; }
      this.stream = stream;
      this.track = stream.getAudioTracks()[0];
      this.watch(this.track);
      this.track.enabled = false;
      stage = 'audio';
      this.source = this.context.createMediaStreamSource(stream);
      this.localLevel = meter(this.context, this.source);
      try {
        await this.context.audioWorklet.addModule('/cutter.js');
        signal.throwIfAborted();
        this.worklet = new AudioWorkletNode(this.context,'mic-cutter',{channelCount:1,channelCountMode:'explicit'});
        this.worklet.port.onmessage = ({data})=>{
          if(data.flushed)this.flushed?.();
          else this.enqueue(data);
        };
        this.worklet.onprocessorerror = ()=>this.reviewProblem('本地分段异常，无法继续点评。');
        this.source.connect(this.worklet);
        this.worklet.connect(this.context.destination);
      } catch (error) {
        signal.throwIfAborted();
        if (solo) throw error;
        this.reviewProblem('音频分段不可用，实时对话仍可使用。');
      }
      if (solo) { this.ready(); return; }
      stage = 'peer';
      this.show('progress','正在连接 GPT-Live 1.1…');
      const pc = this.pc = new RTCPeerConnection();
      pc.ontrack = event=>{
        if (signal.aborted || event.track.kind !== 'audio') return;
        const remote = new MediaStream([event.track]);
        this.audio.srcObject = remote;
        this.audio.muted = false;
        this.resumeSound();
        this.remoteSource = this.context.createMediaStreamSource(remote);
        this.remoteLevel = meter(this.context, this.remoteSource);
      };
      pc.onconnectionstatechange = ()=>this.network();
      this.sender=pc.addTrack(this.track, stream);
      const dc = this.dc = pc.createDataChannel('oai-events');
      dc.onmessage = ({data})=>this.event(data);
      dc.onclose = dc.onerror = ()=>this.lost();
      await pc.setLocalDescription(await pc.createOffer());
      await gather(pc, signal);
      stage = 'request';
      const result = await api('live',{sdp:pc.localDescription.sdp,scene,voice,pace},signal);
      signal.throwIfAborted();
      stage = 'peer';
      this.created = true;
      this.timeout = setTimeout(()=>this.stop('未收到通话就绪信号，请检查网络是否支持 WebRTC。'),20000);
      await pc.setRemoteDescription({type:'answer',sdp:result.sdp});
    } catch (err) {
      if (!signal.aborted) this.stop(describe(err,stage));
    }
  }

  resumeSound() {
    this.context.resume().catch(()=>{});
    this.audio.play().then(()=>{if (!this.life.signal.aborted) this.show('blocked',false);},
      ()=>{if (!this.life.signal.aborted) this.show('blocked',true);});
  }
  ready() {
    if (this.phase !== 'connecting') return;
    clearTimeout(this.timeout);
    this.phase = 'open';
    this.started = true;
    this.track.enabled = true;
    this.record();
    this.show('ready');
  }
  network() {
    if (this.life.signal.aborted) return;
    const state = this.pc.connectionState;
    clearTimeout(this.grace);
    if (state==='failed' || state==='closed') this.lost();
    else if (state==='disconnected') {
      this.show('warning','连接暂时中断，正在等待网络恢复。');
      this.grace=setTimeout(()=>this.lost(),6000);
    } else if (state==='connected') this.show('warning','');
  }
  lost() {
    if (this.phase==='closed') return;
    this.stop(this.reason || '语音连接已断开，最终用量未确认。',true);
  }
  send(event) {
    try {
      if (this.dc?.readyState !== 'open') return false;
      this.dc.send(JSON.stringify(event));
      return true;
    } catch { return false; }
  }

  event(raw) {
    if (this.phase==='closed') return;
    let ev;
    try { ev = JSON.parse(raw); } catch { return; }
    if (ev.type==='session.closed' || ev.type==='session.usage.updated') {
      if (Number.isFinite(ev.usage?.seconds)) this.usage=ev.usage.seconds;
      this.show('usage',this.usage);
    }
    if (ev.type==='session.closed') {
      this.finalized=true;
      const reasons = {expired:'本次通话已到时长上限。',content:'本次通话已由服务端结束。',
        connection_lost:'实时语音连接已断开。',remote_hangup:'对方已结束通话。'};
      this.stop(this.reason || reasons[ev.reason] || '',true);
      return;
    }
    if (this.life.signal.aborted) {
      if (this.started && ['session.input_transcript.delta','session.output_transcript.delta'].includes(ev.type)
          && typeof ev.delta==='string') this.show('caption',ev);
      return;
    }
    switch (ev.type) {
      case 'session.started': this.ready(); break;
      case 'session.paused': this.show('standby',true); break;
      case 'session.resumed': this.show('standby',false); break;
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta':
        if (typeof ev.delta === 'string') this.show('caption',ev);
        break;
      case 'session.delegation.created':
        if (ev.delegation?.id) this.send({type:'session.thinking.append',event_id:crypto.randomUUID(),
          delegation_id:ev.delegation.id,content:'No external tools or services are available. Continue the English practice.'});
        break;
      case 'error': {
        const code = ev.error?.code;
        const msg = 'GPT-Live 返回错误'+(/^[a-z0-9_]{1,58}$/i.test(code || '') ? '（'+code+'）':'')+'。';
        if (!this.started || ev.error?.type==='server_error') this.stop(msg);
        else this.show('warning',msg+'如果无法继续，请结束并重试。');
        break;
      }
    }
  }

  record() {
    this.generation++;
    this.worklet?.port.postMessage(this.auto && !this.muted && this.phase==='open' ? this.generation : 0);
  }
  mute() {
    if (this.phase!=='open') return;
    this.muted=!this.muted;
    // This same browser track feeds WebRTC and the Worklet. A disabled track transmits silence.
    this.track.enabled = !this.muted;
    this.record();
    if (this.muted) {this.skipped+=this.clips.length;this.clips.length=0;}
    this.show('muted',this.muted);
    this.progress();
  }
  setAuto(on) {
    this.auto = on;
    if (!on) {this.cancelReview();this.long.clear();}
    this.record();
    if (on && this.started && !this.worklet) this.reviewProblem('无法启动分段，请重新打开应用。');
  }
  enqueue(clip) {
    if (this.phase!=='open'||!this.auto||this.muted||clip.generation!==this.generation) return;
    if (!this.cfg.solo) {
      try {this.long.add(clip.wav);}
      catch {this.reviewProblem('无法合并原声，本次仅保留字幕。');}
      return;
    }
    if (this.clips.length>=3) {
      this.skipped++;
      this.show('warning','点评积压，已跳过一个片段。可以继续说话。');
      return;
    }
    this.clips.push({wav:clip.wav,seconds:clip.seconds,prior:this.prior,at:Date.now()});
    this.progress();
    this.next();
  }
  progress() { this.show('queue',this.clips.length+(this.review?1:0)); }
  async next() {
    if (this.review || !this.clips.length || this.phase!=='open' || !this.auto || this.muted) return;
    const controller = this.review = new AbortController();
    const clip = this.clips.shift();
    try {
      const feedback = await api('review',clip.wav,controller.signal,{
        'X-Accent':this.cfg.accent,'X-Goal':encodeURIComponent(clip.prior)
      });
      if (controller.signal.aborted) return;
      this.prior=Array.from(feedback.drill).slice(0,90).join('');
      this.show('review',{...feedback,seconds:clip.seconds,at:clip.at});
    } catch(err) {
      if (controller.signal.aborted) return;
      if (err.status===422) {this.skipped++;this.show('warning',err.message);}
      else this.reviewProblem(err.message);
    } finally {
      if (this.review===controller) {
        this.review=null;
        this.progress();
        this.next();
      }
    }
  }
  cancelReview() {
    this.skipped+=this.clips.length+(this.review?1:0);
    this.clips.length=0;
    this.review?.abort();
    this.review=null;
    this.progress();
  }
  reviewProblem(message) {
    if (this.life.signal.aborted) return;
    if (this.cfg.solo) this.stop(message);
    else {
      this.setAuto(false);
      this.show('autoOff',message);
    }
  }
  async finishPractice() {
    if(this.finishing)return;
    if(this.phase!=='open'||this.cfg.solo||!this.auto||!this.worklet)return this.stop();
    // Stop the physical input now. Allow the worklet to return the last syllable
    // before shutting down the graph, even when the user hasn't paused for 1.2s.
    this.finishing=true;
    this.track.enabled=false;
    this.stream.getTracks().forEach(track=>track.stop());
    this.audio.muted=true;
    if(!this.muted) {
      await new Promise(resolve=>{
        const id=setTimeout(resolve,450);
        this.flushed=()=>{clearTimeout(id);resolve();};
        this.worklet.port.postMessage('flush');
      });
      this.flushed=null;
    }
    if(this.phase!=='open')return;
    this.requestedOverview=true;
    this.stop();
  }
  stop(reason='', immediate=false) {
    if (this.phase==='closed') return;
    if (reason) this.reason=reason;
    if (this.phase!=='closing') {
      this.phase='closing';
      this.life.abort();
      clearTimeout(this.timeout);
      clearTimeout(this.grace);
      this.cancelReview();
      if (this.track) this.track.enabled=false;
      this.stream?.getTracks().forEach(t=>t.stop());
      this.audio.muted=true;
      this.audio.pause();
      this.audio.srcObject=null;
      this.worklet?.port.close();
      this.context?.close().catch(()=>{});
      this.show('closing');
      if (!this.cfg.solo && this.started && !this.finalized && this.send({type:'session.close'}) && !immediate) {
        this.finalTimer=setTimeout(()=>this.stop('未收到通话结束确认，请以 OpenAI 账单为准。',true),15000);
        return;
      }
    } else if (!immediate) return;
    clearTimeout(this.finalTimer);
    this.phase='closed';
    this.dc?.close();
    this.pc?.close();
    let overview=null;
    if(this.requestedOverview && this.auto) {
      try { overview=this.long.finish(); }
      catch {this.reason='原声合并失败，已改为仅保存文字记录。';}
    }
    this.long.clear();
    this.show('stopped',{reason:this.reason,unconfirmed:this.created&&!this.finalized,overview,accent:this.cfg.accent});
  }
}
