/**
 * Execute an o2switch Tiger Protect challenge payload inside a stubbed DOM,
 * print the computed fields as JSON.
 *
 * Usage: node run_challenge.js <payload.js> [crypto-js.js]
 */
const fs = require("fs");
const vm = require("vm");

const payloadPath = process.argv[2];
const cryptoPath = process.argv[3];
const payload = fs.readFileSync(payloadPath, "utf8");

const formValues = {};
const reloads = [];

function makeJq(selector) {
  const api = {
    val(v) {
      if (v === undefined) return formValues[selector] ?? "";
      formValues[selector] = v;
      return api;
    },
    submit() { formValues["__submitted"] = true; return api; },
    append() { return api; },
    remove() { return api; },
    fadeOut() { return api; },
    fadeIn() { return api; },
    html() { return api; },
    text() { return api; },
    attr() { return api; },
    on() { return api; },
    ready(fn) { if (typeof fn === "function") fn(); return api; },
    length: 1,
  };
  return api;
}

function $(arg) {
  if (typeof arg === "function") { arg(); return makeJq("fn"); }
  return makeJq(String(arg));
}
$.ajax = function (opts) {
  if (opts && typeof opts.success === "function") opts.success({ success: true, payload: "" });
  return {};
};

const documentStub = {
  cookie: "",
  location: {
    href: "https://www.yiaho.com/en/free-gpt-6/",
    reload() { reloads.push(Date.now()); },
  },
  querySelector() { return { value: "", getAttribute() { return null; } }; },
  querySelectorAll() { return []; },
  getElementById() { return { value: "" }; },
  createElement() { return { style: {}, appendChild() {}, setAttribute() {} }; },
  body: { appendChild() {}, innerText: "", innerHTML: "" },
  documentElement: { outerHTML: "" },
  addEventListener() {},
};

// window must expose every global the payload reaches through window[...]
const windowStub = {
  document: documentStub,
  navigator: { languages: ["en-US", "en"], userAgent: "Mozilla/5.0" },
  setTimeout(fn, ms) { if (typeof fn === "function") fn(); return 1; },
  clearTimeout() {},
  atob(s) { return Buffer.from(String(s), "base64").toString("binary"); },
  btoa(s) { return Buffer.from(String(s), "binary").toString("base64"); },
  addEventListener() {},
  String, Number, Boolean, Array, Object, Math, Date, RegExp, JSON,
  parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
  escape, unescape, Error, Function,
};
windowStub.window = windowStub;
windowStub.self = windowStub;
windowStub.top = windowStub;
windowStub.location = documentStub.location;

const sandbox = {
  window: windowStub,
  document: documentStub,
  navigator: windowStub.navigator,
  location: documentStub.location,
  setTimeout: windowStub.setTimeout,
  clearTimeout: windowStub.clearTimeout,
  atob: windowStub.atob,
  btoa: windowStub.btoa,
  $,
  jQuery: $,
  console,
  String, Number, Boolean, Array, Object, Math, Date, RegExp, JSON,
  parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
  escape, unescape, Error, Function,
};
sandbox.globalThis = sandbox;

if (cryptoPath && fs.existsSync(cryptoPath)) {
  const cryptoJs = fs.readFileSync(cryptoPath, "utf8");
  vm.createContext(sandbox);
  vm.runInContext(cryptoJs, sandbox, { timeout: 10000, filename: "crypto-js.js" });
  // crypto-js UMD attaches to `this`/module.exports; hoist onto window too
  if (sandbox.CryptoJS) windowStub.CryptoJS = sandbox.CryptoJS;
} else {
  vm.createContext(sandbox);
}

let error = null;
try {
  vm.runInContext(payload, sandbox, { timeout: 20000, filename: "challenge.js" });
} catch (e) {
  error = String((e && e.stack) || e).split("\n").slice(0, 3).join("\n");
}

console.log(JSON.stringify({
  formValues,
  reloaded: reloads.length > 0,
  documentCookie: documentStub.cookie,
  error,
}, null, 2));
