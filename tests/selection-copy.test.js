"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createStubElement(id) {
  const classes = new Set();
  const attrs = Object.create(null);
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
    addEventListener: function () {},
    removeEventListener: function () {},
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
    removeChild: function () {},
    focus: function () {},
    select: function () {},
    contains: function () {
      return false;
    },
    closest: function () {
      return null;
    },
    querySelector: function () {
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
      };
    },
    getBoundingClientRect: function () {
      return { left: 0, top: 0, width: 0, height: 0 };
    },
  };
  return el;
}

function loadAppHooks() {
  const appPath = path.resolve(__dirname, "..", "app.js");
  const code = fs.readFileSync(appPath, "utf8");
  const elementsById = Object.create(null);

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
  const sandbox = {
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    performance: {
      now: function () {
        return 0;
      },
    },
    document: documentStub,
    navigator: {},
    localStorage: {
      getItem: function (k) {
        return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null;
      },
      setItem: function (k, v) {
        storage[k] = String(v);
      },
      removeItem: function (k) {
        delete storage[k];
      },
    },
    isSecureContext: true,
    location: { origin: "https://localhost" },
    addEventListener: function () {},
    removeEventListener: function () {},
    getSelection: function () {
      return null;
    },
    confirm: function () {
      return true;
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(code, sandbox, { filename: appPath });
  assert.ok(
    sandbox.window.__barcodeScannerTestHooks,
    "window.__barcodeScannerTestHooks must be defined"
  );
  return sandbox.window.__barcodeScannerTestHooks;
}

function toPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

const hooks = loadAppHooks();

// Sample records in app.js internal storage order (newest first)
const sampleRecords = [
  {
    id: "rec-4",
    code: "SN-9999\tTAB\nLINE",
    format: "CODE_128",
    timestamp: "2026-12-11 10:04:00",
    duplicateCount: 0,
  },
  {
    id: "rec-3",
    code: "MAC: aa-bb-cc-dd-ee-ff",
    format: "QR_CODE",
    timestamp: "2026-12-11 10:03:00",
    duplicateCount: 1,
  },
  {
    id: "rec-2",
    code: "A85BF7C6DC22",
    format: "CODE_39",
    timestamp: "2026-12-11 10:02:00",
    duplicateCount: 2,
  },
  {
    id: "rec-1",
    code: "4901234567894",
    format: "EAN_13",
    timestamp: "2026-12-11 10:01:00",
    duplicateCount: 0,
  },
];

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS:", name);
  } catch (err) {
    failed += 1;
    console.error("FAIL:", name);
    console.error("  ", err && err.stack ? err.stack : err);
  }
}

test("rectangular cell range TSV on records table (subset of rows & cols, no header)", function () {
  // Display order (oldest -> newest):
  // row 0: rec-1 (4901234567894)
  // row 1: rec-2 (A85BF7C6DC22, dup=2)
  // row 2: rec-3 (MAC: aa-bb-cc-dd-ee-ff, dup=1)
  // row 3: rec-4 (SN-9999\tTAB\nLINE, dup=0)
  const tsv = hooks.buildRecordsRangeTsv(sampleRecords, {
    mode: "cell",
    anchorRow: 1,
    anchorCol: 1,
    endRow: 2,
    endCol: 3,
    includeHeader: false,
  });

  assert.strictEqual(
    tsv,
    [
      "A85BF7C6DC22\tCode 39\t2",
      "MAC: aa-bb-cc-dd-ee-ff\tQRコード\t1",
    ].join("\n")
  );
  // Must NOT include header row or checkbox/action columns
  // (note: format label "QRコード" legitimately contains the substring コード)
  assert.strictEqual(tsv.split("\n").includes("日時\tコード\t形式\t重複回数"), false);
  assert.strictEqual(tsv.includes("削除"), false);
});

