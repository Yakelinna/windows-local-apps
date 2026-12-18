(() => {
  'use strict';

  const webview = window.chrome?.webview;
  if (!webview || location.origin !== 'https://yejian.invalid') return;

  const pending = new Map();
  const byPath = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  const bridgeError = '无法连接本地书库，请重新打开「页间」。';
  let nextId = 0;

  webview.addEventListener('message', (event) => {
    let message = event.data;
    if (typeof message === 'string') {
      try {
        message = JSON.parse(message);
      } catch {
        return;
      }
    }

    const request = pending.get(String(message?.id));
    if (!request) return;
    pending.delete(String(message.id));

    if (message.error) {
      request.reject(new Error(typeof message.error === 'string' ? message.error : bridgeError));
      return;
    }
    try {
      request.resolve(describeShelf(message.shelf));
    } catch (error) {
      request.reject(error);
    }
  });

  function request(action) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const key = String(id);
      pending.set(key, { resolve, reject });
      try {
        webview.postMessage({ id, action });
      } catch {
        pending.delete(key);
        reject(new Error(bridgeError));
      }
    });
  }

  function describeShelf(shelf) {
    if (shelf === null) return null;
    if (!shelf || typeof shelf.name !== 'string' || !Array.isArray(shelf.books)) {
      throw new Error(bridgeError);
    }

    const books = shelf.books.map(describeBook);
    books.sort((first, second) => byPath.compare(first.path, second.path));
    return { ...shelf, books };
  }

  function describeBook(book) {
    if (typeof book?.id !== 'string' || !/^[a-f\d]+$/i.test(book.id)
        || typeof book.name !== 'string' || typeof book.path !== 'string'
        || !Number.isSafeInteger(book.size) || book.size < 0 || !Number.isSafeInteger(book.modified)) {
      throw new Error('本地书库返回了无效的图书信息，请刷新书库。');
    }

    return {
      ...book,
      async read() {
        return {
          name: book.name,
          size: book.size,
          slice(start, end) {
            const arrayBuffer = () => readRange(book, start, end);
            return {
              arrayBuffer,
              stream() {
                return new ReadableStream({
                  async start(controller) {
                    const buffer = await arrayBuffer();
                    if (buffer.byteLength) controller.enqueue(new Uint8Array(buffer));
                    controller.close();
                  }
                });
              }
            };
          }
        };
      }
    };
  }

  async function readRange(book, start, end) {
    const readError = `无法读取《${book.name}》，请检查文件后刷新书库。`;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || start < 0 || start > end || end > book.size) {
      throw new Error(readError);
    }
    if (start === end) return new ArrayBuffer(0);

    const url = new URL(`/book/${encodeURIComponent(book.id)}`, location.origin);
    url.search = new URLSearchParams({ start, end, modified: book.modified });

    try {
      const response = await fetch(url, { cache: 'no-store' });
      if (response.ok) {
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength === end - start) return buffer;
      }
    } catch {
      // Surface stale and unreadable files using the same book-specific message.
    }
    throw new Error(readError);
  }

  window.DesktopShelf = Object.freeze({
    load: () => request('load'),
    choose: () => request('choose'),
    refresh: () => request('refresh')
  });

  document.addEventListener('DOMContentLoaded', () => {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    const notices = document.createElement('button');
    notices.type = 'button';
    notices.id = 'third-party-notices';
    notices.className = 'button';
    notices.textContent = '第三方许可';
    notices.setAttribute('aria-haspopup', 'dialog');
    Object.assign(notices.style, {
      marginTop: 'auto', alignSelf: 'flex-start', flexShrink: '0',
      minHeight: '32px', padding: '5px 8px', fontSize: '11px', color: 'var(--muted)'
    });
    notices.addEventListener('click', () => webview.postMessage({ id: 0, action: 'notices' }));
    sidebar.append(notices);
  }, { once: true });
})();
