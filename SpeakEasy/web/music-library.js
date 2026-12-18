import {api} from './net.js';

const paths = {
  music:'M9 17V5l12-2v12M9 17a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0M21 15a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0M9 9l12-2',
  folder:'M3 19a1 1 0 0 1-1-1V6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a1 1 0 0 1-1 1Z M2 10h20',
  pick:'M2 11V6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v2M2 11v7a2 2 0 0 0 2 2h7M13 16h9m-4.5-4.5v9',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  close:'M6 6l12 12M18 6 6 18',
  refresh:'M20 4v6h-6M4 20v-6h6M20 10a8.25 8.25 0 0 0-15-3M4 14a8.25 8.25 0 0 0 15 3',
  plus:'M5 12h14M12 5v14',
  list:'M3 5h17M3 11h10M3 17h6M18 18V9l4 1M18 18a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0',
  add:'M3 5h17M3 11h10M3 17h6M13 16h9m-4.5-4.5v9',
  remove:'M4 12h16',
  arrow:'M5 12h14m-6-6 6 6-6 6',
  back:'M15 6l-6 6 6 6', next:'M9 6l6 6-6 6',
  offline:'M12 8v5m0 3v.1M3 12a9 9 0 1 1 18 0 9 9 0 1 1-18 0',
};
const svg = name => '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+paths[name]+'"/></svg>';
const normalize = s => s.normalize('NFKC').toLowerCase().trim();
const pageSize = 60;
function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function button(cls, icon, label, click) {
  const b = element('button', cls);
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  if (icon) b.innerHTML = svg(icon);
  b.onclick = click;
  return b;
}