test("rectangular range normalizes reversed anchor/end and sanitizes tabs/newlines", function () {
  // Bottom-right (row 3, col 2) to top-left (row 2, col 1)
  const tsv = hooks.buildRecordsRangeTsv(sampleRecords, {
    mode: "cell",
    anchorRow: 3,
    anchorCol: 2,
    endRow: 2,
    endCol: 1,
  });

  assert.strictEqual(
    tsv,
    [
      "MAC: aa-bb-cc-dd-ee-ff\tQRコード",
      "SN-9999 TAB LINE\tCode 128",
    ].join("\n")
  );
});

test("rectangular single-cell 1x1 TSV on MAC table excludes header", function () {
  const macEntries = hooks.collectMacEntries(sampleRecords);
  assert.strictEqual(macEntries.length, 2);

  const tsv = hooks.buildMacRangeTsv(macEntries, {
    mode: "cell",
    anchorRow: 1,
    anchorCol: 0,
    endRow: 1,
    endCol: 0,
    includeHeader: false,
  });

  assert.strictEqual(tsv, "AA:BB:CC:DD:EE:FF");
});

test("rectangular subset TSV on MAC table (rows 0..1, cols 0..1)", function () {
  const macEntries = hooks.collectMacEntries(sampleRecords);
  const tsv = hooks.buildMacRangeTsv(macEntries, {
    mode: "cell",
    startRow: 0,
    endRow: 1,
    startCol: 0,
    endCol: 1,
  });

  assert.strictEqual(
    tsv,
    [
      "A8:5B:F7:C6:DC:22\tA85BF7C6DC22",
      "AA:BB:CC:DD:EE:FF\tMAC: aa-bb-cc-dd-ee-ff",
    ].join("\n")
  );
});

test("header inclusion rule: cell range omits header unless includeHeader=true; column includes header", function () {
  const rows = hooks.getRecordsTableRows(sampleRecords);

  const withoutHeader = hooks.buildCellRangeTsv(hooks.RECORDS_TABLE_HEADERS, rows, {
    mode: "cell",
    startRow: 0,
    endRow: 1,
    startCol: 1,
    endCol: 2,
  });
  assert.strictEqual(
    withoutHeader,
    ["4901234567894\tJAN / EAN-13", "A85BF7C6DC22\tCode 39"].join("\n")
  );

  const withExplicitHeader = hooks.buildCellRangeTsv(hooks.RECORDS_TABLE_HEADERS, rows, {
    mode: "cell",
    startRow: 0,
    endRow: 1,
    startCol: 1,
    endCol: 2,
    includeHeader: true,
  });
  assert.strictEqual(
    withExplicitHeader,
    [
      "コード\t形式",
      "4901234567894\tJAN / EAN-13",
      "A85BF7C6DC22\tCode 39",
    ].join("\n")
  );

  const columnDefaultHeader = hooks.buildCellRangeTsv(hooks.RECORDS_TABLE_HEADERS, rows, {
    mode: "column",
    anchorCol: 1,
    endCol: 1,
  });
  assert.strictEqual(
    columnDefaultHeader,
    [
      "コード",
      "4901234567894",
      "A85BF7C6DC22",
      "MAC: aa-bb-cc-dd-ee-ff",
      "SN-9999 TAB LINE",
    ].join("\n")
  );
});

test("column selection TSV on records table and MAC table (single & Shift multi-column)", function () {
  const recRows = hooks.getRecordsTableRows(sampleRecords);
  const colSel = hooks.applyHeaderTapSelection(null, 1, recRows.length, hooks.RECORDS_TABLE_HEADERS.length);
  assert.strictEqual(colSel.mode, "column");
  assert.strictEqual(colSel.includeHeader, true);

  const recColTsv = hooks.buildRecordsRangeTsv(sampleRecords, colSel);
  assert.strictEqual(
    recColTsv,
    [
      "コード",
      "4901234567894",
      "A85BF7C6DC22",
      "MAC: aa-bb-cc-dd-ee-ff",
      "SN-9999 TAB LINE",
    ].join("\n")
  );

  // Re-tapping the same single column toggles it off
  const toggledOff = hooks.applyHeaderTapSelection(
    colSel,
    1,
    recRows.length,
    hooks.RECORDS_TABLE_HEADERS.length
  );
  assert.strictEqual(toggledOff, null);

  // Shift+click extends column selection across adjacent columns on MAC table
  const macEntries = hooks.collectMacEntries(sampleRecords);
  const macCol0 = hooks.applyHeaderTapSelection(
    null,
    0,
    macEntries.length,
    hooks.MAC_TABLE_HEADERS.length
  );
  const macCols01 = hooks.applyHeaderTapSelection(
    macCol0,
    1,
    macEntries.length,
    hooks.MAC_TABLE_HEADERS.length,
    { shiftKey: true }
  );
  const macColsTsv = hooks.buildMacRangeTsv(macEntries, macCols01);
  assert.strictEqual(
    macColsTsv,
    [
      "MACアドレス\t元の値",
      "A8:5B:F7:C6:DC:22\tA85BF7C6DC22",
      "AA:BB:CC:DD:EE:FF\tMAC: aa-bb-cc-dd-ee-ff",
    ].join("\n")
  );
});

