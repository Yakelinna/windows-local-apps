import {api} from './net.js';

const $=id=>document.getElementById(id);
const study=(action,id='')=>api('study',{action,id});
async function saveText(record,leaving=false) {
  if(leaving && new Blob([JSON.stringify(record)]).size>=50000)return study('seal',record.id);
  try {return await api('journal',record);}
  catch(error) {
    if(leaving)throw error;
    // An identical final revision is safe even if only its reply was lost.
    await new Promise(resolve=>setTimeout(resolve,650));
    return api('journal',record);
  }
}
const hide=(id,state=true)=>$(id).hidden=state;
const text=(id,s)=>$(id).textContent=s;
const pad=n=>String(n).padStart(2,'0');
const time=s=>pad(Math.floor(s/60))+':'+pad(Math.floor(s%60));
const stamp=iso=>new Date(iso).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const mode=r=>r.mode==='live'?'实时对话':'发音跟练';
const labels={analyzing:'正在分析原声',ready:'报告已生成',local:'文字已保存',sending:'正在投递',queued:'已排队',waiting:'已排队',failed:'投递失败',unknown:'投递待确认'};
const pending=s=>['analyzing','sending','queued','waiting'].includes(s);
function el(tag,txt='',cls='') {
  const node=document.createElement(tag);
  node.textContent=txt;node.className=cls;return node;
}
function key(dt) {
  return [dt.getFullYear(),pad(dt.getMonth()+1),pad(dt.getDate()),'-',pad(dt.getHours()),
    pad(dt.getMinutes()),pad(dt.getSeconds()),'-',crypto.randomUUID().slice(-12)].join('');
}
function reportLines(str,out) {
  // Only display text, headings, and bullet markers. Never render arbitrary model HTML.
  for(let line of str.split(/\r?\n/)) {
    line=line.trim().replace(/\*\*(.+?)\*\*/g,'$1');
    if(!line) continue;
    if(/^#{1,5} /.test(line))out.append(el('h3',line.replace(/^#+ /,'')));
    else out.append(el('p',line.replace(/^[-*] /,'• ')));
  }
}

export class Notebook {
  constructor(warn,onOverview) {
    this.warn=warn;
    this.onOverview=onOverview;
    this.items=[];
    this.view='report';
    $('history').onclick=$('journalNote').onclick=()=>this.open();
    $('saved').onclick=()=>this.open(this.latest);
    $('allFiles').onclick=()=>this.guard(()=>study('folder'));
    $('recordFiles').onclick=()=>this.guard(()=>study('folder',this.selected));
    $('automatic').onchange=()=>this.guard(async()=>{
      const toggle=$('automatic');
      try {this.prefs(await study(toggle.checked?'enable':'pause'));}
      finally {toggle.checked=this.automatic;}
    });
    $('deliver').onclick=()=>this.guard(async()=>{
      const id=this.selected;
      const draft=!this.data.record.final;
      const retry=['waiting','queued','unknown'].includes(this.delivery);
      if (draft && !confirm('将这份未完成的草稿作为最终记录保存。之后无法追加内容。继续吗？'))return;
      if (retry&&!confirm('报告可能还在生成。重新投递可能重复占用 Codex 额度，确定继续吗？')) return;
      $('deliver').disabled=true;
      try {
        if(draft)await study('seal',id);
        else await study(retry?'retry':'send',id);
        await this.open(id);
      } finally {$('deliver').disabled=false;}
    });
    for (const btn of document.querySelectorAll('#recordTabs button')) btn.onclick=()=>{
      this.view=btn.dataset.view;this.draw();
      if(this.view==='detail')this.guard(()=>this.loadDetail(this.selected));
    };
    $('detailSend').onclick=()=>this.guard(async()=>{
      const id=this.selected;
      if(!this.detail||this.waitForDetail)return;
      const retry=['waiting','queued','unknown'].includes(this.detail.delivery);
      if(retry&&!confirm('详报可能还在生成。再次投递可能重复占用 Codex 额度，确定继续吗？'))return;
      this.waitForDetail=true;$('detailSend').disabled=true;
      try {
        await study(retry?'detailRetry':'detailSend',id);
        await this.loadDetail(id);
        setTimeout(()=>this.poll(),1200);
      } finally {this.waitForDetail=false;$('detailSend').disabled=false;}
    });
    study('prefs').then(p=>this.prefs(p)).catch(()=>{});
    setInterval(()=>this.poll(),4200);
  }
  prefs(p) {
    this.automatic=p.automatic;this.linked=p.linked;
    $('automatic').checked=p.automatic;
    $('automatic').disabled=!p.linked;
    hide('threadLink',!p.linked);
    if(p.linked)$('threadLink').href=p.link;
    this.draftHint();
    text('archivePolicy',p.linked?'专用对话可查阅本场原文与分析，使用 Codex 额度。关闭后仅手动投递。':'未绑定专用对话。练习记录保存在本机，可通过文件夹查看。');
  }
  draftHint(){
    const retrying=!!this.draftError;
    text('journalHint',retrying?'草稿暂未保存 · 正在重试':
      this.automatic?'本机存文字 · Codex 自动复盘 · 不存录音':'本机保存文字记录 · 不存录音');
    $('journalNote').classList.toggle('retrying',retrying);
    $('journalNote').title=this.draftError||'查看学习记录';
  }
  stopDrafts(){
    clearTimeout(this.timer);
    this.timer=null;this.writing=false;this.dirty=false;this.failures=0;
    this.draftError='';this.draftHint();
  }
  reset(){
    this.stopDrafts();
    this.current=null;this.latest=null;this.latestDelivery=null;
    this.needsOverview=false;
  }
  begin(meta,start) {
    this.reset();
    this.start=start;this.ended=0;
    const dt=new Date(start);
    this.current={id:key(dt),started:dt.toISOString(),revision:0,final:false,...meta,duration:0,
      liveSeconds:0,skipped:0,unconfirmed:meta.mode==='live',lines:[],reviews:[]};
  }
  caption(group,user,ms,delta) {
    if(!this.current)return;
    if (!group.record) {
      group.record={ms:Math.max(0,Math.round(ms)),role:user?'user':'assistant',text:''};
      this.current.lines.push(group.record);
    }
    group.record.text+=delta;
    this.schedule();
  }
  review(data){
    if(!this.current)return;
    const {quote,tip,drill,inputTokens,outputTokens,seconds,focus='',detail='',heard=''}=data;
    this.current.reviews.push({ms:Math.max(data.at-this.start,0),seconds,quote,tip,drill,focus,detail,heard,inputTokens,outputTokens});
    this.schedule();
  }
  usage(n) {if(this.current)this.current.liveSeconds=n;}
  schedule(delay=1700){
    if(!this.current||this.ended)return;
    this.dirty=true;
    if(this.timer||this.writing)return;
    this.timer=setTimeout(()=>this.writeDraft(),delay);
  }
  snapshot(final){
    const r=this.current;
    return {...r,final,revision:++r.revision,
      duration:Math.max(1,Math.round(((this.ended||Date.now())-this.start)/1000)),
      lines:r.lines.slice().sort((a,b)=>a.ms-b.ms)};
  }
  async writeDraft(){
    this.timer=null;
    const session=this.current;
    if(!session||this.ended)return;
    this.writing=true;this.dirty=false;
    // api() serializes immediately. Coalesce new deltas while this draft is in flight.
    let failure;
    try {await api('journal',this.snapshot(false));}
    catch(error) {failure=error;}
    if(this.current!==session||this.ended)return;
    this.writing=false;
    if(failure){
      if(++this.failures>=2){this.draftError=failure.message;this.draftHint();}
      this.schedule(Math.min(8000,650*2**Math.min(4,this.failures-1)));
    } else {
      this.failures=0;
      if(this.draftError){this.draftError='';this.draftHint();}
      if(this.dirty)this.schedule();
    }
  }
  closing(n){
    if(!this.current)return;
    this.current.skipped=n;
    this.ended=Date.now();
    this.stopDrafts();
  }
  end(unconfirmed,leaving,overview,accent){
    if(!this.current)return;
    this.current.unconfirmed=!!unconfirmed;
    this.stopDrafts();
    if(leaving)overview=null;
    this.needsOverview=!!overview;
    const r=this.snapshot(!overview);
    this.current=null;
    if(!overview&&!r.lines.length&&!r.reviews.length)return;
    this.latest=r.id;
    hide('hint');hide('saved',false);text('saved','正在保存练习…');
    $('saved').disabled=true;
    return this.save(r,leaving,overview,accent);
  }
  async save(r,leaving,overview,accent) {
    try {
      let receipt;
      if(overview) {
        const json=new TextEncoder().encode(JSON.stringify(r));
        const packet=new Uint8Array(4+json.length+overview.wav.byteLength);
        new DataView(packet.buffer).setUint32(0,json.length,true);
        packet.set(json,4);packet.set(new Uint8Array(overview.wav),4+json.length);
        try {
          receipt=await api('overview',packet.buffer,undefined,{'X-Accent':accent,'X-Sampled':overview.sampled?'yes':'no'});
        } catch(error) {
          // A lost reply does not imply a failed upload. Never resubmit the audio.
          const status=await study('status',r.id).catch(()=>null);
          if(status&&status.delivery!=='local')receipt=status;
          else {
            r.final=true;r.revision++;
            receipt=await saveText(r);
            if(this.latest===r.id)this.warn('原声分析未确认，已保留文字。'+error.message);
          }
        } finally {packet.fill(0);}
      } else receipt=await saveText(r,leaving);
      if(this.latest===r.id) {
        this.badge(receipt.delivery);
        if($('archive').open)this.open(r.id);
        if(pending(receipt.delivery)) setTimeout(()=>this.poll(),1000);
      }
    } catch(err) {
      if(this.latest===r.id){
        this.latest=null;this.needsOverview=false;
        text('saved','未确认保存 · 导出文字备份');
        $('saved').onclick=()=>{
          const a=el('a');a.download=r.id+'.json';
          a.href=URL.createObjectURL(new Blob([JSON.stringify(r,null,2)],{type:'application/json'}));
          a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
        };
        this.warn('未能确认最终记录已保存。'+err.message+'请先导出文字备份。');
      }
    } finally {if(!this.latest||this.latest===r.id)$('saved').disabled=false;}
  }
  badge(status) {
    this.latestDelivery=status;
    $('saved').onclick=()=>this.open(this.latest);
    if(this.needsOverview&&status!=='analyzing'){
      const id=this.latest;
      this.needsOverview=false;
      study('read',id).then(({data})=>{if(this.latest===id)this.onOverview(data.record);}).catch(()=>{});
    }
    text('saved',(status==='analyzing'?'已保存字幕 · 正在分析原声':status==='ready'?'学习报告已生成':pending(status)?'记录已保存 · 复盘已排队':
      status==='local'?'练习记录已保存':'记录已保存 · '+labels[status])+'  ›');
  }
  async guard(fn) {
    hide('archiveError');
    try {await fn();}
    catch(error) {text('archiveError',error.message);hide('archiveError',false);}
  }
  async open(id) {
    if(!$('archive').open)$('archive').showModal();
    await this.guard(async()=>{
      const [prefs,{items}]=await Promise.all([study('prefs'),study('list')]);
      this.prefs(prefs);
      this.items=items;
      $('recordList').replaceChildren();
      for(const item of items) {
        const btn=el('button','','entry');
        btn.dataset.id=item.id;
        btn.append(el('small',stamp(item.started)),el('strong',item.scene||mode(item)),
          el('small',mode(item)+' · '+time(item.duration)+' · '+(item.hasReport?'报告已生成':item.final?item.reviewCount+' 条点评':'草稿')));
        btn.onclick=()=>this.guard(()=>this.select(item.id));
        $('recordList').append(btn);
      }
      hide('recordBlank',!!items.length);hide('recordFull',!items.length);
      if(items.length)await this.select(items.find(r=>r.id===id)?.id || items[0].id);
      else this.selected=null;
    });
  }
  async select(id,keep=false) {
    if(this.selected!==id)this.detail=null;
    this.selected=id;
    $('detailSend').hidden=true;
    const res=await study('read',id);
    if(this.selected!==id)return;
    this.data=res.data; this.delivery=res.delivery;
    if(!keep||this.data.record.mode!=='live'&&this.view==='detail')this.view='report';
    for(const btn of $('recordList').children) {
      const selected=btn.dataset.id===id;
      btn.setAttribute('aria-pressed',String(selected));
      if(selected&&this.data.report)btn.lastElementChild.textContent=mode(this.data.record)+' · '+time(this.data.record.duration)+' · 报告已生成';
    }
    if(this.latest===id&&!$('saved').disabled) this.badge(this.delivery);
    this.draw();
    if(this.view==='detail')await this.loadDetail(id);
  }
  async loadDetail(id) {
    const version=this.detailVersion=(this.detailVersion||0)+1;
    const detail=await study('detail',id);
    if(this.selected!==id||version!==this.detailVersion||this.data?.record.id!==id)return;
    this.detail=detail;
    if(this.view==='detail')this.draw();
  }
  drawDetail(out,r) {
    hide('deliver');
    const valid=r.final&&r.lines.some(l=>l.role==='user'&&/\p{L}/u.test(l.text));
    if(!valid){
      text('delivery',r.final?'缺少可分析的字幕':'练习尚未结束');
      out.append(el('p',r.final?'这场没有收到你的有效字幕，无法可靠分析语法。':'等练习结束且字幕保存后，即可生成详报。','fine'));
      return;
    }
    if(!this.detail){text('delivery','正在读取…');return;}
    const {delivery:s,report}=this.detail;
    if(report){reportLines(report,out);text('delivery','详报已保存到本机');return;}
    if(s==='ready'){text('delivery','详报文件为空，请检查文件内容。');return;}
    const queued=pending(s);
    text('delivery',s==='local'?'按需生成 · 使用 Codex 额度':queued?'详报正在排队 · 可稍后回来查看':labels[s]);
    if(this.linked&&s!=='sending'){
      text('detailSend',s==='local'?'交给 Codex 生成详报':'重新投递详报');
      hide('detailSend',false);
    }
    out.append(el('h3',queued?'已提交给「英语学习报告」':'回到你的英语原句'),
      el('p','从本场字幕中找出值得改进的表达，标明时间点、原句和改写。结合此前最多四场已提交的练习，区分偶尔口误和反复出现的习惯。'),
      el('h3','语境里的词与搭配'),
      el('p','从你和陪练说过的内容中选词，附上当时的意思、常见搭配和新的口语例句。'),
      el('p',this.linked?queued?'完成后这里会自动更新。也可以打开右上角的专用对话查看进度。':'点击生成会将本场文字记录交给专用对话，不再上传录音。想跨场复盘，可以在右上角的专用对话里问「我最近最常犯的时态错误是什么？」':'请先连接专用对话。','fine'));
  }
  draw(){
    if(!this.data)return;
    const {record:r,report}=this.data;
    const out=$('recordContent');
    out.replaceChildren();out.scrollTop=0;
    hide('detailTab',r.mode!=='live');hide('detailSend');
    for(const btn of document.querySelectorAll('#recordTabs button'))btn.setAttribute('aria-pressed',String(btn.dataset.view===this.view));
    text('recordTitle',r.scene||mode(r));
    text('recordInfo',stamp(r.started)+' · '+mode(r)+' · '+time(r.duration)+' · '+r.reviews.length+' 条点评');
    if(this.view==='detail')return this.drawDetail(out,r);
    const valid=this.items.find(i=>i.id===r.id)?.meaningful;
    const s=this.delivery;
    text('delivery',s==='analyzing'?'通话已结束 · 正在分析原声':!r.final?'自动保存的草稿':!valid?'暂无可分析内容':s==='waiting'?'已排队 · 若久未生成，请打开专用对话':s==='local'?'已保存到本机':labels[s]);
    hide('deliver',s==='analyzing'||s==='ready'||s==='sending'||!valid||this.current?.id===r.id||(!this.linked&&r.final));
    text('deliver',!r.final?'结束并保存':s==='local'?'发送复盘':'重新投递');
    if(this.view==='analysis'){
      if(!r.reviews.length)out.append(el('p',s==='analyzing'?'Astra 正在听取合并后的发言。':r.overviewNote||'没有收到原声点评。仅凭字幕无法判断发音。'));
      for(const [i,a] of r.reviews.entries()){
        const row=el('article','','card');
        row.append(el('small',r.mode==='live'?'整体听感 · '+time(a.seconds)+' 原声 · '+a.focus:'第 '+(i+1)+' 段  ·  '+time(a.ms/1000)+'  ·  '+a.focus));
        if(a.quote)row.append(el('h3','“'+a.quote+'”'));
        if(a.heard)row.append(el('p',a.heard,'original'));
        row.append(el('p',a.tip));
        if(a.detail)row.append(el('p',a.detail));
        if(a.drill)row.append(el('div',a.drill,'drill'));
        out.append(row);
      }
    } else if(this.view==='lines') {
      const lines=r.lines.length?r.lines:r.reviews.filter(a=>a.heard).map(a=>({role:'user',ms:a.ms,text:a.heard}));
      out.append(el('p',lines.length?'自动转写可能有误，发音判断请以原声分析为参考。':'本次没有可用转写。','fine'));
      for(const l of lines){
        const row=el('div','','line'+(l.role==='user'?' learner':''));
        row.append(el('small',time(l.ms/1000)+' · '+(l.role==='user'?'你':'陪练')),el('p',l.text));
        out.append(row);
      }
    } else if(report)reportLines(report,out);
    else {
      out.append(el('h3','本次练习小结'));
      const n=r.lines.filter(l=>l.role==='user').length;
      out.append(el('p',(r.mode==='live'?'你的字幕共 '+n+' 条，':'')+'收到 '+r.reviews.length+' 段原声分析。'+(r.skipped?'有 '+r.skipped+' 段未完成点评。':'')));
      if(r.mode==='live'&&r.reviews[0])out.append(el('p',r.reviews[0].tip),el('p',r.reviews[0].detail));
      if(r.overviewNote)out.append(el('p',r.overviewNote));
      const chosen=new Map();
      for(const a of r.reviews) if(!chosen.has(a.focus)&&a.drill&&chosen.size<3)chosen.set(a.focus,a);
      if(chosen.size)out.append(el('h3','值得再练的句子'));
      for(const [focus,a] of chosen){
        const block=el('div','','drill');
        block.append(el('small',(focus||'发音')+' · '+a.tip),el('strong',a.drill));
        out.append(block);
      }
      out.append(el('p',s==='analyzing'?'正在分析整体发音，完成后会更新这里。':pending(s)?'已请求 Codex 复盘。报告写入后会自动显示在这里。':
        s==='failed'||s==='unknown'?'未确认投递。请检查 Codex 安装和登录状态，再查看专用对话。':
        !r.final?'练习还未结束，以上内容可能不完整。':'可在上方查看逐段分析和对话原文。','fine'));
    }
  }
  async poll(){
    if(document.hidden||this.polling)return;
    this.polling=true;
    try {
      const id=$('archive').open?this.selected:null;
      if(id&&this.view==='detail'&&pending(this.detail?.delivery)&&!this.waitForDetail)
        await this.loadDetail(id);
      if(id&&this.delivery!=='ready'){
        const {delivery}=await study('status',id);
        if(delivery!==this.delivery&&this.selected===id){
          if(this.delivery==='analyzing') {
            const {items}=await study('list');
            this.items=items;
            const row=items.find(r=>r.id===id);
            const btn=Array.from($('recordList').children).find(b=>b.dataset.id===id);
            if(row&&btn)btn.lastElementChild.textContent=mode(row)+' · '+time(row.duration)+' · '+row.reviewCount+' 条点评';
          }
          if(this.selected===id)await this.select(id,true);
        }
      }
      const recent=this.latest;
      if(recent&&recent!==id&&pending(this.latestDelivery)){
        const {delivery}=await study('status',recent);
        if(recent===this.latest)this.badge(delivery);
      }
    } catch {} finally {this.polling=false;}
  }
}