export function initLibrary({onChoose, onChange, warn, supplement}) {
  // Only static markup and icons go through innerHTML. Names and tags are local file data.
  const dialog = element('dialog', 'ml');
  dialog.id = 'libraryDialog';
  dialog.setAttribute('aria-labelledby', 'libraryTitle');
  dialog.innerHTML = `
    <div class="ml-top">
      <h2 id="libraryTitle"><span>${svg('music')}</span>本地曲库</h2>
      <label class="ml-search">${svg('search')}
        <input type="search" id="librarySearch" placeholder="搜索歌名、歌手、作曲、专辑或文件名" aria-label="搜索曲库" autocomplete="off" autofocus>
      </label>
      <button class="ml-icon" id="libraryRefresh" title="刷新并重新扫描" aria-label="刷新曲库">${svg('refresh')}</button>
      <button class="ml-icon" id="libraryClose" title="关闭曲库" aria-label="关闭曲库">${svg('close')}</button>
    </div>
    <div class="ml-body">
      <div class="ml-nav">
        <button class="ml-main" id="libraryPick">${svg('pick')}添加文件夹</button>
        <select id="librarySource" aria-label="选择文件夹或歌单"></select>
        <div class="ml-nav-scroll">
          <button id="libraryAll" class="ml-source">${svg('music')}全部歌曲<small></small></button>
          <div class="ml-label">文件夹</div>
          <div id="libraryFolders"></div>
        </div>
        <div class="ml-label ml-create">我的歌单<button id="libraryCreate" title="新建歌单" aria-label="新建歌单">${svg('plus')}<span>新建</span></button></div>
        <div id="libraryLists"></div>
      </div>
      <div class="ml-panel">
        <div class="ml-heading">
          <strong id="libraryHeading"></strong><small id="libraryCount"></small>
          <button id="libraryRename" hidden>重命名</button>
          <button id="libraryDelete" hidden>删除歌单</button>
          <button id="libraryRemoveFolder" hidden>移除文件夹</button>
        </div>
        <div id="libraryColumns" class="ml-grid" hidden><span>歌曲 / 歌手</span><span>专辑</span><span>操作</span></div>
        <div id="libraryRows" role="list" aria-label="歌曲"></div>
        <div class="ml-status">
          <span id="libraryStatus" role="status"></span>
          <div class="ml-pages" hidden>
            <button class="ml-icon" id="libraryPrev" aria-label="上一页">${svg('back')}</button>
            <span></span><button class="ml-icon" id="libraryNext" aria-label="下一页">${svg('next')}</button>
          </div>
        </div>
      </div>
    </div>`;
  const action = element('dialog','ml-action');
  action.id = 'libraryAction';
  action.setAttribute('aria-labelledby','libraryActionTitle');
  action.innerHTML = `
    <h2 id="libraryActionTitle"></h2>
    <p id="libraryDescription"></p>
    <select id="libraryTarget" aria-label="选择歌单" hidden></select>
    <input id="libraryName" placeholder="输入歌单名称" aria-label="歌单名称" maxlength="40" autocomplete="off" hidden>
    <div id="libraryError" role="alert"></div>
    <div class="ml-actions">
      <button id="libraryCancel" autofocus>取消</button>
      <button id="libraryConfirm" class="ml-main">确定</button>
    </div>`;
  document.body.append(dialog,action);
  const el = id => document.getElementById('library'+id);
  const rows = el('Rows'), source = el('Source'), search = el('Search');
  const input = el('Name'), target = el('Target'), confirm = el('Confirm');
  const body = dialog.querySelector('.ml-body'), pages = dialog.querySelector('.ml-pages');
  let data = {songs:[],folders:[],lists:[]}, byId = new Map(), searchKeys = new Map();
  let mode = 'all', selected = '', page = 0, busy = null, lastError = '', epoch = 0;
  const currentList = () => mode === 'list' && data.lists.find(v => v.id === selected);
  const currentFolder = () => mode === 'folder' && data.folders.find(v => v.id === selected);

  // Limit concurrent image reads even when scrolling quickly through a large library.
  const pending = new Set(), cache = new Map();
  let reading = 0;
  function coverImage(node, src) {
    if (!src || !node.isConnected) return;
    const image = new Image();
    image.alt = '';
    image.decoding = 'async';
    image.onerror = () => image.remove();
    image.src = src;
    node.append(image);
  }
  function loadCovers() {
    while (pending.size && reading < 3 && dialog.open) {
      const node = pending.values().next().value;
      pending.delete(node);
      if (!node.isConnected) continue;
      const id = node.dataset.song;
      if (cache.has(id)) { coverImage(node,cache.get(id)); continue; }
      reading++;
      const version = epoch;
      api('library',{action:'cover',song:id}).then(({cover}) => {
        if (version !== epoch || !dialog.open) return;
        const src = /^data:image\/(jpeg|png|webp);base64,/i.test(cover) ? cover : '';
        if (cache.size >= 48) cache.delete(cache.keys().next().value);
        cache.set(id,src);
        coverImage(node,src);
      }).catch(() => {}).finally(() => { reading--; loadCovers(); });
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        observer.unobserve(entry.target);
        pending.add(entry.target);
      } else pending.delete(entry.target);
    }
    loadCovers();
  },{root:rows, rootMargin:'110px'});
  function resetCovers() {
    observer.disconnect();
    pending.clear();
  }

  function status(text, error = false) {
    const label = el('Status');
    label.textContent = text;
    label.title = text;
    label.classList.toggle('ml-error',error);
  }
  function hint() {
    if (lastError) return status(lastError,true);
    const skipped = data.skipped > 0 ? '已跳过 '+data.skipped+' 项' : '';
    const offline = data.folders.some(f => f.missing) ? '部分文件夹不可用' : '';
    const notes = [offline,skipped].filter(Boolean);
    status(notes.join(' · ') || (data.songs.length ? '双击歌曲即可载入原唱' : '歌曲保留在原文件夹中'),!!notes.length);
  }
  function lock(value) {
    body.inert = value;
    dialog.setAttribute('aria-busy',String(value));
    el('Refresh').disabled = value;
    search.readOnly = value;
    el('Cancel').disabled = confirm.disabled = input.disabled = target.disabled = value;
  }
  function run(message, fn) {
    if (busy) return busy;
    lock(true);
    status(message);
    lastError = '';
    el('Error').textContent = '';
    busy = Promise.resolve().then(fn).catch(error => {
      const text = error?.message || '曲库操作失败，请稍后重试。';
      if (action.open) el('Error').textContent = text;
      else if (dialog.open) lastError = text;
      else warn?.(text);
    }).finally(() => {
      busy = null;
      lock(false);
      hint();
    });
    return busy;
  }
  async function request(action, fields = {}) {
    const next = await api('library',{action,...fields});
    if (!next || next.cancelled) return;
    if (!Array.isArray(next.songs) || !Array.isArray(next.folders) || !Array.isArray(next.lists))
      throw new Error('未能读取曲库，请重新刷新。');
    data = next;
    for(const song of data.songs){
      const extra=supplement?.(song);
      if(!extra)continue;
      song.title=extra.title||song.title;
      song.artist=extra.artist||song.artist;
      song.album=extra.album||song.album;
      song.extraCover=extra.cover;
    }
    byId = new Map(data.songs.map(s => [s.id,s]));
    searchKeys = new Map(data.songs.map(s => [s.id,normalize([s.title,s.artist,s.album,s.composer,s.file].join(' '))]));
    if (action === 'list' || action === 'pick' || action === 'removeFolder') {
      epoch++;
      cache.clear();
    }
    onChange?.(data);
    return data;
  }

  function choose(song) {
    if (!busy) run('正在载入「'+(song.title || song.file)+'」…',async () => {
      const loaded = await onChoose(song);
      if (loaded !== false) dialog.close();
      else lastError = '未能载入这首歌，请检查歌曲文件或返回练唱界面查看提示。';
    });
  }
  function songRow(song, index) {
    const row = element('div','ml-song ml-grid');
    row.setAttribute('role','listitem');
    const name = song.title || song.file || '未命名歌曲';
    const info = element('div','ml-details');
    const cover = element('span','ml-cover ml-tint-'+(index%4));
    cover.innerHTML = svg('music');
    if(song.extraCover)coverImage(cover,song.extraCover);
    else if (song.cover) {
      cover.dataset.song = song.id;
      observer.observe(cover);
    }
    const text = element('div','ml-text');
    text.append(element('strong','',name),element('small','',song.artist || '未知歌手'));
    info.append(cover,text);
    info.title = [name,song.artist,song.composer&&'作曲 · '+song.composer,song.album,song.file].filter(Boolean).join('\n');
    const album = element('span','ml-album',song.album || '—');
    album.title = song.album || song.file || '';
    const actions = element('div','ml-row-actions');
    const add = button('ml-icon ml-add','add','加入歌单',()=>edit('add',song));
    const load = button('ml-choose','arrow','载入原唱',()=>choose(song));
    load.prepend(element('span','','载入原唱'));
    load.setAttribute('aria-label','载入原唱 '+name);
    if (mode === 'list') actions.append(button('ml-icon ml-remove','remove','移出当前歌单',()=>edit('remove',song)));
    actions.append(add,load);
    row.append(info,album,actions);
    row.ondblclick = e => { if (!e.target.closest('button')) choose(song); };
    return row;
  }
  function emptyState(folder,list,filtered) {
    const empty = element('div','ml-empty');
    const badge = element('div','ml-badge');
    badge.innerHTML = svg(filtered?'search':list?'list':'folder');
    let title, detail, link, click;
    if (folder?.missing) {
      title = '暂时找不到这个文件夹';
      detail = '检查磁盘是否已连接，或确认文件夹位置后刷新。';
      link = '重新扫描'; click = refresh;
    } else if (filtered) {
      title = '没有匹配的歌曲';
      detail = '试试其他关键词，或切换到全部歌曲。';
      link = '清空搜索'; click = () => { search.value=''; filter(); search.focus(); };
    } else if (list) {
      title = '这个歌单还是空的';
      detail = '在歌曲右侧点击「加入歌单」，即可收藏到这里。';
      link = '查看全部歌曲'; click = () => activate('all');
    } else if (folder || data.folders.length) {
      title = '还没找到可用的歌曲';
      detail = '检查音乐文件夹或添加更多文件夹，然后刷新曲库。';
      link = '重新扫描'; click = refresh;
    } else {
      title = '把常唱的歌放在这里';
      detail = '选择本地音乐文件夹，声伴会自动扫描其中的歌曲。';
      link = '选择音乐文件夹'; click = pick;
    }
    const b = button('ml-soft',null,link,click);
    b.textContent = link;
    empty.append(badge,element('strong','',title),element('p','',detail),b);
    rows.append(empty);
  }
  function renderSongs(reset = true) {
    const folder = currentFolder(), list = currentList();
    let songs = list ? list.songs.map(id => byId.get(id)).filter(Boolean)
      : folder ? data.songs.filter(s => s.folder === folder.id) : data.songs;
    const query = normalize(search.value);
    if (query) {
      const terms = query.split(/\s+/);
      songs = songs.filter(s => terms.every(term => searchKeys.get(s.id).includes(term)));
    }
    const heading = el('Heading');
    heading.title = heading.textContent = folder?.name || list?.name || '全部歌曲';
    el('Count').textContent = songs.length+' 首';
    el('Rename').hidden = el('Delete').hidden = !list;
    el('RemoveFolder').hidden = !folder;
    el('Columns').hidden = !songs.length;
    const pageCount = Math.ceil(songs.length/pageSize);
    page = Math.max(0,Math.min(page,pageCount-1));
    pages.hidden = pageCount < 2;
    pages.querySelector('span').textContent = (page+1)+' / '+pageCount;
    el('Prev').disabled = page === 0;
    el('Next').disabled = page+1 >= pageCount;
    const top = reset ? 0 : rows.scrollTop;
    resetCovers();
    rows.replaceChildren();
    if (!songs.length) emptyState(folder,list,!!query);
    else rows.append(...songs.slice(page*pageSize,(page+1)*pageSize).map(songRow));
    rows.scrollTop = top;
  }
  function render(reset = false) {
    if ((mode === 'folder' && !currentFolder()) || (mode === 'list' && !currentList())) {
      mode = 'all'; selected = ''; page = 0;
    }
    el('All').querySelector('small').textContent = data.songs.length;
    el('All').setAttribute('aria-pressed',String(mode==='all'));
    source.replaceChildren(new Option('全部歌曲','all'));
    const counts = new Map();
    for (const song of data.songs) counts.set(song.folder,(counts.get(song.folder)||0)+1);
    for (const kind of ['folder','list']) {
      const folder = kind === 'folder';
      const items = folder ? data.folders : data.lists;
      const panel = el(folder?'Folders':'Lists');
      const group = document.createElement('optgroup');
      group.label = folder ? '文件夹' : '我的歌单';
      panel.replaceChildren();
      if (!items.length) panel.append(element('p','ml-none',folder?'未添加文件夹':'暂无歌单'));
      for (const item of items) {
        const active = mode === kind && item.id === selected;
        const b = button('ml-source',item.missing?'offline':kind,item.name,()=>activate(kind,item.id));
        b.append(element('span','',item.name),element('small','',item.missing?'离线':folder?counts.get(item.id)||0:item.songs.filter(id=>byId.has(id)).length));
        if (item.missing) b.classList.add('ml-offline');
        b.setAttribute('aria-pressed',String(active));
        panel.append(b);
        group.append(new Option(item.name+(item.missing?' · 离线':''),kind+':'+item.id,false,active));
      }
      if (items.length) source.append(group);
    }
    source.value = mode === 'all' ? mode : mode+':'+selected;
    renderSongs(reset);
  }
  function activate(kind, id = '') {
    mode = kind; selected = id;
    page = 0; search.value = '';
    render(true);
    dialog.querySelector('.ml-source[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
  }
  function filter() {
    page = 0;
    renderSongs();
  }
  function refresh() {
    if (busy) return busy.then(refresh);
    return run('正在扫描本地歌曲…',async () => {
      await request('list');
      if (dialog.open) render();
    });
  }
  function pick() {
    const old = new Set(data.folders.map(f => f.id));
    return run('请选择音乐文件夹，确定后将自动扫描…',async () => {
      if (!await request('pick')) return;
      const added = data.folders.find(f => !old.has(f.id));
      if (added) activate('folder',added.id);
      else render();
    });
  }

  function edit(kind,song) {
    if (busy || action.open) return;
    const list = currentList(), folder = currentFolder();
    const title = song?.title || song?.file || '未命名歌曲';
    const prompts = {
      create:['新建歌单','为常练的歌曲起一个歌单名。','创建'],
      rename:['重命名歌单','修改「'+list?.name+'」的名称。','保存'],
      delete:['删除歌单？','将删除歌单「'+list?.name+'」。曲库里的歌曲和原文件都会保留。','删除歌单'],
      removeFolder:['移除文件夹？','「'+folder?.name+'」中的歌曲将从曲库移除，歌单也可能受影响。磁盘上的原文件会保留。','移除文件夹'],
      add:['加入歌单','选择收录「'+title+'」的歌单。','加入'],
      remove:['移出歌单？','将「'+title+'」移出「'+list?.name+'」。歌曲仍保留在曲库和原文件夹中。','移出歌单']
    };
    const [heading,desc,label] = prompts[kind];
    const destructive = ['delete','remove','removeFolder'].includes(kind);
    el('ActionTitle').textContent = heading;
    el('Description').textContent = desc;
    el('Error').textContent = '';
    input.value = kind === 'rename' ? list.name : '';
    target.hidden = kind !== 'add';
    target.replaceChildren();
    if (song && kind === 'add') {
      for (const dest of data.lists) {
        const exists = dest.songs.includes(song.id);
        const opt = new Option(dest.name+(exists?' · 已加入':''),dest.id);
        opt.disabled = exists;
        target.append(opt);
      }
      target.append(new Option('＋ 新建歌单',''));
      target.value = [...target.options].find(opt => !opt.disabled).value;
    }
    target.onchange = () => {
      input.hidden = !(kind === 'create' || kind === 'rename' || kind === 'add' && !target.value);
      confirm.textContent = kind === 'add' && !target.value ? '创建并加入' : label;
      if (!input.hidden && action.open) input.focus();
    };
    target.onchange();
    confirm.classList.toggle('ml-danger',destructive);
    confirm.onclick = () => {
      const name = input.value.trim();
      if (!input.hidden) {
        if (!name || data.lists.some(v => (kind !== 'rename' || v.id !== list.id) && normalize(v.name) === normalize(name))) {
          el('Error').textContent = !name ? '请输入歌单名称。' : '已有同名歌单，请换个名称。';
          input.focus();
          return;
        }
      }
      run('正在更新曲库…',async () => {
        let id = kind === 'add' ? target.value : kind === 'removeFolder' ? folder.id : list?.id;
        if (kind === 'create' || kind === 'add' && !id) {
          const old = new Set(data.lists.map(v => v.id));
          await request('create',{name});
          const created = data.lists.find(v => !old.has(v.id) && v.name === name);
          if (!created) throw new Error('未找到新歌单，请刷新曲库。');
          id = created.id;
          if (kind === 'add') {
            // If the subsequent add fails, retry only that operation.
            target.prepend(new Option(created.name,created.id));
            target.value = id;
            target.onchange();
            render();
          }
        }
        if (kind !== 'create') {
          const fields = {id};
          if (song) fields.song = song.id;
          if (kind === 'rename') fields.name = name;
          await request(kind,fields);
        }
        action.close();
        if (kind === 'create') activate('list',id);
        else render();
      });
    };
    action.showModal();
    if (!input.hidden) { input.focus(); input.select(); }
    else if (!target.hidden) target.focus();
    else el('Cancel').focus();
  }
  dialog.onclose = () => {
    if (dialog.open) return;
    resetCovers();
    cache.clear();
    rows.replaceChildren();
  };
  el('Close').onclick = () => dialog.close();
  el('Refresh').onclick = refresh;
  el('Pick').onclick = pick;
  el('All').onclick = () => activate('all');
  source.onchange = () => {
    const index = source.value.indexOf(':');
    if (index < 0) activate('all');
    else activate(source.value.slice(0,index),source.value.slice(index+1));
  };
  search.oninput = filter;
  el('Prev').onclick = () => { if (page>0) { page--; renderSongs(); } };
  el('Next').onclick = () => { page++; renderSongs(); };
  for (const kind of ['create','removeFolder','rename','delete']) {
    el(kind[0].toUpperCase()+kind.slice(1)).onclick = () => edit(kind);
  }
  el('Cancel').onclick = () => action.close();
  action.oncancel = event => { if (busy) event.preventDefault(); };
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); confirm.click(); }
  };
  function open() {
    if (dialog.open) return;
    dialog.showModal();
    search.focus();
    render();
    return refresh();
  }
  return {open,refresh};
}
