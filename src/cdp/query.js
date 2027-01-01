/**
 * In-page helper source embedded in Runtime.evaluate expressions. Keeps a
 * Playwright-like subset (getByRole / getByText / getByLabel / getByPlaceholder
 * / getByTestId) working without any driver library.
 */
export const PAGE_HELPERS = String.raw`
function __ymcpClean(s){ return (s == null ? '' : String(s)).replace(/\s+/g, ' ').trim(); }
function __ymcpName(el) {
  if (!el || el.nodeType !== 1) return '';
  var al = el.getAttribute && el.getAttribute('aria-label');
  if (al) return __ymcpClean(al);
  var lb = el.getAttribute && el.getAttribute('aria-labelledby');
  if (lb) {
    var lt = lb.split(/\s+/).map(function(id){ var e = document.getElementById(id); return e ? e.textContent : ''; }).join(' ');
    if (__ymcpClean(lt)) return __ymcpClean(lt);
  }
  if (el.labels && el.labels.length) {
    var labels = Array.prototype.map.call(el.labels, function(l){ return l.textContent || ''; }).join(' ');
    if (__ymcpClean(labels)) return __ymcpClean(labels);
  }
  var tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (el.getAttribute('placeholder')) return __ymcpClean(el.getAttribute('placeholder'));
    if (el.getAttribute('title')) return __ymcpClean(el.getAttribute('title'));
    if (tag === 'INPUT' && /^(submit|button|reset)$/i.test(el.type || '')) return __ymcpClean(el.value);
    return '';
  }
  if (tag === 'IMG') return __ymcpClean(el.getAttribute('alt') || el.getAttribute('title'));
  var txt = __ymcpClean(el.innerText || el.textContent);
  if (txt) return txt.length > 300 ? txt.slice(0, 300) : txt;
  return __ymcpClean(el.getAttribute('title'));
}
function __ymcpRole(el) {
  if (!el || el.nodeType !== 1) return '';
  var r = el.getAttribute && el.getAttribute('role');
  if (r) return r.split(/\s+/)[0].toLowerCase();
  var tag = el.tagName.toLowerCase();
  var type = (el.type || '').toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && el.hasAttribute('href')) return 'link';
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return 'combobox';
  if (tag === 'input') {
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'range') return 'slider';
    if (type === 'number') return 'spinbutton';
    if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
    if (type === 'hidden') return 'hidden';
    return 'textbox';
  }
  if (tag === 'ul' || tag === 'ol') return 'list';
  if (tag === 'li') return 'listitem';
  if (tag === 'img') return 'img';
  if (tag === 'nav') return 'navigation';
  if (tag === 'main') return 'main';
  if (tag === 'table') return 'table';
  if (tag === 'tr') return 'row';
  if (tag === 'td') return 'cell';
  if (tag === 'th') return 'columnheader';
  if (tag === 'dialog') return 'dialog';
  if (tag === 'p') return 'paragraph';
  if (el.isContentEditable) return 'textbox';
  return 'generic';
}
function __ymcpRoleSelector(role) {
  var map = {
    button: 'button, [role=button], input[type=button], input[type=submit], input[type=reset], input[type=image]',
    link: 'a[href], [role=link]',
    heading: 'h1, h2, h3, h4, h5, h6, [role=heading]',
    textbox: 'input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=hidden]), textarea, [role=textbox], [contenteditable=true], [contenteditable=""]',
    checkbox: 'input[type=checkbox], [role=checkbox]',
    radio: 'input[type=radio], [role=radio]',
    combobox: 'select, [role=combobox]',
    list: 'ul, ol, [role=list]',
    listitem: 'li, [role=listitem]',
    img: 'img, [role=img]',
    option: 'option, [role=option]',
    menuitem: '[role=menuitem]',
    tab: '[role=tab]',
    switch: '[role=switch]',
    slider: 'input[type=range], [role=slider]',
    spinbutton: 'input[type=number], [role=spinbutton]',
    table: 'table, [role=table]',
    row: 'tr, [role=row]',
    cell: 'td, [role=cell]',
    columnheader: 'th, [role=columnheader]',
    navigation: 'nav, [role=navigation]',
    main: 'main, [role=main]',
    dialog: 'dialog, [role=dialog]',
    alert: '[role=alert]',
    paragraph: 'p, [role=paragraph]'
  };
  return map[role] || ('[role=' + JSON.stringify(role) + ']');
}
function __ymcpIsVisible(el) {
  if (!el || !el.isConnected) return false;
  var st = getComputedStyle(el);
  if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
function __ymcpNameMatches(el, q) {
  var n = __ymcpName(el).toLowerCase();
  var want = __ymcpClean(q.name).toLowerCase();
  return q.exact ? n === want : n.indexOf(want) !== -1;
}
function __ymcpQueryAll(q) {
  var els = [];
  if (q.css) {
    try { els = Array.prototype.slice.call(document.querySelectorAll(q.css)); } catch (e) { els = []; }
  } else if (q.role) {
    els = Array.prototype.slice.call(document.querySelectorAll(__ymcpRoleSelector(q.role))).filter(function(el){ return __ymcpRole(el) === q.role; });
    if (q.name !== undefined && q.name !== null) els = els.filter(function(el){ return __ymcpNameMatches(el, q); });
    if (q.visible === true) els = els.filter(function(el){ return __ymcpIsVisible(el); });
  } else if (q.text !== undefined && q.text !== null) {
    var want = __ymcpClean(q.text).toLowerCase();
    var all = Array.prototype.slice.call(document.querySelectorAll('body *'));
    var hits = all.filter(function(el){
      var t = __ymcpClean(el.innerText || el.textContent).toLowerCase();
      return q.exact ? t === want : t.indexOf(want) !== -1;
    });
    els = hits.filter(function(el){ return !hits.some(function(o){ return o !== el && el.contains(o); }); });
    if (q.visible === true) els = els.filter(function(el){ return __ymcpIsVisible(el); });
  } else if (q.label !== undefined && q.label !== null) {
    var lwant = __ymcpClean(q.label).toLowerCase();
    var labels = Array.prototype.slice.call(document.querySelectorAll('label')).filter(function(l){
      return __ymcpClean(l.innerText || l.textContent).toLowerCase().indexOf(lwant) !== -1;
    });
    var seen = [];
    labels.forEach(function(l){
      var ctrl = l.control || l.querySelector('input,textarea,select,button');
      if (ctrl && seen.indexOf(ctrl) === -1) seen.push(ctrl);
    });
    els = seen;
  } else if (q.placeholder !== undefined && q.placeholder !== null) {
    var pwant = String(q.placeholder).toLowerCase();
    els = Array.prototype.slice.call(document.querySelectorAll('input,textarea')).filter(function(el){
      return (el.getAttribute('placeholder') || '').toLowerCase().indexOf(pwant) !== -1;
    });
  } else if (q.testId !== undefined && q.testId !== null) {
    els = Array.prototype.slice.call(document.querySelectorAll('[data-testid=' + JSON.stringify(q.testId) + ']'));
  }
  return els;
}
function __ymcpCssSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.id) return '#' + CSS.escape(el.id);
  var attrs = ['data-testid', 'data-test', 'name', 'aria-label', 'placeholder', 'title'];
  for (var i = 0; i < attrs.length; i++) {
    var attr = attrs[i];
    var v = el.getAttribute && el.getAttribute(attr);
    if (v) {
      var sel = el.tagName.toLowerCase() + '[' + attr + '="' + v.replace(/"/g, '\\"') + '"]';
      try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) {}
    }
  }
  var parts = [];
  var cur = el;
  while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
    var part = cur.tagName.toLowerCase();
    var parent = cur.parentElement;
    if (parent) {
      var sibs = Array.prototype.filter.call(parent.children, function(c){ return c.tagName === cur.tagName; });
      if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
    }
    parts.unshift(part);
    if (cur.id) { parts[0] = '#' + CSS.escape(cur.id); break; }
    cur = parent;
  }
  return parts.join(' > ');
}
`;

/** Build an expression returning the index-th matching DOM element (not by value). */
export function queryElementExpression(query, index = 0) {
  return `(() => { ${PAGE_HELPERS}\n const __els = __ymcpQueryAll(${JSON.stringify(query)}); return __els[${Number(index)}] || null; })()`;
}

export function queryCountExpression(query) {
  return `(() => { ${PAGE_HELPERS}\n return __ymcpQueryAll(${JSON.stringify(query)}).length; })()`;
}

/** Expression to wait on text visibility: returns boolean. */
export function textVisibleExpression(text, exact = false) {
  return `(() => { ${PAGE_HELPERS}\n return __ymcpQueryAll(${JSON.stringify({ text, exact, visible: true })}).length > 0; })()`;
}
