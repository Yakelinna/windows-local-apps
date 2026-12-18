// Only this random launch capability survives a page refresh. The API key stays in the host.
let token = location.hash.slice(1);
if (token) history.replaceState(null, '', '/');
try {
  if (token) sessionStorage.setItem('launch', token);
  else token = sessionStorage.getItem('launch') || '';
} catch { /* Session storage is optional when the user blocks site data. */ }

export async function api(name, body = {}, signal, headers = {}) {
  const upload = body instanceof ArrayBuffer;
  const id = crypto.randomUUID();
  function cancel() {
    api('cancel', {id}).catch(()=>{});
  }
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, {once:true});
  try {
    const response = await fetch('/api/'+name, {
      method:'POST', cache:'no-store', credentials:'omit', redirect:'error', signal,
      keepalive: name === 'leave' || name === 'cancel' || body.action==='seal' ||
        (name==='journal' && body.final && new Blob([JSON.stringify(body)]).size < 50000),
      headers:{'Content-Type':['overview','singing','file-tags'].includes(name)?'application/octet-stream':upload?'audio/wav':'application/json','X-Session':token,'X-Task':id,...headers},
      body: upload ? body : JSON.stringify(body)
    });
    if(name==='song-file'&&response.ok)return response.arrayBuffer();
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || '请求失败。'), {status:response.status});
    return data;
  } catch(error) {
    if (error.status || signal?.aborted) throw error;
    throw new Error('本地服务连接中断，请重新打开「声伴」。');
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
