/* Polyfill for the File System Access API using the Origin Private
 * File System (OPFS). Firefox does not ship showOpenFilePicker /
 * showSaveFilePicker, so without this the app cannot open or create
 * a database at all. The polyfill hands back real
 * FileSystemFileHandle objects (pointing at OPFS files), so the
 * existing open/create/save code paths work unchanged. The copies
 * live in the <vaults/> subdirectory of the origin private
 * directory and persist per extension origin like the IndexedDB
 * handle store. */

const MAX_POLYFILL_FILE_SIZE = 10 * 1024 * 1024; // 10 MiB, same cap as remote vaults

// Safety net for the `typeof FileSystemFileHandle === 'undefined'`
// gate in start/index.mjs. If the browser supports OPFS it already
// defines the global; this only satisfies the gate on engines that
// do not. Real OPFS handles use the engine's own prototype, so this
// dummy is never invoked on them.
if (typeof FileSystemFileHandle === 'undefined') {
  window.FileSystemFileHandle = class FileSystemFileHandle {
    async isSameEntry(other) {
      return other?.name === this.name;
    }
  };
}

let vaultsDirPromise;

const getVaultsDir = () => {
  if (!vaultsDirPromise) {
    if (!navigator.storage?.getDirectory) {
      throw Error('Origin Private File System is not available in this browser.');
    }
    vaultsDirPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle('vaults', {create: true});
    })();
  }
  return vaultsDirPromise;
};

// Pick a filename that does not collide with an existing OPFS entry:
// "vault.json", "vault (1).json", "vault (2).json", ...
const uniqueVaultName = async (dir, name) => {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 0; ; n += 1) {
    const candidate = n === 0 ? name : `${base} (${n})${ext}`;
    try {
      // eslint-disable-next-line no-await-in-loop
      await dir.getFileHandle(candidate);
      // entry exists, try the next name
    }
    catch (e) {
      if (e?.name === 'NotFoundError') {
        return candidate;
      }
      throw e;
    }
  }
};

// Detect availability and return a real OPFS FileSystemFileHandle whose
// contents are the given bytes.
const importIntoVaults = async (name, data) => {
  const dir = await getVaultsDir();
  const unique = await uniqueVaultName(dir, name || 'vault.json');
  const handle = await dir.getFileHandle(unique, {create: true});
  const writable = await handle.createWritable();
  await writable.write(data);
  await writable.close();
  return handle;
};

if (!window.showOpenFilePicker) {
  window.showOpenFilePicker = async function(options = {}) {
    // Convert picker accept types to input accept string
    let accept;
    if (options.types?.length) {
      const accepts = [];
      for (const type of options.types) {
        if (!type.accept) continue;
        for (const [mime, exts] of Object.entries(type.accept)) {
          accepts.push(mime);
          accepts.push(...exts);
        }
      }
      if (accepts.length) {
        accept = accepts.join(',');
      }
    }

    // Generate the file input dynamically on each call
    const input = document.createElement('input');
    input.type = 'file';
    if (accept) {
      input.accept = accept;
    }
    if (options.multiple) {
      input.multiple = true;
    }
    input.style.display = 'none';
    document.body.appendChild(input);

    const files = await new Promise((resolve, reject) => {
      input.addEventListener('change', () => {
        if (!input.files?.length) {
          reject(new DOMException('The user aborted a request.', 'AbortError'));
          return;
        }
        resolve([...input.files]);
      });
      input.addEventListener('cancel', () => {
        reject(new DOMException('The user aborted a request.', 'AbortError'));
      });
      input.click();
    }).finally(() => {
      input.remove();
    });

    const handles = [];
    for (const file of files) {
      if (file.size > MAX_POLYFILL_FILE_SIZE) {
        throw Error('Vault file is too large: ' + file.size + ' bytes');
      }
      const data = await file.arrayBuffer();
      // eslint-disable-next-line no-await-in-loop
      handles.push(await importIntoVaults(file.name, data));
    }
    return handles;
  };
}

if (!window.showSaveFilePicker) {
  window.showSaveFilePicker = async function(options = {}) {
    const dir = await getVaultsDir();
    const unique = await uniqueVaultName(dir, options.suggestedName || 'vault.json');
    const handle = await dir.getFileHandle(unique, {create: true});

    // Emulate the user receiving a file copy on create: the first
    // writable close also downloads the file, later saves do not
    // (they keep the existing backup-download behaviour).
    try {
      const nativeCreateWritable = handle.createWritable.bind(handle);
      handle.createWritable = async writableOptions => {
        const writable = await nativeCreateWritable(writableOptions);
        const nativeClose = writable.close.bind(writable);
        writable.close = async (...args) => {
          const result = await nativeClose(...args);
          delete handle.createWritable; // restore the native method
          try {
            const file = await handle.getFile();
            const url = URL.createObjectURL(file);
            const a = document.createElement('a');
            a.href = url;
            a.download = handle.name;
            document.body.appendChild(a);
            a.click();
            URL.revokeObjectURL(url);
            a.remove();
          }
          catch (e) {
            console.warn(e);
          }
          return result;
        };
        return writable;
      };
    }
    catch (e) {
      // If the handle instance cannot be patched, the vault is still
      // stored internally and the user can get a copy from the
      // backup download on the first Save.
      console.warn(e);
    }

    return handle;
  };
}
