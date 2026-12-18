import {api} from './net.js';

const $=id=>document.getElementById(id);

export function initMemory() {
  const open=$('memoryOpen'), dialog=$('memoryDialog'), confirm=$('memoryConfirmDialog');
  const toggle=$('memoryEnabled'), note=$('memoryNote'), recent=$('memoryRecent');
  const save=$('memorySave'), forget=$('memoryForget'), dismiss=$('memoryDismiss');
  let revision=0, busy=false, hasSavedData=false;

  function entry(enabled) {
    const status=enabled===true?'已开启':enabled===false?'已关闭':'未读取';
    open.dataset.state=enabled===true?'on':enabled===false?'off':'unknown';
    open.title='查看对话记忆 · '+status;
    open.setAttribute('aria-label','对话记忆，'+status);
    $('memoryState').textContent=status;
    $('memoryNotice').hidden=enabled===false;
    $('memoryNotice').textContent=enabled===true
      ? '开始时，手填背景和最近 4 场摘要会发给 GPT-Live'
      : '开启记忆时，GPT-Live 会收到手填背景和最近 4 场摘要';
  }

  function setEnabled(on) {
    toggle.setAttribute('aria-checked',String(on));
    $('memoryPolicy').textContent=on
      ? '保存后，从下一场实时对话起，GPT-Live 会收到手填背景和最近 4 场摘要。Codex 生成学习报告时会一并写下新摘要。'
      : '保存后，从下一场实时对话起，GPT-Live 不会收到背景或摘要，Codex 也不再生成新摘要。已有记忆会保留。';
    $('memoryScope').textContent=on?'最多 4 场':'下场不发送';
  }

  function count() {
    $('memoryCount').textContent=note.value.length+' / 300';
    save.disabled=busy || note.value.length>300;
  }

  function lock(value) {
    busy=value;
    dismiss.disabled=toggle.disabled=note.disabled=value;
    forget.disabled=value || !hasSavedData;
    save.textContent=value?'正在保存…':'保存设置';
    count();
  }

  function show(data) {
    const summaries=data.recent.slice(0,4);
    hasSavedData=!!(data.note || summaries.length);
    note.value=data.note;
    recent.replaceChildren(...summaries.map(summary=>{
      const line=document.createElement('li');
      line.textContent=summary;
      return line;
    }));
    $('memoryEmpty').hidden=!!summaries.length;
    $('memoryEditor').hidden=$('memoryActions').hidden=false;
    $('memoryEditor').scrollTop=0;
    setEnabled(data.enabled);
    lock(false);
  }

  // Read fresh on every open. A late read must not replace a newer draft or saved setting.
  async function sync(action, preview=false) {
    const current=++revision;
    const reading=action==='read';
    const body={action};
    if (action==='save') {
      body.enabled=toggle.getAttribute('aria-checked')==='true'?'yes':'no';
      body.note=note.value;
    }
    if (!preview) {
      $('memoryFeedback').hidden=$('memoryFailure').hidden=true;
      $('memoryLoading').hidden=!reading;
      if (!reading) lock(true);
    }
    try {
      const data=await api('memory',body);
      if (current!==revision) return;
      if (typeof data.enabled!=='boolean' || typeof data.note!=='string' || !Array.isArray(data.recent))
        throw new Error();
      entry(data.enabled);
      if (preview || !dialog.open) return;
      if (action==='save') { dialog.close(); return; }
      show(data);
      if (action==='forget') {
        $('memoryFeedback').textContent='记忆已清除。对话原文、学习记录和报告已保留。';
        $('memoryFeedback').hidden=false;
        toggle.focus();
      }
    } catch (error) {
      if (current!==revision) return;
      if (reading) entry(null);
      if (preview || !dialog.open) return;
      $('memoryError').textContent=error.message || '无法更新对话记忆，请稍后再试。';
      $('memoryRetry').hidden=!reading;
      $('memoryFailure').hidden=false;
    } finally {
      if (current===revision && !preview) {
        $('memoryLoading').hidden=true;
        lock(false);
      }
    }
  }

  open.onclick=()=>{
    $('memoryEditor').hidden=$('memoryActions').hidden=true;
    dialog.showModal();
    sync('read');
  };
  dismiss.onclick=()=>dialog.close();
  dialog.oncancel=event=>{if(busy) event.preventDefault();};
  dialog.onclose=()=>{
    if (dialog.open) return;
    revision++;
    note.value='';
    recent.replaceChildren();
    $('memoryError').textContent='';
  };
  $('memoryRetry').onclick=()=>sync('read');
  toggle.onclick=()=>setEnabled(toggle.getAttribute('aria-checked')!=='true');
  note.oninput=count;
  save.onclick=()=>sync('save');
  forget.onclick=()=>confirm.showModal();
  $('memoryCancel').onclick=()=>confirm.close();
  $('memoryConfirm').onclick=()=>{
    confirm.close();
    sync('forget');
  };
  return sync('read',true);
}
