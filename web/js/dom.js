/* ==========================================================================
 * airouter Web Console — DOM 工具 (dom.js)
 * --------------------------------------------------------------------------
 * 边界：只做 DOM 构造、格式化、图标、toast/modal/confirm/copy、jsonView 与
 * 表单字段；不发网络请求、不持有业务状态、不读写会话存储。
 * 安全：所有接口数据通过 DOM API / textContent 写入；仅 h({html}) 与
 * modal({body:string}) 按调用方显式声明的可信静态 HTML 处理。
 * ========================================================================== */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var uidCounter = 0;

  function nextId(prefix) {
    uidCounter += 1;
    return 'air-' + (prefix || 'field') + '-' + uidCounter;
  }

  function isNode(value) {
    return !!value && typeof value === 'object' &&
      typeof value.nodeType === 'number';
  }

  function isPlainObject(value) {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value) || isNode(value)) return false;
    var proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  function toBool(value) {
    if (value === null || value === undefined) return false;
    if (value === false || value === 0) return false;
    if (typeof value === 'string') {
      var s = value.trim().toLowerCase();
      return !(s === '' || s === 'false' || s === '0' || s === 'off' ||
        s === 'no');
    }
    return !!value;
  }

  function classString(value) {
    if (value === null || value === undefined || value === false) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.map(classString).filter(Boolean).join(' ');
    }
    if (isPlainObject(value)) {
      return Object.keys(value).filter(function (k) {
        return !!value[k];
      }).join(' ');
    }
    return String(value);
  }

  function camelToKebab(key) {
    return String(key).replace(/[A-Z]/g, function (m) {
      return '-' + m.toLowerCase();
    });
  }

  function appendContent(el, content) {
    if (content === null || content === undefined ||
      content === false || content === true) {
      return el;
    }
    if (Array.isArray(content)) {
      for (var i = 0; i < content.length; i++) {
        appendContent(el, content[i]);
      }
      return el;
    }
    if (isNode(content)) {
      el.appendChild(content);
      return el;
    }
    if (typeof content === 'string' || typeof content === 'number' ||
      typeof content === 'bigint') {
      el.appendChild(document.createTextNode(String(content)));
      return el;
    }
    el.appendChild(document.createTextNode(String(content)));
    return el;
  }

  var SVG_TAGS = {
    svg: 1, path: 1, circle: 1, rect: 1, line: 1, polyline: 1,
    polygon: 1, ellipse: 1, g: 1, text: 1, defs: 1, use: 1
  };

  var BOOL_ATTRS = {
    disabled: 1, checked: 1, selected: 1, required: 1, readonly: 1,
    multiple: 1, autofocus: 1, hidden: 1, open: 1, controls: 1, loop: 1,
    muted: 1, novalidate: 1, defer: 1, async: 1, autoplay: 1,
    playsinline: 1, default: 1, reversed: 1
  };

  function applyAttr(el, key, value) {
    if (value === null || value === undefined) return;

    if (key === 'class' || key === 'className') {
      var cls = classString(value);
      if (cls) el.setAttribute('class', cls);
      return;
    }
    if (key === 'text') {
      el.textContent = value === null || value === undefined ?
        '' : String(value);
      return;
    }
    if (key === 'html') {
      el.innerHTML = String(value);
      return;
    }
    if (key === 'dataset') {
      if (!value || typeof value !== 'object') return;
      Object.keys(value).forEach(function (dk) {
        var dv = value[dk];
        if (dv === null || dv === undefined || dv === false) return;
        el.setAttribute('data-' + camelToKebab(dk), String(dv));
      });
      return;
    }
    if (key === 'style') {
      if (typeof value === 'string') {
        el.setAttribute('style', value);
        return;
      }
      if (value && typeof value === 'object') {
        Object.keys(value).forEach(function (sk) {
          var sv = value[sk];
          if (sv === null || sv === undefined || sv === '') return;
          if (sk.indexOf('-') !== -1 || sk.indexOf('--') === 0) {
            el.style.setProperty(sk, String(sv));
          } else {
            el.style[sk] = sv;
          }
        });
      }
      return;
    }
    if (key === 'ref') {
      if (typeof value === 'function') {
        try { value(el); } catch (e) { /* ref 回调失败不影响构造 */ }
      }
      return;
    }
    if (/^on/i.test(key)) {
      if (typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      }
      return;
    }
    if (key === 'value') {
      if (value === null || value === undefined) return;
      if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' ||
        el.tagName === 'INPUT' || el.tagName === 'OPTION' ||
        el.tagName === 'BUTTON') {
        el.value = String(value);
      } else {
        el.setAttribute('value', String(value));
      }
      return;
    }
    var lowerKey = key.toLowerCase();
    if (BOOL_ATTRS[lowerKey] === 1) {
      var on = toBool(value);
      var prop = lowerKey === 'readonly' ? 'readOnly' :
        (lowerKey === 'novalidate' ? 'noValidate' : lowerKey);
      if (prop in el) {
        el[prop] = on;
      } else if (on) {
        el.setAttribute(key, '');
      } else {
        el.removeAttribute(key);
      }
      return;
    }
    if (key.indexOf('aria-') === 0) {
      el.setAttribute(key, value === true ? 'true' :
        (value === false ? 'false' : String(value)));
      return;
    }
    if (key.indexOf('data-') === 0) {
      if (value === false) return;
      el.setAttribute(key, value === true ? '' : String(value));
      return;
    }
    if (key === 'for' || key === 'tabindex' || key === 'role' ||
      key === 'title' || key === 'type' || key === 'name' ||
      key === 'placeholder' || key === 'href' || key === 'src' ||
      key === 'alt' || key === 'target' || key === 'rel' ||
      key === 'width' || key === 'height' || key === 'min' ||
      key === 'max' || key === 'step' || key === 'rows' ||
      key === 'cols' || key === 'accept' || key === 'autocomplete' ||
      key === 'pattern' || key === 'maxlength' || key === 'minlength' ||
      key === 'size' || key === 'spellcheck' || key === 'draggable' ||
      key === 'contenteditable' || key === 'colspan' ||
      key === 'rowspan' || key === 'action' || key === 'method' ||
      key === 'enctype' || key === 'lang' || key === 'dir') {
      el.setAttribute(key, value === true ? '' : String(value));
      return;
    }
    if (value === true) {
      el.setAttribute(key, '');
    } else {
      el.setAttribute(key, String(value));
    }
  }

  function h(tag, attrs) {
    var children = Array.prototype.slice.call(arguments, 2);
    if (attrs === null || attrs === undefined ||
      typeof attrs !== 'object' || Array.isArray(attrs) || isNode(attrs)) {
      if (attrs !== null && attrs !== undefined) children.unshift(attrs);
      attrs = {};
    }
    var tagName = String(tag);
    var el;
    if (SVG_TAGS[tagName.toLowerCase()]) {
      el = document.createElementNS(SVG_NS, tagName);
    } else {
      el = document.createElement(tagName);
    }

    var pendingValue;
    var hasPendingValue = false;

    if (attrs && typeof attrs === 'object') {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (key === 'value') {
          pendingValue = value;
          hasPendingValue = true;
        }
        applyAttr(el, key, value);
      });
    }

    appendContent(el, children);

    if (hasPendingValue && pendingValue !== null &&
      pendingValue !== undefined) {
      if ('value' in el && (el.tagName === 'SELECT' ||
        el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ||
        el.tagName === 'OPTION' || el.tagName === 'BUTTON')) {
        el.value = String(pendingValue);
      }
    }
    return el;
  }

  function qs(sel, root) {
    return (root || document).querySelector(sel);
  }

  function qsa(sel, root) {
    return Array.prototype.slice.call(
      (root || document).querySelectorAll(sel));
  }

  function clear(el) {
    if (!el) return el;
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }

  /* ------------------------------------------------------------------------
   * 图标：统一 24x24 stroke 风格，静态定义，未知名称回退 info
   * ---------------------------------------------------------------------- */
  function p(d) { return [['path', { d: d }]]; }
  function c(cx, cy, r) {
    return [['circle', { cx: cx, cy: cy, r: r }]];
  }

  var ICONS = {
    dashboard: [
      ['rect', { x: 3, y: 3, width: 7, height: 7, rx: 1.5 }],
      ['rect', { x: 14, y: 3, width: 7, height: 7, rx: 1.5 }],
      ['rect', { x: 3, y: 14, width: 7, height: 7, rx: 1.5 }],
      ['rect', { x: 14, y: 14, width: 7, height: 7, rx: 1.5 }]
    ],
    activity: p('M22 12h-4l-3 9L9 3l-3 9H2'),
    chat: p('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14' +
      'a2 2 0 0 1 2 2z'),
    layers: [
      ['polygon', { points: '12 2 2 7 12 12 22 7 12 2' }],
      ['polyline', { points: '2 17 12 22 22 17' }],
      ['polyline', { points: '2 12 12 17 22 12' }]
    ],
    user: [
      ['path', { d: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2' }],
      ['circle', { cx: 12, cy: 7, r: 4 }]
    ],
    key: p('M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 ' +
      '5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3' +
      'm-3.5 3.5L19 4'),
    chart: [
      ['line', { x1: 3, y1: 3, x2: 3, y2: 21 }],
      ['line', { x1: 3, y1: 21, x2: 21, y2: 21 }],
      ['polyline', { points: '7 15 11 10 15 13 20 6' }]
    ],
    users: [
      ['path', { d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }],
      ['circle', { cx: 9, cy: 7, r: 4 }],
      ['path', { d: 'M23 21v-2a4 4 0 0 0-3-3.87' }],
      ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }]
    ],
    server: [
      ['rect', { x: 2, y: 3, width: 20, height: 7, rx: 2 }],
      ['rect', { x: 2, y: 14, width: 20, height: 7, rx: 2 }],
      ['line', { x1: 6, y1: 6.5, x2: 6.01, y2: 6.5 }],
      ['line', { x1: 6, y1: 17.5, x2: 6.01, y2: 17.5 }]
    ],
    cube: [
      ['path', { d: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0' +
        'l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0' +
        'l7-4A2 2 0 0 0 21 16z' }],
      ['polyline', { points: '3.27 6.96 12 12.01 20.73 6.96' }],
      ['line', { x1: 12, y1: 22.08, x2: 12, y2: 12 }]
    ],
    shield: p('M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'),
    logs: [
      ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12' +
        'a2 2 0 0 0 2-2V8z' }],
      ['polyline', { points: '14 2 14 8 20 8' }],
      ['line', { x1: 8, y1: 13, x2: 16, y2: 13 }],
      ['line', { x1: 8, y1: 17, x2: 16, y2: 17 }]
    ],
    cpu: [
      ['rect', { x: 4, y: 4, width: 16, height: 16, rx: 2 }],
      ['rect', { x: 9, y: 9, width: 6, height: 6, rx: 1 }],
      ['line', { x1: 9, y1: 1, x2: 9, y2: 4 }],
      ['line', { x1: 15, y1: 1, x2: 15, y2: 4 }],
      ['line', { x1: 9, y1: 20, x2: 9, y2: 23 }],
      ['line', { x1: 15, y1: 20, x2: 15, y2: 23 }],
      ['line', { x1: 1, y1: 9, x2: 4, y2: 9 }],
      ['line', { x1: 1, y1: 15, x2: 4, y2: 15 }],
      ['line', { x1: 20, y1: 9, x2: 23, y2: 9 }],
      ['line', { x1: 20, y1: 15, x2: 23, y2: 15 }]
    ],
    terminal: [
      ['polyline', { points: '4 17 10 11 4 5' }],
      ['line', { x1: 12, y1: 19, x2: 20, y2: 19 }]
    ],
    settings: [
      ['circle', { cx: 12, cy: 12, r: 3 }],
      ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 ' +
        '1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 ' +
        '0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 ' +
        '1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 ' +
        '1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 ' +
        '0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06' +
        '-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9' +
        'a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 ' +
        '1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83' +
        'l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21' +
        'a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }]
    ],
    refresh: [
      ['polyline', { points: '23 4 23 10 17 10' }],
      ['polyline', { points: '1 20 1 14 7 14' }],
      ['path', { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 ' +
        '4.36A9 9 0 0 0 20.49 15' }]
    ],
    plus: [
      ['line', { x1: 12, y1: 5, x2: 12, y2: 19 }],
      ['line', { x1: 5, y1: 12, x2: 19, y2: 12 }]
    ],
    trash: [
      ['polyline', { points: '3 6 5 6 21 6' }],
      ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' +
        'm3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
      ['line', { x1: 10, y1: 11, x2: 10, y2: 17 }],
      ['line', { x1: 14, y1: 11, x2: 14, y2: 17 }]
    ],
    edit: [
      ['path', { d: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14' +
        'a2 2 0 0 0 2-2v-7' }],
      ['path', { d: 'M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 ' +
        '1-4 9.5-9.5z' }]
    ],
    copy: [
      ['rect', { x: 9, y: 9, width: 13, height: 13, rx: 2 }],
      ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9' +
        'a2 2 0 0 1 2 2v1' }]
    ],
    check: p('M20 6L9 17l-5-5'),
    x: [
      ['line', { x1: 18, y1: 6, x2: 6, y2: 18 }],
      ['line', { x1: 6, y1: 6, x2: 18, y2: 18 }]
    ],
    eye: [
      ['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }],
      ['circle', { cx: 12, cy: 12, r: 3 }]
    ],
    eyeOff: [
      ['path', { d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 ' +
        '0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94' }],
      ['path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8' +
        'a18.5 18.5 0 0 1-2.16 3.19' }],
      ['path', { d: 'M14.12 14.12a3 3 0 1 1-4.24-4.24' }],
      ['line', { x1: 1, y1: 1, x2: 23, y2: 23 }]
    ],
    search: [
      ['circle', { cx: 11, cy: 11, r: 8 }],
      ['line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }]
    ],
    play: [['polygon', { points: '5 3 19 12 5 21 5 3' }]],
    stop: [['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }]],
    logout: [
      ['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }],
      ['polyline', { points: '16 17 21 12 16 7' }],
      ['line', { x1: 21, y1: 12, x2: 9, y2: 12 }]
    ],
    menu: [
      ['line', { x1: 3, y1: 6, x2: 21, y2: 6 }],
      ['line', { x1: 3, y1: 12, x2: 21, y2: 12 }],
      ['line', { x1: 3, y1: 18, x2: 21, y2: 18 }]
    ],
    link: [
      ['path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07' +
        '-7.07l-1.72 1.71' }],
      ['path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 ' +
        '7.07 7.07l1.71-1.71' }]
    ],
    zap: [['polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }]],
    clock: [
      ['circle', { cx: 12, cy: 12, r: 10 }],
      ['polyline', { points: '12 6 12 12 16 14' }]
    ],
    alert: [
      ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94' +
        'a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
      ['line', { x1: 12, y1: 9, x2: 12, y2: 13 }],
      ['line', { x1: 12, y1: 17, x2: 12.01, y2: 17 }]
    ],
    info: [
      ['circle', { cx: 12, cy: 12, r: 10 }],
      ['line', { x1: 12, y1: 16, x2: 12, y2: 12 }],
      ['line', { x1: 12, y1: 8, x2: 12.01, y2: 8 }]
    ],
    chevronRight: [['polyline', { points: '9 18 15 12 9 6' }]],
    chevronDown: [['polyline', { points: '6 9 12 15 18 9' }]],
    chevronLeft: [['polyline', { points: '15 18 9 12 15 6' }]],
    chevronUp: [['polyline', { points: '18 15 12 9 6 15' }]],
    external: [
      ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8' +
        'a2 2 0 0 1 2-2h6' }],
      ['polyline', { points: '15 3 21 3 21 9' }],
      ['line', { x1: 10, y1: 14, x2: 21, y2: 3 }]
    ],
    download: [
      ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
      ['polyline', { points: '7 10 12 15 17 10' }],
      ['line', { x1: 12, y1: 15, x2: 12, y2: 3 }]
    ],
    upload: [
      ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
      ['polyline', { points: '17 8 12 3 7 8' }],
      ['line', { x1: 12, y1: 3, x2: 12, y2: 15 }]
    ],
    lock: [
      ['rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }],
      ['path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }]
    ],
    mail: [
      ['path', { d: 'M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4' +
        'c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z' }],
      ['polyline', { points: '22 6 12 13 2 6' }]
    ],
    code: [
      ['polyline', { points: '16 18 22 12 16 6' }],
      ['polyline', { points: '8 6 2 12 8 18' }]
    ],
    database: [
      ['ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }],
      ['path', { d: 'M21 12c0 1.66-4 3-9 3s-9-1.34-9-3' }],
      ['path', { d: 'M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5' }]
    ],
    save: [
      ['path', { d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' +
        'l5 5v11a2 2 0 0 1-2 2z' }],
      ['polyline', { points: '17 21 17 13 7 13 7 21' }],
      ['polyline', { points: '7 3 7 8 15 8' }]
    ],
    send: [
      ['line', { x1: 22, y1: 2, x2: 11, y2: 13 }],
      ['polygon', { points: '22 2 15 22 11 13 2 9 22 2' }]
    ],
    filter: [['polygon', { points: '22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3' }]],
    sliders: [
      ['line', { x1: 4, y1: 21, x2: 4, y2: 14 }],
      ['line', { x1: 4, y1: 10, x2: 4, y2: 3 }],
      ['line', { x1: 12, y1: 21, x2: 12, y2: 12 }],
      ['line', { x1: 12, y1: 8, x2: 12, y2: 3 }],
      ['line', { x1: 20, y1: 21, x2: 20, y2: 16 }],
      ['line', { x1: 20, y1: 12, x2: 20, y2: 3 }],
      ['line', { x1: 1, y1: 14, x2: 7, y2: 14 }],
      ['line', { x1: 9, y1: 8, x2: 15, y2: 8 }],
      ['line', { x1: 17, y1: 16, x2: 23, y2: 16 }]
    ],
    minus: [['line', { x1: 5, y1: 12, x2: 19, y2: 12 }]],
    wifi: [
      ['path', { d: 'M5 12.55a11 11 0 0 1 14.08 0' }],
      ['path', { d: 'M1.42 9a16 16 0 0 1 21.16 0' }],
      ['path', { d: 'M8.53 16.11a6 6 0 0 1 6.95 0' }],
      ['line', { x1: 12, y1: 20, x2: 12.01, y2: 20 }]
    ],
    arrowLeft: [
      ['line', { x1: 19, y1: 12, x2: 5, y2: 12 }],
      ['polyline', { points: '12 19 5 12 12 5' }]
    ],
    arrowRight: [
      ['line', { x1: 5, y1: 12, x2: 19, y2: 12 }],
      ['polyline', { points: '12 5 19 12 12 19' }]
    ],
    dot: c(12, 12, 3),
    globe: [
      ['circle', { cx: 12, cy: 12, r: 10 }],
      ['line', { x1: 2, y1: 12, x2: 22, y2: 12 }],
      ['path', { d: 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 ' +
        '15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' }]
    ],
    lockOpen: [
      ['rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }],
      ['path', { d: 'M7 11V7a5 5 0 0 1 9.9-1' }]
    ]
  };

  function icon(name, size) {
    var key = name === null || name === undefined ? 'info' : String(name);
    var defs = ICONS[key] || ICONS.info;
    var n = Number(size);
    if (!Number.isFinite(n) || n <= 0) n = 18;
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(n));
    svg.setAttribute('height', String(n));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'air-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (var i = 0; i < defs.length; i++) {
      var item = defs[i];
      var node = document.createElementNS(SVG_NS, item[0]);
      var attrs = item[1] || {};
      Object.keys(attrs).forEach(function (ak) {
        node.setAttribute(ak, String(attrs[ak]));
      });
      svg.appendChild(node);
    }
    return svg;
  }

  function iconHTML(name, size) {
    var svg = icon(name, size);
    if (typeof svg.outerHTML === 'string') return svg.outerHTML;
    if (typeof XMLSerializer !== 'undefined') {
      return new XMLSerializer().serializeToString(svg);
    }
    var box = document.createElement('div');
    box.appendChild(svg);
    return box.innerHTML;
  }

  /* ------------------------------------------------------------------------
   * 格式化
   * ---------------------------------------------------------------------- */
  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function toDate(value) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
      return isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'string') {
      var trimmed = value.trim();
      if (trimmed === '') return null;
      if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
        var parsed = new Date(trimmed);
        return isNaN(parsed.getTime()) ? null : parsed;
      }
      value = trimmed;
    }
    var num = Number(value);
    if (!Number.isFinite(num)) return null;
    var d = new Date(num);
    return isNaN(d.getTime()) ? null : d;
  }

  function fmtTime(ms) {
    var d = toDate(ms);
    if (!d) return '—';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' +
      pad2(d.getSeconds());
  }

  function fmtDate(ms) {
    var d = toDate(ms);
    if (!d) return '—';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' +
      pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' +
      pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtAgo(ms) {
    var d = toDate(ms);
    if (!d) return '—';
    var diff = Date.now() - d.getTime();
    var future = diff < 0;
    var sec = Math.floor(Math.abs(diff) / 1000);
    var suffix = future ? '后' : '前';
    if (sec < 5) return future ? '即将' : '刚刚';
    if (sec < 60) return sec + ' 秒' + suffix;
    var min = Math.floor(sec / 60);
    if (min < 60) return min + ' 分钟' + suffix;
    var hour = Math.floor(min / 60);
    if (hour < 24) return hour + ' 小时' + suffix;
    var day = Math.floor(hour / 24);
    if (day < 30) return day + ' 天' + suffix;
    return fmtDate(ms);
  }

  function fmtNum(n) {
    if (n === null || n === undefined || n === '') return '—';
    var num = Number(n);
    if (!Number.isFinite(num)) return '—';
    if (Number.isInteger(num)) {
      return num.toLocaleString('en-US');
    }
    return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function fmtMicro(n) {
    if (n === null || n === undefined || n === '') return '—';
    var num = Number(n);
    if (!Number.isFinite(num)) return '—';
    var dollars = num / 1000000;
    var sign = dollars < 0 ? '-' : '';
    var abs = Math.abs(dollars);
    var text = abs.toLocaleString('en-US', {
      minimumFractionDigits: 4,
      maximumFractionDigits: 4
    });
    return sign + '$' + text;
  }

  function fmtBytes(n) {
    if (n === null || n === undefined || n === '') return '—';
    var num = Number(n);
    if (!Number.isFinite(num)) return '—';
    var units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    var sign = num < 0 ? '-' : '';
    var abs = Math.abs(num);
    var idx = 0;
    while (abs >= 1024 && idx < units.length - 1) {
      abs /= 1024;
      idx += 1;
    }
    if (idx === 0) return sign + Math.round(abs) + ' ' + units[idx];
    var digits = abs >= 100 ? 0 : (abs >= 10 ? 1 : 2);
    var fixed = parseFloat(abs.toFixed(digits));
    return sign + fixed + ' ' + units[idx];
  }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || ms === '') return '—';
    var num = Number(ms);
    if (!Number.isFinite(num)) return '—';
    var sign = num < 0 ? '-' : '';
    var abs = Math.abs(num);
    if (abs < 1000) return sign + Math.round(abs) + ' ms';
    var totalSec = Math.floor(abs / 1000);
    if (totalSec < 60) return sign + (abs / 1000).toFixed(1) + ' s';
    var sec = totalSec % 60;
    var totalMin = Math.floor(totalSec / 60);
    if (totalMin < 60) return sign + totalMin + ' 分 ' + sec + ' 秒';
    var min = totalMin % 60;
    var totalHour = Math.floor(totalMin / 60);
    if (totalHour < 24) return sign + totalHour + ' 小时 ' + min + ' 分';
    var hour = totalHour % 24;
    var day = Math.floor(totalHour / 24);
    return sign + day + ' 天 ' + hour + ' 小时';
  }

  function fmtMs(n) {
    if (n === null || n === undefined || n === '') return '—';
    var num = Number(n);
    if (!Number.isFinite(num)) return '—';
    var abs = Math.abs(num);
    if (abs < 1000) {
      if (abs < 100 && !Number.isInteger(num)) {
        return num.toFixed(2) + ' ms';
      }
      return Math.round(num) + ' ms';
    }
    if (abs < 60000) return (num / 1000).toFixed(2) + ' s';
    return fmtDuration(num);
  }

  function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/[&<>"']/g, function (ch) {
      if (ch === '&') return '&amp;';
      if (ch === '<') return '&lt;';
      if (ch === '>') return '&gt;';
      if (ch === '"') return '&quot;';
      return '&#39;';
    });
  }

  /* ------------------------------------------------------------------------
   * Toast
   * ---------------------------------------------------------------------- */
  function ensureToastRoot() {
    var root = document.getElementById('toast-root');
    if (!root) {
      root = h('div', {
        id: 'toast-root',
        class: 'toast-container position-fixed top-0 end-0 p-3'
      });
      (document.body || document.documentElement).appendChild(root);
    }
    return root;
  }

  function toast(msg, type, title) {
    var kind = String(type || 'info').toLowerCase();
    if (kind !== 'success' && kind !== 'warn' && kind !== 'error') {
      kind = 'info';
    }
    var labels = {
      info: '提示', success: '成功', warn: '警告', error: '错误'
    };
    var icons = {
      info: 'info', success: 'check', warn: 'alert', error: 'alert'
    };
    var delay = kind === 'error' ? 6500 : 4200;
    var root = ensureToastRoot();
    var titleText = title === null || title === undefined ?
      labels[kind] : String(title);
    if (titleText === '') titleText = labels[kind];

    var closeBtn = h('button', {
      type: 'button',
      class: 'btn-close',
      'data-bs-dismiss': 'toast',
      'aria-label': '关闭'
    });
    var el = h('div', {
      class: 'toast air-toast air-toast-' + kind,
      role: 'alert',
      'aria-live': kind === 'error' ? 'assertive' : 'polite',
      'aria-atomic': 'true'
    },
      h('div', { class: 'toast-header' },
        h('span', { class: 'air-toast-icon' }, icon(icons[kind], 16)),
        h('strong', { class: 'me-auto' }, titleText),
        closeBtn
      ),
      h('div', { class: 'toast-body' },
        msg === null || msg === undefined ? '' : String(msg))
    );
    root.appendChild(el);

    var removed = false;
    function remove() {
      if (removed) return;
      removed = true;
      if (el.parentNode) el.parentNode.removeChild(el);
    }

    var bsToast = null;
    var Bootstrap = window.bootstrap;
    if (Bootstrap && typeof Bootstrap.Toast === 'function') {
      try {
        bsToast = new Bootstrap.Toast(el, {
          autohide: true,
          delay: delay
        });
        el.addEventListener('hidden.bs.toast', remove, { once: true });
        closeBtn.addEventListener('click', function () {
          if (bsToast) {
            try { bsToast.hide(); } catch (e) { remove(); }
          } else {
            remove();
          }
        });
        bsToast.show();
        window.setTimeout(function () {
          if (!removed) remove();
        }, delay + 1200);
        return el;
      } catch (e) {
        bsToast = null;
      }
    }

    /* 无 Bootstrap 时的退路：固定容器内直接显示 */
    el.classList.add('show');
    closeBtn.addEventListener('click', function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      remove();
    });
    window.setTimeout(remove, delay);
    return el;
  }

  /* ------------------------------------------------------------------------
   * Modal / Confirm
   * ---------------------------------------------------------------------- */
  function ensureModalRoot() {
    var root = document.getElementById('modal-root');
    if (!root) {
      root = h('div', { id: 'modal-root' });
      (document.body || document.documentElement).appendChild(root);
    }
    return root;
  }

  function modal(opts) {
    opts = opts || {};
    var root = ensureModalRoot();
    var titleId = nextId('modal-title');
    var titleText = opts.title === null || opts.title === undefined ?
      '' : String(opts.title);
    var titleEl = h('h5', { class: 'modal-title', id: titleId },
      titleText);
    var closeBtn = h('button', {
      type: 'button',
      class: 'btn-close',
      'data-bs-dismiss': 'modal',
      'aria-label': '关闭'
    });

    var bodyEl = h('div', { class: 'modal-body' });
    if (opts.body !== null && opts.body !== undefined) {
      if (isNode(opts.body) || Array.isArray(opts.body)) {
        appendContent(bodyEl, opts.body);
      } else {
        /* 契约：字符串 body 按调用方声明的可信静态 HTML 处理 */
        bodyEl.innerHTML = String(opts.body);
      }
    }

    var sizeCls = '';
    if (opts.size) {
      sizeCls = String(opts.size).trim();
      if (sizeCls && !/^modal-/.test(sizeCls)) {
        sizeCls = 'modal-' + sizeCls;
      }
    }
    var dialogCls = 'modal-dialog modal-dialog-centered' +
      (sizeCls ? ' ' + sizeCls : '');

    var modalEl = h('div', {
      class: 'modal fade',
      tabindex: '-1',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
      'aria-hidden': 'true'
    },
      h('div', { class: dialogCls },
        h('div', { class: 'modal-content air-modal' },
          h('div', { class: 'modal-header' }, titleEl, closeBtn),
          bodyEl,
          opts.footer === null || opts.footer === undefined ? null :
            h('div', { class: 'modal-footer' }, opts.footer)
        )
      )
    );
    root.appendChild(modalEl);

    var closed = false;
    var onCloseCalled = false;
    var bsModal = null;
    var backdropEl = null;
    var escHandler = null;
    var bodyHadOpen = false;

    function cleanupFallback() {
      if (backdropEl && backdropEl.parentNode) {
        backdropEl.parentNode.removeChild(backdropEl);
      }
      backdropEl = null;
      if (escHandler) {
        document.removeEventListener('keydown', escHandler);
        escHandler = null;
      }
      if (bodyHadOpen) {
        document.body.classList.remove('modal-open');
        bodyHadOpen = false;
      }
    }

    function finish() {
      if (closed) return;
      closed = true;
      cleanupFallback();
      if (modalEl.parentNode) modalEl.parentNode.removeChild(modalEl);
      if (typeof opts.onClose === 'function' && !onCloseCalled) {
        onCloseCalled = true;
        try { opts.onClose(); } catch (e) { /* 回调异常不影响清理 */ }
      }
    }

    function showFallback() {
      modalEl.classList.add('show');
      modalEl.style.display = 'block';
      modalEl.removeAttribute('aria-hidden');
      bodyHadOpen = !document.body.classList.contains('modal-open');
      document.body.classList.add('modal-open');
      backdropEl = h('div', { class: 'modal-backdrop fade show' });
      backdropEl.addEventListener('click', function () { close(); });
      (document.body || document.documentElement).appendChild(backdropEl);
      escHandler = function (ev) {
        if (ev && ev.key === 'Escape') close();
      };
      document.addEventListener('keydown', escHandler);
    }

    function close() {
      if (closed) return;
      if (bsModal) {
        try {
          bsModal.hide();
          window.setTimeout(finish, 600);
        } catch (e) {
          finish();
        }
      } else {
        finish();
      }
    }

    var Bootstrap = window.bootstrap;
    if (Bootstrap && typeof Bootstrap.Modal === 'function') {
      try {
        bsModal = new Bootstrap.Modal(modalEl, {
          backdrop: true,
          keyboard: true,
          focus: true
        });
        modalEl.addEventListener('hidden.bs.modal', finish, { once: true });
        bsModal.show();
      } catch (e) {
        bsModal = null;
        showFallback();
      }
    } else {
      showFallback();
    }

    return { el: modalEl, bodyEl: bodyEl, close: close };
  }

  function confirm(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var settled = false;
      var m = null;
      function done(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      var variant = opts.variant === 'danger' ? 'danger' : 'primary';
      var cancelBtn = h('button', {
        type: 'button',
        class: 'btn air-btn-ghost'
      }, opts.cancelText || '取消');
      var okBtn = h('button', {
        type: 'button',
        class: variant === 'danger' ? 'btn btn-danger' : 'btn air-btn-primary'
      }, opts.confirmText || '确定');
      cancelBtn.addEventListener('click', function () {
        done(false);
        if (m) m.close();
      });
      okBtn.addEventListener('click', function () {
        done(true);
        if (m) m.close();
      });
      var messageNode;
      if (isNode(opts.message)) {
        messageNode = opts.message;
      } else {
        messageNode = h('div', { class: 'air-confirm-msg' },
          opts.message === null || opts.message === undefined ?
            '' : String(opts.message));
      }
      m = modal({
        title: opts.title || '确认',
        body: messageNode,
        footer: [cancelBtn, okBtn],
        size: 'sm',
        onClose: function () { done(false); }
      });
    });
  }

  /* ------------------------------------------------------------------------
   * Copy
   * ---------------------------------------------------------------------- */
  function fallbackCopy(value) {
    var ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    var ok = false;
    var parent = document.body || document.documentElement;
    try {
      parent.appendChild(ta);
      ta.focus();
      ta.select();
      if (typeof ta.setSelectionRange === 'function') {
        ta.setSelectionRange(0, ta.value.length);
      }
      if (typeof document.execCommand === 'function') {
        ok = document.execCommand('copy');
      }
    } catch (e) {
      ok = false;
    } finally {
      if (ta.parentNode) ta.parentNode.removeChild(ta);
    }
    return ok;
  }

  function copy(text, okMsg) {
    var value = text === null || text === undefined ? '' : String(text);
    var okText = okMsg || '已复制到剪贴板';
    function success() {
      toast(okText, 'success');
      return true;
    }
    function failure() {
      toast('复制失败，请手动选择文本复制', 'error');
      return false;
    }
    function fallback() {
      return fallbackCopy(value) ? success() : failure();
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(value).then(success,
          function () { return fallback(); });
      }
    } catch (e) {
      /* 落到同步回退路径 */
    }
    return Promise.resolve(fallback());
  }

  /* ------------------------------------------------------------------------
   * jsonView：安全语法高亮，所有内容走 DOM 节点/文本节点
   * ---------------------------------------------------------------------- */
  var JSON_MAX_CHARS = 200000;
  var JSON_MAX_DEPTH = 24;
  var JSON_MAX_STR = 2000;

  function jsonView(value) {
    var pre = h('pre', { class: 'air-json' });
    var used = 0;
    var truncated = false;
    var seen = new WeakSet();

    function appendText(text, cls) {
      if (cls) {
        pre.appendChild(h('span', { class: cls }, text));
      } else {
        pre.appendChild(document.createTextNode(text));
      }
    }

    function add(text, cls) {
      if (truncated) return;
      var str = String(text);
      if (used + str.length > JSON_MAX_CHARS) {
        truncated = true;
        var room = Math.max(0, JSON_MAX_CHARS - used);
        var head = str.slice(0, room);
        if (head) {
          used += head.length;
          appendText(head, cls);
        }
        appendText('\n… (内容过长，已截断)', null);
        return;
      }
      used += str.length;
      appendText(str, cls);
    }

    function indent(depth) {
      return '\n' + new Array(depth + 1).join('  ');
    }

    function write(v, depth) {
      if (truncated) return;
      if (v === null) {
        add('null', 'j-null');
        return;
      }
      var type = typeof v;
      if (type === 'undefined') {
        add('undefined', 'j-null');
        return;
      }
      if (type === 'string') {
        var s = v;
        if (s.length > JSON_MAX_STR) {
          s = s.slice(0, JSON_MAX_STR) + '…';
        }
        add(JSON.stringify(s), 'j-str');
        return;
      }
      if (type === 'number') {
        if (Number.isFinite(v)) {
          add(String(v), 'j-num');
        } else {
          add('null', 'j-null');
        }
        return;
      }
      if (type === 'bigint') {
        add(String(v) + 'n', 'j-num');
        return;
      }
      if (type === 'boolean') {
        add(v ? 'true' : 'false', 'j-bool');
        return;
      }
      if (type === 'function' || type === 'symbol') {
        add(String(v), 'j-null');
        return;
      }
      if (depth > JSON_MAX_DEPTH) {
        add('"…"', 'j-null');
        return;
      }
      if (seen.has(v)) {
        add('"[Circular]"', 'j-null');
        return;
      }
      seen.add(v);
      try {
        if (Array.isArray(v)) {
          if (v.length === 0) {
            add('[]');
            return;
          }
          add('[');
          for (var i = 0; i < v.length; i++) {
            if (truncated) break;
            if (i > 0) add(',');
            add(indent(depth + 1));
            write(v[i], depth + 1);
          }
          if (!truncated) {
            add(indent(depth));
            add(']');
          }
          return;
        }
        if (typeof v.toJSON === 'function') {
          var converted = v.toJSON();
          if (converted !== v) {
            write(converted, depth);
          } else {
            add('{}');
          }
          return;
        }
        var keys = Object.keys(v);
        if (keys.length === 0) {
          add('{}');
          return;
        }
        add('{');
        for (var k = 0; k < keys.length; k++) {
          if (truncated) break;
          var key = keys[k];
          if (k > 0) add(',');
          add(indent(depth + 1));
          var keyText = key.length > 200 ? key.slice(0, 200) + '…' : key;
          add(JSON.stringify(keyText), 'j-key');
          add(': ');
          write(v[key], depth + 1);
        }
        if (!truncated) {
          add(indent(depth));
          add('}');
        }
      } finally {
        seen.delete(v);
      }
    }

    write(value, 0);
    return pre;
  }

  /* ------------------------------------------------------------------------
   * 常用展示块
   * ---------------------------------------------------------------------- */
  function emptyState(opts) {
    opts = opts || {};
    var box = h('div', { class: 'air-empty' });
    box.appendChild(h('div', { class: 'air-empty-icon' },
      icon(opts.icon || 'info', 26)));
    if (opts.title !== null && opts.title !== undefined &&
      opts.title !== '') {
      box.appendChild(h('div', { class: 'air-empty-title' },
        String(opts.title)));
    }
    if (opts.text !== null && opts.text !== undefined && opts.text !== '') {
      box.appendChild(h('div', { class: 'air-empty-text' },
        String(opts.text)));
    }
    if (opts.action !== null && opts.action !== undefined &&
      opts.action !== '') {
      box.appendChild(h('div', { class: 'air-empty-action' }, opts.action));
    }
    return box;
  }

  function badge(text, variant) {
    var allowed = {
      ok: 1, warn: 1, err: 1, info: 1, accent: 1, muted: 1
    };
    var aliases = {
      success: 'ok', warning: 'warn', danger: 'err', error: 'err',
      primary: 'accent', secondary: 'muted', neutral: 'muted'
    };
    var key = String(variant || 'muted').toLowerCase();
    if (aliases[key]) key = aliases[key];
    if (!allowed[key]) key = 'muted';
    return h('span', { class: 'badge air-badge air-badge-' + key },
      text === null || text === undefined ? '' : String(text));
  }

  function alertBox(text, variant, title) {
    var v = String(variant || 'info');
    var bsMap = {
      ok: 'success', success: 'success',
      warn: 'warning', warning: 'warning',
      err: 'danger', error: 'danger', danger: 'danger',
      info: 'info', accent: 'info',
      muted: 'secondary', secondary: 'secondary'
    };
    var iconMap = {
      success: 'check', warning: 'alert', danger: 'alert',
      info: 'info', secondary: 'info'
    };
    var bs = bsMap[v] || 'info';
    var box = h('div', {
      class: 'alert air-alert alert-' + bs,
      role: 'alert'
    });
    box.appendChild(h('span', { class: 'air-alert-icon' },
      icon(iconMap[bs] || 'info', 18)));
    var body = h('div', { class: 'air-alert-body' });
    if (title !== null && title !== undefined && title !== '') {
      body.appendChild(h('div', { class: 'air-alert-title' },
        String(title)));
    }
    appendContent(body, text === null || text === undefined ? '' : text);
    box.appendChild(body);
    return box;
  }

  function loadingBlock(text) {
    return h('div', {
      class: 'air-loading',
      role: 'status',
      'aria-live': 'polite'
    },
      h('span', {
        class: 'spinner-border spinner-border-sm',
        'aria-hidden': 'true'
      }),
      h('span', {}, text === null || text === undefined ?
        '加载中…' : String(text))
    );
  }

  /* ------------------------------------------------------------------------
   * field：Bootstrap 表单组
   * ---------------------------------------------------------------------- */
  function field(opts) {
    opts = opts || {};
    var type = String(opts.type || 'text').toLowerCase();
    var name = opts.name === null || opts.name === undefined ?
      '' : String(opts.name);
    var safeName = name.replace(/[^a-zA-Z0-9_-]/g, '') ||
      type.replace(/[^a-zA-Z0-9_-]/g, '') || 'field';
    var id = opts.id ? String(opts.id) : nextId(safeName);
    var wrap = h('div', { class: 'mb-3 air-field' });
    var required = toBool(opts.required);
    var disabled = toBool(opts.disabled);
    var label = opts.label === null || opts.label === undefined ?
      '' : String(opts.label);
    var input;

    function makeLabel(cls) {
      var lab = h('label', { class: cls, for: id }, label);
      if (required) {
        lab.appendChild(h('span', {
          class: 'text-danger ms-1',
          'aria-hidden': 'true'
        }, '*'));
      }
      return lab;
    }

    if (type === 'checkbox') {
      input = h('input', {
        type: 'checkbox',
        class: 'form-check-input',
        id: id,
        name: name || id,
        checked: toBool(opts.value),
        disabled: disabled,
        required: required
      });
      var checkLabel = makeLabel('form-check-label');
      wrap.appendChild(h('div', { class: 'form-check' },
        input, checkLabel));
    } else if (type === 'select') {
      input = h('select', {
        class: 'form-select',
        id: id,
        name: name || id,
        disabled: disabled,
        required: required
      });
      var options = Array.isArray(opts.options) ? opts.options : [];
      for (var i = 0; i < options.length; i++) {
        var opt = options[i];
        var optValue;
        var optLabel;
        if (opt && typeof opt === 'object') {
          optValue = opt.value;
          optLabel = opt.label !== null && opt.label !== undefined ?
            opt.label : optValue;
        } else {
          optValue = opt;
          optLabel = opt;
        }
        var optionEl = h('option', {
          value: optValue === null || optValue === undefined ?
            '' : String(optValue)
        }, optLabel === null || optLabel === undefined ?
          '' : String(optLabel));
        if (opt && typeof opt === 'object' && toBool(opt.disabled)) {
          optionEl.disabled = true;
        }
        input.appendChild(optionEl);
      }
      if (opts.value !== null && opts.value !== undefined) {
        input.value = String(opts.value);
      }
      if (label) wrap.appendChild(makeLabel('form-label'));
      wrap.appendChild(input);
    } else if (type === 'textarea' || type === 'json') {
      var rows = Number(opts.rows);
      if (!Number.isFinite(rows) || rows <= 0) {
        rows = type === 'json' ? 4 : 3;
      }
      var val = opts.value;
      if (type === 'json' && val !== null && val !== undefined &&
        typeof val !== 'string') {
        try {
          val = JSON.stringify(val, null, 2);
        } catch (e) {
          val = String(val);
        }
      }
      input = h('textarea', {
        class: type === 'json' ?
          'form-control air-input-mono' : 'form-control',
        id: id,
        name: name || id,
        rows: rows,
        placeholder: opts.placeholder === null ||
          opts.placeholder === undefined ? null :
          String(opts.placeholder),
        disabled: disabled,
        required: required,
        spellcheck: type === 'json' ? 'false' : null
      });
      input.value = val === null || val === undefined ? '' : String(val);
      if (label) wrap.appendChild(makeLabel('form-label'));
      wrap.appendChild(input);
    } else {
      var inputType = type;
      var knownTypes = {
        text: 1, password: 1, number: 1, email: 1, search: 1, url: 1,
        tel: 1, date: 1, time: 1, 'datetime-local': 1, hidden: 1,
        range: 1, color: 1
      };
      if (!knownTypes[inputType]) inputType = 'text';
      var attrs = {
        type: inputType,
        class: 'form-control' +
          (inputType === 'number' ? ' air-input-mono' : ''),
        id: id,
        name: name || id,
        placeholder: opts.placeholder === null ||
          opts.placeholder === undefined ? null :
          String(opts.placeholder),
        disabled: disabled,
        required: required
      };
      if (opts.min !== null && opts.min !== undefined) {
        attrs.min = String(opts.min);
      }
      if (opts.max !== null && opts.max !== undefined) {
        attrs.max = String(opts.max);
      }
      if (opts.step !== null && opts.step !== undefined) {
        attrs.step = String(opts.step);
      }
      if (opts.autocomplete !== null &&
        opts.autocomplete !== undefined) {
        attrs.autocomplete = String(opts.autocomplete);
      }
      input = h('input', attrs);
      if (opts.value !== null && opts.value !== undefined) {
        input.value = String(opts.value);
      }
      if (label) wrap.appendChild(makeLabel('form-label'));
      wrap.appendChild(input);
    }

    if (opts.hint !== null && opts.hint !== undefined && opts.hint !== '') {
      var hintEl = h('div', { class: 'form-text air-hint' });
      appendContent(hintEl, opts.hint);
      wrap.appendChild(hintEl);
    }
    return { wrap: wrap, input: input };
  }

  /* ------------------------------------------------------------------------
   * 导出
   * ---------------------------------------------------------------------- */
  window.AirDOM = {
    h: h,
    qs: qs,
    qsa: qsa,
    clear: clear,
    icon: icon,
    iconHTML: iconHTML,
    fmtTime: fmtTime,
    fmtDate: fmtDate,
    fmtAgo: fmtAgo,
    fmtNum: fmtNum,
    fmtMicro: fmtMicro,
    fmtBytes: fmtBytes,
    fmtDuration: fmtDuration,
    fmtMs: fmtMs,
    esc: esc,
    toast: toast,
    confirm: confirm,
    modal: modal,
    copy: copy,
    jsonView: jsonView,
    emptyState: emptyState,
    badge: badge,
    alertBox: alertBox,
    loadingBlock: loadingBlock,
    field: field
  };
})();
