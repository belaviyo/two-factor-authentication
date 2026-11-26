self.args = new URLSearchParams(location.search);
if (self.args.get('mode') === 'popup') {
  document.body.classList.add('popup');
}

/* pass the current mode to the embedded start page */
{
  const frame = document.getElementById('app-frame');
  const params = new URLSearchParams();
  if (self.args.get('mode')) {
    params.set('mode', self.args.get('mode'));
  }
  frame.src = 'start/index.html' + (params.size ? '?' + params.toString() : '');
}

const actions = {
  codes: new Set() // add these otps once the search internace is loaded
};

/* Handoff between the embedded pages and this host page.
   A child page asks for navigation with 'request-navigation'; the
   payload is kept until the loaded page signals 'frame-ready', so
   delivery no longer depends on the iframe load event timing. */
const frame = document.getElementById('app-frame');
let pending = null;
let lastPayload = null;
let navigationId = 0;

const post = data => frame.contentWindow.postMessage(data, window.location.origin);

const deliver = id => {
  if (id !== navigationId || !pending) {
    return;
  }
  post(pending);
  lastPayload = pending;
  pending = null;
  actions.codes.clear(); // OTP codes are one-shot
};

self.command = request => {
  if (request.cmd === 'navigate') {
    self.toast.clean();

    let data = request.data || {};
    if (request.href.startsWith('search/index.html')) {
      data = {...data, codes: actions.codes};
    }
    pending = data;
    navigationId += 1;
    frame.src = request.href;
    // deliver even if the frame never reports readiness
    const id = navigationId;
    setTimeout(() => deliver(id), 5000);
  }
  else if (request.cmd === 'notify') {
    self.toast.notify(request.message, request.type, request.timeout, request.action);
  }
};

window.addEventListener('message', e => {
  // only accept messages from the embedded frame
  if (e.source !== frame.contentWindow) {
    return;
  }
  const request = e.data || {};
  if (request.cmd === 'frame-ready') {
    if (pending) {
      deliver(navigationId);
    }
    else if (lastPayload) {
      // the frame reloaded (e.g. the user pressed F5 in a tab);
      // restore the last known state
      post(lastPayload);
    }
  }
  else if (request.cmd === 'request-navigation') {
    self.command({
      cmd: 'navigate',
      href: request.href,
      data: request.data
    });
  }
  else if (request.cmd === 'notify') {
    self.command(request);
  }
});

self.toast.addEventListener('notify-action', e => {
  if (e.detail?.action === 'change-password') {
    frame.contentWindow.postMessage({cmd: 'change-password'}, window.location.origin);
  }
});

// to receive commands from worker
chrome.runtime.onMessage.addListener(request => {
  if (request.method === 'add-otp') {
    actions.codes.add(...request.codes);
    self.toast.notify('Unlock to add new OTPs', 'info');
  }
});
