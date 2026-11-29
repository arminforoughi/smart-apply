// Smart Apply – page-world helper. React-Select dropdowns (Greenhouse, Lever, Ashby…)
// ignore simulated clicks and typing, and keep their options out of the page until opened.
// This runs in the page's own JS world so it can reach the component directly.
// content.js talks to it with a synchronous "smartapply:rs" event on the input.
(() => {
  if (window.__smartApplyMain) return;
  window.__smartApplyMain = true;

  function findSelect(el) {
    const fk = Object.keys(el).find(k => k.startsWith('__reactFiber'));
    let f = fk && el[fk];
    for (let i = 0; f && i < 40; i++, f = f.return) {
      const s = f.stateNode;
      if (s && typeof s.selectOption === 'function' && s.props) return s;
    }
    return null;
  }

  const flat = opts => (opts || []).flatMap(o => (o && o.options ? o.options : [o]));
  const label = (s, o) => String(s.props.getOptionLabel ? s.props.getOptionLabel(o) : o.label);
  const loaded = new WeakMap(); // input -> options fetched by the last search

  // Async selects (e.g. "Location (City)") fetch options as you type via loadOptions.
  function findLoader(el) {
    const fk = Object.keys(el).find(k => k.startsWith('__reactFiber'));
    let f = fk && el[fk];
    for (let i = 0; f && i < 60; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && typeof p.loadOptions === 'function') return p.loadOptions;
    }
    return null;
  }

  async function search(el, s, query) {
    const load = findLoader(el);
    if (!load) return { options: [] };
    const opts = await new Promise(resolve => {
      const r = load(query, resolve);
      if (r && typeof r.then === 'function') r.then(resolve, () => resolve([]));
      setTimeout(() => resolve([]), 6000);
    });
    const list = flat(opts);
    loaded.set(el, list);
    return { options: list.map(o => label(s, o)) };
  }

  document.addEventListener('smartapply:rs', e => {
    const el = e.target;
    let res = null;
    try {
      const req = JSON.parse(e.detail || '{}');
      const s = findSelect(el);
      if (s) {
        const opts = flat(s.props.options);
        if (req.op === 'options') {
          res = { options: opts.map(o => label(s, o)), multi: !!s.props.isMulti, async: !!findLoader(el) };
        } else if (req.op === 'search') {
          // Answer arrives later on the same attribute; content.js polls for it.
          search(el, s, req.query).then(
            r => el.setAttribute('data-smart-apply-async', JSON.stringify(r)),
            () => el.setAttribute('data-smart-apply-async', JSON.stringify({ options: [] }))
          );
          res = { started: true };
        } else if (req.op === 'value') {
          const v = s.props.value;
          res = { value: (Array.isArray(v) ? v : v ? [v] : []).map(o => label(s, o)) };
        } else if (req.op === 'select') {
          const o = [...opts, ...(loaded.get(el) || [])].find(o => label(s, o) === req.label);
          if (o) {
            s.selectOption(o);
            if (s.blurInput) s.blurInput();
            res = { ok: true };
          } else {
            res = { ok: false };
          }
        }
      }
    } catch (_) {
      res = null;
    }
    el.setAttribute('data-smart-apply-res', JSON.stringify(res));
  }, true);
})();
