"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createStubElement(id) {
  const classes = new Set();
  const attrs = Object.create(null);
  const listeners = Object.create(null);
  const el = {
    id: id || "",
    tagName: "DIV",
    className: "",
    textContent: "",
    value: "",
    title: "",
    checked: false,
    indeterminate: false,
    disabled: false,
    hidden: false,
    tabIndex: 0,
    dataset: {},
    style: {},
    children: [],
    isConnected: true,
    videoWidth: 1280,
    videoHeight: 720,
    readyState: 4,
    paused: false,
    srcObject: null,
    classList: {
      add: function () {
        for (let i = 0; i < arguments.length; i++) {
          classes.add(arguments[i]);
        }
      },
      remove: function () {
        for (let i = 0; i < arguments.length; i++) {
          classes.delete(arguments[i]);
        }
      },
      toggle: function (name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) {
          classes.add(name);
          return true;
        }
        classes.delete(name);
        return false;
      },
      contains: function (name) {
        return classes.has(name);
      },
    },
    addEventListener: function (type, handler) {
      if (!listeners[type]) {
        listeners[type] = [];
      }
      listeners[type].push(handler);
    },
    removeEventListener: function (type, handler) {
      if (!listeners[type]) {
        return;
      }
      listeners[type] = listeners[type].filter(function (fn) {
        return fn !== handler;
      });
    },
    dispatch: function (type, eventObj) {
      const list = listeners[type] ? listeners[type].slice() : [];
      for (let i = 0; i < list.length; i++) {
        list[i](eventObj || { target: el, preventDefault: function () {} });
      }
    },
    setAttribute: function (k, v) {
      attrs[k] = String(v);
    },
    getAttribute: function (k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    appendChild: function (child) {
      if (child && child._isFragment && Array.isArray(child.children)) {
        for (let i = 0; i < child.children.length; i++) {
          el.children.push(child.children[i]);
        }
      } else if (child) {
        el.children.push(child);
      }
      return child;
    },
    removeChild: function (child) {
      const idx = el.children.indexOf(child);
      if (idx !== -1) {
        el.children.splice(idx, 1);
      }
    },
    play: function () {
      return Promise.resolve();
    },
    pause: function () {
      el.paused = true;
    },
    focus: function () {},
    select: function () {},
    setSelectionRange: function () {},
    contains: function () {
      return false;
    },
    closest: function () {
      return null;
    },
    querySelector: function (selector) {
      if (selector === "video") {
        for (let i = 0; i < el.children.length; i++) {
          if (el.children[i] && el.children[i].tagName === "VIDEO") {
            return el.children[i];
          }
        }
      }
      return null;
    },
    querySelectorAll: function () {
      return [];
    },
    getContext: function () {
      return {
        save: function () {},
        restore: function () {},
        setTransform: function () {},
        clearRect: function () {},
        drawImage: function () {},
        getImageData: function (_x, _y, w, h) {
          return { data: new Uint8ClampedArray(Math.max(1, w * h * 4)) };
        },
      };
    },
    getBoundingClientRect: function () {
      return { left: 0, top: 0, width: 360, height: 240 };
    },
  };
  return el;
}

