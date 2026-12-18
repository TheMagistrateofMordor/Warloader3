'use strict';
// Minimal parser for Valve's text KeyValues format (.vdf / .acf).

function parseVdf(text) {
  let i = 0;
  const n = text.length;

  function skip() {
    for (;;) {
      while (i < n && /\s/.test(text[i])) i++;
      if (text[i] === '/' && text[i + 1] === '/') {
        while (i < n && text[i] !== '\n') i++;
        continue;
      }
      return;
    }
  }

  function token() {
    skip();
    if (i >= n) return null;
    const c = text[i];
    if (c === '{' || c === '}') {
      i++;
      return { brace: c };
    }
    if (c === '"') {
      i++;
      let s = '';
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) {
          const e = text[i + 1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          i += 2;
        } else s += text[i++];
      }
      i++;
      return { str: s };
    }
    let s = '';
    while (i < n && !/[\s{}"]/.test(text[i])) s += text[i++];
    return { str: s };
  }

  function obj() {
    const out = {};
    for (;;) {
      const k = token();
      if (!k || k.brace === '}') return out;
      const v = token();
      if (!v) return out;
      if (v.brace === '{') out[k.str] = obj();
      else out[k.str] = v.str;
    }
  }

  return obj();
}

/** Case-insensitive property lookup. */
function get(o, key) {
  if (!o || typeof o !== 'object') return undefined;
  if (key in o) return o[key];
  const lk = key.toLowerCase();
  for (const k of Object.keys(o)) if (k.toLowerCase() === lk) return o[k];
  return undefined;
}

module.exports = { parseVdf, get };
