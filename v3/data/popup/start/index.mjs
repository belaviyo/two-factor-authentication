import {AegisVault, InvalidVaultError, VaultUnlockError} from '../aegis/core.mjs';
import {confirm, prompt} from '../prompt.mjs';

const vaultErrorMessage = e => {
  // GCM cannot distinguish a wrong password from a corrupted vault
  if (e instanceof VaultUnlockError || e?.name === 'OperationError') {
    return 'Wrong password or corrupted vault';
  }
  if (e instanceof InvalidVaultError) {
    return e.message;
  }
  return e?.message || 'Failed to open vault. Try again...';
};

// notify the host page; fall back to postMessage when direct
// same-origin access to the host is unavailable
const notifyParent = (message, type = 'error', extra = {}) => {
  const payload = {cmd: 'notify', message, type, ...extra};
  try {
    parent.command(payload);
  }
  catch (e) {
    try {
      parent.postMessage(payload, location.origin);
    }
    catch (e2) {
      console.error('notify failed:', message, e2);
    }
  }
};

// convert a stalled step (file read, key derivation) into a visible error
const withTimeout = (promise, timeout, message) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(Error(message)), timeout))
]);

const inPopup = new URLSearchParams(location.search).get('mode') === 'popup';

/* hand the current state over to a regular browser tab */
const switchToTab = async flow => {
  await chrome.storage.session.set({
    'tab-password': self.password.value,
    'tab-flow': flow
  });
  chrome.tabs.create({
    url: '/data/popup/index.html'
  });
  window.top.close();
};

const open = async (database, keypath) => {
  if (keypath) {
    await chrome.storage.local.set({keypath});
  }

  // Ask the host page to swap the frame to the search view; the payload
  // is delivered once the search page reports that it is ready. The
  // delayed self-navigation is a safety net for the case where the
  // host-driven navigation never commits (on a successful navigation
  // this context is destroyed, so the timer dies with it).
  try {
    parent.postMessage({
      cmd: 'request-navigation',
      href: 'search/index.html',
      data: {
        password: self.password.value,
        weakPassword: self.password.value.length < 8,
        keypath,
        database
      }
    }, location.origin);
  }
  catch (e) {
    console.error(e);
  }
  setTimeout(() => {
    location.href = '../search/index.html';
  }, 2000);
};

const storage = new Storage('file');
const save = async handle => {
  // only save if it is a new handle
  const handles = await storage.list('handles');

  for (const {value, keypath} of handles) {
    if (await value.isSameEntry(handle)) {
      console.info('handle is already stored');
      return keypath;
    }
  }

  return await storage.put('handles', handle);
};

self.openDB.onclick = async e => {
  e.preventDefault();

  try {
    e.target.disabled = true;

    if (inPopup) {
      const action = await confirm(
        'Open the file picker in this popup or switch to a browser tab?',
        'File pickers are unreliable in this popup. Switching to a browser tab keeps your password.'
      );
      if (action === 'tab') {
        return await switchToTab('openDB');
      }
      if (!action) {
        e.target.disabled = false;
        return;
      }
    }

    const prefs = await chrome.storage.local.get({
      'password-on-session': true,
      'handle-on-indexdb': true
    });

    e.target.value = 'Select File...';
    const [handle] = await window.showOpenFilePicker({
      types: [
        {
          description: 'Aegis Vault JSON Files',
          accept: {
            'application/json': ['.json']
          }
        }
      ],
      excludeAcceptAllOption: true,
      multiple: false
    });
    const file = await withTimeout(handle.getFile(), 10000, 'Timed out reading the selected vault file');
    const json = await new Response(file).json();

    // is password valid?
    e.target.value = 'Processing File...';
    const vault = new AegisVault(json);
    const db = await withTimeout(vault.decrypt(self.password.value), 30000, 'Timed out decrypting the vault');

    // store password?
    if (prefs['password-on-session']) {
      chrome.storage.session.set({
        'password': self.password.value
      });
    }

    // store handle
    let keypath;
    if (prefs['handle-on-indexdb']) {
      e.target.value = 'Storing Handle...';
      keypath = await save(handle);
    }

    await open(db, keypath);
  }
  catch (e) {
    console.error(e);
    notifyParent(vaultErrorMessage(e));
    self.password.focus();
  }
  e.target.disabled = false;
  e.target.value = 'Open a Database';
};