test("checked rows subset TSV on records table and MAC table (always includes full data header)", function () {
  // Non-contiguous rows: rec-1 (oldest) and rec-3
  const recCheckedTsv = hooks.buildRecordsCheckedTsv(sampleRecords, ["rec-3", "rec-1"]);
  assert.strictEqual(
    recCheckedTsv,
    [
      "日時\tコード\t形式\t重複回数",
      "2026-12-11 10:01:00\t4901234567894\tJAN / EAN-13\t0",
      "2026-12-11 10:03:00\tMAC: aa-bb-cc-dd-ee-ff\tQRコード\t1",
    ].join("\n")
  );

  // MAC table checked subset (only 2nd MAC)
  const macEntries = hooks.collectMacEntries(sampleRecords);
  const macCheckedTsv = hooks.buildMacCheckedTsv(macEntries, new Set(["AA:BB:CC:DD:EE:FF"]));
  assert.strictEqual(
    macCheckedTsv,
    [
      "MACアドレス\t元の値\t形式\t日時\t回数",
      "AA:BB:CC:DD:EE:FF\tMAC: aa-bb-cc-dd-ee-ff\tQRコード\t2026-12-11 10:03:00\t2",
    ].join("\n")
  );

  // Non-matching or empty selection produces empty string
  assert.strictEqual(hooks.buildRecordsCheckedTsv(sampleRecords, []), "");
  assert.strictEqual(hooks.buildRecordsCheckedTsv(sampleRecords, ["missing-id"]), "");
});

test("tap-tap selection state transitions and Shift+click extension", function () {
  // 1. First tap sets 1x1 anchor
  const s1 = hooks.applyCellTapSelection(null, 1, 1, 4, 4);
  assert.deepStrictEqual(toPlain(s1), {
    mode: "cell",
    anchorRow: 1,
    anchorCol: 1,
    endRow: 1,
    endCol: 1,
    stage: "anchor",
    includeHeader: false,
  });

  // 2. Tapping same anchor cell toggles off
  assert.strictEqual(hooks.applyCellTapSelection(s1, 1, 1, 4, 4), null);

  // 3. Tapping another cell extends rectangle from anchor
  const s2 = hooks.applyCellTapSelection(s1, 3, 2, 4, 4);
  assert.deepStrictEqual(toPlain(s2), {
    mode: "cell",
    anchorRow: 1,
    anchorCol: 1,
    endRow: 3,
    endCol: 2,
    stage: "extended",
    includeHeader: false,
  });

  // 4. Shift+click after finalized range keeps original anchor (1,1) and extends to (0,3)
  const sShift = hooks.applyCellTapSelection(s2, 0, 3, 4, 4, { shiftKey: true });
  assert.deepStrictEqual(toPlain(sShift), {
    mode: "cell",
    anchorRow: 1,
    anchorCol: 1,
    endRow: 0,
    endCol: 3,
    stage: "extended",
    includeHeader: false,
  });

  // 5. Normal tap after finalized range starts a new 1x1 anchor
  const s3 = hooks.applyCellTapSelection(s2, 0, 0, 4, 4);
  assert.deepStrictEqual(toPlain(s3), {
    mode: "cell",
    anchorRow: 0,
    anchorCol: 0,
    endRow: 0,
    endCol: 0,
    stage: "anchor",
    includeHeader: false,
  });
});

