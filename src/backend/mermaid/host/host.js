// mermaid 宿主脚本（QuickJS-ng 专用）：进程内独立 JSRuntime 的引导层。
// 结构沿用 pr_qml_ui_lab lab/mermaid-upstream scripts/bootstrap-quickjs.js 的
// 已验收骨架（Node 兼容垫 + happy-dom 窗口 + getBBox 注入 + SVG 扁平化），
// 资源读取改为 qrc（__hostRead），渲染入口改为 __hostRender/__hostPoll。
//
// 宿主能力由 C++ 注入：__hostRead(qrc 路径) / __hostLog / __hostNow /
// __hostMeasureText(text, px, bold, family) / __hostQtVersion。
// 渲染协议：__hostRender(id, source, dark) 入队（mermaid.render 是
// Promise，走 microtask）；C++ 跑完 pending job 后调 __hostPoll() 取走
// 全部完成结果（[{id, svg, width, height, error, ms}]）。
(function () {
  "use strict";

  var read = globalThis.__hostRead;
  var log = globalThis.__hostLog;
  var now = globalThis.__hostNow;
  var measureText = globalThis.__hostMeasureText;

  var __hostT0 = now();

  // ---- atob/btoa（mermaid 依赖路径里用于 stub 探测，Base64 手写实现）----
  var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  function base64Decode(s) {
    var out = "", i = 0, c1, c2, c3, c4;
    s = String(s).replace(/[^A-Za-z0-9+/=]/g, "");
    while (i < s.length) {
      c1 = B64_CHARS.indexOf(s.charAt(i++));
      c2 = B64_CHARS.indexOf(s.charAt(i++));
      c3 = B64_CHARS.indexOf(s.charAt(i++));
      c4 = B64_CHARS.indexOf(s.charAt(i++));
      out += String.fromCharCode((c1 << 2) | (c2 >> 4));
      if (c3 !== 64 && c3 !== -1) out += String.fromCharCode(((c2 & 15) << 4) | (c3 >> 2));
      if (c4 !== 64 && c4 !== -1) out += String.fromCharCode(((c3 & 3) << 6) | c4);
    }
    return out;
  }
  function base64Encode(s) {
    var out = "", i = 0, c1, c2, c3;
    s = String(s);
    while (i < s.length) {
      c1 = s.charCodeAt(i++);
      c2 = s.charCodeAt(i++);
      c3 = s.charCodeAt(i++);
      out += B64_CHARS.charAt(c1 >> 2) + B64_CHARS.charAt(((c1 & 3) << 4) | (c2 >> 4))
        + (isNaN(c2) ? "=" : B64_CHARS.charAt(((c2 & 15) << 2) | (c3 >> 6)))
        + (isNaN(c3) ? "=" : B64_CHARS.charAt(c3 & 63));
    }
    return out;
  }
  globalThis.atob = base64Decode;
  globalThis.btoa = base64Encode;
  if (!Error.captureStackTrace) Error.captureStackTrace = function () {};
  globalThis.process = {
    env: {}, platform: "darwin", versions: {}, browser: true,
    nextTick: function (f) { Promise.resolve().then(f); }
  };

  function utf8Encode(s) {
    var out = [], i, c;
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }
  function utf8Decode(bytes) {
    var s = "", i = 0, c;
    while (i < bytes.length) {
      c = bytes[i++];
      if (c < 0x80) s += String.fromCharCode(c);
      else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (bytes[i++] & 63));
      else if (c < 0xf0) s += String.fromCharCode(((c & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
      else s += "?";
    }
    return s;
  }

  function Buf(bytes) {
    this.bytes = bytes;
    this.length = bytes.length;
    this.byteLength = bytes.length;
    this.isBuffer = true;
  }
  Buf.prototype.toString = function (enc) {
    if (enc === "base64") return base64Encode(String.fromCharCode.apply(null, this.bytes));
    if (enc === "hex") return Array.prototype.map.call(this.bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    return utf8Decode(this.bytes);
  };
  Buf.prototype.slice = function (a, b) { return new Buf(this.bytes.slice(a, b)); };
  var BufferShim = {
    from: function (input, enc) {
      if (input instanceof Buf) return input;
      if (typeof input === "string") {
        if (enc === "base64") {
          var bin = base64Decode(input), arr = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          return new Buf(arr);
        }
        return new Buf(utf8Encode(input));
      }
      if (input instanceof Uint8Array) return new Buf(new Uint8Array(input));
      if (input && input.buffer) return new Buf(new Uint8Array(input.buffer));
      return new Buf(new Uint8Array(input || []));
    },
    alloc: function (n, fill) { var a = new Uint8Array(n); if (fill) a.fill(fill); return new Buf(a); },
    isBuffer: function (v) { return !!v && v.isBuffer === true; },
    concat: function (list) {
      var total = 0, i;
      for (i = 0; i < list.length; i++) total += list[i].length;
      var out = new Uint8Array(total), off = 0;
      for (i = 0; i < list.length; i++) { out.set(list[i].bytes, off); off += list[i].length; }
      return new Buf(out);
    }
  };
  BufferShim.Buffer = BufferShim;
  BufferShim.default = BufferShim;
  globalThis.Buffer = BufferShim;
  function TextEncoderShim() { this.encoding = "utf-8"; }
  TextEncoderShim.prototype.encode = function (s) { return utf8Encode(String(s)); };
  function TextDecoderShim() { this.encoding = "utf-8"; }
  TextDecoderShim.prototype.decode = function (b) { return utf8Decode(b instanceof Uint8Array ? b : new Uint8Array(b)); };
  globalThis.TextEncoder = TextEncoderShim;
  globalThis.TextDecoder = TextDecoderShim;

  function URLSearchParamsShim(init) {
    this.map = {};
    if (typeof init === "string") {
      init.replace(/^\?/, "").split("&").forEach(function (pair) {
        if (!pair) return;
        var i = pair.indexOf("=");
        var k = decodeURIComponent(i < 0 ? pair : pair.slice(0, i));
        var v = decodeURIComponent(i < 0 ? "" : pair.slice(i + 1));
        this.map[k] = v;
      }, this);
    }
  }
  URLSearchParamsShim.prototype.get = function (k) { return Object.prototype.hasOwnProperty.call(this.map, k) ? this.map[k] : null; };
  URLSearchParamsShim.prototype.set = function (k, v) { this.map[k] = String(v); };
  URLSearchParamsShim.prototype.append = function (k, v) { this.map[k] = String(v); };
  URLSearchParamsShim.prototype.has = function (k) { return Object.prototype.hasOwnProperty.call(this.map, k); };
  URLSearchParamsShim.prototype.toString = function () {
    return Object.keys(this.map).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(this.map[k]); }, this).join("&");
  };
  function URLShim(input, base) {
    var s = String(input);
    if (base && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) s = String(base).replace(/\/?$/, "/") + s.replace(/^\//, "");
    this.href = s;
    var m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/);
    this.protocol = m && m[1] ? m[1] : "";
    this.host = m ? m[2] : "";
    this.pathname = m ? m[3] : s;
    this.search = m && m[4] ? m[4] : "";
    this.hash = m && m[5] ? m[5] : "";
    this.searchParams = new URLSearchParamsShim(this.search);
  }
  URLShim.prototype.toString = function () { return this.href; };
  globalThis.URL = URLShim;
  globalThis.URLSearchParams = URLSearchParamsShim;

  globalThis.performance = { now: function () { return now(); } };
  globalThis.queueMicrotask = function (fn) { Promise.resolve().then(fn); };
  globalThis.setTimeout = function (fn) { var args = Array.prototype.slice.call(arguments, 2); Promise.resolve().then(function () { fn.apply(null, args); }); return 0; };
  globalThis.clearTimeout = function () {};
  globalThis.setImmediate = function (fn) { var args = Array.prototype.slice.call(arguments, 1); Promise.resolve().then(function () { fn.apply(null, args); }); return 0; };
  globalThis.clearImmediate = function () {};
  globalThis.setInterval = function (fn) { return globalThis.setTimeout(fn); };
  globalThis.clearInterval = function () {};
  globalThis.requestAnimationFrame = function (fn) { globalThis.setTimeout(function () { fn(now()); }); return 0; };
  globalThis.cancelAnimationFrame = function () {};
  function hashStub() { return { update: function () { return this; }, digest: function () { return "0000000000000000000000000000000000000000"; }, copy: function () { return this; } }; }
  globalThis.crypto = {
    randomUUID: function () { var s = ""; for (var i = 0; i < 32; i++) s += "0123456789abcdef".charAt(Math.floor(Math.random() * 16)); return s.slice(0, 8) + "-" + s.slice(8, 12) + "-" + s.slice(12, 16) + "-" + s.slice(16, 20) + "-" + s.slice(20); },
    getRandomValues: function (a) { for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); return a; },
    randomBytes: function (n) { return BufferShim.alloc(n); },
    randomFillSync: function (b) { return b; },
    createHash: hashStub
  };
  globalThis.structuredClone = function (v) { return JSON.parse(JSON.stringify(v)); };

  function EventEmitter() {}
  EventEmitter.prototype.on = function () { return this; };
  EventEmitter.prototype.once = function () { return this; };
  EventEmitter.prototype.emit = function () { return false; };
  EventEmitter.prototype.removeListener = function () { return this; };
  EventEmitter.EventEmitter = EventEmitter;
  EventEmitter.default = EventEmitter;

  var stubs = {
    url: { URL: URLShim, URLSearchParams: URLSearchParamsShim, parse: function (s) { var u = new URLShim(s); return { protocol: u.protocol, host: u.host, pathname: u.pathname, query: u.search }; }, format: function (u) { return u.href || ""; }, resolve: function (a) { return a; }, fileURLToPath: function (u) { return String(u).replace(/^file:\/\//, ""); }, pathToFileURL: function (p) { return { href: "file://" + p }; } },
    buffer: { Buffer: BufferShim },
    "stream/web": { ReadableStream: function ReadableStream() { this.getReader = function () { return { read: function () { return Promise.resolve({ done: true }); } }; }; } },
    vm: { Script: function Script() { this.runInContext = function () { return undefined; }; }, createContext: function (o) { return o; }, isContext: function () { return true; }, runInContext: function () { return undefined; }, runInNewContext: function () { return undefined; } },
    crypto: globalThis.crypto,
    fs: { readFileSync: function () { return new Uint8Array(0); }, existsSync: function () { return false; }, statSync: function () { throw new Error("ENOENT"); }, promises: {} },
    path: { sep: "/", join: function () { return Array.prototype.filter.call(arguments, Boolean).join("/").replace(/\/+/g, "/"); }, resolve: function () { return Array.prototype.join.call(arguments, "/"); }, basename: function (p) { return String(p).split("/").pop(); }, dirname: function (p) { var a = String(p).split("/"); a.pop(); return a.join("/") || "."; }, extname: function (p) { var m = String(p).match(/\.[^./]+$/); return m ? m[0] : ""; } },
    events: EventEmitter,
    util: { promisify: function (f) { return f; }, inspect: function (v) { return String(v); }, format: function () { return Array.prototype.join.call(arguments, " "); }, types: { isUint8Array: function (v) { return v instanceof Uint8Array; }, isArrayBuffer: function (v) { return v instanceof ArrayBuffer; } } },
    stream: (function () {
      function S() { this.destroyed = false; }
      S.prototype.on = function () { return this; }; S.prototype.once = function () { return this; }; S.prototype.emit = function () { return false; };
      S.prototype.pipe = function () { return this; }; S.prototype.destroy = function () { this.destroyed = true; }; S.prototype.write = function () { return true; }; S.prototype.end = function () {};
      return { Duplex: S, Readable: S, Writable: S, PassThrough: S };
    })(),
    http: { request: function () { throw new Error("http not available"); }, Agent: function () {} },
    https: { request: function () { throw new Error("https not available"); }, Agent: function () {} },
    net: { Socket: function () {}, isIP: function () { return 0; } },
    tls: {},
    zlib: { gzipSync: function (b) { return b; }, inflateSync: function (b) { return b; }, brotliCompressSync: function (b) { return b; } },
    child_process: { spawn: function () { throw new Error("child_process not available"); }, execSync: function () { throw new Error("child_process not available"); } },
    querystring: { parse: function () { return {}; }, stringify: function () { return ""; } },
    "perf_hooks": { performance: globalThis.performance },
    ws: { WebSocket: function () {} },
    "node:url": null, "node:net": null, "node:perf_hooks": null, "node:module": null
  };
  stubs["node:url"] = stubs.url;
  stubs["node:net"] = stubs.net;
  stubs["node:perf_hooks"] = stubs["perf_hooks"];
  stubs["node:module"] = { createRequire: function () { return globalThis.__hostRequire; } };
  globalThis.__hostRequire = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    log("MISSING REQUIRE: " + id);
    return {};
  };
  // 打包版 happy.sandbox 内部硬编码 __labRequire（lab 时代命名），别名兼容
  globalThis.__labRequire = globalThis.__hostRequire;

  // ---- happy-dom（打包版 sandbox，导出 __labCreateWindow——打包入口
  // 脚本沿 lab 时代的命名，宿主别名校正而非改打包产物）----
  (0, eval)(read("qrc:///mermaid/vendor/happy.sandbox.js"));
  var createWindow = globalThis.__hostCreateWindow || globalThis.__labCreateWindow;
  var win = createWindow("https://steer.local/");
  var builtins = ["Object","Function","Array","String","Number","Boolean","Symbol","Error","EvalError","RangeError","ReferenceError","SyntaxError","TypeError","URIError","Map","Set","WeakMap","WeakSet","Promise","JSON","Math","Date","RegExp","ArrayBuffer","DataView","Uint8Array","Int8Array","Uint16Array","Int16Array","Uint32Array","Int32Array","Float32Array","Float64Array","BigInt","BigInt64Array","BigUint64Array","Proxy","Reflect","Intl","parseInt","parseFloat","isNaN","isFinite","decodeURI","encodeURI","decodeURIComponent","encodeURIComponent"];
  for (var bi = 0; bi < builtins.length; bi++) {
    var bn = builtins[bi];
    try { if (globalThis[bn] !== undefined) win[bn] = globalThis[bn]; } catch (be) {}
  }
  try { win.globalThis = win; win.self = win; win.top = win; win.parent = win; } catch (be2) {}
  globalThis.window = win;
  globalThis.document = win.document;
  globalThis.self = win;
  globalThis.navigator = win.navigator;
  globalThis.location = win.location;
  for (var key in win) {
    if (!(key in globalThis)) {
      try { globalThis[key] = win[key]; } catch (e2) {}
    }
  }
  var explicit = ["CSSStyleSheet","DOMParser","XMLSerializer","Element","Node","HTMLElement","SVGElement","SVGSVGElement","getComputedStyle","MutationObserver","ResizeObserver","TextEncoder","TextDecoder"];
  for (var i2 = 0; i2 < explicit.length; i2++) {
    var k2 = explicit[i2];
    if (win[k2] !== undefined) { try { globalThis[k2] = win[k2]; } catch (e3) {} }
  }
  if (win.document.fonts && !win.document.fonts.ready) win.document.fonts.ready = Promise.resolve();

  // ---- getBBox / getComputedTextLength：宿主 QFontMetricsF 度量注入 ----
  function bboxOf(el) {
    var tag = (el.tagName || "").toLowerCase();
    var text = el.textContent || "";
    if (tag === "text" || tag === "tspan" || tag === "textpath") {
      var fs = parseFloat(el.getAttribute("font-size") || (el.style && el.style.fontSize) || "") || 16;
      var fw = String(el.getAttribute("font-weight") || (el.style && el.style.fontWeight) || "");
      var family = el.getAttribute("font-family") || (el.style && el.style.fontFamily) || "";
      family = family.split(",")[0].replace(/['"]/g, "").trim();
      var m = measureText(text, fs, /bold|[6-9]00/.test(fw) ? 1 : 0, family);
      var tx = parseFloat(el.getAttribute("x") || 0);
      var ty = parseFloat(el.getAttribute("y") || 0);
      var anchor = el.getAttribute("text-anchor") || "";
      if (anchor === "middle") tx -= m.width / 2;
      if (anchor === "end") tx -= m.width;
      return { x: tx, y: ty - m.height * 0.8, width: m.width, height: m.height };
    }
    if (tag === "rect" || tag === "image" || tag === "foreignobject") {
      return { x: parseFloat(el.getAttribute("x") || 0), y: parseFloat(el.getAttribute("y") || 0), width: parseFloat(el.getAttribute("width") || 0), height: parseFloat(el.getAttribute("height") || 0) };
    }
    if (tag === "circle" || tag === "ellipse") {
      var r = parseFloat(el.getAttribute("r") || el.getAttribute("rx") || 0);
      return { x: -r, y: -r, width: r * 2, height: r * 2 };
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var kids = el.children || [];
    var tf = String(el.getAttribute("transform") || "");
    var tm = tf.match(/translate\(\s*([-\d.]+)[ ,]+([-\d.]+)/);
    var ox = tm ? parseFloat(tm[1]) : 0, oy = tm ? parseFloat(tm[2]) : 0;
    for (var i = 0; i < kids.length; i++) {
      var b = bboxOf(kids[i]);
      if (!b || !isFinite(b.width) || b.width < 0) continue;
      minX = Math.min(minX, b.x + ox); minY = Math.min(minY, b.y + oy);
      maxX = Math.max(maxX, b.x + b.width + ox); maxY = Math.max(maxY, b.y + b.height + oy);
    }
    if (!isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }
  var svgProto = win.SVGElement.prototype;
  var graphicsProto = win.SVGGraphicsElement ? win.SVGGraphicsElement.prototype : null;
  var protos = [svgProto, graphicsProto, win.SVGTextElement ? win.SVGTextElement.prototype : null];
  for (var pi = 0; pi < protos.length; pi++) {
    var pr = protos[pi];
    if (!pr) continue;
    Object.defineProperty(pr, "getBBox", { value: function () { return bboxOf(this); }, configurable: true, writable: true });
    Object.defineProperty(pr, "getComputedTextLength", { value: function () { return bboxOf(this).width; }, configurable: true, writable: true });
    Object.defineProperty(pr, "getSubStringLength", { value: function (a, n) { return measureText(String(this.textContent || "").substr(a, n), 16, 0, "").width; }, configurable: true, writable: true });
  }

  // ---- SVG 扁平化（lab flatten-svg.js 移植）----
  // QtSvg 对 <tspan> 相对定位与 <foreignObject> 语义不全：把二者拍平成
  // 独立 <text>；stroke-dasharray 负值（QtSvg 解析失败）一并消毒。
  function decodeEntities(s) {
    return String(s)
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  }
  function escapeXml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function parseAttrs(tag) {
    var out = {}, re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([^"]*)"/g, m;
    while ((m = re.exec(tag))) out[m[1].toLowerCase()] = m[2];
    return out;
  }
  function num(value, fontSize, fallback) {
    if (value === undefined || value === null || value === "") return fallback || 0;
    var s = String(value).trim();
    if (/em$/.test(s)) return parseFloat(s) * (fontSize || 16);
    if (/px$/.test(s)) return parseFloat(s);
    var n = parseFloat(s);
    return isNaN(n) ? (fallback || 0) : n;
  }
  function fontSizeOf(attrs) {
    if (attrs["font-size"]) return num(attrs["font-size"], 16, 16);
    var style = attrs.style || "";
    var m = style.match(/font-size\s*:\s*([\d.]+)px/);
    return m ? parseFloat(m[1]) : 16;
  }
  function anchorOf(attrs, html) {
    if (attrs["text-anchor"]) return attrs["text-anchor"];
    var style = attrs.style || "";
    var m = style.match(/text-anchor\s*:\s*([a-z-]+)/);
    if (m) return m[1];
    if (html && /text-align\s*:\s*center/.test(html)) return "middle";
    return "";
  }
  function stripTags(html) {
    return html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
  }
  function textContentOf(html) {
    return decodeEntities(stripTags(html)).replace(/[ \t\r\n]+/g, " ").trim();
  }
  function buildText(attrs, x, y, content, extra) {
    var parts = ["<text"];
    var copy = {};
    for (var k in attrs) {
      if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
      if (k === "x" || k === "y" || k === "dy" || k === "dx") continue;
      copy[k] = attrs[k];
    }
    for (var ek in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, ek) && extra[ek] !== undefined && extra[ek] !== "")
        copy[ek] = extra[ek];
    }
    copy.x = String(Math.round(x * 1000) / 1000);
    copy.y = String(Math.round(y * 1000) / 1000);
    for (var key in copy) {
      if (!Object.prototype.hasOwnProperty.call(copy, key)) continue;
      parts.push(" " + key + '="' + String(copy[key]).replace(/"/g, "&quot;") + '"');
    }
    parts.push(">" + escapeXml(content) + "</text>");
    return parts.join("");
  }
  function flattenTextElement(attrs, inner) {
    if (inner.indexOf("<tspan") < 0)
      return null;
    var parentX = num(attrs.x, 16, 0);
    var parentY = num(attrs.y, 16, 0);
    var parentFs = fontSizeOf(attrs);
    var parentAnchor = anchorOf(attrs, "");
    var rows = [];
    var i = 0, depth = 0, start = -1, openAttrs = null;
    var re = /<tspan\b([^>]*)>|<\/tspan>/g, m;
    while ((m = re.exec(inner))) {
      if (m[0].charAt(1) !== "/") {
        if (depth === 0) { start = re.lastIndex; openAttrs = parseAttrs(m[1]); }
        depth++;
      } else {
        depth--;
        if (depth === 0 && start >= 0) {
          rows.push({ attrs: openAttrs, inner: inner.slice(start, m.index) });
          start = -1;
        }
      }
    }
    if (!rows.length)
      return null;
    var out = [];
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      var content = textContentOf(row.inner);
      if (!content) continue;
      var fs = row.attrs["font-size"] ? num(row.attrs["font-size"], parentFs, parentFs) : parentFs;
      var x = row.attrs.x !== undefined ? num(row.attrs.x, fs, 0) : parentX;
      var y = (row.attrs.y !== undefined ? num(row.attrs.y, fs, 0) : parentY) + num(row.attrs.dy, fs, 0);
      var anchor = anchorOf(row.attrs, "") || parentAnchor;
      var extra = { "font-size": String(fs) };
      if (anchor) extra["text-anchor"] = anchor;
      if (row.attrs.fill) extra.fill = row.attrs.fill;
      if (row.attrs["font-weight"]) extra["font-weight"] = row.attrs["font-weight"];
      if (row.attrs["font-style"]) extra["font-style"] = row.attrs["font-style"];
      out.push(buildText(attrs, x, y, content, extra));
    }
    return out.join("");
  }
  function flattenForeignObjects(svg) {
    return svg.replace(/<foreignObject\b([^>]*)>([\s\S]*?)<\/foreignObject>/g, function (all, attrText, inner) {
      var attrs = parseAttrs(attrText);
      var foX = num(attrs.x, 16, 0), foY = num(attrs.y, 16, 0);
      var width = num(attrs.width, 16, 0), height = num(attrs.height, 16, 0);
      var styleMatch = inner.match(/font-size\s*:\s*([\d.]+)px/);
      var fs = styleMatch ? parseFloat(styleMatch[1]) : 16;
      var content = textContentOf(inner);
      if (!content) return "";
      var lines = content.split("\n");
      var anchor = /text-align\s*:\s*center/.test(inner) ? "middle" : "start";
      var x = foX + (width > 0 ? width / 2 : 0);
      // dy 居中补偿（QtSvg 不认 dominant-baseline）：cap 高度 ≈ 0.35*fs，
      // 基线 = 盒中心 + 0.35*fs，替代 lab 时代的 height*0.75 近似。
      var y = foY + (height > 0 ? height / 2 : fs * 0.7) + fs * 0.35;
      var spanClass = "";
      var cm = inner.match(/<span[^>]*class="([^"]*)"/);
      if (cm) spanClass = cm[1];
      var out = [];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;
        var extra = { "font-size": String(fs), "text-anchor": anchor };
        if (spanClass) extra["class"] = spanClass;
        out.push(buildText({}, x, y + i * fs * 1.2, line, extra));
      }
      return out.join("");
    });
  }
  function sanitizeDashArray(svg) {
    return svg.replace(/stroke-dasharray\s*:\s*([^;"]*)/g, function (all, value) {
      if (/-[\d.]/.test(value)) return "stroke-dasharray:0";
      return all;
    }).replace(/stroke-dasharray="([^"]*)"/g, function (all, value) {
      if (/-[\d.]/.test(value)) return 'stroke-dasharray="0"';
      return all;
    });
  }

  // 节点标签 dy 居中补偿：htmlLabels:false 下 mermaid 用自身 DOM 度量摆
  // 标签，宿主字体度量差使其相对节点矩形整体偏上。拍平后逐个 node 组读
  // rect 与 text 的绝对位置，把 text 基线重摆到「矩形中心 + 0.35*fs」。
  // 仅 flowchart 生效（根 aria-roledescription/class 判别）——class 图的
  // 多行成员框按矩形中心重摆会挤到框底溢出 viewBox。
  function centerNodeLabels(svg) {
    var head = svg.slice(0, svg.indexOf(">") + 1);
    if (!/flowchart/.test(head))
      return svg;
    var out = "";
    var pos = 0;
    var openRe = /<g\b([^>]*)>/g;
    var m;
    while ((m = openRe.exec(svg))) {
      var attrs = parseAttrs(m[1]);
      var cls = attrs["class"] || "";
      if (!/(^|\s)node(\s|$)/.test(cls)) continue;
      // 手写配平：从 <g> 开标签向后找 depth=0 的 </g>
      var depth = 1;
      var scan = openRe.lastIndex;
      var tagRe = /<\/?g\b[^>]*>/g;
      tagRe.lastIndex = scan;
      var end = -1;
      var t;
      while ((t = tagRe.exec(svg))) {
        if (t[0].charAt(1) === "/") depth--;
        else depth++;
        if (depth === 0) { end = t.index; break; }
      }
      if (end < 0) continue;
      var body = svg.slice(m.index, end);
      var fixed = fixNodeGroup(body);
      if (fixed !== body) {
        out += svg.slice(pos, m.index) + fixed;
        pos = end;
      }
    }
    if (pos === 0) return svg;
    return out + svg.slice(pos);
  }
  function fixNodeGroup(body) {
    var rectM = body.match(/<rect\b([^>]*)>/);
    if (!rectM) return body;
    var rect = parseAttrs(rectM[1]);
    var rw = num(rect.width, 16, 0), rh = num(rect.height, 16, 0);
    if (rw <= 0 || rh <= 0) return body;
    var translateOf = function (tagAttrs) {
      var a = parseAttrs(tagAttrs);
      var tm = String(a.transform || "").match(/translate\(\s*([-\d.]+)(?:[ ,]+([-\d.]+))?\s*\)/);
      return tm ? { x: parseFloat(tm[1]), y: tm[2] !== undefined ? parseFloat(tm[2]) : 0 } : { x: 0, y: 0 };
    };
    var outer = translateOf(body.match(/<g\b([^>]*)>/)[1]);
    var rx = num(rect.x, 16, 0), ry = num(rect.y, 16, 0);
    var cy = outer.y + ry + rh / 2;
    var innerTm = body.match(/<g\b([^>]*)transform="[^"]*"[^>]*>/);
    var inner = innerTm ? translateOf(innerTm[1]) : { x: 0, y: 0 };
    return body.replace(/<text\b([^>]*)>/g, function (tag, attrText) {
      var attrs = parseAttrs(attrText);
      var fs = fontSizeOf(attrs);
      var tx = num(attrs.x, fs, 0);
      var ty = num(attrs.y, fs, 0);
      var cur = outer.y + inner.y + ty;
      var want = cy + fs * 0.35;
      var shifted = Math.round((ty + want - cur) * 1000) / 1000;
      return '<text y="' + shifted + '">';
    });
  }

  // viewBox padding 补偿（P3 wave3 泳道 G）：class 等服务图底行贴 viewBox
  // 下缘（mermaid 布局对 stroke/字形留白不足 + 宿主字体度量差，QtSvg 渲染
  // 贴边被裁，class 末行成员实测溢出约半行）——统一四向外扩留白，svgSize
  // 随 viewBox 取到含边距的逻辑宽高，内容 1:1 不缩放。服务侧缓存键含协议
  // 版本字节（MermaidService cacheKey），旧缓存自然失效。
  function padViewBox(svg) {
    return svg.replace(/viewBox="([-\d.]+)[\s,]+([-\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)"/, function (all, x, y, w, h) {
      var pad = 12;
      var nx = parseFloat(x) - pad;
      var ny = parseFloat(y) - pad;
      var nw = parseFloat(w) + pad * 2;
      var nh = parseFloat(h) + pad * 2;
      return 'viewBox="' + nx + " " + ny + " " + nw + " " + nh + '"';
    });
  }

  // 深色 actor 面（P3 泳道 G）：classic look 的 sequence actor 面是硬编码
  // 属性 fill="#eaeaea" stroke="#666"（themeVariables/themeCSS 均不达；
  // QtSvg 不解析 <style> 元素，themeCSS 死路）——扁平化层直接改写属性，
  // 标签 text 无 fill 属性（默认黑）随盒反色，统一补 actorTextColor。
  function darkenSequenceActors(svg) {
    return svg
      .replace(/fill="#eaeaea" stroke="#666"/g, 'fill="#202024" stroke="#34343c"')
      .replace(/(<text [^>]*class="actor[^"]*"[^>]*)(>)/g, '$1 fill="#e8e8ea"$2');
  }

  function flattenSvg(svg, dark) {
    var t0 = now();
    var out = flattenForeignObjects(svg);
    out = out.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/g, function (all, attrText, inner) {
      var attrs = parseAttrs(attrText);
      var replaced = flattenTextElement(attrs, inner);
      return replaced === null ? all : replaced;
    });
    out = sanitizeDashArray(out);
    out = centerNodeLabels(out);
    if (dark)
      out = darkenSequenceActors(out);
    out = padViewBox(out);
    return { svg: out, ms: now() - t0 };
  }

  // ---- mermaid 装载 ----
  (0, eval)(read("qrc:///mermaid/vendor/mermaid.min.js"));
  var mermaid = globalThis.mermaid;

  var pending = {};
  var done = [];
  var seq = 0;
  var ready = false;

  function svgSize(svg) {
    var head = svg.slice(0, svg.indexOf(">") + 1);
    var attrs = parseAttrs(head);
    // mermaid 常给 width="100%" + style max-width：优先 viewBox（精确），
    // 属性里百分比/缺省一律不采信；parseAttrs 键已小写化（viewbox）
    var w = 0, h = 0;
    var vb = String(attrs.viewbox || attrs.viewBox || "").split(/[\s,]+/).map(parseFloat);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { w = vb[2]; h = vb[3]; }
    if (!(w > 0) || !(h > 0)) {
      var aw = parseFloat(attrs.width), ah = parseFloat(attrs.height);
      if (aw > 0 && ah > 0 && String(attrs.width || "").indexOf("%") < 0) { w = aw; h = ah; }
    }
    if (!(w > 0) || !(h > 0)) {
      var mw = String(head).match(/max-width:\s*([\d.]+)px/);
      if (mw) { w = parseFloat(mw[1]); h = w; }
    }
    if (!(w > 0) || !(h > 0)) { w = 600; h = 400; }
    return { w: Math.ceil(w), h: Math.ceil(h) };
  }

  function themeFor(dark) {
    if (!dark)
      return { startOnLoad: false, securityLevel: "loose", theme: "default", htmlLabels: false, look: "classic", flowchart: { htmlLabels: false, look: "classic" }, gantt: { useWidth: 900 } };
    // 深色板（P3 wave3 泳道 G）：覆盖 sequence actor 底/框线/信号、alt/loop
    // 框与标签、note 便签、gantt 条带四态/区段底/网格、class/state 通用面。
    // 变量不达的死角由 themeCSS 按类名兜底（实测逐图深色对照修正）。
    return { startOnLoad: false, securityLevel: "loose", theme: "dark", htmlLabels: false, look: "classic", flowchart: { htmlLabels: false, look: "classic" }, gantt: { useWidth: 900 },
      themeVariables: {
        background: "#1b1b1f", fontFamily: "Helvetica",
        primaryColor: "#202024", primaryTextColor: "#e8e8ea", primaryBorderColor: "#34343c",
        lineColor: "#8a8a95", textColor: "#e8e8ea", titleColor: "#e8e8ea",
        secondaryColor: "#26262c", tertiaryColor: "#1f1f24",
        mainBkg: "#202024", nodeBorder: "#34343c", clusterBkg: "#202024", clusterBorder: "#34343c",
        edgeLabelBackground: "#1b1b1f", labelBackgroundColor: "#1b1b1f",
        // sequence：actor 面/框线、生命线、消息、alt/loop 框与标签、note
        actorBkg: "#202024", actorBorder: "#34343c", actorTextColor: "#e8e8ea", actorLineColor: "#3c3c45",
        signalColor: "#8a8a95", signalTextColor: "#e8e8ea",
        labelBoxBkgColor: "#26262c", labelBoxBorderColor: "#34343c", labelTextColor: "#e8e8ea",
        loopTextColor: "#a0a0a8",
        noteBkgColor: "#26262c", noteBorderColor: "#34343c", noteTextColor: "#e8e8ea",
        activationBkgColor: "#26262c", activationBorderColor: "#3c3c45",
        sequenceNumberColor: "#1b1b1f",
        // gantt：条带四态/区段底/网格/今日线/外部文字
        taskBkgColor: "#26262c", taskBorderColor: "#34343c", taskTextColor: "#e8e8ea", taskTextDarkColor: "#e8e8ea", taskTextLightColor: "#e8e8ea", taskTextOutsideColor: "#a0a0a8",
        activeTaskBkgColor: "#32323a", activeTaskBorderColor: "#8a8a95",
        doneTaskBkgColor: "#1f1f24", doneTaskBorderColor: "#3c3c45",
        critBkgColor: "#3d2a34", critBorderColor: "#ff6170", taskTextCritColor: "#e8e8ea",
        sectionBkgColor: "rgba(32,32,36,0.5)", sectionBkgColor2: "rgba(27,27,31,0.85)", sectionTitleColor: "#a0a0a8",
        altBackground: "#222228", gridColor: "#2d2d33", todayLineColor: "#ff6170",
        // class/state 通用面
        classText: "#e8e8ea", stateBkg: "#202024"
      },
      themeCSS: ".nodeLabel,.edgeLabel,.labelText,.classText,.stateText{fill:#e8e8ea;}" +
        ".actor{fill:#202024;stroke:#34343c;}" +
        ".actor-line{stroke:#3c3c45;}" +
        ".messageText,.noteText{fill:#e8e8ea;}" +
        ".messageLine0,.messageLine1,.loopLine{stroke:#8a8a95;}" +
        ".labelBox{fill:#26262c;}" +
        ".loopText{fill:#a0a0a8;}" +
        ".note{fill:#26262c;stroke:#34343c;}" +
        ".grid .tick line{stroke:#2d2d33;}" +
        ".grid .tick text{fill:#a0a0a8;}" +
        ".taskText,.taskTextOutsideRight,.taskTextOutsideLeft{fill:#e8e8ea;}" +
        ".sectionTitle{fill:#a0a0a8;}" +
        ".today{stroke:#ff6170;}" };
  }

  var lastDark = null;
  function ensureReady(dark) {
    if (!ready || lastDark !== dark) {
      mermaid.initialize(themeFor(dark));
      ready = true;
      lastDark = dark;
    }
  }

  globalThis.__hostRender = function (id, source, dark) {
    var started = now();
    (async function () {
      try {
        ensureReady(dark);
        var res = await mermaid.render("mmd-" + (++seq), String(source));
        var flat = flattenSvg(res.svg, dark);
        var size = svgSize(flat.svg);
        done.push({
          id: id, svg: flat.svg, width: size.w, height: size.h,
          error: "", ms: now() - started, flattenMs: flat.ms
        });
      } catch (e) {
        var msg = (e && e.message ? e.message : String(e)).split("\n")[0];
        log("render fail full: " + String(e && e.message ? e.message : e).replace(/\n/g, " ⏎ "));
        log("render fail: " + msg);
        done.push({
          id: id, svg: "", width: 0, height: 0,
          error: msg,
          ms: now() - started, flattenMs: 0
        });
      }
    })();
  };

  globalThis.__hostPoll = function () {
    var out = done;
    done = [];
    return JSON.stringify(out);
  };

  globalThis.__hostReady = true;
  log("host ready in " + (now() - __hostT0).toFixed(1) + " ms");
})();
