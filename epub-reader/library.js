(() => {
  'use strict';

  if (window.DesktopShelf) {
    window.Shelf = window.DesktopShelf;
    return;
  }

  const folderOptions = { mode: 'read' };
  const byPath = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  const isEpub = (name) => /\.epub$/i.test(name);
  const unsavedWarning = '此书架当前可用。浏览器未能保存这次导入，重开时可能需要重新选择文件夹。';
  let database;
  let current = null;
  let revision = 0;

  function getDatabase() {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open('yejian-shelf', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('settings');
        request.onsuccess = () => {
          const connection = request.result;
          connection.onversionchange = () => {
            connection.close();
            database = null;
          };
          resolve(connection);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('书架数据被另一个窗口占用。'));
      }).catch((error) => {
        database = null;
        throw error;
      });
    }
    return database;
  }

  async function readShelf() {
    const connection = await getDatabase();
    return new Promise((resolve, reject) => {
      const request = connection.transaction('settings').objectStore('settings').get('shelf');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function saveShelf(record) {
    const connection = await getDatabase();
    return new Promise((resolve, reject) => {
      const transaction = connection.transaction('settings', 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error || new Error('书架保存中断。'));
      transaction.objectStore('settings').put(record, 'shelf');
    });
  }

  function describeFile(file, path) {
    return { name: file.name, path, size: file.size, modified: file.lastModified };
  }

  async function scanFolder(handle) {
    const files = new Map();
    const entries = [];
    let skipped = 0;

    async function visit(directory, prefix) {
      for await (const child of directory.values()) {
        const path = prefix + child.name;
        try {
          if (child.kind === 'directory') {
            await visit(child, `${path}/`);
          } else if (isEpub(child.name)) {
            const file = await child.getFile();
            files.set(path, child);
            entries.push(describeFile(file, path));
          }
        } catch {
          skipped += 1;
        }
      }
    }

    await visit(handle, '');
    entries.sort((first, second) => byPath.compare(first.path, second.path));
    const warning = skipped ? `有 ${skipped} 个文件或子文件夹无法读取。` : '';
    return { record: { name: handle.name, handle, entries }, files, warning };
  }

  async function fileFromDirectory(directory, path) {
    const parts = path.split('/');
    const name = parts.pop();
    for (const part of parts) {
      directory = await directory.getDirectoryHandle(part);
    }
    return directory.getFileHandle(name);
  }

  function view(state) {
    if (!state) return null;
    const { record, files, warning, needsPermission } = state;
    return {
      name: record.name,
      refreshable: Boolean(record.handle),
      needsPermission: Boolean(needsPermission),
      warning,
      books: record.entries.map((entry) => ({
        id: JSON.stringify([record.name, entry.path, entry.size, entry.modified]),
        name: entry.name,
        path: entry.path,
        size: entry.size,
        modified: entry.modified,
        async read() {
          if (entry.file) return entry.file;
          if (needsPermission) throw new Error('请点击刷新书架，重新授权访问这个文件夹。');
          try {
            const handle = files?.get(entry.path) || await fileFromDirectory(record.handle, entry.path);
            return await handle.getFile();
          } catch (error) {
            if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
              throw new Error('请点击刷新书架，重新授权访问这个文件夹。');
            }
            throw new Error(`无法读取《${entry.name}》。如果文件已移动或删除，请刷新书架。`);
          }
        }
      }))
    };
  }

  async function activate(state, expectedRevision) {
    if (expectedRevision !== revision) return view(current);
    current = state;

    try {
      await saveShelf(state.record);
    } catch {
      state.warning = [state.warning, unsavedWarning].filter(Boolean).join(' ');
    }

    return view(current);
  }

  async function load() {
    if (current) return view(current);
    const expectedRevision = ++revision;
    let record;
    try {
      record = await readShelf();
    } catch {
      return view(current);
    }
    if (!record || expectedRevision !== revision) return view(current);

    if (record.handle) {
      try {
        if (await record.handle.queryPermission(folderOptions) === 'granted') {
          return activate(await scanFolder(record.handle), expectedRevision);
        }
      } catch {
        // Keep the saved list visible if the directory is temporarily unavailable.
      }
    }
    if (expectedRevision === revision) current = { record, needsPermission: Boolean(record.handle) };
    return view(current);
  }

  function selectWithInput(input) {
    if (!input) return Promise.reject(new Error('当前环境无法打开文件夹选择器。'));
    return new Promise((resolve, reject) => {
      const clearListeners = () => {
        input.removeEventListener('change', onChange);
        input.removeEventListener('cancel', onCancel);
        input.value = '';
      };
      const onChange = () => {
        const files = [...input.files];
        clearListeners();
        resolve(files);
      };
      const onCancel = () => {
        clearListeners();
        resolve(null);
      };

      input.value = '';
      input.addEventListener('change', onChange);
      input.addEventListener('cancel', onCancel);
      try {
        input.click();
      } catch {
        clearListeners();
        reject(new Error('无法打开文件夹选择器，请再试一次。'));
      }
    });
  }

  async function choose(fallbackInput) {
    let handle;
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        handle = await window.showDirectoryPicker(folderOptions);
      } catch (error) {
        if (error.name === 'AbortError') return null;
        if (error.name !== 'SecurityError' && error.name !== 'NotSupportedError') {
          throw new Error('无法打开文件夹选择器，请再试一次。');
        }
      }
    }

    if (handle) {
      const expectedRevision = ++revision;
      let state;
      try {
        state = await scanFolder(handle);
      } catch {
        throw new Error('无法读取所选文件夹，请检查文件夹是否仍可访问。');
      }
      return activate(state, expectedRevision);
    }

    const selection = await selectWithInput(fallbackInput);
    if (!selection) return null;
    const expectedRevision = ++revision;
    const name = selection[0]?.webkitRelativePath.split('/')[0] || '所选文件夹';
    const entries = selection.filter((file) => isEpub(file.name)).map((file) => {
      const path = file.webkitRelativePath.split('/').slice(1).join('/') || file.name;
      return { ...describeFile(file, path), file };
    });
    entries.sort((first, second) => byPath.compare(first.path, second.path));
    return activate({ record: { name, entries } }, expectedRevision);
  }

  async function refresh() {
    const handle = current?.record.handle;
    if (!handle) return view(current);
    const expectedRevision = ++revision;
    let permission;
    try {
      permission = await handle.requestPermission(folderOptions);
    } catch {
      throw new Error('无法重新访问这个文件夹。请重新选择书架文件夹。');
    }
    if (permission !== 'granted') throw new Error('访问未获授权，请选择一个可以读取的文件夹。');

    let state;
    try {
      state = await scanFolder(handle);
    } catch {
      throw new Error('无法扫描这个文件夹。请检查它是否仍在原位置。');
    }
    return activate(state, expectedRevision);
  }

  window.Shelf = { load, choose, refresh };
})();