test("copy plan priority & dynamic button labels (cell range > checked rows > all rows)", function () {
  const rows = hooks.getRecordsTableRows(sampleRecords);
  const checked = new Set(["rec-1", "rec-3"]);

  // 1. Both cell range and checked rows active -> cell range wins
  const cellSel = {
    mode: "cell",
    anchorRow: 0,
    anchorCol: 1,
    endRow: 2,
    endCol: 2,
    stage: "extended",
    includeHeader: false,
  };
  const planCell = hooks.resolveTableCopyPlan(
    hooks.RECORDS_TABLE_HEADERS,
    rows,
    cellSel,
    checked
  );
  assert.strictEqual(planCell.kind, "cell");
  assert.strictEqual(planCell.buttonLabel, "選択範囲をコピー（3行×2列）");
  assert.strictEqual(planCell.includeHeader, false);
  assert.strictEqual(planCell.tsv.split("\n").length, 3);

  // 1b. Column selection and checked rows active -> column wins
  const colSel = {
    mode: "column",
    anchorRow: 0,
    anchorCol: 1,
    endRow: 3,
    endCol: 1,
    stage: "extended",
    includeHeader: true,
  };
  const planCol = hooks.resolveTableCopyPlan(
    hooks.RECORDS_TABLE_HEADERS,
    rows,
    colSel,
    checked
  );
  assert.strictEqual(planCol.kind, "column");
  assert.strictEqual(planCol.buttonLabel, "選択列をコピー（4行×1列・見出し付）");
  assert.strictEqual(planCol.includeHeader, true);
  assert.strictEqual(planCol.tsv.split("\n").length, 5); // header + 4 rows

  // 2. Checked rows only -> checked rows wins
  const planChecked = hooks.resolveTableCopyPlan(
    hooks.RECORDS_TABLE_HEADERS,
    rows,
    null,
    checked
  );
  assert.strictEqual(planChecked.kind, "checked");
  assert.strictEqual(planChecked.buttonLabel, "選択した2件をコピー");
  assert.strictEqual(planChecked.includeHeader, true);
  assert.strictEqual(planChecked.tsv.split("\n").length, 3); // header + 2 rows

  // 3. Neither -> all rows
  const planAll = hooks.resolveTableCopyPlan(
    hooks.RECORDS_TABLE_HEADERS,
    rows,
    null,
    new Set()
  );
  assert.strictEqual(planAll.kind, "all");
  assert.strictEqual(planAll.buttonLabel, "全件コピー");
  assert.strictEqual(planAll.tsv, hooks.buildRecordsTsv(sampleRecords));

  // 4. Empty table
  const planEmpty = hooks.resolveTableCopyPlan(
    hooks.RECORDS_TABLE_HEADERS,
    [],
    cellSel,
    checked
  );
  assert.strictEqual(planEmpty.kind, "empty");
  assert.strictEqual(planEmpty.buttonLabel, "全件コピー");
  assert.strictEqual(planEmpty.tsv, "");
});

