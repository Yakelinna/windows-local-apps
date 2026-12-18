// Run with NODE_PATH pointing to Playwright. Both media endpoints and both models are offline substitutes.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),readline=require('node:readline');
const assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'speak-ui-'));
const exe=path.join(dir,'TestHost.exe');
const options={cwd:path.resolve(__dirname,'..'),windowsHide:true,env:{...process.env,OPENAI_API_KEY:''}};
let host,browser,exit;
async function run(){
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File','build.ps1','-TestHost','-Output',exe],options);
  host=spawn(exe,[],{...options,env:{...options.env,TEMP:dir,TMP:dir}});
  exit=once(host,'exit');
  const [url]=await once(readline.createInterface({input:host.stdout}),'line',{signal:AbortSignal.timeout(12000)});
  const origin=new URL(url).origin;
  require('./playback-ui.cjs').seed(dir);
  const external=[],errors=[];
  const chromiumPath=process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  browser=await chromium.launch({headless:true,executablePath:chromiumPath,env:options.env,
    args:['--disable-background-networking','--disable-component-update','--use-fake-device-for-media-stream','--no-first-run']});
  const context=await browser.newContext({viewport:{width:1130,height:740},locale:'zh-CN'});
  await context.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin)return route.continue();
    external.push(u.hostname);
    return route.abort();
  });
  const page=await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror',e=>{errors.push(e.message);console.log('page error:',e.message);});
  page.on('console',m=>{if(m.type()==='error')console.log('console:',m.text().split('#')[0].slice(0,150));});
  await page.addInitScript(()=>{
    window.stats={get:0,live:0,wavs:[],events:[],mode:'normal',texts:[],
      drafts:0,finals:[],warnings:[],saveMode:'recover'};
    const audio=window.audioFixture={};
    navigator.mediaDevices.enumerateDevices=async()=>stats.get===0?[]:[
      {kind:'audioinput',label:'桌面麦克风',deviceId:'desk'},
      {kind:'audioinput',label:'耳机麦克风',deviceId:'headset'}
    ];
    navigator.mediaDevices.getUserMedia=async(opts)=>{
      stats.mic=opts.audio?.deviceId?.exact||'default';
      stats.get++;
      if(stats.mode==='denied')throw new DOMException('Test','NotAllowedError');
      if(stats.mode==='wait')await new Promise(r=>window.grant=r);
      const ac=audio.ac=new AudioContext(), dest=ac.createMediaStreamDestination();
      const osc=ac.createOscillator(), mod=ac.createOscillator(), gain=ac.createGain(),amp=ac.createGain();
      gain.gain.value=0; amp.gain.value=0; osc.frequency.value=190;mod.frequency.value=4;
      mod.connect(amp).connect(gain.gain);osc.connect(gain).connect(dest);osc.start();mod.start();
      window.speak=(length=1)=>{
        const t=ac.currentTime+.08;
        gain.gain.setValueAtTime(.07,t).setValueAtTime(0,t+length);
        amp.gain.setValueAtTime(.045,t).setValueAtTime(0,t+length);
      };
      audio.stream=dest.stream;
      return dest.stream;
    };
    const send=window.fetch.bind(window);
    // Return a real SDP answer from a second, in-process WebRTC peer, after exercising the loopback route.
    window.fetch=async(resource,opts)=>{
      if(resource==='/api/journal') {
        const record=JSON.parse(opts.body);
        const busy=()=>new Response(JSON.stringify({error:'学习记录文件正被占用。'}),{status:400});
        if(!record.final&&stats.saveMode==='recover') {
          if(++stats.drafts<=2)return busy();
          if(stats.drafts===4){
            await new Promise(resolve=>window.releaseDraft=resolve);
            return busy();
          }
        }
        if(record.final&&stats.saveMode==='lose-receipt'){
          stats.finals.push(opts.body);
          const response=await send(resource,opts);
          if(stats.finals.length===1)throw new TypeError('Lost journal response');
          return response;
        }
        if(stats.saveMode==='locked')return busy();
      }
      if(resource==='/api/overview'){
        const start=4+new DataView(opts.body).getUint32(0,true);
        const bytes=new Uint8Array(opts.body,start);
        stats.wavs.push({bytes:bytes.length,magic:String.fromCharCode(...bytes.slice(0,4)),
          voiced:bytes.slice(44).some(x=>x!==0),accent:opts.headers['X-Accent'],overview:true});
      }
      if(resource==='/api/review') {
        const bytes=new Uint8Array(opts.body);
        stats.wavs.push({bytes:bytes.length,magic:String.fromCharCode(...bytes.slice(0,4)),
           voiced:bytes.slice(44).some(x=>x!==0),accent:opts.headers['X-Accent'],goal:decodeURIComponent(opts.headers['X-Goal'])});
      }
      const res=await send(resource,opts);
      if(resource!=='/api/live'||!res.ok)return res;
      stats.live++;
      const {sdp}=JSON.parse(opts.body);
      const pc=window.peer=new RTCPeerConnection();
      pc.ondatachannel=({channel})=>{
        window.channel=channel;
        const emit=window.emit=ev=>channel.send(JSON.stringify(ev));
        channel.onmessage=e=>{
          const msg=JSON.parse(e.data); stats.events.push(msg.type);
          if(msg.type==='session.close')emit({type:'session.closed',reason:'close_requested',usage:{seconds:12}});
        };
        const ready=()=>{
          if(stats.mode==='hang')return;
          emit({type:'session.started',session:{id:'mock'}});
          emit({type:'session.resumed'});
          emit({type:'session.input_transcript.delta',start_ms:100,end_ms:200,delta:'A little'});
          emit({type:'session.input_transcript.delta',start_ms:200,end_ms:600,delta:' coffee.'});
          emit({type:'session.output_transcript.delta',start_ms:640,end_ms:980,delta:'Of course!'});
          emit({type:'session.delegation.created',delegation:{id:'fixture'}});
        };
        if(channel.readyState==='open') ready(); else channel.onopen=ready;
      };
      const silent=audioFixture.ac.createMediaStreamDestination();
      pc.addTrack(silent.stream.getAudioTracks()[0],silent.stream);
      await pc.setRemoteDescription({sdp,type:'offer'});
      await pc.setLocalDescription(await pc.createAnswer());
      if (pc.iceGatheringState!=='complete') await new Promise(resolve=>{
        pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==='complete')resolve();};
      });
      return new Response(JSON.stringify({sdp:pc.localDescription.sdp}),{headers:{'Content-Type':'application/json'}});
    };
  });
  const click=id=>page.locator('#'+id).click();
  const view=async id=>page.locator('#'+id).waitFor({state:'visible'});
  const has=async (id,t)=>page.waitForFunction(([id,t])=>document.getElementById(id).textContent.includes(t),[id,t]);
  const cap=async name=>{ if(process.env.SPEAK_SHOTS)await page.screenshot({path:path.join(process.env.SPEAK_SHOTS,name+'.png')}); };
  await page.goto(url);
  await page.evaluate(()=>new MutationObserver(()=>{
    const msg=document.getElementById('alertText').textContent;
    if(msg)stats.warnings.push(msg);
  }).observe(document.getElementById('alertText'),{childList:true}));
  await page.waitForFunction(()=>!document.querySelector('#start').disabled);
  await cap('idle');
  await has('memoryState','已开启');
  await click('memoryOpen');await view('memoryNote');
  await page.fill('#memoryNote','I enjoy hiking.');await click('memoryEnabled');await click('memorySave');
  await has('memoryState','已关闭');await click('memoryOpen');await view('memoryNote');
  assert.equal(await page.inputValue('#memoryNote'),'I enjoy hiking.');
  await click('memoryEnabled');await click('memorySave');await has('memoryState','已开启');
  assert.equal(await page.evaluate(()=>stats.get),0);
  await click('soloMode');await click('example'); await view('demo');await page.keyboard.press('Escape');await click('liveMode');
  await click('start');await view('setup');await cap('setup');await click('save');await view('formError');
  assert.equal(await page.evaluate(()=>stats.get),0);
  await click('findMics');await has('device','桌面麦克风');
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  await page.selectOption('#device','desk');
  await page.fill('#secret','offline-fixture-key'); await click('save');
  await view('silence');await has('words','A little coffee.');
  // Short backchannel, delayed punctuation, a split apostrophe and a delta
  // whose timestamp regresses. Preserve the exact characters in both views.
  await page.evaluate(()=>{
    for (const [speaker,start_ms,end_ms,delta] of [
      ['input',1100,1200,'I'], ['output',1210,1260,'Mm.'],
      ['input',1270,1580,'’d like milk'], ['input',3190,3250,'.'],
      ['output',3300,4800,'That'], ['output',3410,3500,"'"],
      ['output',3500,3600,'s'], ['output',5270,5500,' fine!'],
      ['input',5600,6700,'Thanks.']
    ]) emit({type:'session.'+speaker+'_transcript.delta',start_ms,end_ms,delta});
  });
  await has('words','Thanks.');
  const captionRows=['A little coffee.','Of course!','I’d like milk.','Mm.',"That's fine!",'Thanks.'];
  assert.deepEqual((await page.locator('#words .line p').allTextContents()).slice(0,captionRows.length),captionRows);
  await has('keyState','已记住密钥');
  assert.equal(await page.evaluate(()=>stats.mic),'desk');
  await page.evaluate(()=>window.oldStream=audioFixture.stream);
  await click('switchMic');await has('activeDevice','耳机麦克风');await page.selectOption('#activeDevice','headset');await click('applyMic');
  await page.waitForFunction(()=>!document.querySelector('#micDialog').open);
  assert.deepEqual(await page.evaluate(()=>[stats.mic,oldStream.active,stats.live]),['headset',false,1]);
  await page.evaluate(()=>speak());
  await page.waitForTimeout(2500);await cap('active');
  assert.equal(await page.evaluate(()=>stats.wavs.length),0);
  await click('silence');await has('status','静音');
  assert.equal(await page.evaluate(()=>audioFixture.stream.getAudioTracks()[0].enabled),false);
  await click('silence');await click('auto');
  await page.evaluate(()=>speak(.5)); await page.waitForTimeout(2100);
  await page.waitForFunction(()=>stats.drafts===3&&!document.getElementById('journalNote').classList.contains('retrying'));
  await page.evaluate(()=>emit({type:'session.input_transcript.delta',start_ms:8500,end_ms:8910,delta:'See you.'}));
  assert.equal(await page.evaluate(()=>stats.wavs.length),0);
  await click('auto');await click('captions'); await cap('caption');
  await page.evaluate(()=>speak(.9));await page.waitForTimeout(2500);
  await page.evaluate(()=>speak(.9));await page.waitForTimeout(1020);
  await page.waitForFunction(()=>typeof window.releaseDraft==='function');
  assert.equal(await page.evaluate(()=>stats.wavs.length),0);
  await click('end'); await view('start');
  await page.waitForFunction(()=>stats.wavs.length===1);
  const first=await page.evaluate(()=>stats.wavs[0]);
  assert.ok(first.bytes>110000&&first.bytes<170000&&first.voiced&&first.magic==='RIFF'&&first.accent==='US'&&first.overview);
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  assert.deepEqual(await page.evaluate(()=>stats.events),['session.thinking.append','session.close']);
  await click('cost');await has('usage','12 秒');await page.keyboard.press('Escape');
  await has('saved','报告已生成');
  await page.evaluate(()=>releaseDraft());
  await click('history');await has('recordContent','模拟学习报告');
  await cap('report');await page.click('[data-view="analysis"]');await has('recordContent','节奏清楚');
  await click('detailTab');await view('detailSend');await cap('learn');
  await click('detailSend');await has('recordContent','模拟语法详报');await has('recordContent','生词与搭配');
  await cap('vocabulary');
  await cap('detail');await page.click('[data-view="lines"]');await has('recordContent','A little coffee.');await has('recordContent','Of course!');
  assert.deepEqual((await page.locator('#recordContent .line p').allTextContents()).slice(0,captionRows.length),captionRows);
  await has('recordContent','See you.');
  assert.deepEqual(await page.evaluate(()=>stats.warnings),[]);
  await has('saved','报告已生成');
  console.log('PASS: transient autosave failures recovered, obsolete error ignored, final transcript includes late text');
  await click('automatic');await has('journalHint','本机保存文字记录');await page.keyboard.press('Escape');
  await click('memoryOpen');await has('memoryRecent','手冲咖啡');await cap('memory');
  assert.equal(await page.inputValue('#memoryNote'),'I enjoy hiking.');
  await click('memoryForget');await click('memoryCancel');await has('memoryRecent','手冲咖啡');
  await click('memoryForget');await click('memoryConfirm');await view('memoryFeedback');
  assert.equal(await page.inputValue('#memoryNote'),'');
  assert.equal(await page.locator('#memoryRecent li').count(),0);
  await click('memoryDismiss');
  await click('history');await has('recordContent','模拟学习报告');
  await click('detailTab');await has('recordContent','模拟语法详报');await page.keyboard.press('Escape');
  console.log('PASS: memory switch, pinned note, preview, clear/cancel, on-demand vocabulary and grammar with independent history');
  await click('reviews');await has('cards','整体表达自然');await cap('overview');
  assert.equal(await page.evaluate(()=>stats.wavs.length),1);
  console.log('PASS: no Astra calls during live conversation, one merged final WAV including the last phrase, post-call summary');
  console.log('PASS: encrypted key, microphone permission probe, hot swap without reconnecting, local history and report');
  console.log('PASS: no-key gate, actual local WebRTC handshake/channel/close, captions, audio worklet, mute, opt-out, usage');
  await page.evaluate(()=>stats.saveMode='lose-receipt');
  await click('soloMode');await page.selectOption('#voice','halo');
  assert.equal(await page.locator('#memoryOpen').isVisible(),false);
  await page.selectOption('#scene','custom');await page.fill('#subject','Could we meet on Thursday?');
  await click('useTopic');await has('prompt','Thursday');await cap('solo');await click('start');
  await view('silence');await page.evaluate(()=>speak());await view('cards');
  await page.evaluate(()=>speak(.65));await has('count','2');
  assert.deepEqual(await page.evaluate(()=>[stats.live,stats.wavs[2].accent,stats.wavs[2].goal]),[1,'UK','A little COFfee, please.']);
  await click('end');await view('start');
  await has('saved','练习记录已保存');await click('saved');await has('delivery','已保存到本机');
  assert.deepEqual(await page.evaluate(()=>[stats.finals.length,stats.finals[0]===stats.finals[1]]),[2,true]);
  await page.evaluate(()=>stats.saveMode='normal');
  await click('deliver');await has('recordContent','模拟学习报告');await cap('history');
  await click('automatic');await has('journalHint','自动复盘');await page.keyboard.press('Escape');
  await page.evaluate(()=>stats.mode='denied');await click('start'); await has('alert','拒绝');
  await page.evaluate(()=>stats.mode='wait');await click('start');await page.waitForFunction(()=>!!window.grant);
  await click('end');await page.evaluate(()=>grant());await page.waitForTimeout(240);
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  console.log('PASS: standalone Astra, repeated exercises, mic denial and late permission cancellation');
  await click('liveMode');await page.evaluate(()=>stats.mode='normal');await has('prompt','How was your day');
  assert.equal(await page.locator('#voice').inputValue(),'gleam');
  await page.selectOption('#scene','custom');await page.fill('#subject','#limit');await click('useTopic');
  await click('start');await has('alert','限流');await view('start');
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  await page.selectOption('#scene','daily');await click('start');await view('silence');
  await page.evaluate(()=>emit({type:'session.paused'}));await has('status','唤醒');
  await page.evaluate(()=>emit({type:'session.resumed'}));await has('status','我在听');
  await page.evaluate(()=>channel.close());await view('start');await has('alert','断开');
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  await click('dismiss');
  await page.evaluate(()=>stats.saveMode='locked');
  await click('start');await view('silence');await has('words','A little coffee.');
  await has('journalHint','正在重试');
  assert.equal(await page.locator('#alert').isVisible(),false);
  await click('end');await has('saved','导出文字备份');await has('alert','占用');
  const download=page.waitForEvent('download');
  await click('saved');
  const backup=await download;
  const data=JSON.parse(fs.readFileSync(await backup.path(),'utf8'));
  assert.equal(backup.suggestedFilename(),data.id+'.json');
  assert.ok(data.final && data.lines.some(l=>l.text==='A little coffee.') && !('wav' in data));
  console.log('PASS: lost final receipt retried once, persistent lock offers usable text backup');
  await click('dismiss');
  await require('./singing-ui.cjs')({page,click,view,has,cap});
  await require('./library-ui.cjs')({page,click,view,has,cap});
  await require('./playback-ui.cjs').check({page,click,view,has,cap});
  await click('credentials');await click('forget');await has('keyState','配置密钥');await click('save');
  await page.setViewportSize({width:840,height:640});await cap('small');
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
  console.log('PASS: unconfirmed disconnect, key removal, no external HTTP requests or uncaught errors');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{
  await browser?.close();
  if(host){host.stdin.end('\n');await exit;}
  if(fs.existsSync(exe))fs.unlinkSync(exe);
  fs.rmdirSync(dir);
});
