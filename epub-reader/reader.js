(() => {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const libraryView = byId('library-view');
  const readerView = byId('reader-view');
  const sidebarBooks = byId('sidebar-books');
  const libraryGrid = byId('library-grid');
  const filter = byId('library-filter');
  const picker = byId('folder-input');
  const refreshButton = byId('refresh-library');
  const scroll = byId('chapter-scroll');
  const content = byId('chapter-content');
  const readerPanel = byId('reader-panel');
  const addBookmark = byId('add-bookmark');
  const copySelection = byId('copy-selection');
  const searchInput = byId('search-input');
  const searchResults = byId('search-results');
  const searchSummary = byId('search-summary');
  const bookmarksList = byId('bookmarks-list');
  const tocList = byId('toc-list');
  const stateKey = 'yejian-reader-v1';

  let preferences = { font: 19, books: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(stateKey));
    if (saved?.books && typeof saved.books === 'object') {
      preferences = saved;
      preferences.font = Math.min(30, Math.max(15, Number(saved.font) || 19));
    }
  } catch {
    // Reading remains available when storage is disabled.
  }

  let shelf = null;
  let catalog = new Map();
  let catalogRevision = 0;
  let shelfBusy = false;
  let active = null;
  let openRevision = 0;
  let jumpRevision = 0;
  let searchRevision = 0;
  let panel = null;
  let viewportFrame;
  let positionTimer;
  let toastTimer;
  let storageFailed = false;
  const imageObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          imageObserver.unobserve(entry.target);
          loadCover(entry.target);
        }
      }
    }, { rootMargin: '200px' })
    : null;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(className, text) {
    const node = element('button', className, text);
    node.type = 'button';
    return node;
  }

  function placeholder(text) {
    return element('p', 'pane-placeholder', text);
  }

  function announce(message) {
    const status = byId('status');
    clearTimeout(toastTimer);
    status.textContent = message;
    if (message) toastTimer = setTimeout(() => { status.textContent = ''; }, 4800);
  }

  function persist() {
    try {
      localStorage.setItem(stateKey, JSON.stringify(preferences));
    } catch {
      if (!storageFailed) announce('浏览器无法保存阅读数据，本次打开期间仍可使用书签。');
      storageFailed = true;
    }
  }

  function readingData(id) {
    if (!Object.hasOwn(preferences.books, id)) {
      Object.defineProperty(preferences.books, id, {
        value: { position: null, bookmarks: [] }, enumerable: true, writable: true
      });
    }
    return preferences.books[id];
  }

  function setBusy(busy) {
    shelfBusy = busy;
    document.querySelectorAll('[data-choose-folder]').forEach((control) => { control.disabled = busy; });
    refreshButton.disabled = busy || !shelf?.refreshable;
    libraryGrid.setAttribute('aria-busy', String(busy));
  }

  async function changeShelf(operation) {
    if (shelfBusy) return;
    setBusy(true);
    try {
      const result = await operation();
      if (result) setShelf(result);
    } catch (error) {
      announce(error.message || '无法读取这个文件夹。');
    } finally {
      setBusy(false);
    }
  }

  function setShelf(result) {
    const sameFolder = shelf && (result.id && shelf.id ? result.id === shelf.id : shelf.name === result.name);
    const permissionRestored = shelf?.needsPermission && !result.needsPermission;
    shelf = result;
    const previousCatalog = catalog;
    catalog = new Map();
    for (const book of shelf.books) {
      const existing = previousCatalog.get(book.id);
      const unchanged = existing?.book.size === book.size && existing.book.modified === book.modified;
      if (unchanged && !permissionRestored) {
        existing.book = book;
        previousCatalog.delete(book.id);
        catalog.set(book.id, existing);
      } else {
        catalog.set(book.id, { book, metadata: null, metadataPromise: null, coverPromise: null, coverUrl: null });
      }
    }
    for (const item of previousCatalog.values()) {
      if (item.coverUrl) URL.revokeObjectURL(item.coverUrl);
    }

    if (!sameFolder) filter.value = '';
    if (!sameFolder || (active && !catalog.has(active.item.book.id) && !shelf.needsPermission)) showLibrary();
    byId('folder-name').textContent = shelf.name;
    byId('folder-name').title = shelf.name;
    refreshButton.hidden = !shelf.refreshable;
    renderLibrary();
    const revision = ++catalogRevision;
    if (!shelf.needsPermission) loadMetadata(revision);
    if (shelf.warning) announce(shelf.warning);
  }

  function getMetadata(item) {
    item.metadataPromise ??= item.book.read().then(Epub.metadata).then((metadata) => {
      item.metadata = metadata;
      return metadata;
    }).catch(() => null);
    return item.metadataPromise;
  }

  async function loadMetadata(revision) {
    const queue = Array.from(catalog.values());
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (revision === catalogRevision && cursor < queue.length) {
        const item = queue[cursor++];
        const metadata = await getMetadata(item);
        if (metadata && revision === catalogRevision) updateBookLabels(item);
      }
    }));
    if (revision === catalogRevision && filter.value.trim()) renderLibrary();
  }

  function nameFor(item) {
    return item.metadata?.title || item.book.name.replace(/\.epub$/i, '');
  }

  function authorFor(item) {
    return item.metadata?.author || '';
  }

  function updateBookLabels(item) {
    for (const node of item.labels ?? []) {
      node.textContent = node.dataset.author === 'true' ? authorFor(item) : nameFor(item);
      if (node.dataset.author === 'true') node.hidden = !node.textContent;
    }
  }

  function bookLabel(item, className, author = false) {
    const node = element('span', className, author ? authorFor(item) : nameFor(item));
    if (author) {
      node.dataset.author = 'true';
      node.hidden = !node.textContent;
    }
    item.labels ??= [];
    item.labels.push(node);
    return node;
  }

  function bookButton(item, card) {
    const node = button(card ? 'book-card' : 'sidebar-book');
    node.dataset.bookId = item.book.id;
    node.title = item.book.path;
    if (card) {
      const cover = element('span', 'book-cover');
      cover.setAttribute('aria-hidden', 'true');
      cover.append(bookLabel(item, 'cover-title'), bookLabel(item, 'cover-author', true));
      if (imageObserver) imageObserver.observe(cover);
      else loadCover(cover, item);
      node.append(cover);
    }

    const labels = element('span', card ? 'book-card-labels' : 'sidebar-book-labels');
    labels.append(
      bookLabel(item, card ? 'book-card-title' : 'sidebar-book-title'),
      bookLabel(item, card ? 'book-card-author' : 'sidebar-book-author', true)
    );
    node.append(labels);
    node.addEventListener('click', () => openBook(item));
    return node;
  }

  async function loadCover(node, item = catalog.get(node.closest('[data-book-id]')?.dataset.bookId)) {
    if (!item) return;
    item.coverPromise ??= getMetadata(item).then((metadata) => metadata?.cover()).then((blob) => {
      if (blob && catalog.get(item.book.id) === item) item.coverUrl = URL.createObjectURL(blob);
      return item.coverUrl;
    }).catch(() => null);
    const url = await item.coverPromise;
    if (!url || !node.isConnected) return;
    const image = element('img');
    image.alt = '';
    image.addEventListener('error', () => image.remove(), { once: true });
    image.src = url;
    node.append(image);
  }

  function renderLibrary() {
    imageObserver?.disconnect();
    const query = filter.value.trim().toLocaleLowerCase();
    const items = Array.from(catalog.values());
    const filtered = items.filter((item) => !query || `${nameFor(item)} ${authorFor(item)} ${item.book.path}`.toLocaleLowerCase().includes(query));
    filter.disabled = !items.length;
    byId('folder-count').textContent = `${items.length} 本`;
    byId('library-summary').textContent = shelf?.needsPermission
      ? `${items.length} 本书 · 刷新书库以重新授权`
      : (query ? `找到 ${filtered.length} 本书` : `${items.length} 本书`);
    for (const item of items) item.labels = [];
    sidebarBooks.replaceChildren(...filtered.map((item) => bookButton(item, false)));
    libraryGrid.replaceChildren(...filtered.map((item) => bookButton(item, true)));
    libraryGrid.hidden = !filtered.length;

    const empty = byId('library-empty');
    empty.hidden = Boolean(filtered.length);
    if (!filtered.length) {
      if (shelf?.needsPermission) {
        byId('library-empty-title').textContent = '重新连接书库';
        byId('library-empty-copy').textContent = '点击书库旁的刷新按钮，重新允许读取文件夹。';
      } else if (query) {
        byId('library-empty-title').textContent = '没有找到这本书';
        byId('library-empty-copy').textContent = '试试其他书名、作者或文件名。';
      } else if (shelf) {
        byId('library-empty-title').textContent = '这个文件夹里没有 EPUB';
        byId('library-empty-copy').textContent = '选择一个包含 EPUB 的文件夹，或把书放入当前文件夹后重新扫描。';
      } else {
        byId('library-empty-title').textContent = '选择你的书库文件夹';
        byId('library-empty-copy').textContent = '选择一个文件夹，即可打开其中及其子文件夹里的 EPUB 电子书。';
      }
      empty.querySelectorAll('[data-choose-folder]').forEach((control) => { control.hidden = Boolean(query); });
    }
    updateCurrentBook();
  }

  function updateCurrentBook() {
    document.querySelectorAll('[data-book-id]').forEach((node) => {
      const selected = active?.item.book.id === node.dataset.bookId;
      node.classList.toggle('is-active', selected);
      if (selected) node.setAttribute('aria-current', 'true');
      else node.removeAttribute('aria-current');
    });
  }

  function closeSidebar() {
    document.body.classList.remove('sidebar-open');
    byId('sidebar-toggle')?.setAttribute('aria-expanded', 'false');
  }

  function clearActive() {
    savePosition();
    ++jumpRevision;
    ++searchRevision;
    active?.book.close?.();
    active = null;
    addBookmark.disabled = true;
    copySelection.disabled = true;
    tocList.replaceChildren();
    bookmarksList.replaceChildren();
    searchInput.value = '';
    searchResults.replaceChildren();
    searchResults.removeAttribute('aria-busy');
    searchSummary.textContent = '输入关键词，搜索全书正文。';
    content.removeAttribute('aria-busy');
    content.replaceChildren();
    setPanel(null);
  }

  function showLibrary() {
    ++openRevision;
    clearActive();
    closeSidebar();
    readerView.hidden = true;
    libraryView.hidden = false;
    document.body.classList.remove('reading');
    updateCurrentBook();
  }

  async function openBook(item) {
    closeSidebar();
    const revision = ++openRevision;
    if (active?.item.book.id === item.book.id && !readerView.hidden) {
      announce('');
      return;
    }
    announce(`正在打开《${nameFor(item)}》…`);
    try {
      const book = await Epub.open(await item.book.read());
      if (revision !== openRevision) {
        book.close?.();
        return;
      }
      if (!book.chapters.length) {
        book.close?.();
        throw new Error('这本书没有可阅读的章节。');
      }
      clearActive();
      const current = {
        item, book, sections: [], nextSection: null, index: -1, initializing: true,
        textIndex: new Map(), marks: [], data: readingData(item.book.id)
      };
      active = current;
      byId('reader-book-title').textContent = book.title || nameFor(item);
      const author = byId('reader-author');
      author.textContent = book.author || authorFor(item);
      author.hidden = !author.textContent;
      libraryView.hidden = true;
      readerView.hidden = false;
      document.body.classList.add('reading');
      updateCurrentBook();
      announce('');
      content.setAttribute('aria-busy', 'true');
      content.replaceChildren(placeholder('正在展开正文…'));
      scroll.scrollTop = 0;
      byId('reader-position').textContent = '';
      renderToc();
      renderBookmarks();
      if (!matchMedia('(max-width: 890px)').matches) setPanel('search');
      else scroll.focus({ preventScroll: true });

      const position = current.data.position;
      await jumpToSection(chapterForPosition(position), { position });
      if (active !== current) return;
      current.initializing = false;
      content.removeAttribute('aria-busy');
      updateViewport();
      loadRemainingSections(current);
    } catch (error) {
      if (revision === openRevision) announce(error.message || '无法打开这本 EPUB。');
    }
  }

  function chapterForPosition(position) {
    if (!position) return 0;
    if (position.path && active.book.chapters[position.chapter]?.path !== position.path) {
      const mapped = active.book.chapterForPath?.(position.path);
      if (Number.isInteger(mapped)) return mapped;
      const match = active.book.chapters.findIndex((chapter) => chapter.path === position.path);
      if (match >= 0) return match;
    }
    return Math.max(0, Math.min(active.book.chapters.length - 1, Number(position.chapter) || 0));
  }

  async function appendSection(current) {
    const index = current.sections.length;
    const chapter = current.book.chapters[index];
    if (!chapter) return;
    const node = element('section', 'book-section');
    node.dataset.sectionIndex = String(index);
    node.dataset.sectionPath = chapter.path;
    let failed = false;
    try {
      const document = await current.book.chapter(index);
      if (active !== current) return;
      node.innerHTML = document.html;
      for (const anchor of node.querySelectorAll('[id]')) {
        anchor.dataset.epubAnchor = anchor.id;
        anchor.removeAttribute('id');
      }
    } catch (error) {
      if (active !== current) return;
      failed = true;
      node.classList.add('book-section-unavailable');
      node.append(placeholder(`《${chapter.title}》读取失败。${error.message || ''}`));
    }
    const blocks = Array.from(node.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,img,hr,dt,dd,div,table,blockquote'))
      .filter((block) => !block.closest('.epub-divider,[data-epub-divider]') && (
        !block.matches('div,blockquote') || !block.querySelector('h1,h2,h3,h4,h5,h6,p,div,table,blockquote,figure,ul,ol')
      ));
    current.sections.push({ index, node, blocks, failed });
    if (index === 0) content.replaceChildren(node);
    else content.append(node);
    if (!failed && !current.textIndex.has(index)) current.textIndex.set(index, collectText(node).text);
  }

  async function ensureSection(current, index) {
    while (active === current && current.sections.length <= index) {
      current.nextSection ??= appendSection(current).finally(() => { current.nextSection = null; });
      await current.nextSection;
    }
    return active === current ? current.sections[index] : null;
  }

  async function loadRemainingSections(current) {
    while (active === current && current.sections.length < current.book.chapters.length) {
      await ensureSection(current, current.sections.length);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async function jumpToSection(index, target = {}) {
    const current = active;
    if (!current || !current.book.chapters[index]) return;
    const revision = ++jumpRevision;
    const section = await ensureSection(current, index);
    if (!section || revision !== jumpRevision) return;
    if ((target.hit || target.position || target.fragment) && current.sections.length === index + 1 && current.book.chapters[index + 1]) {
      await ensureSection(current, index + 1);
      if (revision !== jumpRevision) return;
    }
    if (target.hit && !section.failed) revealHit(section, target.hit);
    else if (target.position && !section.failed) restorePosition(target.position, section);
    else if (!target.fragment || !revealFragment(section, target.fragment)) scrollToNode(section.node);
    updateViewport(section);
    savePosition();
  }

  function visibleSection(top) {
    const sections = active?.sections;
    if (!sections?.length) return null;
    let first = 0;
    let last = sections.length - 1;
    while (first < last) {
      const middle = (first + last) >> 1;
      if (sections[middle].node.getBoundingClientRect().bottom > top + 4) last = middle;
      else first = middle + 1;
    }
    return sections[first];
  }

  function updateViewport(section = visibleSection(scroll.getBoundingClientRect().top)) {
    if (!active || !section) return;
    addBookmark.disabled = active.initializing || section.failed;
    if (section.index === active.index) return;
    active.index = section.index;
    byId('reader-position').textContent = active.book.chapters[section.index].title;
    updateTocSelection();
  }

  function positionAtScroll() {
    if (!active || active.initializing) return null;
    const top = scroll.getBoundingClientRect().top;
    const section = visibleSection(top);
    if (!section || section.failed) return null;
    const sectionRect = section.node.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (top - sectionRect.top) / Math.max(1, sectionRect.height)));
    const index = top + 2 >= sectionRect.top ? section.blocks.findIndex((block) => block.getBoundingClientRect().bottom > top + 4) : -1;
    const rect = section.blocks[index]?.getBoundingClientRect();
    return {
      chapter: section.index,
      path: active.book.chapters[section.index].path,
      ratio,
      block: index,
      within: rect ? (top - rect.top) / Math.max(1, rect.height) : 0
    };
  }

  function restorePosition(position, section = active?.sections[chapterForPosition(position)]) {
    if (!section) return;
    if (position.path && position.path !== active.book.chapters[section.index].path) {
      scrollToNode(section.node);
      return;
    }
    const block = section.blocks[position.block];
    const top = scroll.getBoundingClientRect().top;
    if (block) {
      const rect = block.getBoundingClientRect();
      scroll.scrollTop += rect.top - top + position.within * Math.max(1, rect.height);
    } else {
      const rect = section.node.getBoundingClientRect();
      scroll.scrollTop += rect.top - top + position.ratio * rect.height;
    }
  }

  function savePosition() {
    clearTimeout(positionTimer);
    const position = positionAtScroll();
    if (position) {
      active.data.position = position;
      persist();
    }
  }

  function scrollToNode(node, center = false) {
    const box = node.getBoundingClientRect();
    const margin = center ? Math.max(20, (scroll.clientHeight - box.height) / 2) : 24;
    scroll.scrollTop += box.top - scroll.getBoundingClientRect().top - margin;
  }

  function revealFragment(section, fragment) {
    const node = Array.from(section.node.querySelectorAll('[data-epub-anchor]')).find((candidate) => candidate.dataset.epubAnchor === fragment);
    if (node) scrollToNode(node);
    return Boolean(node);
  }

  function paneItem(title, detail) {
    const node = button('pane-item');
    node.append(element('span', 'pane-item-title', title));
    if (detail) node.append(element('span', 'pane-item-detail', detail));
    return node;
  }

  function setPanel(name) {
    const position = positionAtScroll();
    const previousWidth = scroll.clientWidth;
    panel = name;
    readerPanel.hidden = !panel;
    document.body.classList.toggle('panel-open', Boolean(panel));
    document.querySelectorAll('[data-panel-view]').forEach((node) => { node.hidden = node.dataset.panelView !== panel; });
    document.querySelectorAll('[data-panel]').forEach((control) => {
      const selected = control.dataset.panel === panel;
      control.classList.toggle('is-active', selected);
      control.setAttribute(control.getAttribute('role') === 'tab' ? 'aria-selected' : 'aria-expanded', String(selected));
    });
    if (position && scroll.clientWidth !== previousWidth) restorePosition(position);
    if (panel === 'search') searchInput.focus({ preventScroll: true });
  }

  function goToChapter(index, target) {
    if (matchMedia('(max-width: 890px)').matches) {
      setPanel(null);
      scroll.focus({ preventScroll: true });
    }
    jumpToSection(index, target);
  }

  function renderToc() {
    if (!active) return;
    const entries = active.book.toc;
    if (!entries.length) {
      tocList.replaceChildren(placeholder('这本书没有可用的目录，可通过搜索定位原文。'));
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const entry of entries) {
      const node = paneItem(entry.title);
      node.dataset.tocChapter = String(entry.chapterIndex);
      node.style.setProperty('--depth', Math.min(4, Math.max(0, entry.depth || 0)));
      node.addEventListener('click', () => goToChapter(entry.chapterIndex, { fragment: entry.fragment }));
      fragment.append(node);
    }
    tocList.replaceChildren(fragment);
    updateTocSelection();
  }

  function updateTocSelection() {
    for (const node of tocList.querySelectorAll('[data-toc-chapter]')) {
      const current = Number(node.dataset.tocChapter) === active.index;
      node.classList.toggle('is-active', current);
      if (current) node.setAttribute('aria-current', 'location');
      else node.removeAttribute('aria-current');
    }
  }

  function createBookmark() {
    const position = positionAtScroll();
    if (!position) return;
    const chapter = active.book.chapters[position.chapter];
    const section = active.sections[position.chapter];
    const sample = section.blocks[position.block]?.textContent || section.node.textContent;
    const excerpt = sample.replace(/\s+/g, ' ').trim().slice(0, 72);
    active.data.bookmarks.unshift({ id: crypto.randomUUID(), title: chapter.title, excerpt, ...position });
    persist();
    renderBookmarks();
    if (!storageFailed) announce('已添加书签');
  }

  function renderBookmarks() {
    if (!active) return;
    if (!active.data.bookmarks.length) {
      bookmarksList.replaceChildren(placeholder('还没有书签。点击阅读工具栏的「添加书签」，保存当前位置。'));
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const bookmark of active.data.bookmarks) {
      const row = element('div', 'bookmark-row');
      const open = paneItem(bookmark.title, bookmark.excerpt);
      open.addEventListener('click', () => goToChapter(chapterForPosition(bookmark), { position: bookmark }));
      const remove = button('bookmark-delete', '×');
      remove.title = '删除书签';
      remove.setAttribute('aria-label', `删除书签：${bookmark.title}`);
      remove.addEventListener('click', () => {
        active.data.bookmarks = active.data.bookmarks.filter((entry) => entry.id !== bookmark.id);
        persist();
        renderBookmarks();
      });
      row.append(open, remove);
      fragment.append(row);
    }
    bookmarksList.replaceChildren(fragment);
  }

  const blockTags = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'LI', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL']);

  function collectText(root, recordNodes = false) {
    const chunks = [];
    const runs = [];
    let length = 0;
    function append(value) {
      chunks.push(value);
      length += value.length;
    }
    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.length) return;
        if (recordNodes) runs.push({ node, start: length, end: length + node.length });
        append(node.data);
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE && (node.hidden || node.matches('rt,rp,script,style'))) return;
      const block = blockTags.has(node.tagName);
      if (block && length) append('\n');
      for (const child of node.childNodes) walk(child);
      if (block && length) append('\n');
    }
    walk(root);
    return { text: chunks.join(''), runs };
  }

  function clearSearchMarks() {
    const parents = new Set();
    for (const mark of active.marks) {
      if (!mark.parentNode) continue;
      parents.add(mark.parentNode);
      mark.replaceWith(...mark.childNodes);
    }
    parents.forEach((parent) => parent.normalize());
    active.marks = [];
  }

  function revealHit(section, hit) {
    clearSearchMarks();
    const { runs } = collectText(section.node, true);
    for (const run of runs) {
      if (run.end <= hit.start) continue;
      if (run.start >= hit.end) break;
      const range = document.createRange();
      range.setStart(run.node, Math.max(0, hit.start - run.start));
      range.setEnd(run.node, Math.min(run.node.length, hit.end - run.start));
      const mark = element('mark');
      mark.dataset.searchHit = 'true';
      range.surroundContents(mark);
      active.marks.push(mark);
    }
    scrollToNode(active.marks[0] ?? section.node, true);
  }

  function snippet(text, hit) {
    const label = element('span', 'pane-item-detail');
    const start = Math.max(0, hit.start - 26);
    const end = Math.min(text.length, hit.end + 42);
    const tidy = (value) => value.replace(/\s+/g, ' ');
    label.append(
      `${start ? '…' : ''}${tidy(text.slice(start, hit.start))}`,
      element('mark', '', tidy(text.slice(hit.start, hit.end))),
      `${tidy(text.slice(hit.end, end))}${end < text.length ? '…' : ''}`
    );
    return label;
  }

  async function searchBook(event) {
    event.preventDefault();
    const current = active;
    if (!current) return;
    const revision = ++searchRevision;
    const query = searchInput.value.trim().slice(0, 240);
    searchResults.replaceChildren();
    clearSearchMarks();
    if (!query) {
      searchSummary.textContent = '输入关键词，搜索全书正文。';
      searchResults.removeAttribute('aria-busy');
      return;
    }
    const source = query.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const pattern = new RegExp(source, 'giu');
    const template = document.createElement('template');
    const resultNodes = document.createDocumentFragment();
    const resultLimit = 200;
    let hits = 0;
    let failed = 0;
    searchResults.setAttribute('aria-busy', 'true');
    searchSummary.textContent = '正在搜索全书…';
    for (let index = 0; index < current.book.chapters.length; index++) {
      if (revision !== searchRevision || active !== current) return;
      let text = current.textIndex.get(index);
      if (text === undefined) {
        try {
          const chapter = await current.book.chapter(index, { images: false });
          if (revision !== searchRevision || active !== current) return;
          template.innerHTML = chapter.html;
          text = collectText(template.content).text;
          current.textIndex.set(index, text);
        } catch {
          failed++;
          continue;
        }
      }
      for (const match of text.matchAll(pattern)) {
        if (++hits > resultLimit) continue;
        const hit = { start: match.index, end: match.index + match[0].length };
        const node = paneItem(current.book.chapters[index].title);
        node.append(snippet(text, hit));
        node.addEventListener('click', () => goToChapter(index, { hit }));
        resultNodes.append(node);
      }
      if (index % 8 === 7) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (revision !== searchRevision || active !== current) return;
    searchResults.removeAttribute('aria-busy');
    searchSummary.textContent = `${hits ? `找到 ${hits} 处${hits > resultLimit ? `，显示前 ${resultLimit} 处` : ''}` : '没有找到匹配内容'}${failed ? ` · ${failed} 章读取失败` : ''}`;
    if (hits) searchResults.append(resultNodes);
  }

  function updateFont() {
    document.documentElement.style.setProperty('--reader-font-size', `${preferences.font}px`);
    byId('decrease-font').disabled = preferences.font <= 15;
    byId('increase-font').disabled = preferences.font >= 30;
  }

  function changeFont(delta) {
    const position = positionAtScroll();
    preferences.font = Math.min(30, Math.max(15, preferences.font + delta));
    updateFont();
    if (position) restorePosition(position);
    persist();
  }

  function selectedText() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !content.contains(selection.anchorNode) || !content.contains(selection.focusNode)) return '';
    return selection.toString();
  }

  async function copyOriginal() {
    const text = selectedText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const plainText = (event) => {
        event.clipboardData.setData('text/plain', text);
        event.preventDefault();
      };
      document.addEventListener('copy', plainText, { once: true });
      let copied = false;
      try { copied = document.execCommand('copy'); }
      catch { /* The keyboard shortcut is still available. */ }
      finally { document.removeEventListener('copy', plainText); }
      if (!copied) {
        announce('请按 Ctrl+C 复制选中的原文。');
        return;
      }
    }
    announce('已复制选中的原文');
  }

  document.querySelectorAll('[data-choose-folder]').forEach((control) => {
    control.addEventListener('click', () => changeShelf(() => Shelf.choose(picker)));
  });
  refreshButton.addEventListener('click', () => changeShelf(() => Shelf.refresh()));
  filter.addEventListener('input', renderLibrary);
  byId('show-library').addEventListener('click', showLibrary);
  document.querySelectorAll('[data-library-back]').forEach((control) => control.addEventListener('click', showLibrary));
  byId('sidebar-toggle')?.addEventListener('click', () => {
    const opened = document.body.classList.toggle('sidebar-open');
    byId('sidebar-toggle').setAttribute('aria-expanded', String(opened));
  });
  byId('sidebar-close')?.addEventListener('click', closeSidebar);
  document.querySelectorAll('[data-panel]').forEach((control) => {
    control.addEventListener('click', () => setPanel(control.dataset.panel));
  });
  byId('panel-close').addEventListener('click', () => setPanel(null));
  byId('search-form').addEventListener('submit', searchBook);
  byId('decrease-font').addEventListener('click', () => changeFont(-1));
  byId('increase-font').addEventListener('click', () => changeFont(1));
  addBookmark.addEventListener('click', createBookmark);
  document.addEventListener('selectionchange', () => { copySelection.disabled = !selectedText(); });
  copySelection.addEventListener('mousedown', (event) => event.preventDefault());
  copySelection.addEventListener('click', copyOriginal);
  content.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-epub-chapter]');
    if (!link) return;
    event.preventDefault();
    if (!selectedText()) jumpToSection(Number(link.dataset.epubChapter), { fragment: link.dataset.epubFragment });
  });
  scroll.addEventListener('scroll', () => {
    if (!viewportFrame) {
      viewportFrame = requestAnimationFrame(() => {
        viewportFrame = null;
        updateViewport();
      });
    }
    clearTimeout(positionTimer);
    positionTimer = setTimeout(savePosition, 220);
  }, { passive: true });
  window.addEventListener('pagehide', savePosition);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') savePosition();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (panel) setPanel(null);
      else closeSidebar();
    }
    if (active && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      setPanel('search');
    }
  });

  updateFont();
  refreshButton.hidden = true;
  renderLibrary();
  changeShelf(() => Shelf.load());
})();