function createAppSandbox(options) {
  const opts = options || {};
  const appPath = path.resolve(__dirname, "..", "app.js");
  const code = fs.readFileSync(appPath, "utf8");
  const elementsById = Object.create(null);
  const windowListeners = Object.create(null);
  const activeTimers = [];

  function trackedSetTimeout(fn, ms) {
    const id = setTimeout(fn, ms);
    if (id && typeof id.unref === "function") {
      id.unref();
    }
    activeTimers.push({ type: "timeout", id: id });
    return id;
  }

  function trackedSetInterval(fn, ms) {
    const id = setInterval(fn, ms);
    if (id && typeof id.unref === "function") {
      id.unref();
    }
    activeTimers.push({ type: "interval", id: id });
    return id;
  }

  const documentStub = {
    getElementById: function (id) {
      if (!elementsById[id]) {
        elementsById[id] = createStubElement(id);
      }
      return elementsById[id];
    },
    createElement: function (tagName) {
      const el = createStubElement("");
      el.tagName = String(tagName || "DIV").toUpperCase();
      return el;
    },
    createDocumentFragment: function () {
      const frag = {
        _isFragment: true,
        children: [],
        appendChild: function (child) {
          frag.children.push(child);
          return child;
        },
      };
      return frag;
    },
    addEventListener: function () {},
    removeEventListener: function () {},
    body: createStubElement("body"),
    activeElement: null,
  };

  const storage = Object.create(null);
  let perfNow = 100;
  const sandbox = {
    console: console,
    setTimeout: trackedSetTimeout,
    clearTimeout: clearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: clearInterval,
    performance: {
      now: function () {
        perfNow += 1;
        return perfNow;
      },
    },
    document: documentStub,
    navigator: opts.navigator || {},
    isSecureContext: opts.isSecureContext !== undefined ? opts.isSecureContext : true,
    location: { origin: "https://localhost" },
    addEventListener: function (type, handler) {
      if (!windowListeners[type]) {
        windowListeners[type] = [];
      }
      windowListeners[type].push(handler);
    },
    removeEventListener: function (type, handler) {
      if (!windowListeners[type]) {
        return;
      }
      windowListeners[type] = windowListeners[type].filter(function (fn) {
        return fn !== handler;
      });
    },
    getComputedStyle: function () {
      return { objectFit: "contain" };
    },
    getSelection: function () {
      return null;
    },
    confirm: function () {
      return true;
    },
  };

  if (opts.throwingLocalStorage) {
    Object.defineProperty(sandbox, "localStorage", {
      get: function () {
        throw new Error("SecurityError: localStorage blocked");
      },
    });
  } else {
    sandbox.localStorage = {
      getItem: function (k) {
        return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null;
      },
      setItem: function (k, v) {
        storage[k] = String(v);
      },
      removeItem: function (k) {
        delete storage[k];
      },
    };
  }

  if (opts.Html5Qrcode) {
    sandbox.Html5Qrcode = opts.Html5Qrcode;
  }
  if (opts.Html5QrcodeSupportedFormats) {
    sandbox.Html5QrcodeSupportedFormats = opts.Html5QrcodeSupportedFormats;
  }
  if (opts.BarcodeDetector) {
    sandbox.BarcodeDetector = opts.BarcodeDetector;
  }
  if (opts.AudioContext) {
    sandbox.AudioContext = opts.AudioContext;
  }

  sandbox.window = sandbox;

  vm.runInNewContext(code, sandbox, { filename: appPath });

  return {
    sandbox: sandbox,
    hooks: sandbox.window.__barcodeScannerTestHooks,
    elementsById: elementsById,
    dispatchWindow: function (type, eventObj) {
      const list = windowListeners[type] ? windowListeners[type].slice() : [];
      for (let i = 0; i < list.length; i++) {
        list[i](eventObj || {});
      }
    },
    cleanup: function () {
      for (let i = 0; i < activeTimers.length; i++) {
        if (activeTimers[i].type === "interval") {
          clearInterval(activeTimers[i].id);
        } else {
          clearTimeout(activeTimers[i].id);
        }
      }
    },
  };
}

function flushMicrotasks() {
  return new Promise(function (resolve) {
    setTimeout(resolve, 25);
  });
}

const FORMATS_STUB = {
  QR_CODE: 0,
  EAN_13: 9,
  EAN_8: 10,
  CODE_128: 5,
  CODE_39: 3,
  UPC_A: 14,
  UPC_E: 15,
};

const tests = [];
function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