self.openRemote.onclick = async e => {
  e.preventDefault();

  try {
    e.target.disabled = true;

    const prefs = await chrome.storage.local.get({
      'password-on-session': true,
      'handle-on-indexdb': true,
      'last-remote-source': ''
    });

    // scrub tokens persisted by older versions
    if (prefs['last-remote-source']) {
      const clean = sanitizeRemoteHref(prefs['last-remote-source']);
      if (clean !== prefs['last-remote-source']) {
        chrome.storage.local.set({'last-remote-source': clean});
        prefs['last-remote-source'] = clean;
      }
    }

    e.target.value = 'Select Source...';
    const href = await prompt('Select remote source', prefs['last-remote-source']);
    if (!href) {
      throw Error('User Aborted');
    }
    const handle = Storage.remote({
      kind: 'remote',
      href
    });

    if ((await handle.queryPermission({mode: 'read'})) !== 'granted') {
      if ((await handle.requestPermission({mode: 'read'})) !== 'granted') {
        throw Error('Permission Denied');
      }
    }

    const file = await withTimeout(handle.getFile(), 10000, 'Timed out reading the selected vault file');
    const json = await new Response(file).json();

    // is password valid?
    e.target.value = 'Processing File...';
    const vault = new AegisVault(json);
    const db = await withTimeout(vault.decrypt(self.password.value), 30000, 'Timed out decrypting the vault');

    // store password?
    if (prefs['password-on-session']) {
      chrome.storage.session.set({
        'password': self.password.value
      });
    }
    // store sanitized remote (no query/fragment tokens), keep href in-memory only
    chrome.storage.local.set({
      'last-remote-source': sanitizeRemoteHref(href)
    });

    // store handle
    let keypath;
    if (prefs['handle-on-indexdb']) {
      e.target.value = 'Storing Handle...';
      keypath = await save(handle);
    }

    await open(db, keypath);
  }
  catch (e) {
    console.error(e);
    notifyParent(vaultErrorMessage(e));
    self.password.focus();
  }
  e.target.disabled = false;
  e.target.value = 'Open Remote';
};

self.createDB.onclick = async e => {
  e.preventDefault();

  try {
    e.target.disabled = true;
    e.target.value = 'Select File...';

    if (self.password.value.length < 8) {
      throw Error('Password must be at least 8 characters!');
    }

    if (inPopup) {
      const action = await confirm(
        'Open the file picker in this popup or switch to a browser tab?',
        'File pickers are unreliable in this popup. Switching to a browser tab keeps your password.'
      );
      if (action === 'tab') {
        return await switchToTab('createDB');
      }
      if (!action) {
        e.target.disabled = false;
        e.target.value = 'Create a new Database';
        return;
      }
    }

    const handle = await window.showSaveFilePicker({
      suggestedName: 'vault.json',
      types: [
        {
          description: 'Aegis Vault JSON Files',
          accept: {
            'application/json': ['.json']
          }
        }
      ],
      excludeAcceptAllOption: true
    });

    const prefs = await chrome.storage.local.get({
      'password-on-session': true,
      'handle-on-indexdb': true
    });

    const cp = await prompt('Re-enter the password', '', {password: true});
    if (cp !== self.password.value) {
      throw Error('Passwords do not match');
    }

    e.target.value = 'Creating DB...';
    const vault = await AegisVault.create(cp);

    // write JSON
    e.target.value = 'Saving DB...';
    const writable = await handle.createWritable();

    await writable.write(JSON.stringify(vault.vault, null, 2));
    await writable.close();

    // store handle
    e.target.value = 'Storing Handle...';
    const storage = new Storage('file');
    await storage.open([{
      name: 'handles'
    }]);

    let keypath;
    if (prefs['handle-on-indexdb']) {
      keypath = await save(handle);
    }

    const db = await vault.decrypt(cp);

    // store password?
    if (prefs['password-on-session']) {
      chrome.storage.session.set({
        'password': self.password.value
      });
    }

    await open(db, keypath);
  }
  catch (e) {
    console.error(e);
    notifyParent(vaultErrorMessage(e));
    self.password.focus();
  }
  e.target.disabled = false;
  e.target.value = 'Create a new Database';
};

self.password.oninput = e => {
  const b = e.target.checkValidity();

  if (b) {
    self.openDB.disabled =
    self.createDB.disabled = typeof FileSystemFileHandle === 'undefined';

    self.openRemote.disabled =
    self.stored.disabled = b === false;
  }
  else {
    self.openDB.disabled =
    self.openRemote.disabled =
    self.createDB.disabled =
    self.stored.disabled = true;
  }
};

chrome.storage.local.get({
  keypath: -1
}).then(async prefs => {
  await storage.open([{
    name: 'handles'
  }]);
  for (const o of await storage.list('handles')) {
    const option = document.createElement('option');
    option.textContent = o.value.name;
    option.handle = o.value;
    option.value = option.keypath = o.keypath;
    if (prefs.keypath === o.keypath) {
      self.last.disabled = false;
      self.last.keypath = o.keypath;
      self.last.title = o.value.name;
    }
    self.stored.append(option);
  }
});

