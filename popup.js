// Smart Apply – toolbar popup.

const $ = id => document.getElementById(id);

function setStatus(html, cls = '') {
  $('status').className = 'status ' + cls;
  $('status').innerHTML = html;
}

async function init() {
  const { apiKey, profile, resumeText, autoFill } = await chrome.storage.local.get(['apiKey', 'profile', 'resumeText', 'autoFill']);
  $('autoFill').checked = !!autoFill;
  $('autoFill').onchange = () => {
    chrome.storage.local.set({ autoFill: $('autoFill').checked });
    setStatus($('autoFill').checked ? 'Auto-fill is on — job applications fill as soon as they open.' : 'Auto-fill is off.');
  };
  const ready = apiKey && (profile || resumeText);
  $('setup').hidden = !!ready;
  $('ready').hidden = !ready;
  if (profile && profile.firstName) $('who').textContent = `as ${profile.firstName} ${profile.lastName || ''}`.trim();

  $('openSetup').onclick = $('settings').onclick = e => { e.preventDefault(); chrome.runtime.openOptionsPage(); };

  $('fill').onclick = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return;
    $('fill').disabled = true;
    setStatus('<span class="spinner"></span>Starting…');
    const res = await chrome.runtime.sendMessage({ type: 'fillTab', tabId: tab.id, overwrite: $('overwrite').checked });
    $('fill').disabled = false;
    if (!res || !res.ok) {
      setStatus('⚠️ ' + ((res && res.error) || 'Something went wrong.'), 'err');
      return;
    }
    const parts = [`✓ Filled ${res.filled} field${res.filled === 1 ? '' : 's'}.`];
    if (res.review) parts.push(`${res.review} guessed — double-check (blue).`);
    const needs = res.attention + res.failed;
    if (needs) parts.push(`${needs} need${needs === 1 ? 's' : ''} your attention (yellow).`);
    setStatus(parts.join(' '), 'ok');
  };

  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === 'progress') setStatus(`<span class="spinner"></span>${msg.text}`);
  });
}

init();
