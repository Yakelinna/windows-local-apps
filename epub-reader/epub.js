(() => {
  'use strict';

  const utf8 = new TextDecoder();
  const maxDirectorySize = 32 * 1024 * 1024;
  const maxEntrySize = 48 * 1024 * 1024;
  const maxDocumentSize = 12 * 1024 * 1024;
  const maxCachedText = 8 * 1024 * 1024;
  const maxUint32 = 0xffffffff;
  const imageTypes = new Map([
    ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['png', 'image/png'],
    ['gif', 'image/gif'], ['webp', 'image/webp'], ['avif', 'image/avif'],
    ['bmp', 'image/bmp'], ['svg', 'image/svg+xml']
  ]);
  const rasterDataUrl = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
  const contentType = /^(?:application\/xhtml\+xml|text\/html)$/i;
  const readableTags = new Set((
    'a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em ' +
    'figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i ins kbd li main mark nav ol p pre q rp rt ruby s samp ' +
    'section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr'
  ).split(' '));
  const droppedTags = new Set((
    'audio base button canvas embed form head iframe input link meta noscript object script select source style ' +
    'template textarea title track video'
  ).split(' '));

  function invalidZip() {
    return new Error('文件不是有效的 EPUB，或压缩数据已损坏。');
  }

  function protectedBook() {
    return new Error('这本 EPUB 使用了加密保护（DRM），无法在此阅读。');
  }

  async function readView(file, offset, length) {
    if (offset < 0 || length < 0 || offset + length > file.size) throw invalidZip();
    return new DataView(await file.slice(offset, offset + length).arrayBuffer());
  }

  const uint16 = (view, offset) => view.getUint16(offset, true);
  const uint32 = (view, offset) => view.getUint32(offset, true);

  function uint64(view, offset) {
    const result = Number(view.getBigUint64(offset, true));
    if (!Number.isSafeInteger(result)) throw invalidZip();
    return result;
  }

  function normalizePath(path) {
    const components = [];
    for (const part of path.replaceAll('\\', '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!components.length) return null;
        components.pop();
      } else {
        components.push(part);
      }
    }
    return components.join('/');
  }

  function decodeReference(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function resolveReference(base, reference) {
    const value = String(reference ?? '').trim();
    if (!value || /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/i.test(value)) return null;
    const hash = value.indexOf('#');
    const fragment = hash < 0 ? '' : decodeReference(value.slice(hash + 1));
    const pathname = (hash < 0 ? value : value.slice(0, hash)).split('?')[0];
    const decodedPath = decodeReference(pathname).replaceAll('\\', '/');
    const directory = base.slice(0, base.lastIndexOf('/') + 1);
    const path = decodedPath ? normalizePath(decodedPath.startsWith('/') ? decodedPath : directory + decodedPath) : base;
    return path ? { path, fragment } : null;
  }

  async function centralDirectory(file) {
    const tailOffset = Math.max(0, file.size - 65557);
    const tail = await readView(file, tailOffset, file.size - tailOffset);
    for (let end = tail.byteLength - 22; end >= 0; end -= 1) {
      if (uint32(tail, end) !== 0x06054b50 || end + 22 + uint16(tail, end + 20) !== tail.byteLength) continue;
      if (uint16(tail, end + 4) || uint16(tail, end + 6)) throw invalidZip();
      let count = uint16(tail, end + 10);
      let size = uint32(tail, end + 12);
      let offset = uint32(tail, end + 16);
      if (count === 0xffff || size === maxUint32 || offset === maxUint32) {
        const locator = await readView(file, tailOffset + end - 20, 20);
        if (uint32(locator, 0) !== 0x07064b50 || uint32(locator, 4) || uint32(locator, 16) !== 1) throw invalidZip();
        const record = await readView(file, uint64(locator, 8), 56);
        if (uint32(record, 0) !== 0x06064b50 || uint32(record, 16) || uint32(record, 20)) throw invalidZip();
        count = uint64(record, 32);
        size = uint64(record, 40);
        offset = uint64(record, 48);
      }
      if (size > maxDirectorySize || count > Math.floor(size / 46) || offset + size > tailOffset + end) throw invalidZip();
      return { view: await readView(file, offset, size), count };
    }
    throw invalidZip();
  }

  function zip64Fields(view, start, end, entry) {
    if (entry.size !== maxUint32 && entry.compressedSize !== maxUint32 && entry.offset !== maxUint32) return;
    for (let cursor = start; cursor + 4 <= end;) {
      const type = uint16(view, cursor);
      const length = uint16(view, cursor + 2);
      const dataEnd = cursor + 4 + length;
      if (dataEnd > end) throw invalidZip();
      if (type === 1) {
        cursor += 4;
        for (const field of ['size', 'compressedSize', 'offset']) {
          if (entry[field] !== maxUint32) continue;
          if (cursor + 8 > dataEnd) throw invalidZip();
          entry[field] = uint64(view, cursor);
          cursor += 8;
        }
        return;
      }
      cursor = dataEnd;
    }
    throw invalidZip();
  }

  async function openArchive(file) {
    const { view, count } = await centralDirectory(file);
    const entries = new Map();
    for (let index = 0, start = 0; index < count; index += 1) {
      if (start + 46 > view.byteLength || uint32(view, start) !== 0x02014b50 || uint16(view, start + 34)) throw invalidZip();
      const nameStart = start + 46;
      const nameLength = uint16(view, start + 28);
      const extraStart = nameStart + nameLength;
      const extraEnd = extraStart + uint16(view, start + 30);
      const end = extraEnd + uint16(view, start + 32);
      if (end > view.byteLength) throw invalidZip();
      const filename = utf8.decode(new Uint8Array(view.buffer, nameStart, nameLength));
      const path = normalizePath(filename);
      if (path && !filename.endsWith('/')) {
        const entry = {
          flags: uint16(view, start + 8),
          method: uint16(view, start + 10),
          compressedSize: uint32(view, start + 20),
          size: uint32(view, start + 24),
          offset: uint32(view, start + 42)
        };
        zip64Fields(view, extraStart, extraEnd, entry);
        entries.set(path, entry);
      }
      start = end;
    }

    async function bytes(path, limit = maxEntrySize) {
      const entry = entries.get(path);
      if (!entry) throw new Error(`EPUB 缺少文件 ${path}。`);
      if (entry.flags & 1) throw protectedBook();
      if (entry.size > limit || entry.compressedSize > maxEntrySize) throw new Error('EPUB 内有单个资源超过可读取大小。');
      const header = await readView(file, entry.offset, 30);
      if (uint32(header, 0) !== 0x04034b50 || uint16(header, 8) !== entry.method) throw invalidZip();
      const start = entry.offset + 30 + uint16(header, 26) + uint16(header, 28);
      if (start + entry.compressedSize > file.size) throw invalidZip();
      const compressed = file.slice(start, start + entry.compressedSize);
      if (entry.method === 0) {
        if (entry.size !== entry.compressedSize) throw invalidZip();
        return await compressed.arrayBuffer();
      }
      if (entry.method !== 8) throw new Error('此 EPUB 使用了暂不支持的压缩方式。');
      if (typeof DecompressionStream !== 'function') throw new Error('当前浏览器无法解压 EPUB，请使用近期版本的 Microsoft Edge 或 Chrome。');
      const reader = compressed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      const decoded = new Uint8Array(entry.size);
      let written = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (written + value.byteLength > decoded.byteLength) {
            await reader.cancel().catch(() => {});
            throw invalidZip();
          }
          decoded.set(value, written);
          written += value.byteLength;
        }
      } catch {
        throw invalidZip();
      } finally {
        reader.releaseLock();
      }
      if (written !== decoded.byteLength) throw invalidZip();
      return decoded.buffer;
    }

    return { has: path => entries.has(path), bytes };
  }

  function decodeDocument(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    const prefix = utf8.decode(bytes.subarray(0, 1024));
    const charset = prefix.match(/^(?:\uFEFF)?\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)/i)?.[1]
      || prefix.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([\w.-]+)/i)?.[1];
    if (charset) {
      try {
        return new TextDecoder(charset).decode(bytes);
      } catch {
        // Retry with EPUB's default encoding for an unrecognized label.
      }
    }
    return utf8.decode(bytes);
  }

  async function readDocument(archive, path) {
    return decodeDocument(await archive.bytes(path, maxDocumentSize));
  }

  function xmlDocument(source) {
    const document = new DOMParser().parseFromString(source, 'application/xml');
    return document.documentElement && !elements(document, 'parsererror').length ? document : null;
  }

  function markupDocument(source) {
    const xml = xmlDocument(source);
    if (xml) return xml;
    const template = document.createElement('template');
    template.innerHTML = source;
    return template.content;
  }

  function tagName(element) {
    return element?.localName?.split(':').pop().toLowerCase();
  }

  function elements(root, name) {
    if (!root) return [];
    if (root.getElementsByTagNameNS) return Array.from(root.getElementsByTagNameNS('*', name));
    return Array.from(root.querySelectorAll('*')).filter(child => tagName(child) === name);
  }

  function firstChild(root, name) {
    return Array.from(root?.children ?? []).find(element => tagName(element) === name);
  }

  function label(element) {
    return (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  async function readPackage(file) {
    const archive = await openArchive(file);
    if (!archive.has('META-INF/container.xml')) throw new Error('EPUB 缺少容器索引，无法定位书籍内容。');
    const container = xmlDocument(await readDocument(archive, 'META-INF/container.xml'));
    const rootFiles = elements(container, 'rootfile');
    const rootFile = rootFiles.find(item => item.getAttribute('media-type') === 'application/oebps-package+xml') ?? rootFiles[0];
    const fullPath = rootFile?.getAttribute('full-path') ?? '';
    let packagePath = normalizePath(fullPath);
    if (!archive.has(packagePath)) packagePath = normalizePath(decodeReference(fullPath));
    if (!packagePath || !archive.has(packagePath)) throw new Error('EPUB 缺少有效的书籍索引文件。');
    const opf = xmlDocument(await readDocument(archive, packagePath))?.documentElement;
    if (tagName(opf) !== 'package') throw new Error('无法读取 EPUB 的书籍索引。');
    const metadata = firstChild(opf, 'metadata');
    const manifest = new Map();
    for (const item of elements(firstChild(opf, 'manifest'), 'item')) {
      const id = item.getAttribute('id');
      const target = resolveReference(packagePath, item.getAttribute('href'));
      if (id && target) {
        manifest.set(id, {
          ...target,
          type: item.getAttribute('media-type') ?? '',
          properties: (item.getAttribute('properties') ?? '').trim().split(/\s+/),
          fallback: item.getAttribute('fallback')
        });
      }
    }

    const titles = elements(metadata, 'title');
    const meta = elements(metadata, 'meta');
    const mainTitle = titles.find(title => title.id && meta.some(element =>
      element.getAttribute('refines') === `#${title.id}` && element.getAttribute('property') === 'title-type' && label(element) === 'main'
    ));
    const title = label(mainTitle ?? titles[0]) || (file.name ?? '').replace(/\.epub$/i, '') || '未命名书籍';
    const author = elements(metadata, 'creator').map(label).filter(Boolean).join('、');
    const coverId = meta.find(element => (element.getAttribute('name') ?? '').toLowerCase() === 'cover')?.getAttribute('content');
    const coverItem = Array.from(manifest.values()).find(item => item.properties.includes('cover-image')) ?? manifest.get(coverId);
    const coverGuide = elements(firstChild(opf, 'guide'), 'reference').find(element => element.getAttribute('type') === 'cover');
    const coverPath = coverItem ?? resolveReference(packagePath, coverGuide?.getAttribute('href'));
    const types = new Map(Array.from(manifest.values(), item => [item.path, item.type.toLowerCase()]));

    async function image(path) {
      const type = types.get(path);
      const extension = path.split('.').pop().toLowerCase();
      const mime = Array.from(imageTypes.values()).includes(type) ? type : imageTypes.get(extension);
      if (!mime || !archive.has(path)) return null;
      return new Blob([await archive.bytes(path)], { type: mime });
    }

    async function cover() {
      if (!coverPath || !archive.has(coverPath.path)) return null;
      try {
        const direct = await image(coverPath.path);
        if (direct) return direct;
        const markup = markupDocument(await readDocument(archive, coverPath.path));
        const inlineImage = elements(markup, 'img')[0] ?? elements(markup, 'image')[0];
        const source = resolveReference(coverPath.path, imageReference(inlineImage));
        return source ? await image(source.path) : null;
      } catch {
        return null;
      }
    }

    return { archive, opf, title, author, manifest, cover, image };
  }

  async function protectedPaths(archive) {
    const paths = new Set();
    const path = 'META-INF/encryption.xml';
    if (!archive.has(path)) return paths;
    const xml = xmlDocument(await readDocument(archive, path));
    for (const entry of elements(xml, 'EncryptedData')) {
      const algorithm = elements(entry, 'EncryptionMethod')[0]?.getAttribute('Algorithm');
      if (algorithm === 'http://www.idpf.org/2008/embedding' || algorithm === 'http://ns.adobe.com/pdf/enc#RC') continue;
      const uri = elements(entry, 'CipherReference')[0]?.getAttribute('URI');
      const target = resolveReference('', uri);
      if (target) paths.add(target.path);
    }
    return paths;
  }

  async function readToc(book, spine, chapterIndex, retainedPaths, chapters) {
    let entries = [];
    function add(base, reference, title, depth) {
      if (!title) return;
      const target = resolveReference(base, reference);
      let path = target?.path;
      if (path && !chapterIndex.has(path)) {
        // Some indexes repeat the same directory in the linked path.
        const parts = path.split('/');
        path = parts.filter((part, index) => !index || part !== parts[index - 1]).join('/');
      }
      entries.push({ title, path, depth, index: chapterIndex.get(path),
        fragment: retainedPaths.has(path) ? target?.fragment ?? '' : '' });
    }

    const nav = Array.from(book.manifest.values()).find(item => item.properties.includes('nav'));
    if (nav && book.archive.has(nav.path)) {
      try {
        const markup = markupDocument(await readDocument(book.archive, nav.path));
        const navs = elements(markup, 'nav');
        const contents = navs.find(element => (
          (element.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ?? element.getAttribute('epub:type') ?? '').split(/\s+/).includes('toc')
          || element.getAttribute('role') === 'doc-toc'
        )) ?? navs[0];
        function walkList(list, depth) {
          if (!list || depth >= 32) return;
          for (const item of Array.from(list.children).filter(element => tagName(element) === 'li')) {
            const anchor = firstChild(item, 'a');
            add(nav.path, anchor?.getAttribute('href'), label(anchor ?? firstChild(item, 'span')), depth);
            walkList(firstChild(item, 'ol') ?? firstChild(item, 'ul'), depth + 1);
          }
        }
        walkList(firstChild(contents, 'ol') ?? firstChild(contents, 'ul'), 0);
      } catch {
        // A broken navigation document does not prevent reading the spine.
      }
    }

    if (!entries.some(entry => entry.index !== undefined)) {
      entries = [];
      const ncx = book.manifest.get(spine?.getAttribute('toc'))
        ?? Array.from(book.manifest.values()).find(item => item.type === 'application/x-dtbncx+xml');
      if (ncx && book.archive.has(ncx.path)) {
        try {
          const xml = xmlDocument(await readDocument(book.archive, ncx.path));
          function walkPoints(parent, depth) {
            if (!parent || depth >= 32) return;
            for (const point of Array.from(parent.children).filter(element => tagName(element) === 'navpoint')) {
              const reference = firstChild(point, 'content')?.getAttribute('src');
              add(ncx.path, reference, label(firstChild(point, 'navlabel')), depth);
              walkPoints(point, depth + 1);
            }
          }
          walkPoints(elements(xml, 'navMap')[0], 0);
        } catch {
          // The spine remains available when an EPUB 2 index is incomplete.
        }
      }
    }
    const toc = [];
    const hierarchy = [];
    const titled = new Set();
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const { title, depth } = entry;
      hierarchy.length = depth;
      let destination = entry.index;
      let fragment = entry.fragment;
      if (destination === undefined) {
        for (let child = index + 1; entries[child]?.depth > depth; child += 1) {
          if (entries[child].index === undefined) continue;
          destination = entries[child].index;
          fragment = entries[child].fragment;
          break;
        }
      }
      if (destination !== undefined) {
        toc.push({ title, chapterIndex: destination, fragment, depth });
        if (retainedPaths.has(entry.path) && !titled.has(destination)) {
          const parents = hierarchy.filter(Boolean);
          chapters[destination].title = /^\d+$/.test(title) && parents.length ? [...parents, title].join(' · ') : title;
          titled.add(destination);
        }
      }
      hierarchy[depth] = title;
    }
    return toc;
  }

  function imageReference(element) {
    return element?.getAttribute('src') ?? element?.getAttribute('href')
      ?? element?.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? element?.getAttribute('xlink:href');
  }

  function imageSource(path, reference) {
    const source = reference?.trim();
    if (!source) return null;
    if (source.length <= maxEntrySize && rasterDataUrl.test(source)) return { inline: source };
    const target = resolveReference(path, source);
    return target ? { path: target.path } : null;
  }

  function pageBreak(node) {
    const type = node.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ?? node.getAttribute('epub:type') ?? '';
    return type.split(/\s+/).includes('pagebreak') || node.getAttribute('role') === 'doc-pagebreak';
  }

  function describePage(source, path, archive) {
    const markup = markupDocument(source);
    const body = elements(markup, 'body')[0] ?? markup;
    const hasContent = text => /[^\s\u00ad\u200b-\u200f\u2060\ufeff]/.test(text);
    let hasText = false;
    let hasImage = false;
    let heading = '';

    function inspect(node, depth) {
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        if (hasContent(node.data)) hasText = true;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || depth >= 192) return;
      const tag = tagName(node);
      if (droppedTags.has(tag) || pageBreak(node)) return;
      if (tag === 'img' || tag === 'image') {
        const image = imageSource(path, imageReference(node));
        if (image?.inline || (image?.path && archive.has(image.path))) hasImage = true;
        return;
      }
      if (tag === 'svg') {
        for (const image of elements(node, 'image')) inspect(image, depth + 1);
        return;
      }
      if (!heading && /^h[1-6]$/.test(tag) && hasContent(label(node))) heading = label(node);
      for (const child of node.childNodes) inspect(child, depth + 1);
    }

    for (const child of body.childNodes) inspect(child, 0);
    let background;
    if (!hasText && !hasImage) {
      const style = body.getAttribute?.('style') ?? '';
      const url = /(?:^|;)\s*background(?:-image)?\s*:[^;]*?url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))\s*\)/i.exec(style);
      const image = url ? imageSource(path, url[1] ?? url[2] ?? url[3]) : null;
      if (image?.inline || (image?.path && archive.has(image.path))) background = image;
    }
    return { hasText, hasImage, heading, background };
  }

  async function scanPages(archive, paths) {
    const pages = [];
    const sources = new Map();
    let cachedLength = 0;
    for (let offset = 0; offset < paths.length; offset += 6) {
      const batch = await Promise.all(paths.slice(offset, offset + 6).map(async path => {
        try {
          const source = await readDocument(archive, path);
          return { path, source, ...describePage(source, path, archive) };
        } catch {
          // Keep unreadable content in sequence so the reader can report its error.
          return { path, failed: true };
        }
      }));
      for (const { source, ...page } of batch) {
        if (source && (page.hasText || page.hasImage) && cachedLength + source.length <= maxCachedText) {
          sources.set(page.path, source);
          cachedLength += source.length;
        }
        pages.push(page);
      }
    }
    return { pages, sources };
  }

  async function renderChapter(source, path, chapterIndex, retainedPaths, getImage, dividers) {
    const markup = markupDocument(source);
    const body = elements(markup, 'body')[0] ?? markup;
    const result = document.createElement('template');
    const pendingImages = [];

    function addImage(parent, target, original) {
      if (!getImage || !target) return;
      const image = document.createElement('img');
      image.alt = original?.getAttribute('alt') ?? '';
      image.loading = 'lazy';
      image.decoding = 'async';
      if (!original) image.classList.add('epub-divider');
      for (const attribute of ['width', 'height']) {
        const value = original?.getAttribute(attribute);
        if (/^[1-9]\d{0,4}$/.test(value ?? '')) image.setAttribute(attribute, value);
      }
      const id = original?.getAttribute('id');
      if (id) image.id = id;
      parent.append(image);
      pendingImages.push((async () => {
        const url = target.inline ?? await getImage(target.path);
        if (url) image.src = url;
        else image.remove();
      })());
    }

    function copy(node, parent, depth) {
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        parent.append(document.createTextNode(node.data));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || depth >= 192) return;
      const tag = tagName(node);
      if (droppedTags.has(tag)) return;
      if (pageBreak(node)) {
        const id = node.getAttribute('id');
        if (id) {
          const anchor = document.createElement('span');
          anchor.id = id;
          parent.append(anchor);
        }
        return;
      }
      if (tag === 'svg') {
        for (const image of elements(node, 'image')) copy(image, parent, depth + 1);
        return;
      }
      if (tag === 'img' || tag === 'image') {
        addImage(parent, imageSource(path, imageReference(node)), node);
        return;
      }

      const id = node.getAttribute('id') || (tag === 'a' ? node.getAttribute('name') : '');
      if (!readableTags.has(tag) && !id) {
        for (const child of node.childNodes) copy(child, parent, depth + 1);
        return;
      }
      const output = document.createElement(readableTags.has(tag) ? tag : 'span');
      if (id) output.id = id;
      const title = node.getAttribute('title');
      if (title) output.title = title;
      const language = node.getAttribute('lang') ?? node.getAttribute('xml:lang');
      if (language) output.lang = language;
      const dir = node.getAttribute('dir');
      if (dir === 'rtl' || dir === 'ltr' || dir === 'auto') output.dir = dir;
      if (tag === 'a') {
        const link = resolveReference(path, node.getAttribute('href'));
        const target = chapterIndex.get(link?.path);
        if (target !== undefined) {
          const fragment = retainedPaths.has(link.path) ? link.fragment : '';
          output.setAttribute('href', fragment ? `#${encodeURIComponent(fragment)}` : '#');
          output.dataset.epubChapter = String(target);
          if (fragment) output.dataset.epubFragment = fragment;
        }
      }
      if (tag === 'td' || tag === 'th') {
        for (const attribute of ['colspan', 'rowspan']) {
          const value = node.getAttribute(attribute);
          if (/^[1-9]\d{0,2}$/.test(value ?? '')) output.setAttribute(attribute, value);
        }
      }
      if (tag === 'ol' && /^-?\d{1,8}$/.test(node.getAttribute('start') ?? '')) {
        output.setAttribute('start', node.getAttribute('start'));
      }
      parent.append(output);
      for (const child of node.childNodes) copy(child, output, depth + 1);
    }

    for (const image of dividers?.before ?? []) addImage(result.content, image);
    for (const child of body.childNodes) copy(child, result.content, 0);
    for (const image of dividers?.after ?? []) addImage(result.content, image);
    await Promise.all(pendingImages);
    return { html: result.innerHTML };
  }

  async function open(file) {
    const book = await readPackage(file);
    const spine = firstChild(book.opf, 'spine');
    const paths = new Set();
    const encrypted = await protectedPaths(book.archive);
    for (const itemref of elements(spine, 'itemref')) {
      let item = book.manifest.get(itemref.getAttribute('idref'));
      const visited = new Set();
      while (item?.fallback && !contentType.test(item.type) && !visited.has(item)) {
        visited.add(item);
        item = book.manifest.get(item.fallback);
      }
      if (!item || !book.archive.has(item.path) || !(contentType.test(item.type) || /\.x?html?$/i.test(item.path))) continue;
      if (encrypted.has(item.path)) throw protectedBook();
      paths.add(item.path);
    }
    if (!paths.size) {
      if (encrypted.size || book.archive.has('META-INF/license.lcpl')) throw protectedBook();
      throw new Error('EPUB 中没有可阅读的正文。');
    }

    const { pages, sources } = await scanPages(book.archive, [...paths]);
    const chapters = [];
    const chapterIndex = new Map();
    const retainedPaths = new Set();
    const dividerImages = new Map();
    const fallbackToc = [];
    const hasBody = pages.some(page => page.hasText || page.hasImage || page.failed);
    let dividers = [];
    function attachDividers(index, side) {
      if (!dividers.length) return;
      const path = chapters[index].path;
      let illustrations = dividerImages.get(path);
      if (!illustrations) {
        illustrations = {};
        dividerImages.set(path, illustrations);
      }
      illustrations[side] = dividers.flatMap(page => page.background ? [page.background] : []);
      for (const page of dividers) chapterIndex.set(page.path, index);
      dividers = [];
    }

    for (const page of pages) {
      if (!(page.hasText || page.hasImage || page.failed || (!hasBody && page.background))) {
        dividers.push(page);
        continue;
      }
      const index = chapters.length;
      const title = page.heading || (/\bcover\.x?html?$/i.test(page.path) ? '封面' : (page.hasText || page.failed ? '正文' : '插图'));
      chapters.push({ title, path: page.path });
      retainedPaths.add(page.path);
      chapterIndex.set(page.path, index);
      attachDividers(index, 'before');
      if (page.background) dividerImages.set(page.path, { before: [page.background] });
      if (page.heading) fallbackToc.push({ title, chapterIndex: index, fragment: '', depth: 0 });
    }
    if (!chapters.length) throw new Error('EPUB 中没有可阅读的正文。');
    attachDividers(chapters.length - 1, 'after');

    const toc = await readToc(book, spine, chapterIndex, retainedPaths, chapters);

    const images = new Map();
    let closed = false;
    function getImage(path) {
      if (!images.has(path) && !closed) {
        images.set(path, book.image(path).then(blob => blob && !closed ? URL.createObjectURL(blob) : null).catch(() => null));
      }
      return images.get(path) ?? Promise.resolve(null);
    }

    return {
      title: book.title,
      author: book.author,
      cover: book.cover,
      chapters,
      toc: toc.length ? toc : fallbackToc,
      chapterForPath(path) { return chapterIndex.get(path); },
      async chapter(index, { images = true } = {}) {
        if (!Number.isInteger(index) || !chapters[index]) throw new Error('找不到所选的章节。');
        const path = chapters[index].path;
        const source = sources.get(path) ?? await readDocument(book.archive, path);
        return await renderChapter(source, path, chapterIndex, retainedPaths, images ? getImage : null, dividerImages.get(path));
      },
      close() {
        closed = true;
        for (const image of images.values()) image.then(url => { if (url) URL.revokeObjectURL(url); });
        images.clear();
        sources.clear();
      }
    };
  }

  window.Epub = Object.freeze({
    open,
    async metadata(file) {
      const { title, author, cover } = await readPackage(file);
      return { title, author, cover };
    }
  });
})();