test("selection state updates cleanly after record deletion, addition, and duplicate updates", function () {
  // Records where two records share the same normalized MAC (A8:5B:F7:C6:DC:22)
  const recordsWithSharedMac = [
    {
      id: "rec-shared-2",
      code: "a8:5b:f7:c6:dc:22",
      format: "QR_CODE",
      timestamp: "2026-12-11 10:05:00",
      duplicateCount: 0,
    },
    ...sampleRecords,
  ];

  const checkedRecordIds = new Set(["rec-1", "rec-2", "rec-3", "rec-shared-2"]);
  const checkedMacs = new Set(["A8:5B:F7:C6:DC:22", "AA:BB:CC:DD:EE:FF"]);

  // Delete rec-2 (one of two records for A8:5B:F7:C6:DC:22) and rec-3 (sole record for AA:BB:CC:DD:EE:FF)
  const remaining = recordsWithSharedMac.filter(function (r) {
    return r.id !== "rec-2" && r.id !== "rec-3";
  });

  const updated = hooks.updateSelectionAfterRecordDeletion(
    checkedRecordIds,
    checkedMacs,
    remaining
  );

  // Deleted record IDs removed, remaining preserved
  assert.deepStrictEqual(
    Array.from(updated.selectedRecordIds).sort(),
    ["rec-1", "rec-shared-2"]
  );
  // AA:BB:CC:DD:EE:FF removed (no records left), A8:5B:F7:C6:DC:22 preserved (rec-shared-2 remains)
  assert.deepStrictEqual(Array.from(updated.selectedMacKeys), ["A8:5B:F7:C6:DC:22"]);

  // Cell selection reconciliation:
  const cellSel = {
    mode: "cell",
    anchorRow: 0,
    anchorCol: 1,
    endRow: 1,
    endCol: 2,
    stage: "extended",
    includeHeader: false,
  };
  const prevKeys = ["rec-1", "rec-2", "rec-3", "rec-4"];
  // Same keys (e.g. duplicate count update) -> cell selection preserved
  assert.strictEqual(
    hooks.reconcileCellSelection(cellSel, prevKeys, ["rec-1", "rec-2", "rec-3", "rec-4"], 4),
    cellSel
  );
  // Row deleted -> safely cleared
  assert.strictEqual(
    hooks.reconcileCellSelection(cellSel, prevKeys, ["rec-1", "rec-3", "rec-4"], 4),
    null
  );
  // Row added -> safely cleared
  assert.strictEqual(
    hooks.reconcileCellSelection(
      cellSel,
      prevKeys,
      ["rec-1", "rec-2", "rec-3", "rec-4", "rec-5"],
      4
    ),
    null
  );

  // Select-all checkbox indeterminate / checked / disabled transitions
  assert.deepStrictEqual(toPlain(hooks.computeSelectAllCheckboxState(0, 0)), {
    checked: false,
    indeterminate: false,
    disabled: true,
  });
  assert.deepStrictEqual(toPlain(hooks.computeSelectAllCheckboxState(0, 3)), {
    checked: false,
    indeterminate: false,
    disabled: false,
  });
  assert.deepStrictEqual(toPlain(hooks.computeSelectAllCheckboxState(2, 3)), {
    checked: false,
    indeterminate: true,
    disabled: false,
  });
  assert.deepStrictEqual(toPlain(hooks.computeSelectAllCheckboxState(3, 3)), {
    checked: true,
    indeterminate: false,
    disabled: false,
  });
});

test("existing hooks backward compatibility (extractMacAddress, buildRecordsTsv, buildMacTsv, buildMacCsv)", function () {
  assert.strictEqual(hooks.extractMacAddress("A85BF7C6DC22"), "A8:5B:F7:C6:DC:22");
  assert.strictEqual(hooks.extractMacAddress("4901234567894"), null);

  const macEntries = hooks.collectMacEntries(sampleRecords);
  assert.strictEqual(macEntries.length, 2);
  assert.strictEqual(macEntries[0].mac, "A8:5B:F7:C6:DC:22");
  assert.strictEqual(macEntries[0].count, 3);
  assert.strictEqual(macEntries[1].mac, "AA:BB:CC:DD:EE:FF");
  assert.strictEqual(macEntries[1].count, 2);

  const fullMacTsv = hooks.buildMacTsv(macEntries);
  assert.strictEqual(fullMacTsv.split("\n")[0], "MACアドレス\t元の値\t形式\t日時\t回数");
  assert.strictEqual(fullMacTsv.split("\n").length, 3);

  const fullMacCsv = hooks.buildMacCsv(macEntries);
  assert.ok(fullMacCsv.startsWith("\uFEFFmac_address,original_value,format,timestamp,count\r\n"));
});

console.log("\nSummary: " + passed + " passed, " + failed + " failed");
if (failed > 0) {
  process.exit(1);
}
