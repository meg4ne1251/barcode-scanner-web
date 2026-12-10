(function () {
  "use strict";

  const STORAGE_KEY = "barcode_scanner_records_v1";
  const MODE_STORAGE_KEY = "barcode_scanner_mode_v1";
  const DEBOUNCE_MS = 2000;
  const SHUTTER_HOLD_MS = 1500;
  const SHUTTER_POLL_INTERVAL_MS = 150;

  const SCAN_MODES = {
    AUTO: "auto",
    SHUTTER: "shutter",
  };

  const FORMAT_LABELS = {
    QR_CODE: "QRコード",
    EAN_13: "JAN / EAN-13",
    EAN_8: "EAN-8",
    CODE_128: "Code 128",
    CODE_39: "Code 39",
    UPC_A: "UPC-A",
    UPC_E: "UPC-E",
    MANUAL: "手入力",
    UNKNOWN: "不明",
  };

  // DOM要素
  const elements = {
    totalCount: document.getElementById("total-count"),
    errorBanner: document.getElementById("error-banner"),
    errorTitle: document.getElementById("error-title"),
    errorMessage: document.getElementById("error-message"),
    btnDismissError: document.getElementById("btn-dismiss-error"),
    cameraStateBadge: document.getElementById("camera-state-badge"),
    btnModeAuto: document.getElementById("btn-mode-auto"),
    btnModeShutter: document.getElementById("btn-mode-shutter"),
    scannerViewport: document.getElementById("scanner-viewport"),
    shutterPanel: document.getElementById("shutter-panel"),
    shutterStatusBadge: document.getElementById("shutter-status-badge"),
    shutterPreview: document.getElementById("shutter-preview"),
    btnShutter: document.getElementById("btn-shutter"),
    shutterBtnLabel: document.getElementById("shutter-btn-label"),
    btnStart: document.getElementById("btn-start"),
    btnStop: document.getElementById("btn-stop"),
    cameraSelectWrap: document.getElementById("camera-select-wrap"),
    cameraSelect: document.getElementById("camera-select"),
    toggleFeedback: document.getElementById("toggle-feedback"),
    scanFeedback: document.getElementById("scan-feedback"),
    scanFeedbackTitle: document.getElementById("scan-feedback-title"),
    scanFeedbackDetail: document.getElementById("scan-feedback-detail"),
    manualForm: document.getElementById("manual-form"),
    manualCode: document.getElementById("manual-code"),
    manualFormat: document.getElementById("manual-format"),
    resultsCount: document.getElementById("results-count"),
    btnExportCsv: document.getElementById("btn-export-csv"),
    btnClearAll: document.getElementById("btn-clear-all"),
    emptyState: document.getElementById("empty-state"),
    resultsList: document.getElementById("results-list"),
  };

  // アプリ状態
  let records = [];
  let html5Qrcode = null;
  let isScanning = false;
  let isTransitioning = false;
  let cameraUiState = "idle";
  let selectedCameraId = "";
  let scanMode = SCAN_MODES.AUTO;
  let pendingDetection = null;
  let shutterPollTimer = null;
  let lastShutterUiSignature = "";
  let lastDetectedCode = null;
  let lastDetectedAt = 0;
  let flashTimer = null;
  let highlightRecordId = null;
  let audioCtx = null;

  // ---------------------------------------------------------------------------
  // ユーティリティ
  // ---------------------------------------------------------------------------

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  function formatTimestamp(date) {
    const d = date instanceof Date ? date : new Date(date);
    return (
      d.getFullYear() +
      "-" +
      pad2(d.getMonth() + 1) +
      "-" +
      pad2(d.getDate()) +
      " " +
      pad2(d.getHours()) +
      ":" +
      pad2(d.getMinutes()) +
      ":" +
      pad2(d.getSeconds())
    );
  }

  function formatFilenameTimestamp(date) {
    const d = date instanceof Date ? date : new Date();
    return (
      d.getFullYear() +
      pad2(d.getMonth() + 1) +
      pad2(d.getDate()) +
      "-" +
      pad2(d.getHours()) +
      pad2(d.getMinutes()) +
      pad2(d.getSeconds())
    );
  }

  function generateId() {
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  }

  function getFormatLabel(formatCode) {
    if (!formatCode) {
      return FORMAT_LABELS.UNKNOWN;
    }
    return FORMAT_LABELS[formatCode] || String(formatCode);
  }

  function extractFormatName(decodedResult) {
    if (
      decodedResult &&
      decodedResult.result &&
      decodedResult.result.format &&
      decodedResult.result.format.formatName
    ) {
      return String(decodedResult.result.format.formatName);
    }
    if (decodedResult && decodedResult.result && decodedResult.result.format) {
      return String(decodedResult.result.format);
    }
    return "UNKNOWN";
  }

  // ---------------------------------------------------------------------------
  // 永続化 (localStorage)
  // ---------------------------------------------------------------------------

  function loadRecords() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        return [];
      }
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed
        .filter(function (item) {
          return (
            item &&
            typeof item === "object" &&
            typeof item.code === "string" &&
            item.code.trim() !== ""
          );
        })
        .map(function (item) {
          return {
            id: typeof item.id === "string" && item.id ? item.id : generateId(),
            code: item.code,
            format: typeof item.format === "string" && item.format ? item.format : "UNKNOWN",
            timestamp:
              typeof item.timestamp === "string" && item.timestamp
                ? item.timestamp
                : formatTimestamp(new Date()),
            duplicateCount:
              typeof item.duplicateCount === "number" && item.duplicateCount > 0
                ? item.duplicateCount
                : 0,
            lastDuplicateAt:
              typeof item.lastDuplicateAt === "string" ? item.lastDuplicateAt : null,
          };
        });
    } catch (_err) {
      return [];
    }
  }

  function saveRecords() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    } catch (_err) {
      showError(
        "データの保存に失敗しました",
        "ブラウザのストレージ容量が不足しているか、プライベートブラウズ等の制限により保存できません。"
      );
    }
  }

  function loadScanMode() {
    try {
      const saved = window.localStorage.getItem(MODE_STORAGE_KEY);
      if (saved === SCAN_MODES.SHUTTER || saved === SCAN_MODES.AUTO) {
        return saved;
      }
      return SCAN_MODES.AUTO;
    } catch (_err) {
      return SCAN_MODES.AUTO;
    }
  }

  function saveScanMode(mode) {
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, mode);
    } catch (_err) {
      // ストレージ制限時はメモリ上のモード状態のみ維持
    }
  }

  // ---------------------------------------------------------------------------
  // サウンド・バイブレーション（フィードバック）
  // ---------------------------------------------------------------------------

  function ensureAudioContext() {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) {
        return null;
      }
      if (!audioCtx) {
        audioCtx = new AudioContextClass();
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(function () {});
      }
      return audioCtx;
    } catch (_err) {
      return null;
    }
  }

  function playTone(frequency, durationSec, startDelaySec, gainPeak) {
    const ctx = ensureAudioContext();
    if (!ctx) {
      return;
    }
    try {
      const now = ctx.currentTime + (startDelaySec || 0);
      const oscillator = ctx.createOscillator();
      const gainNode = ctx.createGain();

      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, now);

      gainNode.gain.setValueAtTime(0.0001, now);
      gainNode.gain.exponentialRampToValueAtTime(gainPeak || 0.18, now + 0.01);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

      oscillator.connect(gainNode);
      gainNode.connect(ctx.destination);

      oscillator.start(now);
      oscillator.stop(now + durationSec + 0.02);
    } catch (_err) {
      // 音声再生エラーは無視
    }
  }

  function triggerSuccessFeedback() {
    if (!elements.toggleFeedback.checked) {
      return;
    }
    playTone(1046.5, 0.11, 0, 0.18);
    try {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate(80);
      }
    } catch (_err) {
      // バイブレーション非対応端末は無視
    }
  }

  function triggerDuplicateFeedback() {
    if (!elements.toggleFeedback.checked) {
      return;
    }
    playTone(300, 0.09, 0, 0.16);
    playTone(240, 0.11, 0.12, 0.16);
    try {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate([60, 50, 60]);
      }
    } catch (_err) {
      // バイブレーション非対応端末は無視
    }
  }

  // ---------------------------------------------------------------------------
  // UI 表示更新
  // ---------------------------------------------------------------------------

  function showError(title, message) {
    elements.errorTitle.textContent = title;
    elements.errorMessage.textContent = message;
    elements.errorBanner.classList.remove("hidden");
  }

  function clearError() {
    elements.errorBanner.classList.add("hidden");
  }

  function showScanFeedback(type, title, detail) {
    elements.scanFeedback.className = "scan-feedback";
    if (type === "success") {
      elements.scanFeedback.classList.add("scan-feedback-success");
    } else if (type === "duplicate") {
      elements.scanFeedback.classList.add("scan-feedback-duplicate");
    } else {
      elements.scanFeedback.classList.add("scan-feedback-info");
    }
    elements.scanFeedbackTitle.textContent = title;
    elements.scanFeedbackDetail.textContent = detail || "";
  }

  function flashViewport(type) {
    elements.scannerViewport.classList.remove("flash-success", "flash-duplicate");
    if (flashTimer) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    // リフローを発生させてアニメーションを再適用
    void elements.scannerViewport.offsetWidth;
    if (type === "success") {
      elements.scannerViewport.classList.add("flash-success");
    } else if (type === "duplicate") {
      elements.scannerViewport.classList.add("flash-duplicate");
    }
    flashTimer = setTimeout(function () {
      elements.scannerViewport.classList.remove("flash-success", "flash-duplicate");
      flashTimer = null;
    }, 550);
  }

  function updateCameraUiState(state) {
    // state: "idle" | "starting" | "active"
    cameraUiState = state;
    elements.scannerViewport.dataset.state = state;
    elements.cameraStateBadge.className = "status-pill";

    if (state === "active") {
      elements.cameraStateBadge.classList.add("status-active");
      elements.cameraStateBadge.textContent = "スキャン中";
      elements.btnStart.textContent = "カメラ開始";
      elements.btnStart.disabled = true;
      elements.btnStop.disabled = false;
    } else if (state === "starting") {
      elements.cameraStateBadge.classList.add("status-starting");
      elements.cameraStateBadge.textContent = "起動中...";
      elements.btnStart.textContent = "起動中...";
      elements.btnStart.disabled = true;
      elements.btnStop.disabled = true;
    } else {
      elements.cameraStateBadge.classList.add("status-idle");
      elements.cameraStateBadge.textContent = "停止中";
      elements.btnStart.textContent = "カメラ開始";
      elements.btnStart.disabled = false;
      elements.btnStop.disabled = true;
    }

    syncShutterPolling();
    updateShutterUi();
  }

  // ---------------------------------------------------------------------------
  // スキャンモード・シャッター制御
  // ---------------------------------------------------------------------------

  function getActivePendingDetection(nowMs) {
    if (
      !isScanning ||
      isTransitioning ||
      scanMode !== SCAN_MODES.SHUTTER ||
      !pendingDetection
    ) {
      return null;
    }
    const currentMs = typeof nowMs === "number" ? nowMs : Date.now();
    if (currentMs - pendingDetection.detectedAt > SHUTTER_HOLD_MS) {
      return null;
    }
    return pendingDetection;
  }

  function clearPendingDetection() {
    pendingDetection = null;
    updateShutterUi();
  }

  function startShutterPolling() {
    if (shutterPollTimer !== null) {
      return;
    }
    shutterPollTimer = setInterval(function () {
      if (pendingDetection && !getActivePendingDetection()) {
        pendingDetection = null;
      }
      updateShutterUi();
    }, SHUTTER_POLL_INTERVAL_MS);
  }

  function stopShutterPolling() {
    if (shutterPollTimer !== null) {
      clearInterval(shutterPollTimer);
      shutterPollTimer = null;
    }
  }

  function syncShutterPolling() {
    if (isScanning && scanMode === SCAN_MODES.SHUTTER) {
      startShutterPolling();
    } else {
      stopShutterPolling();
    }
  }

  function updateModeUi() {
    const isShutter = scanMode === SCAN_MODES.SHUTTER;

    elements.btnModeAuto.classList.toggle("is-active", !isShutter);
    elements.btnModeAuto.setAttribute("aria-pressed", String(!isShutter));

    elements.btnModeShutter.classList.toggle("is-active", isShutter);
    elements.btnModeShutter.setAttribute("aria-pressed", String(isShutter));

    elements.shutterPanel.classList.toggle("hidden", !isShutter);
  }

  function updateShutterUi() {
    const isShutter = scanMode === SCAN_MODES.SHUTTER;
    const active = getActivePendingDetection();

    let state = "waiting";
    if (!isShutter) {
      state = "hidden";
    } else if (!isScanning) {
      state = cameraUiState === "starting" ? "starting" : "idle";
    } else if (active) {
      state = "detected";
    }

    const signature =
      state + "|" + (active ? active.code + "|" + active.format : "");
    if (signature === lastShutterUiSignature) {
      return;
    }
    lastShutterUiSignature = signature;

    const isDetected = state === "detected";
    elements.shutterPanel.dataset.detected = isDetected ? "true" : "false";
    elements.scannerViewport.classList.toggle("is-detecting", isDetected);
    elements.btnShutter.classList.toggle("is-detected", isDetected);
    elements.btnShutter.disabled = !isDetected;

    if (state === "detected") {
      const previewText = active.code + "（" + getFormatLabel(active.format) + "）";
      elements.shutterStatusBadge.textContent = "検出中";
      elements.shutterPreview.textContent = previewText;
      elements.shutterPreview.title = previewText;
      elements.shutterBtnLabel.textContent = "検出中・シャッターで登録";
    } else if (state === "starting") {
      elements.shutterStatusBadge.textContent = "起動中";
      elements.shutterPreview.textContent = "カメラを起動しています...";
      elements.shutterPreview.title = "";
      elements.shutterBtnLabel.textContent = "シャッター（起動中...）";
    } else if (state === "waiting") {
      elements.shutterStatusBadge.textContent = "未検出";
      elements.shutterPreview.textContent = "コードを枠内にかざしてください";
      elements.shutterPreview.title = "";
      elements.shutterBtnLabel.textContent = "シャッター（コード未検出）";
    } else {
      elements.shutterStatusBadge.textContent = "停止中";
      elements.shutterPreview.textContent = "「カメラ開始」を押してコードをかざしてください";
      elements.shutterPreview.title = "";
      elements.shutterBtnLabel.textContent = "シャッター（カメラ停止中）";
    }
  }

  function setScanMode(nextMode, options) {
    const normalized =
      nextMode === SCAN_MODES.SHUTTER ? SCAN_MODES.SHUTTER : SCAN_MODES.AUTO;
    const shouldPersist = !options || options.persist !== false;
    const force = Boolean(options && options.force);

    if (!force && normalized === scanMode) {
      return;
    }

    scanMode = normalized;
    if (shouldPersist) {
      saveScanMode(scanMode);
    }

    pendingDetection = null;
    updateModeUi();
    syncShutterPolling();
    updateShutterUi();
  }

  function handleShutterCapture() {
    ensureAudioContext();

    const active = getActivePendingDetection();
    if (!active) {
      clearPendingDetection();
      return;
    }

    registerCode(active.code, active.format, "shutter");
  }

  function renderRecords() {
    const count = records.length;
    elements.totalCount.textContent = String(count);
    elements.resultsCount.textContent = count + "件";

    const isEmpty = count === 0;
    elements.emptyState.classList.toggle("hidden", !isEmpty);
    elements.btnExportCsv.disabled = isEmpty;
    elements.btnClearAll.disabled = isEmpty;

    elements.resultsList.textContent = "";

    const fragment = document.createDocumentFragment();
    records.forEach(function (record) {
      const li = document.createElement("li");
      li.className = "result-item";
      li.dataset.recordId = record.id;

      if (record.duplicateCount > 0) {
        li.classList.add("is-duplicate");
      }
      if (highlightRecordId && highlightRecordId === record.id) {
        li.classList.add("is-highlighted");
      }

      const content = document.createElement("div");
      content.className = "result-content";

      const codeEl = document.createElement("div");
      codeEl.className = "result-code";
      codeEl.textContent = record.code;
      content.appendChild(codeEl);

      const meta = document.createElement("div");
      meta.className = "result-meta";

      const formatBadge = document.createElement("span");
      formatBadge.className = "badge badge-format";
      formatBadge.textContent = getFormatLabel(record.format);
      meta.appendChild(formatBadge);

      if (record.duplicateCount > 0) {
        const dupBadge = document.createElement("span");
        dupBadge.className = "badge badge-duplicate";
        dupBadge.textContent =
          record.duplicateCount > 1
            ? "重複 (" + record.duplicateCount + "回)"
            : "重複";
        meta.appendChild(dupBadge);
      }

      const timeEl = document.createElement("time");
      timeEl.className = "result-time";
      timeEl.dateTime = record.timestamp;
      timeEl.textContent = record.timestamp;
      meta.appendChild(timeEl);

      content.appendChild(meta);

      if (record.duplicateCount > 0 && record.lastDuplicateAt) {
        const dupNote = document.createElement("div");
        dupNote.className = "result-duplicate-note";
        dupNote.textContent =
          "重複スキャンを検出（最終: " + record.lastDuplicateAt + " / 二重カウントなし）";
        content.appendChild(dupNote);
      }

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "btn btn-delete-item";
      deleteBtn.dataset.deleteId = record.id;
      deleteBtn.textContent = "削除";
      deleteBtn.setAttribute("aria-label", "コード " + record.code + " を削除");

      li.appendChild(content);
      li.appendChild(deleteBtn);
      fragment.appendChild(li);
    });

    elements.resultsList.appendChild(fragment);
    highlightRecordId = null;
  }

  // ---------------------------------------------------------------------------
  // コード登録・重複チェック・削除
  // ---------------------------------------------------------------------------

  function registerCode(rawCode, format, source) {
    const code = String(rawCode || "").trim();
    if (!code) {
      return;
    }

    const nowMs = Date.now();
    // 自動スキャンモード（source === "camera"）のみ同一コード連続読み取りをデバウンス
    // シャッター押下（source === "shutter"）はデバウンスを回避し、重複チェックのみ通す
    if (source === "camera") {
      if (code === lastDetectedCode && nowMs - lastDetectedAt < DEBOUNCE_MS) {
        return;
      }
      lastDetectedCode = code;
      lastDetectedAt = nowMs;
    }

    const nowTimestamp = formatTimestamp(new Date(nowMs));
    const existing = records.find(function (item) {
      return item.code === code;
    });

    if (existing) {
      existing.duplicateCount = (existing.duplicateCount || 0) + 1;
      existing.lastDuplicateAt = nowTimestamp;
      highlightRecordId = existing.id;
      saveRecords();
      renderRecords();

      triggerDuplicateFeedback();
      if (source === "camera" || source === "shutter") {
        flashViewport("duplicate");
      }
      showScanFeedback(
        "duplicate",
        "重複スキャン（二重カウントしません）",
        code + " はすでに登録済みです（初回: " + existing.timestamp + "）"
      );
      return;
    }

    const newRecord = {
      id: generateId(),
      code: code,
      format: format || "UNKNOWN",
      timestamp: nowTimestamp,
      duplicateCount: 0,
      lastDuplicateAt: null,
    };

    records.unshift(newRecord);
    saveRecords();
    renderRecords();

    triggerSuccessFeedback();
    if (source === "camera" || source === "shutter") {
      flashViewport("success");
    }
    showScanFeedback(
      "success",
      source === "manual" ? "手入力で追加しました" : "読み取り成功",
      code + "（" + getFormatLabel(newRecord.format) + "）"
    );
  }

  function deleteRecordById(id) {
    const target = records.find(function (item) {
      return item.id === id;
    });
    if (!target) {
      return;
    }
    records = records.filter(function (item) {
      return item.id !== id;
    });
    if (lastDetectedCode === target.code) {
      lastDetectedCode = null;
      lastDetectedAt = 0;
    }
    saveRecords();
    renderRecords();
  }

  function clearAllRecords() {
    if (records.length === 0) {
      return;
    }
    const ok = window.confirm(
      "スキャン結果（" +
        records.length +
        "件）をすべて削除しますか？\nこの操作は取り消せません。"
    );
    if (!ok) {
      return;
    }
    records = [];
    lastDetectedCode = null;
    lastDetectedAt = 0;
    saveRecords();
    renderRecords();
    showScanFeedback("info", "全件削除しました", "スキャン結果をすべて消去しました。");
  }

  // ---------------------------------------------------------------------------
  // CSV エクスポート (BOM付き UTF-8)
  // ---------------------------------------------------------------------------

  function escapeCsvField(value) {
    const str = String(value == null ? "" : value);
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function exportCsv() {
    if (records.length === 0) {
      return;
    }
    const lines = ["timestamp,format,code"];
    records.forEach(function (record) {
      lines.push(
        [
          escapeCsvField(record.timestamp),
          escapeCsvField(record.format),
          escapeCsvField(record.code),
        ].join(",")
      );
    });

    const csvContent = "\uFEFF" + lines.join("\r\n") + "\r\n";
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = url;
    link.download = "barcode-scans-" + formatFilenameTimestamp(new Date()) + ".csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  // ---------------------------------------------------------------------------
  // カメラ環境チェック・エラー分類
  // ---------------------------------------------------------------------------

  function checkCameraEnvironment() {
    if (typeof window.Html5Qrcode === "undefined" || typeof window.Html5QrcodeSupportedFormats === "undefined") {
      return {
        ok: false,
        title: "スキャナーライブラリの読み込みに失敗しました",
        message:
          "vendor/html5-qrcode.min.js を読み込めませんでした。ページを再読み込みするか、ファイル配置を確認してください。",
      };
    }

    if (!window.isSecureContext) {
      return {
        ok: false,
        title: "HTTPS接続が必要です",
        message:
          "スマホのブラウザでカメラを使うにはHTTPS接続（セキュアコンテキスト）が必要です。\n現在のURL（" +
          window.location.origin +
          "）はHTTPSではないためカメラを利用できません。Cloudflare Tunnel などのHTTPS URLからアクセスしてください。\n※カメラを使わずに下の「手入力で追加」から登録することは可能です。",
      };
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      return {
        ok: false,
        title: "HTTPS接続が必要です（カメラAPI非対応）",
        message:
          "このブラウザ環境ではカメラ機能（getUserMedia）を利用できません。HTTPS接続でアクセスしているか確認し、対応ブラウザ（Chrome / Safari 等）で開いてください。\n※下の「手入力で追加」はそのまま利用できます。",
      };
    }

    return { ok: true };
  }

  function describeCameraError(err) {
    const name = err && typeof err === "object" && err.name ? String(err.name) : "";
    const rawMsg =
      err && typeof err === "object" && err.message
        ? String(err.message)
        : String(err || "");
    const combined = (name + " " + rawMsg).toLowerCase();

    if (
      !window.isSecureContext ||
      name === "SecurityError" ||
      combined.includes("secure context") ||
      combined.includes("only secure origins") ||
      combined.includes("camera streaming not supported") ||
      combined.includes("navigator.mediadevices not supported")
    ) {
      return {
        title: "HTTPS接続が必要です",
        message:
          "セキュリティ制限によりカメラにアクセスできません。HTTPS URL（Cloudflare Tunnel 等）から開いてください。",
      };
    }

    if (
      name === "NotAllowedError" ||
      name === "PermissionDeniedError" ||
      combined.includes("notallowederror") ||
      combined.includes("permission denied") ||
      combined.includes("permission dismissed")
    ) {
      return {
        title: "カメラ権限が拒否されました",
        message:
          "カメラの利用が許可されていません。ブラウザのアドレスバー付近の設定、または端末の設定画面からこのサイトのカメラ権限を許可し、再度「カメラ開始」を押してください。",
      };
    }

    if (
      name === "NotFoundError" ||
      name === "DevicesNotFoundError" ||
      combined.includes("notfounderror") ||
      combined.includes("requested device not found") ||
      combined.includes("no camera")
    ) {
      return {
        title: "カメラが見つかりません",
        message:
          "利用可能なカメラが検出できませんでした。カメラが接続・有効化されているか確認するか、下の「手入力で追加」をご利用ください。",
      };
    }

    if (
      name === "NotReadableError" ||
      name === "TrackStartError" ||
      combined.includes("notreadableerror") ||
      combined.includes("could not start video source")
    ) {
      return {
        title: "カメラを起動できませんでした",
        message:
          "他のアプリがカメラを使用中か、カメラの初期化に失敗しました。他のアプリを閉じてから再度お試しください。",
      };
    }

    if (
      name === "OverconstrainedError" ||
      name === "ConstraintNotSatisfiedError" ||
      combined.includes("overconstrainederror")
    ) {
      return {
        title: "カメラ設定の取得に失敗しました",
        message:
          "指定したカメラ条件に対応していない可能性があります。別のカメラを選択して再度お試しください。",
      };
    }

    return {
      title: "カメラの起動中にエラーが発生しました",
      message: rawMsg
        ? "カメラを開始できませんでした。\n詳細: " + rawMsg
        : "カメラを開始できませんでした。権限や接続状況を確認して再度お試しください。",
    };
  }

  // ---------------------------------------------------------------------------
  // html5-qrcode カメラ制御
  // ---------------------------------------------------------------------------

  function getSupportedFormats() {
    const F = window.Html5QrcodeSupportedFormats;
    return [
      F.QR_CODE,
      F.EAN_13,
      F.EAN_8,
      F.CODE_128,
      F.CODE_39,
      F.UPC_A,
      F.UPC_E,
    ];
  }

  function getScannerInstance() {
    if (!html5Qrcode) {
      html5Qrcode = new window.Html5Qrcode("reader", {
        formatsToSupport: getSupportedFormats(),
        useBarCodeDetectorIfSupported: true,
        verbose: false,
      });
    }
    return html5Qrcode;
  }

  function getScanConfig() {
    return {
      fps: 10,
      qrbox: function (viewfinderWidth, viewfinderHeight) {
        const maxWidth = Math.max(50, viewfinderWidth - 16);
        const maxHeight = Math.max(50, viewfinderHeight - 16);
        const width = Math.max(50, Math.min(Math.floor(viewfinderWidth * 0.85), 360, maxWidth));
        const height = Math.max(50, Math.min(Math.floor(viewfinderHeight * 0.65), 240, maxHeight));
        return { width: width, height: height };
      },
    };
  }

  function onScanSuccess(decodedText, decodedResult) {
    if (!isScanning || isTransitioning) {
      return;
    }
    const code = String(decodedText || "").trim();
    if (!code) {
      return;
    }
    const format = extractFormatName(decodedResult);

    if (scanMode === SCAN_MODES.SHUTTER) {
      pendingDetection = {
        code: code,
        format: format,
        detectedAt: Date.now(),
      };
      updateShutterUi();
      return;
    }

    registerCode(code, format, "camera");
  }

  function onScanFailure(_errorMessage) {
    // 毎フレームの未検出エラーは無視
  }

  function pickPreferredCamera(cameras) {
    if (!Array.isArray(cameras) || cameras.length === 0) {
      return null;
    }
    const rear = cameras.find(function (cam) {
      return /back|rear|environment|背面/i.test(cam.label || "");
    });
    return rear || cameras[0];
  }

  async function refreshCameraList() {
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.enumerateDevices !== "function"
      ) {
        return;
      }
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras = devices
        .filter(function (device) {
          return device.kind === "videoinput" && device.deviceId;
        })
        .map(function (device, index) {
          return {
            id: device.deviceId,
            label: device.label || "カメラ " + (index + 1),
          };
        });

      if (cameras.length <= 1) {
        elements.cameraSelectWrap.classList.add("hidden");
        return;
      }

      const previousValue = selectedCameraId || elements.cameraSelect.value;
      elements.cameraSelect.textContent = "";

      const autoOption = document.createElement("option");
      autoOption.value = "";
      autoOption.textContent = "自動（背面カメラ優先）";
      elements.cameraSelect.appendChild(autoOption);

      cameras.forEach(function (cam) {
        const option = document.createElement("option");
        option.value = cam.id;
        option.textContent = cam.label;
        elements.cameraSelect.appendChild(option);
      });

      if (
        previousValue &&
        cameras.some(function (cam) {
          return cam.id === previousValue;
        })
      ) {
        elements.cameraSelect.value = previousValue;
      } else {
        elements.cameraSelect.value = "";
      }

      elements.cameraSelectWrap.classList.remove("hidden");
    } catch (_err) {
      // カメラ一覧取得失敗時はデフォルト選択のまま継続
    }
  }

  async function startScanner() {
    if (isScanning || isTransitioning) {
      return;
    }

    ensureAudioContext();

    const envCheck = checkCameraEnvironment();
    if (!envCheck.ok) {
      showError(envCheck.title, envCheck.message);
      return;
    }

    clearError();
    isTransitioning = true;
    pendingDetection = null;
    updateCameraUiState("starting");

    const scanner = getScannerInstance();
    const scanConfig = getScanConfig();
    const cameraTarget = selectedCameraId
      ? selectedCameraId
      : { facingMode: "environment" };

    try {
      await scanner.start(cameraTarget, scanConfig, onScanSuccess, onScanFailure);
      isScanning = true;
      pendingDetection = null;
      updateCameraUiState("active");
      refreshCameraList();
    } catch (primaryErr) {
      // 背面カメラ制約で失敗した場合（前面カメラのみの端末など）は検出したカメラで再試行
      let startedFallback = false;
      const errName = primaryErr && primaryErr.name ? String(primaryErr.name) : "";
      const errText = String(primaryErr || "").toLowerCase();
      const canFallback =
        !selectedCameraId &&
        (errName === "OverconstrainedError" ||
          errName === "NotFoundError" ||
          errText.includes("overconstrained") ||
          errText.includes("requested device not found"));

      if (canFallback) {
        try {
          const cameras = await window.Html5Qrcode.getCameras();
          const fallbackCam = pickPreferredCamera(cameras);
          if (fallbackCam) {
            await scanner.start(
              fallbackCam.id,
              scanConfig,
              onScanSuccess,
              onScanFailure
            );
            selectedCameraId = fallbackCam.id;
            isScanning = true;
            pendingDetection = null;
            startedFallback = true;
            updateCameraUiState("active");
            refreshCameraList();
          }
        } catch (_fallbackErr) {
          // フォールバックも失敗した場合は元のエラーを表示
        }
      }

      if (!startedFallback) {
        try {
          scanner.clear();
        } catch (_clearErr) {
          // クリアエラーは無視
        }
        isScanning = false;
        pendingDetection = null;
        updateCameraUiState("idle");
        const described = describeCameraError(primaryErr);
        showError(described.title, described.message);
      }
    } finally {
      isTransitioning = false;
    }
  }

  async function stopScanner() {
    if (!isScanning || isTransitioning || !html5Qrcode) {
      return;
    }

    isTransitioning = true;
    pendingDetection = null;
    stopShutterPolling();
    updateShutterUi();
    elements.btnStop.disabled = true;

    try {
      await html5Qrcode.stop();
    } catch (_err) {
      // 停止時の軽微なエラーは無視してUIをリセット
    } finally {
      try {
        html5Qrcode.clear();
      } catch (_clearErr) {
        // クリアエラーは無視
      }
      isScanning = false;
      isTransitioning = false;
      pendingDetection = null;
      updateCameraUiState("idle");
    }
  }

  // ---------------------------------------------------------------------------
  // イベント登録・初期化
  // ---------------------------------------------------------------------------

  function bindEvents() {
    elements.btnDismissError.addEventListener("click", clearError);

    elements.btnModeAuto.addEventListener("click", function () {
      setScanMode(SCAN_MODES.AUTO);
    });

    elements.btnModeShutter.addEventListener("click", function () {
      setScanMode(SCAN_MODES.SHUTTER);
    });

    elements.btnShutter.addEventListener("click", handleShutterCapture);

    elements.btnStart.addEventListener("click", function () {
      startScanner();
    });

    elements.btnStop.addEventListener("click", function () {
      stopScanner();
    });

    elements.cameraSelect.addEventListener("change", async function () {
      selectedCameraId = elements.cameraSelect.value;
      if (isScanning) {
        await stopScanner();
        await startScanner();
      }
    });

    elements.manualForm.addEventListener("submit", function (event) {
      event.preventDefault();
      ensureAudioContext();

      const value = elements.manualCode.value.trim();
      if (!value) {
        showScanFeedback("info", "コードを入力してください", "空の値は追加できません。");
        elements.manualCode.focus();
        return;
      }

      const format = elements.manualFormat.value || "MANUAL";
      registerCode(value, format, "manual");
      elements.manualCode.value = "";
      elements.manualCode.focus();
    });

    elements.resultsList.addEventListener("click", function (event) {
      const target = event.target.closest("[data-delete-id]");
      if (!target) {
        return;
      }
      deleteRecordById(target.dataset.deleteId);
    });

    elements.btnExportCsv.addEventListener("click", exportCsv);
    elements.btnClearAll.addEventListener("click", clearAllRecords);

    window.addEventListener("pagehide", function () {
      stopShutterPolling();
      if (isScanning && html5Qrcode) {
        try {
          html5Qrcode.stop().catch(function () {});
        } catch (_err) {
          // ページ離脱時のエラーは無視
        }
      }
    });
  }

  function init() {
    records = loadRecords();
    renderRecords();
    setScanMode(loadScanMode(), { persist: false, force: true });
    updateCameraUiState("idle");
    bindEvents();

    // 初期表示時にセキュアコンテキスト・カメラAPIをチェックして必要なら案内を表示
    const envCheck = checkCameraEnvironment();
    if (!envCheck.ok) {
      showError(envCheck.title, envCheck.message);
    }
  }

  init();
})();