self.stored.onchange = async e => {
  e.preventDefault();

  const option = e.target.selectedOptions[0];
  const {handle, keypath} = option;

  if (handle) {
    // the select has no progress label of its own; surface the stage
    notifyParent('Unlocking the database...', 'info', {timeout: 5000});
    e.target.disabled = true;
    try {
      // Origin-private handles need no grant (see storage/core.js).
      await ensurePermission(handle, 'read');

      // is password valid?
      const file = await withTimeout(handle.getFile(), 10000, 'Timed out reading the vault file');
      const json = await new Response(file).json();

      const vault = new AegisVault(json);
      const db = await withTimeout(vault.decrypt(self.password.value), 30000, 'Timed out decrypting the vault');

      const prefs = await chrome.storage.local.get({
        'password-on-session': true
      });

      // store password?
      if (prefs['password-on-session']) {
        chrome.storage.session.set({
          'password': self.password.value
        });
      }

      await open(db, keypath);
    }
    catch (e) {
      console.error(e);
      // remove file
      if (e.name === 'NotFoundError') {
        storage.remove('handles', keypath);
        option.remove();
        e.target.selectedIndex = 0;
      }

      notifyParent(vaultErrorMessage(e));
      self.password.focus();
      self.stored.selectedIndex = 0;
    }
    e.target.disabled = false;
  }
};

self.reset.onclick = () => {
  storage.close();
  const req = indexedDB.deleteDatabase('file');

  req.onsuccess = () => {
    location.reload();
  };
  req.onerror = e => {
    console.error(e);
    alert('Delete failed');
  };
  req.onblocked = () => {
    alert('Delete blocked (open connections still exist)');
  };
};

// restore password or accept the one handed over from the popup
(async () => {
  const args = new URLSearchParams(location.search);

  if (!args.get('mode')) {
    const handoff = await chrome.storage.session.get({
      'tab-password': '',
      'tab-flow': ''
    });
    if (handoff['tab-password']) {
      chrome.storage.session.remove(['tab-password', 'tab-flow']);
      self.password.value = handoff['tab-password'];
      self.password.dispatchEvent(new Event('input'));
      if (handoff['tab-flow'] === 'createDB') {
        self.createDB.classList.add('flow-highlight');
      }
      else {
        self.openDB.classList.add('flow-highlight');
      }
      return;
    }
  }

  const prefs = await chrome.storage.local.get({
    'handle-on-indexdb': true
  });
  if (prefs['handle-on-indexdb']) {
    chrome.storage.session.get({
      'password': ''
    }).then(prefs => {
      if (prefs.password) {
        self.password.value = prefs.password;
        self.password.dispatchEvent(new Event('input'));
      }
    });
  }
})();

self.last.onclick = e => {
  e.preventDefault();

  self.stored.value = self.last.keypath;
  self.stored.dispatchEvent(new Event('change'));
};

// explicit submit routing: pressing Enter must always move the user
// forward, regardless of how the browser resolves implicit submission
document.getElementById('content').addEventListener('submit', e => {
  e.preventDefault();
});
self.password.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (self.stored.selectedIndex > 0) {
      self.stored.dispatchEvent(new Event('change'));
    }
    else {
      self.openDB.click();
    }
  }
});
// password managers may fill the value without firing an `input` event
self.password.addEventListener('change', () => {
  self.password.dispatchEvent(new Event('input'));
});

// keyboard support
onkeydown = e => {
  const meta = e.ctrlKey || e.metaKey;

  if (e.key.toLowerCase() === 'o' && meta) {
    e.preventDefault();
    self.openDB.click();

    return;
  }
  if (e.key.toLowerCase() === 'n' && meta) {
    e.preventDefault();
    self.createDB.click();

    return;
  }
  if (e.key.toLowerCase() === 'l' && meta) {
    e.preventDefault();
    self.last.click();

    return;
  }
};

// KeePassHelper
{
  const ua = navigator.userAgent.toLowerCase();
  let id = 'jgnfghanfbjmimbdmnjfofnbcgpkbegj';

  if (ua.includes('firefox')) {
    id = '{69ef9498-0139-43e4-97b8-942982ac9158}';
  }
  else if (ua.includes('edg')) {
    id = 'bfmglfdehkodoiinbclgoppembjfgjkj';
  }
  chrome.storage.local.get({
    'keepasshelper-id': id,
    'keepasshelper-query': 'aegis'
  }).then(async prefs => {
    try {
      await chrome.runtime.sendMessage(id, {
        cmd: 'not-a-command'
      });
      document.querySelector('.two').classList.add('available');
      self.keepasshelper.onclick = () => chrome.runtime.sendMessage({
        cmd: 'kph-get-password',
        prefs
      });
    }
    catch (e) {
      console.error(e);
    }
  });
}