test("MAC extraction rejects IPv6, EUI-64, extended hex, and UUIDs while accepting valid MACs", function () {
  const env = createAppSandbox();
  try {
    const extract = env.hooks.extractMacAddress;

    // Valid MAC formats
    assert.strictEqual(extract("A85BF7C6DC22"), "A8:5B:F7:C6:DC:22");
    assert.strictEqual(extract("aa:bb:cc:dd:ee:ff"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("AA-BB-CC-DD-EE-FF"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("aabb.ccdd.eeff"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("MAC:A85BF7C6DC22"), "A8:5B:F7:C6:DC:22");
    assert.strictEqual(extract("MAC: AA:BB:CC:DD:EE:FF"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("MAC:AA:BB:CC:DD:EE:FF"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("ETH0:aa:bb:cc:dd:ee:ff"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("SN-AA-BB-CC-DD-EE-FF"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract("host.aabb.ccdd.eeff"), "AA:BB:CC:DD:EE:FF");
    assert.strictEqual(extract('{"mac":"AA:BB:CC:DD:EE:FF"}'), "AA:BB:CC:DD:EE:FF");

    // IPv6 must NOT match
    assert.strictEqual(extract("2001:db8:aa:bb:cc:dd:ee:ff"), null);
    assert.strictEqual(extract("fe80::aa:bb:cc:dd:ee:ff"), null);
    assert.strictEqual(extract("::aa:bb:cc:dd:ee:ff"), null);
    assert.strictEqual(extract("aa:bb:cc:dd:ee:ff::1"), null);
    assert.strictEqual(extract("aa:bb:cc:dd:ee:ff:1234"), null);

    // EUI-64 & 7-octet & extended hex must NOT match
    assert.strictEqual(extract("00:11:22:33:44:55:66:77"), null);
    assert.strictEqual(extract("00:11:22:33:44:55:66"), null);
    assert.strictEqual(extract("00-11-22-33-44-55-66-77"), null);
    assert.strictEqual(extract("AA-BB-CC-DD-EE-FF-123"), null);
    assert.strictEqual(extract("123-AA-BB-CC-DD-EE-FF"), null);
    assert.strictEqual(extract("0011.2233.4455.6677"), null);
    assert.strictEqual(extract("12.aabb.ccdd.eeff"), null);
    assert.strictEqual(extract("aabb.ccdd.eeff.12345"), null);
    assert.strictEqual(extract("0011223344556677"), null);

    // UUIDs must NOT falsely match their trailing 12-hex node segment
    assert.strictEqual(extract("550e8400-e29b-41d4-a716-446655440000"), null);
    assert.strictEqual(
      extract("https://example.com/assets/550e8400-e29b-41d4-a716-446655440000"),
      null
    );
    assert.strictEqual(
      extract("urn:uuid:550e8400-e29b-41d4-a716-446655440000"),
      null
    );
    // A string containing both a UUID and a real MAC should skip the UUID and extract the MAC
    assert.strictEqual(
      extract(
        "https://example.com/550e8400-e29b-41d4-a716-446655440000?mac=A85BF7C6DC22"
      ),
      "A8:5B:F7:C6:DC:22"
    );

    // Other non-MAC values
    assert.strictEqual(extract("4901234567894"), null);
    assert.strictEqual(extract("A85BF7C6DC2"), null);
    assert.strictEqual(extract("AP-535-JP"), null);
    assert.strictEqual(extract("CNN0K9W0NT"), null);
  } finally {
    env.cleanup();
  }
});

test("sanitizeStoredRecords deduplicates IDs and normalizes malformed duplicateCount", function () {
  const env = createAppSandbox();
  try {
    const cleaned = env.hooks.sanitizeStoredRecords([
      null,
      { id: "dup", code: "   " },
      { id: "dup", code: "CODE-1", duplicateCount: 2.9 },
      { id: "dup", code: "CODE-2", duplicateCount: Infinity },
      { id: "", code: "CODE-3", duplicateCount: -5 },
    ]);
    assert.strictEqual(cleaned.length, 3);
    const ids = new Set(
      cleaned.map(function (r) {
        return r.id;
      })
    );
    assert.strictEqual(ids.size, 3);
    assert.strictEqual(cleaned[0].duplicateCount, 2);
    assert.strictEqual(cleaned[1].duplicateCount, 0);
    assert.strictEqual(cleaned[2].duplicateCount, 0);
  } finally {
    env.cleanup();
  }
});

test("format lookup helpers resist Object.prototype property names", function () {
  const env = createAppSandbox();
  try {
    assert.strictEqual(env.hooks.getFormatLabel("QR_CODE"), "QRコード");
    assert.strictEqual(env.hooks.getFormatLabel("toString"), "toString");
    assert.strictEqual(env.hooks.getFormatLabel("constructor"), "constructor");
    assert.strictEqual(env.hooks.mapBarcodeDetectorFormat("qr_code"), "QR_CODE");
    assert.strictEqual(env.hooks.mapBarcodeDetectorFormat("toString"), "TOSTRING");
    assert.strictEqual(
      env.hooks.mapBarcodeDetectorFormat("constructor"),
      "CONSTRUCTOR"
    );
  } finally {
    env.cleanup();
  }
});

test("init survives SecurityError when accessing window.localStorage", function () {
  const env = createAppSandbox({ throwingLocalStorage: true });
  try {
    assert.ok(env.hooks);
    assert.strictEqual(env.elementsById["total-count"].textContent, "0");
  } finally {
    env.cleanup();
  }
});

test("html5-qrcode fallback disables internal BarcodeDetector delegate (useBarCodeDetectorIfSupported: false)", async function () {
  const createdConfigs = [];
  let stopCalled = 0;
  let clearCalled = 0;

  function StubHtml5Qrcode(_elementId, config) {
    createdConfigs.push(config);
  }
  StubHtml5Qrcode.prototype.start = function () {
    return Promise.resolve();
  };
  StubHtml5Qrcode.prototype.stop = function () {
    stopCalled += 1;
    return Promise.resolve();
  };
  StubHtml5Qrcode.prototype.clear = function () {
    clearCalled += 1;
  };
  StubHtml5Qrcode.getCameras = function () {
    return Promise.resolve([]);
  };

  const env = createAppSandbox({
    Html5Qrcode: StubHtml5Qrcode,
    Html5QrcodeSupportedFormats: FORMATS_STUB,
    navigator: {
      mediaDevices: {
        getUserMedia: function () {
          return Promise.resolve({ getTracks: function () { return []; } });
        },
        enumerateDevices: function () {
          return Promise.resolve([]);
        },
      },
    },
  });

  try {
    env.elementsById["btn-start"].dispatch("click");
    await flushMicrotasks();

    assert.strictEqual(createdConfigs.length, 1);
    assert.strictEqual(createdConfigs[0].useBarCodeDetectorIfSupported, false);
    assert.strictEqual(
      env.elementsById["scanner-viewport"].dataset.state,
      "active"
    );

    // pagehide must stop & reset UI to idle for bfcache restoration
    env.dispatchWindow("pagehide");
    await flushMicrotasks();

    assert.strictEqual(stopCalled, 1);
    assert.strictEqual(clearCalled, 1);
    assert.strictEqual(
      env.elementsById["scanner-viewport"].dataset.state,
      "idle"
    );
    assert.strictEqual(env.elementsById["btn-start"].disabled, false);
    assert.strictEqual(env.elementsById["btn-stop"].disabled, true);

    // Simulating bfcache restore: user can cleanly start camera again
    env.elementsById["btn-start"].dispatch("click");
    await flushMicrotasks();
    assert.strictEqual(
      env.elementsById["scanner-viewport"].dataset.state,
      "active"
    );
  } finally {
    env.cleanup();
  }
});

test("toggleTorch ignores stale rejection after stop and zoom slider does not jump back mid-drag", async function () {
  const applyResolvers = [];
  let trackStopped = 0;

  const fakeTrack = {
    readyState: "live",
    stop: function () {
      trackStopped += 1;
      fakeTrack.readyState = "ended";
    },
    getCapabilities: function () {
      return {
        torch: true,
        zoom: { min: 1, max: 4, step: 0.5 },
      };
    },
    getSettings: function () {
      return { torch: false, zoom: 1 };
    },
    applyConstraints: function (constraints) {
      return new Promise(function (resolve, reject) {
        applyResolvers.push({
          constraints: constraints,
          resolve: resolve,
          reject: reject,
        });
      });
    },
  };

  const fakeStream = {
    getVideoTracks: function () {
      return [fakeTrack];
    },
    getTracks: function () {
      return [fakeTrack];
    },
  };

  function StubBarcodeDetector() {}
  StubBarcodeDetector.getSupportedFormats = function () {
    return Promise.resolve([
      "qr_code",
      "ean_13",
      "ean_8",
      "code_128",
      "code_39",
      "upc_a",
      "upc_e",
    ]);
  };
  StubBarcodeDetector.prototype.detect = function () {
    return Promise.resolve([]);
  };

  function DummyHtml5Qrcode() {}

  const env = createAppSandbox({
    Html5Qrcode: DummyHtml5Qrcode,
    Html5QrcodeSupportedFormats: FORMATS_STUB,
    BarcodeDetector: StubBarcodeDetector,
    navigator: {
      mediaDevices: {
        getUserMedia: function () {
          return Promise.resolve(fakeStream);
        },
        enumerateDevices: function () {
          return Promise.resolve([]);
        },
      },
    },
  });

  try {
    env.elementsById["btn-start"].dispatch("click");
    await flushMicrotasks();

    assert.strictEqual(
      env.elementsById["scanner-viewport"].dataset.state,
      "active"
    );

    // 1. Zoom slider drag: request 1.5, then before 1.5 resolves, drag to 3.0
    const slider = env.elementsById["zoom-slider"];
    slider.value = "1.5";
    slider.dispatch("input");
    slider.value = "3";
    slider.dispatch("input");

    assert.strictEqual(slider.value, "3");
    assert.strictEqual(applyResolvers.length, 1);

    // Resolve first (1.5) while 3.0 is still pending -> slider MUST stay at 3, not jump back to 1.5
    applyResolvers[0].resolve();
    await flushMicrotasks();
    assert.strictEqual(slider.value, "3");
    assert.strictEqual(applyResolvers.length, 2);

    // Resolve second (3.0)
    applyResolvers[1].resolve();
    await flushMicrotasks();
    assert.strictEqual(slider.value, "3");

    // 2. Torch toggle followed immediately by stop before applyConstraints rejects
    env.elementsById["btn-torch"].dispatch("click");
    assert.strictEqual(applyResolvers.length, 3);

    env.elementsById["btn-stop"].dispatch("click");
    await flushMicrotasks();
    assert.strictEqual(trackStopped, 1);

    // Reject stale torch applyConstraints -> must NOT show error feedback
    applyResolvers[2].reject(new Error("Track ended"));
    await flushMicrotasks();
    assert.strictEqual(
      env.elementsById["scan-feedback-title"].textContent,
      ""
    );
  } finally {
    env.cleanup();
  }
});

test("Caddyfile disables immutable caching for custom zxing-worker.js and index.html", function () {
  const caddyfile = fs.readFileSync(
    path.resolve(__dirname, "..", "Caddyfile"),
    "utf8"
  );
  assert.ok(
    caddyfile.includes("not path /vendor/zxing-worker.js"),
    "Caddyfile must exclude /vendor/zxing-worker.js from immutable cache"
  );
  assert.ok(
    caddyfile.includes("/vendor/zxing-worker.js") &&
      caddyfile.includes('Cache-Control "no-cache"'),
    "Caddyfile must set no-cache on /vendor/zxing-worker.js and index.html"
  );
});

(async function runAll() {
  let passed = 0;
  let failed = 0;
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    try {
      await t.fn();
      passed += 1;
      console.log("PASS:", t.name);
    } catch (err) {
      failed += 1;
      console.error("FAIL:", t.name);
      console.error("  ", err && err.stack ? err.stack : err);
    }
  }
  console.log("\nSummary: " + passed + " passed, " + failed + " failed");
  if (failed > 0) {
    process.exit(1);
  }
})();
