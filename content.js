// Smart Apply – content script. Finds every fillable control in this frame,
// describes it for the AI, then applies the AI's answers like a real user would.
(() => {
  if (window.__smartApplyLoaded) return;
  window.__smartApplyLoaded = true;

  const CONTROL_SEL = [
    'input', 'textarea', 'select',
    '[contenteditable=""]', '[contenteditable="true"]',
    '[role="combobox"]', 'button[aria-haspopup="listbox"]'
  ].join(',');
  const SKIP_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'password', 'search']);
  const OK = '#22c55e';
  const WARN = '#f59e0b';
  const CHECK = '#3b82f6';

  let registry = new Map(); // id -> field record with live elements

  // ---------- helpers ----------

  const norm = s => (s || '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  const textOf = el => norm(el.innerText || el.textContent);
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // Custom-styled radios/checkboxes are often invisible themselves; their label isn't.
  function visibleish(el) {
    if (visible(el)) return true;
    for (const l of el.labels || []) if (visible(l)) return true;
    return visible(el.parentElement);
  }

  function kindOf(el) {
    const tag = el.tagName;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return null;
    if (tag === 'TEXTAREA') return el.readOnly ? null : 'textarea';
    if (tag === 'SELECT') return 'select';
    if (tag === 'BUTTON') return 'dropdown';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (SKIP_INPUT_TYPES.has(t)) return null;
      if (t === 'radio') return 'radio';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'file') return 'file';
      if (el.getAttribute('role') === 'combobox' || el.getAttribute('aria-autocomplete') === 'list') return 'combobox';
      return el.readOnly ? null : 'text';
    }
    if (el.isContentEditable) return 'richtext';
    if (el.getAttribute('role') === 'combobox') return 'dropdown';
    return null;
  }

  function isCandidate(el) {
    const k = kindOf(el);
    if (!k) return false;
    if (k === 'radio' || k === 'checkbox' || k === 'file') return visibleish(el);
    return visible(el);
  }

  function ownLabel(el) {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(textOf(l));
    const lb = el.getAttribute('aria-labelledby');
    if (lb) for (const id of lb.split(/\s+/)) {
      const n = document.getElementById(id);
      if (n) parts.push(textOf(n));
    }
    const al = el.getAttribute('aria-label');
    if (al) parts.push(al);
    if (!parts.length && el.placeholder) parts.push(el.placeholder);
    if (!parts.length && el.title) parts.push(el.title);
    if (!parts.length && (el.type === 'radio' || el.type === 'checkbox')) {
      const sib = el.nextSibling;
      if (sib) parts.push(norm(sib.textContent));
    }
    return clip(norm([...new Set(parts.filter(Boolean))].join(' | ')), 300);
  }

  // The text of the largest ancestor that wraps only this field (its "question block").
  function contextFor(els) {
    const mine = new Set(els);
    let node = els[0];
    for (let i = 0; i < 6; i++) {
      const p = node.parentElement;
      if (!p || p === document.body || p.tagName === 'FORM') break;
      const other = [...p.querySelectorAll(CONTROL_SEL)].some(c => !mine.has(c) && isCandidate(c));
      if (other) break;
      node = p;
    }
    const legend = els[0].closest('fieldset')?.querySelector('legend');
    const parts = [];
    if (legend) parts.push(textOf(legend));
    if (node !== els[0]) parts.push(textOf(node));
    return clip(norm(parts.join(' — ')), 600);
  }

  function isRequired(el, label, context) {
    return el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label) || /\*\s*$/.test(context.split('\n')[0] || '');
  }

  function selectedText(sel) {
    const o = sel.options[sel.selectedIndex];
    if (!o) return '';
    const t = norm(o.text);
    if (!o.value || /^(select|choose|please|--|—|-)/i.test(t)) return '';
    return t;
  }

  // Ask main-world.js about a React-Select dropdown. Returns null if it isn't one.
  function rs(el, op, extra = {}) {
    el.removeAttribute('data-smart-apply-res');
    el.dispatchEvent(new CustomEvent('smartapply:rs', { bubbles: true, detail: JSON.stringify({ op, ...extra }) }));
    const raw = el.getAttribute('data-smart-apply-res');
    el.removeAttribute('data-smart-apply-res');
    try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
  }

  function currentValue(f) {
    const el = f.els[0];
    if (f.rs) {
      const v = rs(el, 'value');
      return v && v.value.length ? (f.rs.multi ? v.value : v.value[0]) : '';
    }
    switch (f.kind) {
      case 'text': case 'textarea': case 'combobox': return el.value;
      case 'richtext': return textOf(el);
      case 'select': return selectedText(el);
      case 'radio': {
        const i = f.els.findIndex(e => e.checked);
        return i >= 0 ? f.options[i] : '';
      }
      case 'checkboxes': return f.els.filter(e => e.checked).length ? f.options.filter((_, i) => f.els[i].checked) : '';
      case 'checkbox': return el.checked ? true : '';
      case 'file': return el.files && el.files.length ? el.files[0].name : '';
      case 'dropdown': {
        const t = textOf(el);
        return /^(select|choose|please)/i.test(t) ? '' : t;
      }
    }
    return '';
  }

  // Nearest heading above the field (e.g. "Work Experience 2"), so the AI can tell repeated blocks apart.
  function sectionFor(el) {
    let node = el.parentElement;
    for (let i = 0; i < 10 && node && node !== document.body; i++, node = node.parentElement) {
      const hs = [...node.querySelectorAll('h1,h2,h3,h4,h5,h6,legend,[role="heading"]')]
        .filter(h => h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (hs.length) return clip(textOf(hs[hs.length - 1]), 80);
    }
    return '';
  }

  // ---------- repeating sections ----------
  // Most forms show one job/school block and an "Add another" button.

  const REPEATS = {
    work: { words: /work|experience|employment|employer|position|job|history/i, field: /\b(company|employer|organi[sz]ation)\b/i },
    education: { words: /education|school|degree|universit|college/i, field: /\b(school|university|college|institution)\b/i }
  };

  function headingNear(el) {
    let node = el.parentElement;
    for (let i = 0; i < 5 && node && node !== document.body; i++, node = node.parentElement) {
      const h = node.querySelector('h1,h2,h3,h4,h5,h6,legend,[role="heading"],label');
      if (h && !h.contains(el)) return textOf(h).slice(0, 80);
    }
    return '';
  }

  function addButtonFor(kind) {
    const { words } = REPEATS[kind];
    const other = REPEATS[kind === 'work' ? 'education' : 'work'].words;
    const btns = [...document.querySelectorAll('button, [role="button"], a')].filter(visible);
    for (const b of btns) {
      const t = norm(`${textOf(b)} ${b.getAttribute('aria-label') || ''}`);
      if (t.length > 60 || !/\badd\b|\+/i.test(t)) continue;
      if (words.test(t) && !other.test(t)) return b;
      if (/^(\+\s*)?add( another| more| new)?$/i.test(textOf(b))) {
        const h = headingNear(b);
        if (words.test(h) && !other.test(h)) return b;
      }
    }
    return null;
  }

  function blockCount(kind) {
    const { field } = REPEATS[kind];
    return [...document.querySelectorAll('input:not([type]), input[type=text], [role="combobox"]')]
      .filter(el => visible(el) && field.test(`${ownLabel(el)} ${el.name} ${el.id}`)).length;
  }

  async function expand(counts) {
    const added = {};
    for (const kind of Object.keys(REPEATS)) {
      const want = Math.min(counts[kind] || 0, kind === 'work' ? 8 : 4);
      added[kind] = 0;
      for (let i = 0; i < want; i++) {
        const have = blockCount(kind);
        if (have >= want) break;
        const btn = addButtonFor(kind);
        if (!btn) break;
        realClick(btn);
        await sleep(700);
        if (blockCount(kind) <= have) break; // the button didn't add a block
        added[kind]++;
      }
    }
    return added;
  }

  // ---------- scanning ----------

  function scan({ overwrite = false, skipAttempted = false } = {}) {
    registry = new Map();
    const seen = new Set();
    const groups = [];
    const all = [...document.querySelectorAll(CONTROL_SEL)].filter(el => !seen.has(el) && (seen.add(el), true));

    const radioGroups = new Map();
    const checkGroups = new Map();
    for (const el of all) {
      if (!isCandidate(el)) continue;
      if (el.closest('[data-smart-apply-ignore]')) continue;
      const kind = kindOf(el);
      if (kind === 'radio' && el.name) {
        const key = (el.form ? 'f' : 'd') + el.name;
        if (!radioGroups.has(key)) { radioGroups.set(key, { kind: 'radio', els: [] }); groups.push(radioGroups.get(key)); }
        radioGroups.get(key).els.push(el);
      } else if (kind === 'checkbox' && el.name) {
        const key = (el.form ? 'f' : 'd') + el.name;
        if (!checkGroups.has(key)) { checkGroups.set(key, { kind: 'checkbox', els: [] }); groups.push(checkGroups.get(key)); }
        checkGroups.get(key).els.push(el);
      } else {
        groups.push({ kind, els: [el] });
      }
    }

    const fields = [];
    let n = 0;
    for (const g of groups) {
      if (g.kind === 'checkbox' && g.els.length > 1) g.kind = 'checkboxes';
      const el = g.els[0];
      if (skipAttempted && g.els.some(e => e.dataset.smartApply)) continue;

      const multi = g.kind === 'radio' || g.kind === 'checkboxes';
      const label = multi ? '' : ownLabel(el);
      const context = contextFor(g.els);
      if (multi) g.options = g.els.map(e => ownLabel(e) || e.value);
      if (g.kind === 'select') g.options = [...el.options].filter(o => !o.disabled).map(o => norm(o.text)).filter(Boolean).slice(0, 300);
      if (g.kind === 'combobox' || g.kind === 'dropdown') {
        const info = rs(el, 'options');
        if (info && (info.options.length || info.async)) {
          g.rs = info;
          if (info.options.length) g.options = info.options.slice(0, 300);
        }
      }

      g.current = currentValue(g);
      if (!overwrite && g.current !== '' && g.kind !== 'checkbox') continue;
      if (!overwrite && g.kind === 'checkbox' && g.current === true) continue;

      g.id = 'f' + (n++);
      g.label = label;
      g.required = isRequired(el, label || context, context);
      registry.set(g.id, g);

      const d = { id: g.id, kind: g.rs && g.options ? (g.rs.multi ? 'checkboxes' : 'select') : g.kind };
      if (g.rs && g.rs.async && !g.options) d.autocomplete = 'type a search, e.g. a city name; options load as you type';
      if (label) d.label = label;
      const section = sectionFor(el);
      if (section && section !== label) d.section = section;
      if (context && context !== label) d.context = context;
      if (g.options) d.options = g.options;
      if (el.tagName === 'INPUT' && !['radio', 'checkbox', 'file'].includes(el.type)) d.inputType = el.type || 'text';
      if (el.name) d.name = el.name;
      if (el.placeholder && el.placeholder !== label) d.placeholder = el.placeholder;
      if (el.maxLength > 0) d.maxLength = el.maxLength;
      if (el.accept) d.accept = el.accept;
      if (g.required) d.required = true;
      if (g.current !== '' && g.current != null) d.currentValue = g.current;
      fields.push(d);
    }

    const main = document.querySelector('main, [role="main"], article') || document.body;
    return {
      fields,
      page: {
        url: location.href,
        title: document.title,
        text: clip(main ? norm(main.innerText) : '', 6000)
      }
    };
  }

  // ---------- matching ----------

  const key = s => norm(String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' '));

  function score(a, b) {
    a = key(a); b = key(b);
    if (!a || !b) return 0;
    if (a === b) return 100;
    if (a.startsWith(b + ' ') || b.startsWith(a + ' ')) return 80;
    if ((' ' + a + ' ').includes(' ' + b + ' ') || (' ' + b + ' ').includes(' ' + a + ' ')) return 60;
    const ta = new Set(a.split(' ')), tb = new Set(b.split(' '));
    const inter = [...ta].filter(t => tb.has(t)).length;
    return (inter / new Set([...ta, ...tb]).size) * 50;
  }

  function bestIndex(texts, value) {
    let best = -1, top = 25;
    texts.forEach((t, i) => {
      const s = score(t, value);
      if (s > top) { top = s; best = i; }
    });
    return best;
  }

  const truthy = v => v === true || /^(true|yes|y|checked|1|agree|i agree)$/i.test(String(v).trim());

  // ---------- filling ----------

  function protoFor(el) {
    if (el.tagName === 'TEXTAREA') return HTMLTextAreaElement.prototype;
    if (el.tagName === 'SELECT') return HTMLSelectElement.prototype;
    return HTMLInputElement.prototype;
  }

  // Sets the value through the native setter so React/Vue/Angular notice the change.
  // When the page doesn't have keyboard focus (e.g. the popup is open), focus()/blur()
  // fire no events, and many forms only save a value on blur. Send them ourselves.
  function fakeFocus(el) {
    el.focus();
    el.dispatchEvent(new FocusEvent('focus'));
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  }
  function fakeBlur(el) {
    el.blur();
    el.dispatchEvent(new FocusEvent('blur'));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  }

  function setValue(el, value, { blur = true } = {}) {
    fakeFocus(el);
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
    Object.getOwnPropertyDescriptor(protoFor(el), 'value').set.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: String(value), inputType: 'insertText' }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (blur) fakeBlur(el);
  }

  function realClick(el) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
  }

  function visibleOptions(owner) {
    let scope = document;
    const ctrl = owner && (owner.getAttribute('aria-controls') || owner.getAttribute('aria-owns'));
    if (ctrl && document.getElementById(ctrl)) scope = document.getElementById(ctrl);
    const opts = [...scope.querySelectorAll('[role="option"], [class*="option" i]:not(select *, option)')];
    const shown = opts.filter(o => visible(o) && textOf(o));
    // Keep only innermost matches (wrappers like "options-list" also match the class test).
    return shown.filter(o => !shown.some(p => p !== o && o.contains(p)));
  }

  async function pickFromOpenList(owner, value) {
    for (let i = 0; i < 8; i++) {
      await sleep(150);
      const opts = visibleOptions(owner);
      if (!opts.length) continue;
      const idx = bestIndex(opts.map(textOf), value);
      if (idx >= 0) { realClick(opts[idx]); return true; }
      return false;
    }
    return false;
  }

  function base64ToFile({ name, type, data }) {
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type });
  }

  // Search an async dropdown (e.g. city lookup) and pick the closest result.
  async function asyncPick(el, value) {
    const queries = [...new Set([value.split(',')[0].trim(), value])].filter(Boolean);
    for (const query of queries) {
      el.removeAttribute('data-smart-apply-async');
      if (!rs(el, 'search', { query })) return false;
      let res = null;
      for (let i = 0; i < 40 && !res; i++) {
        await sleep(150);
        const raw = el.getAttribute('data-smart-apply-async');
        if (raw) res = JSON.parse(raw);
      }
      el.removeAttribute('data-smart-apply-async');
      const options = (res && res.options) || [];
      const idx = bestIndex(options, value) >= 0 ? bestIndex(options, value) : (options.length ? 0 : -1);
      if (idx >= 0) {
        const r = rs(el, 'select', { label: options[idx] });
        if (r && r.ok) return true;
      }
    }
    return false;
  }

  async function fillField(f, value, resumeFile) {
    const el = f.els[0];
    if (f.rs) {
      const wanted = Array.isArray(value) ? value : [value];
      let any = false;
      for (const w of f.rs.multi ? wanted : wanted.slice(0, 1)) {
        const idx = bestIndex(f.rs.options, w);
        if (idx < 0) continue;
        const r = rs(el, 'select', { label: f.rs.options[idx] });
        if (r && r.ok) any = true;
        await sleep(60);
      }
      if (any) return true;
      if (f.rs.async) return await asyncPick(el, String(wanted[0]));
      // fall through to typing if the component didn't take it
    }
    switch (f.kind) {
      case 'text':
      case 'textarea': {
        let v = Array.isArray(value) ? value.join(', ') : String(value);
        if (el.maxLength > 0) v = v.slice(0, el.maxLength);
        setValue(el, v);
        return true;
      }
      case 'richtext': {
        fakeFocus(el);
        el.textContent = String(value);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
        el.blur();
        return true;
      }
      case 'select': {
        const opts = [...el.options];
        let idx = bestIndex(opts.map(o => o.text), value);
        if (idx < 0) idx = bestIndex(opts.map(o => o.value), value);
        if (idx < 0) return false;
        fakeFocus(el);
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, opts[idx].value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        fakeBlur(el);
        return true;
      }
      case 'radio': {
        const idx = bestIndex(f.options, value);
        if (idx < 0) return false;
        const r = f.els[idx];
        if (!r.checked) realClick(r.labels && r.labels[0] && !visible(r) ? r.labels[0] : r);
        return true;
      }
      case 'checkboxes': {
        const wanted = (Array.isArray(value) ? value : [value]).map(String);
        f.els.forEach((cb, i) => {
          const want = wanted.some(w => score(f.options[i], w) >= 60);
          if (cb.checked !== want) realClick(cb.labels && cb.labels[0] && !visible(cb) ? cb.labels[0] : cb);
        });
        return true;
      }
      case 'checkbox': {
        const want = truthy(value);
        if (el.checked !== want) realClick(el.labels && el.labels[0] && !visible(el) ? el.labels[0] : el);
        return true;
      }
      case 'file': {
        if (String(value).toUpperCase() !== 'RESUME' || !resumeFile) return false;
        const dt = new DataTransfer();
        dt.items.add(base64ToFile(resumeFile));
        el.files = dt.files;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      case 'combobox': {
        setValue(el, String(value), { blur: false });
        const ok = await pickFromOpenList(el, value);
        if (!ok) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        fakeBlur(el);
        return ok;
      }
      case 'dropdown': {
        realClick(el);
        const ok = await pickFromOpenList(el, value);
        if (!ok) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return ok;
      }
    }
    return false;
  }

  function highlightTarget(f) {
    const el = f.els[0];
    if (f.kind === 'radio' || f.kind === 'checkboxes' || f.kind === 'checkbox') {
      return el.closest('fieldset') || (el.labels && el.labels[0]) || el.parentElement;
    }
    return el;
  }

  function mark(f, color) {
    const t = highlightTarget(f);
    if (!t) return;
    t.style.outline = `2px solid ${color}`;
    t.style.outlineOffset = '2px';
    t.style.transition = 'outline-color .3s';
  }

  async function fill(answers, resumeFile, review = []) {
    const out = { filled: 0, review: 0, attention: 0, failed: 0 };
    const check = new Set(review);
    for (const [id, f] of registry) {
      for (const e of f.els) e.dataset.smartApply = '1';
      const has = Object.prototype.hasOwnProperty.call(answers, id);
      const value = answers[id];
      if (!has || value === null || value === '' || (Array.isArray(value) && !value.length && f.kind !== 'checkboxes')) {
        if (f.required) { mark(f, WARN); out.attention++; }
        continue;
      }
      try {
        const ok = await fillField(f, value, resumeFile);
        if (ok && check.has(id)) { mark(f, CHECK); out.filled++; out.review++; }
        else if (ok) { mark(f, OK); out.filled++; }
        else { mark(f, WARN); out.failed++; }
      } catch (e) {
        console.warn('[Smart Apply] could not fill', f, e);
        mark(f, WARN);
        out.failed++;
      }
      await sleep(40);
    }
    return out;
  }

  // ---------- messaging ----------

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg.type === 'scan') {
        sendResponse(scan(msg));
        return false;
      }
      if (msg.type === 'expand') {
        expand(msg.counts || {}).then(sendResponse);
        return true;
      }
      if (msg.type === 'fill') {
        fill(msg.answers || {}, msg.resumeFile, msg.review || []).then(sendResponse);
        return true;
      }
    });
  }

  // ---------- auto-fill ----------
  // When enabled, watch the page; once it looks like a job application with
  // several empty, untouched fields, ask the background to fill the whole tab.

  const ATS_HOSTS = /greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com|workday\.com|smartrecruiters\.com|icims\.com|jobvite\.com|bamboohr\.com|workable\.com|recruitee\.com|breezy\.hr|jazzhr\.com|applytojob\.com|taleo\.net|successfactors\.|rippling\.com|dover\.com|wellfound\.com|teamtailor\.com|personio\.|pinpointhq\.com|gem\.com/i;

  function looksLikeApplication() {
    if (ATS_HOSTS.test(location.hostname)) return true;
    const url = location.href;
    const text = (document.body && document.body.innerText || '').slice(0, 20000);
    const hasResumeUpload = [...document.querySelectorAll('input[type=file]')].some(i =>
      /resume|cv|cover/i.test((i.labels && [...i.labels].map(textOf).join(' ')) + ' ' + i.name + ' ' + i.id + ' ' + contextFor([i])));
    const applyWords = /\b(apply|application|careers?|jobs?)\b/i.test(url) || /\b(submit (your )?application|apply for this (job|position|role))\b/i.test(text);
    return hasResumeUpload || (applyWords && /\b(resume|cv|cover letter|linkedin)\b/i.test(text));
  }

  function emptyUntouchedCount() {
    let n = 0;
    const radioNames = new Set();
    for (const el of document.querySelectorAll(CONTROL_SEL)) {
      if (el.dataset.smartApply || !isCandidate(el)) continue;
      const k = kindOf(el);
      if ((k === 'text' || k === 'textarea') && !el.value) n++;
      else if (k === 'select' && !selectedText(el)) n++;
      else if (k === 'file' && !el.files.length) n++;
      else if (k === 'radio' && !radioNames.has(el.name)) {
        radioNames.add(el.name);
        if (!document.querySelector(`input[type=radio][name="${CSS.escape(el.name)}"]:checked`)) n++;
      }
    }
    return n;
  }

  function toast(text, ms = 6000) {
    let t = document.getElementById('smart-apply-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'smart-apply-toast';
      t.setAttribute('data-smart-apply-ignore', '');
      t.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:320px;padding:10px 14px;border-radius:10px;background:#1d1b2e;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25)';
      document.documentElement.appendChild(t);
    }
    t.textContent = text;
    clearTimeout(t._hide);
    if (ms) t._hide = setTimeout(() => t.remove(), ms);
  }

  async function startAutoFill() {
    let lastRun = 0;
    let timer = null;
    let busy = false;
    let enabled = false;
    let observer = null;

    // After the extension is reloaded, scripts left in already-open tabs lose
    // their connection (chrome.storage/runtime vanish). Stop quietly when that happens.
    const alive = () => {
      try { return !!(chrome.runtime && chrome.runtime.id && chrome.storage); } catch (_) { return false; }
    };
    const shutdown = () => { clearTimeout(timer); if (observer) observer.disconnect(); observer = null; };

    const check = async () => {
      if (!alive()) return shutdown();
      if (!enabled || busy || Date.now() - lastRun < 5000) return;
      // Cheap test first, so busy non-form sites (YouTube etc.) cost almost nothing.
      if (document.querySelectorAll('input, textarea, select').length < 3) return;
      if (emptyUntouchedCount() < 3 || !looksLikeApplication()) return;
      busy = true;
      lastRun = Date.now();
      toast('✨ Smart Apply is filling this application…', 0);
      try {
        const res = await chrome.runtime.sendMessage({ type: 'autoFill' });
        if (res && res.ok) {
          const extra = [res.review && `${res.review} to double-check (blue)`, (res.attention + res.failed) && `${res.attention + res.failed} need you (yellow)`].filter(Boolean).join(', ');
          toast(`✓ Smart Apply filled ${res.filled} fields${extra ? ' — ' + extra : ''}. Review before submitting.`, 9000);
        } else if (res && res.error) {
          toast('Smart Apply: ' + res.error, 8000);
        } else {
          document.getElementById('smart-apply-toast')?.remove();
        }
      } catch (_) {
        document.getElementById('smart-apply-toast')?.remove();
      }
      lastRun = Date.now();
      busy = false;
    };

    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => check().catch(shutdown), 1500); };

    // Only watch the page while auto-fill is switched on.
    const setEnabled = on => {
      enabled = !!on;
      if (enabled && !observer) {
        observer = new MutationObserver(schedule);
        observer.observe(document.documentElement, { childList: true, subtree: true });
        schedule();
      } else if (!enabled) {
        shutdown();
      }
    };
    try {
      const { autoFill } = await chrome.storage.local.get('autoFill');
      setEnabled(autoFill);
      chrome.storage.onChanged.addListener(changes => {
        if (changes.autoFill) setEnabled(changes.autoFill.newValue);
      });
    } catch (_) {
      shutdown();
    }
  }

  if (typeof chrome !== 'undefined' && chrome.storage) startAutoFill().catch(() => {});

  // Exposed for the bundled test page only (isolated world in the real extension).
  window.__smartApply = { scan, fill, expand };
})();
