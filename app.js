(function () {
  "use strict";

  const STORAGE_KEY = "barcode_scanner_records_v1";
  // v1 で保存されていた旧デフォルト（自動スキャン）を初回のみリセットし、シャッターを新デフォルトとする
  const MODE_STORAGE_KEY = "barcode_scanner_mode_v2";
  const DEBOUNCE_MS = 2000;
  // 赤枠表示とシャッタープレビューの保持時間を統一し、両者が常に一致するようにする
  const DETECTION_HOLD_MS = 1000;
  // 保持フェード開始までの猶予時間（通常追従中は不透明度100%を維持）
  const DETECTION_FADE_START_MS = 240;
  // 保持期限直前の最小不透明度（保持中であることを視覚的に示す）
  const DETECTION_MIN_ALPHA = 0.25;
  // 追跡ヒステリシス: 現行ターゲットと同一コードの実効距離を割り引き隣接コードへのちらつきを抑える
  const TARGET_HYSTERESIS_DISTANCE_FACTOR = 0.65;
  // 枠外・副次コード（オレンジ破線）の表示保持時間（全フレーム非実行サイクル間でもちらつきを防止）
  const SECONDARY_HOLD_MS = 800;
  // 検出有効期限の監視・保持フェード再描画のポーリング間隔
  const DETECTION_POLL_INTERVAL_MS = 80;
  // ネイティブ BarcodeDetector の目標サイクル間隔（開始時刻基準の自己スケジューリング）
  const NATIVE_DETECT_CYCLE_MS = 150;
  // 処理時間が長い端末でもメインスレッドを塞がないための最小待機時間
  const NATIVE_DETECT_MIN_DELAY_MS = 25;
  // カメラ取得時の希望フレームレート
  const CAMERA_IDEAL_FRAME_RATE = 30;
  // カメラ取得時の段階的解像度プロファイル
  // （2560x1440 → 1920x1080 → 1280x720 → 解像度制約なし+frameRate → 制約なし）
  const CAMERA_RESOLUTION_PROFILES = [
    { width: 2560, height: 1440, frameRate: CAMERA_IDEAL_FRAME_RATE },
    { width: 1920, height: 1080, frameRate: CAMERA_IDEAL_FRAME_RATE },
    { width: 1280, height: 720, frameRate: CAMERA_IDEAL_FRAME_RATE },
    { frameRate: CAMERA_IDEAL_FRAME_RATE },
    null,
  ];
  // 扁平コード向け強化検出パス（中央クロップ＋アップスケール）のパラメータ
  const ENHANCED_CROP_MIN_WIDTH_RATIO = 0.8;
  const ENHANCED_CROP_MAX_WIDTH_RATIO = 0.9;
  const ENHANCED_CROP_MIN_HEIGHT_RATIO = 0.3;
  const ENHANCED_CROP_MAX_HEIGHT_RATIO = 0.5;
  // 適応的負荷削減（load shedding）プロファイル
  // サイクルが 150ms 予算を超過し続けると段階的に負荷を下げ、余裕が戻ると段階的に回復する
  const LOAD_SHEDDING_PROFILES = [
    {
      level: 0,
      label: "normal",
      enhancedMaxEdge: 2048,
      enhancedMaxPixels: 1600000,
      enhancedScaleMultiplier: 1.0,
      enhancedQuality: "high",
      fullFrameEvery: 4,
      zxingEvery: 2,
      zxingWhenBdHitEvery: 6,
      zxingMaxLongEdge: 1280,
    },
    {
      level: 1,
      label: "light",
      enhancedMaxEdge: 1600,
      enhancedMaxPixels: 1100000,
      enhancedScaleMultiplier: 0.85,
      enhancedQuality: "medium",
      fullFrameEvery: 5,
      zxingEvery: 4,
      zxingWhenBdHitEvery: 0,
      zxingMaxLongEdge: 1024,
    },
    {
      level: 2,
      label: "medium",
      enhancedMaxEdge: 1280,
      enhancedMaxPixels: 750000,
      enhancedScaleMultiplier: 0.7,
      enhancedQuality: "medium",
      fullFrameEvery: 0,
      zxingEvery: 6,
      zxingWhenBdHitEvery: 0,
      zxingMaxLongEdge: 960,
    },
    {
      level: 3,
      label: "heavy",
      enhancedMaxEdge: 960,
      enhancedMaxPixels: 480000,
      enhancedScaleMultiplier: 0.55,
      enhancedQuality: "low",
      fullFrameEvery: 0,
      zxingEvery: 10,
      zxingWhenBdHitEvery: 0,
      zxingMaxLongEdge: 800,
    },
  ];
  const LOAD_SYNC_BUDGET_MS = 45;
  const LOAD_ESCALATE_STREAK = 3;
  const LOAD_SEVERE_ESCALATE_STREAK = 2;
  const LOAD_RECOVER_STREAK = 12;
  const LOAD_ESCALATE_COOLDOWN_CYCLES = 4;
  const LOAD_RECOVER_COOLDOWN_CYCLES = 6;
  // トーチ・ズーム・モード切替直後の優先応答ウィンドウ（非必須パスを一時抑制）
  const USER_CONTROL_PRIORITY_MS = 260;
  // ZXing 補助エンジン（Web Worker・傾き耐性用回転補正パス）のパラメータ
  const ZXING_WORKER_URL = "./vendor/zxing-worker.js?v=6";
  const ZXING_ROTATION_ANGLES = [0, 10, -10, 20, -20];
  const ZXING_WORKER_TIMEOUT_MS = 6000;
  const ZXING_RESULT_MAX_AGE_MS = 1200;
  const ZXING_BD_SNAPSHOT_TTL_MS = 380;
  const SCAN_STATS_DEBUG_LOG_EVERY = 20;

  const SCAN_MODES = {
    AUTO: "auto",
    SHUTTER: "shutter",
  };

  const TABS = {
    SCAN: "scan",
    TABLE: "table",
    MAC: "mac",
  };

  const RECORDS_TABLE_HEADERS = ["日時", "コード", "形式", "重複回数"];
  const MAC_TABLE_HEADERS = ["MACアドレス", "元の値", "形式", "日時", "回数"];

  // ネイティブ BarcodeDetector API で利用するバーコード形式
  const REQUESTED_BD_FORMATS = [
    "qr_code",
    "ean_13",
    "ean_8",
    "code_128",
    "code_39",
    "upc_a",
    "upc_e",
  ];

  // ネイティブ BarcodeDetector を採用するための必須形式
  // （macOS Chrome の Apple Vision バックエンドは UPC-A を EAN-13 として扱うため upc_a のみ欠落を許容）
  const CORE_BD_FORMATS = [
    "qr_code",
    "ean_13",
    "ean_8",
    "code_128",
    "code_39",
    "upc_e",
  ];

  const BARCODE_DETECTOR_FORMAT_MAP = {
    qr_code: "QR_CODE",
    ean_13: "EAN_13",
    ean_8: "EAN_8",
    code_128: "CODE_128",
    code_39: "CODE_39",
    upc_a: "UPC_A",
    upc_e: "UPC_E",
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
    reader: document.getElementById("reader"),
    scannerReticle: document.getElementById("scanner-reticle"),
    scannerTargetBox: document.getElementById("scanner-target-box"),
    scannerOverlay: document.getElementById("scanner-overlay"),
    btnTorch: document.getElementById("btn-torch"),
    torchBtnLabel: document.getElementById("torch-btn-label"),
    zoomControl: document.getElementById("zoom-control"),
    btnZoomOut: document.getElementById("btn-zoom-out"),
    zoomSlider: document.getElementById("zoom-slider"),
    btnZoomIn: document.getElementById("btn-zoom-in"),
    zoomValue: document.getElementById("zoom-value"),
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
    tabScan: document.getElementById("tab-scan"),
    tabTable: document.getElementById("tab-table"),
    tabMac: document.getElementById("tab-mac"),
    tabBadgeTable: document.getElementById("tab-badge-table"),
    tabBadgeMac: document.getElementById("tab-badge-mac"),
    panelScan: document.getElementById("panel-scan"),
    panelTable: document.getElementById("panel-table"),
    panelMac: document.getElementById("panel-mac"),
    tableCount: document.getElementById("table-count"),
    btnCopyRecordsTable: document.getElementById("btn-copy-records-table"),
    btnClearRecordsSelection: document.getElementById("btn-clear-records-selection"),
    recordsSelectionBar: document.getElementById("records-selection-bar"),
    recordsSelectionHint: document.getElementById("records-selection-hint"),
    tableFeedback: document.getElementById("table-feedback"),
    tableEmptyState: document.getElementById("table-empty-state"),
    recordsTableWrapper: document.getElementById("records-table-wrapper"),
    recordsTable: document.getElementById("records-table"),
    recordsSelectAll: document.getElementById("records-select-all"),
    recordsTableBody: document.getElementById("records-table-body"),
    macCount: document.getElementById("mac-count"),
    btnCopyMacTable: document.getElementById("btn-copy-mac-table"),
    btnClearMacSelection: document.getElementById("btn-clear-mac-selection"),
    btnExportMacCsv: document.getElementById("btn-export-mac-csv"),
    macSelectionBar: document.getElementById("mac-selection-bar"),
    macSelectionHint: document.getElementById("mac-selection-hint"),
    macFeedback: document.getElementById("mac-feedback"),
    macEmptyState: document.getElementById("mac-empty-state"),
    macTableWrapper: document.getElementById("mac-table-wrapper"),
    macTable: document.getElementById("mac-table"),
    macSelectAll: document.getElementById("mac-select-all"),
    macTableBody: document.getElementById("mac-table-body"),
  };

  // アプリ状態
  let records = [];
  let activeTab = TABS.SCAN;
  let copyFeedbackTimers = {
    tableBtn: null,
    tableBanner: null,
    macBtn: null,
    macBanner: null,
  };
  // 表のセル範囲選択・行チェック選択状態（チェックはID/正規化MACでリアルタイム再描画をまたいで保持）
  const tableSelectionState = {
    records: {
      selectedKeys: new Set(),
      cellSelection: null,
      rowKeys: [],
      rows: [],
    },
    mac: {
      selectedKeys: new Set(),
      cellSelection: null,
      rowKeys: [],
      rows: [],
    },
  };
  let activeMouseCellDrag = null;
  let suppressTableClick = null;
  let html5Qrcode = null;
  let activeBackend = null; // "native" | "html5-qrcode" | null
  let isScanning = false;
  let isTransitioning = false;
  let cameraUiState = "idle";
  let selectedCameraId = "";
  let scanMode = SCAN_MODES.SHUTTER;
  let scanModeVersion = 0;
  let scanSessionId = 0;

  // ネイティブ BarcodeDetector バックエンド状態
  let nativeDetector = null;
  let nativeStream = null;
  let nativeVideoElement = null;
  let nativeOffscreenCanvas = null;
  let nativeOffscreenCtx = null;
  let nativeEnhancedCanvas = null;
  let nativeEnhancedCtx = null;
  let nativeUseCanvasSource = false;
  let nativeImageBitmapSupport = "unknown"; // "unknown" | "supported" | "unsupported"
  let nativeImageBitmapErrors = 0;
  let nativeDetectTimer = null;
  let nativeDetectInFlight = false;
  let nativeDetectStepSeq = 0;
  let nativeDetectInFlightToken = 0;
  let nativeConsecutiveErrors = 0;
  let nativeHasSucceeded = false;
  let nativeCycleIndex = 0;
  let nativeLastStepStartMs = 0;
  let lastNativeBdSnapshot = null;
  let lastUserControlPerfMs = 0;

  // 適応的負荷削減（load shedding）状態
  let loadSheddingLevel = 0;
  let loadCycleEmaMs = 0;
  let loadSyncEmaMs = 0;
  let loadOverBudgetStreak = 0;
  let loadUnderBudgetStreak = 0;
  let loadCooldownCycles = 0;
  let loadEscalationCount = 0;
  let loadRecoveryCount = 0;

  // ZXing 補助エンジン状態（Web Worker・単一インスタンス再利用・オプショナル）
  let zxingWorker = null;
  let zxingWorkerState = "idle"; // "idle" | "initializing" | "ready" | "disabled"
  let zxingAvailable = false;
  let zxingDisabledReason = null;
  let zxingWorkerBusy = false;
  let zxingWorkerRequestSeq = 0;
  let zxingInFlightMeta = null;
  let zxingWatchdogTimer = null;
  let zxingConsecutiveErrors = 0;
  let zxingLastDispatchCycle = -999;
  let zxingScaledCanvas = null;
  let zxingScaledCtx = null;

  // 内部パフォーマンス統計（window.__barcodeScanStats で参照可能）
  let scanStats = null;

  // トーチ（フラッシュライト）制御状態
  let torchSupported = false;
  let torchEnabled = false;
  let torchBusy = false;

  // ズーム制御状態
  let zoomSupported = false;
  let zoomMin = 1;
  let zoomMax = 1;
  let zoomStep = 0.1;
  let zoomButtonDelta = 0.5;
  let zoomValue = 1;
  let zoomLastAppliedValue = null;
  let zoomApplyInFlight = false;
  let zoomPendingValue = null;

  // 赤枠表示・シャッタープレビュー共通の検出状態（単一ソース）
  let activeTargetDetection = null;
  let secondaryDetections = [];
  let detectionPollTimer = null;
  let lastShutterUiSignature = "";
  let overlayMetrics = null;
  let viewportResizeObserver = null;
  let videoResizeObserver = null;
  let observedVideoElement = null;

  // 重複デバウンス・フィードバック状態
  let lastDetectedCode = null;
  let lastDetectedAt = 0;
  let flashTimer = null;
  let highlightRecordId = null;
  let audioCtx = null;
  let idCounter = 0;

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
    idCounter += 1;
    return (
      Date.now().toString(36) +
      "-" +
      idCounter.toString(36) +
      "-" +
      Math.random().toString(36).slice(2, 8)
    );
  }

  function getFormatLabel(formatCode) {
    if (!formatCode) {
      return FORMAT_LABELS.UNKNOWN;
    }
    const key = String(formatCode);
    return Object.prototype.hasOwnProperty.call(FORMAT_LABELS, key)
      ? FORMAT_LABELS[key]
      : key;
  }

  function mapBarcodeDetectorFormat(rawFormat) {
    if (!rawFormat) {
      return "UNKNOWN";
    }
    const key = String(rawFormat).toLowerCase();
    return Object.prototype.hasOwnProperty.call(BARCODE_DETECTOR_FORMAT_MAP, key)
      ? BARCODE_DETECTOR_FORMAT_MAP[key]
      : String(rawFormat).toUpperCase();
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

  function sanitizeStoredRecords(parsed) {
    if (!Array.isArray(parsed)) {
      return [];
    }
    const seenIds = new Set();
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
        let id =
          typeof item.id === "string" && item.id.trim() !== ""
            ? item.id
            : generateId();
        while (seenIds.has(id)) {
          id = generateId();
        }
        seenIds.add(id);

        const dupCount =
          typeof item.duplicateCount === "number" &&
          Number.isFinite(item.duplicateCount) &&
          item.duplicateCount > 0
            ? Math.floor(item.duplicateCount)
            : 0;

        return {
          id: id,
          code: item.code,
          format: typeof item.format === "string" && item.format ? item.format : "UNKNOWN",
          timestamp:
            typeof item.timestamp === "string" && item.timestamp
              ? item.timestamp
              : formatTimestamp(new Date()),
          duplicateCount: dupCount,
          lastDuplicateAt:
            typeof item.lastDuplicateAt === "string" ? item.lastDuplicateAt : null,
        };
      });
  }

  function loadRecords() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        return [];
      }
      return sanitizeStoredRecords(JSON.parse(raw));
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
      return SCAN_MODES.SHUTTER;
    } catch (_err) {
      return SCAN_MODES.SHUTTER;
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
        const resumePromise = audioCtx.resume();
        if (resumePromise && typeof resumePromise.catch === "function") {
          resumePromise.catch(function () {});
        }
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
  // 中央ターゲット枠・座標変換・オーバーレイ描画
  // ---------------------------------------------------------------------------

  // 密集ラベル（AP の MAC アドレスシール等）で隣接コードを拾いにくくするため、
  // 従来の幅85%/360px・高さ65%/240px から中央寄りの小さめの領域に絞る。
  // ネイティブ BarcodeDetector のターゲットゾーン判定と html5-qrcode の qrbox で共通使用する。
  function computeTargetBoxDimensions(viewfinderWidth, viewfinderHeight) {
    const safeW = Math.max(66, Math.floor(viewfinderWidth || 0));
    const safeH = Math.max(66, Math.floor(viewfinderHeight || 0));
    const maxWidth = Math.max(50, safeW - 16);
    const maxHeight = Math.max(50, safeH - 16);
    const rawWidth = Math.floor(safeW * 0.64);
    const rawHeight = Math.floor(safeH * 0.36);
    const width = Math.max(50, Math.min(Math.max(rawWidth, 160), 260, maxWidth));
    const height = Math.max(50, Math.min(Math.max(rawHeight, 104), 140, maxHeight));
    return { width: width, height: height };
  }

  function getActiveVideoElement() {
    if (nativeVideoElement && nativeVideoElement.isConnected) {
      return nativeVideoElement;
    }
    return elements.reader ? elements.reader.querySelector("video") : null;
  }

  function getVideoContentMetrics(video, canvasRect) {
    if (!video || !canvasRect || canvasRect.width <= 0 || canvasRect.height <= 0) {
      return null;
    }
    const videoRect = video.getBoundingClientRect();
    if (videoRect.width <= 0 || videoRect.height <= 0) {
      return null;
    }

    const elLeft = videoRect.left - canvasRect.left;
    const elTop = videoRect.top - canvasRect.top;
    const elW = videoRect.width;
    const elH = videoRect.height;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;

    if (vw <= 0 || vh <= 0) {
      return {
        elLeft: elLeft,
        elTop: elTop,
        elWidth: elW,
        elHeight: elH,
        renderLeft: elLeft,
        renderTop: elTop,
        renderWidth: elW,
        renderHeight: elH,
        videoWidth: 0,
        videoHeight: 0,
        scaleX: 1,
        scaleY: 1,
      };
    }

    let objectFit = "contain";
    try {
      const computedFit = window.getComputedStyle(video).objectFit;
      if (computedFit) {
        objectFit = computedFit;
      }
    } catch (_err) {
      // スタイル取得失敗時は contain 扱い
    }

    let renderW = elW;
    let renderH = elH;
    let renderLeft = elLeft;
    let renderTop = elTop;
    let scaleX = elW / vw;
    let scaleY = elH / vh;

    if (objectFit === "cover") {
      const scale = Math.max(elW / vw, elH / vh);
      renderW = vw * scale;
      renderH = vh * scale;
      renderLeft = elLeft + (elW - renderW) / 2;
      renderTop = elTop + (elH - renderH) / 2;
      scaleX = scale;
      scaleY = scale;
    } else if (objectFit !== "fill") {
      const scale = Math.min(elW / vw, elH / vh);
      renderW = vw * scale;
      renderH = vh * scale;
      renderLeft = elLeft + (elW - renderW) / 2;
      renderTop = elTop + (elH - renderH) / 2;
      scaleX = scale;
      scaleY = scale;
    }

    return {
      elLeft: elLeft,
      elTop: elTop,
      elWidth: elW,
      elHeight: elH,
      renderLeft: renderLeft,
      renderTop: renderTop,
      renderWidth: renderW,
      renderHeight: renderH,
      videoWidth: vw,
      videoHeight: vh,
      scaleX: scaleX,
      scaleY: scaleY,
    };
  }

  function applyReticleBoxStyle(targetBox) {
    if (!elements.scannerTargetBox || !targetBox) {
      return;
    }
    elements.scannerTargetBox.style.left = targetBox.x.toFixed(1) + "px";
    elements.scannerTargetBox.style.top = targetBox.y.toFixed(1) + "px";
    elements.scannerTargetBox.style.width = targetBox.width.toFixed(1) + "px";
    elements.scannerTargetBox.style.height = targetBox.height.toFixed(1) + "px";
    elements.scannerTargetBox.style.transform = "none";
  }

  function clearOverlayCanvas() {
    const canvas = elements.scannerOverlay;
    if (!canvas) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  function isScanPanelVisible() {
    if (activeTab !== TABS.SCAN) {
      return false;
    }
    if (elements.panelScan && elements.panelScan.classList.contains("hidden")) {
      return false;
    }
    return true;
  }

  function syncOverlayLayout() {
    const canvas = elements.scannerOverlay;
    if (!canvas || cameraUiState !== "active") {
      overlayMetrics = null;
      clearOverlayCanvas();
      return null;
    }

    // タブ非表示中はサイズ 0 による破損を防ぐため、既存メトリクスを壊さずにスキップする
    if (!isScanPanelVisible()) {
      return null;
    }

    const canvasRect = canvas.getBoundingClientRect();
    const cssWidth = canvasRect.width;
    const cssHeight = canvasRect.height;
    if (cssWidth <= 0 || cssHeight <= 0) {
      return null;
    }

    const video = getActiveVideoElement();
    const videoMetrics = getVideoContentMetrics(video, canvasRect);
    if (video && !videoMetrics) {
      return null;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const backingW = Math.max(1, Math.round(cssWidth * dpr));
    const backingH = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    // ターゲット枠は映像表示領域の中央に配置
    const refLeft = videoMetrics ? videoMetrics.renderLeft : 0;
    const refTop = videoMetrics ? videoMetrics.renderTop : 0;
    const refWidth = videoMetrics ? videoMetrics.renderWidth : cssWidth;
    const refHeight = videoMetrics ? videoMetrics.renderHeight : cssHeight;
    const boxSize = computeTargetBoxDimensions(refWidth, refHeight);

    const targetBox = {
      x: refLeft + (refWidth - boxSize.width) / 2,
      y: refTop + (refHeight - boxSize.height) / 2,
      width: boxSize.width,
      height: boxSize.height,
    };

    applyReticleBoxStyle(targetBox);

    overlayMetrics = {
      canvasWidth: cssWidth,
      canvasHeight: cssHeight,
      dpr: dpr,
      videoMetrics: videoMetrics,
      targetBox: targetBox,
    };

    renderOverlay();
    return overlayMetrics;
  }

  function scheduleOverlaySync() {
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        syncOverlayLayout();
      });
    } else {
      syncOverlayLayout();
    }
  }

  function attachVideoResizeObserver(video) {
    disconnectVideoResizeObserver();
    if (!video) {
      return;
    }
    observedVideoElement = video;
    video.addEventListener("loadedmetadata", syncOverlayLayout);
    video.addEventListener("resize", syncOverlayLayout);
    if (typeof window.ResizeObserver === "function") {
      videoResizeObserver = new window.ResizeObserver(function (entries) {
        if (!isScanPanelVisible()) {
          return;
        }
        const entry = entries && entries[0];
        if (
          entry &&
          entry.contentRect &&
          (entry.contentRect.width <= 0 || entry.contentRect.height <= 0)
        ) {
          return;
        }
        syncOverlayLayout();
      });
      videoResizeObserver.observe(video);
    }
  }

  function disconnectVideoResizeObserver() {
    if (observedVideoElement) {
      observedVideoElement.removeEventListener("loadedmetadata", syncOverlayLayout);
      observedVideoElement.removeEventListener("resize", syncOverlayLayout);
      observedVideoElement = null;
    }
    if (videoResizeObserver) {
      videoResizeObserver.disconnect();
      videoResizeObserver = null;
    }
  }

  function normalizePoint(pt) {
    if (!pt || typeof pt !== "object") {
      return null;
    }
    const x = Number(pt.x);
    const y = Number(pt.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    return { x: x, y: y };
  }

  function rectToCorners(rect) {
    if (!rect || typeof rect !== "object") {
      return null;
    }
    const x = Number(rect.x != null ? rect.x : rect.left);
    const y = Number(rect.y != null ? rect.y : rect.top);
    const w = Number(rect.width);
    const h = Number(rect.height);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      (w <= 0 && h <= 0)
    ) {
      return null;
    }
    return [
      { x: x, y: y },
      { x: x + w, y: y },
      { x: x + w, y: y + h },
      { x: x, y: y + h },
    ];
  }

  function extractRawPointsFromDetectedBarcode(barcode) {
    if (!barcode || typeof barcode !== "object") {
      return null;
    }

    // BarcodeDetector の実コーナーポイント（通常4点）を最優先で使用
    if (Array.isArray(barcode.cornerPoints) && barcode.cornerPoints.length >= 3) {
      const valid = barcode.cornerPoints.map(normalizePoint).filter(Boolean);
      if (valid.length >= 3) {
        return { points: valid, isRealCorners: true };
      }
    }

    // cornerPoints が2点以下または欠落している場合は boundingBox（4隅）を使用
    const bboxCorners = rectToCorners(barcode.boundingBox);
    if (bboxCorners) {
      return { points: bboxCorners, isRealCorners: false };
    }

    if (Array.isArray(barcode.cornerPoints) && barcode.cornerPoints.length === 2) {
      const p0 = normalizePoint(barcode.cornerPoints[0]);
      const p1 = normalizePoint(barcode.cornerPoints[1]);
      if (p0 && p1) {
        return { points: [p0, p1], isRealCorners: true };
      }
    }

    return null;
  }

  // html5-qrcode フォールバック時の防御的座標抽出:
  // vendor/html5-qrcode.min.js (v2.3.8) の実装を確認したところ、
  // BarcodeDetectorDelegate / ZXingHtml5QrcodeDecoder のいずれも
  // cornerPoints / boundingBox / resultPoints を破棄し { text, format, debugData } のみ返す。
  // そのため v2.3.8 同梱版では通常 null が返り、中央 qrbox 領域の近似赤枠にフォールバックする。
  // 将来ライブラリ更新等で座標が返るようになった場合は qrbox 切り抜き座標として変換する。
  function extractPointsFromHtml5QrcodeResult(decodedResult) {
    const res = decodedResult && decodedResult.result ? decodedResult.result : null;
    if (!res || typeof res !== "object") {
      return null;
    }
    if (Array.isArray(res.cornerPoints) && res.cornerPoints.length >= 3) {
      const pts = res.cornerPoints.map(normalizePoint).filter(Boolean);
      if (pts.length >= 3) {
        return { points: pts, isRealCorners: true };
      }
    }
    if (Array.isArray(res.resultPoints) && res.resultPoints.length >= 2) {
      const pts = res.resultPoints.map(normalizePoint).filter(Boolean);
      if (pts.length >= 2) {
        return { points: pts, isRealCorners: true };
      }
    }
    if (res.boundingBox) {
      const bboxCorners = rectToCorners(res.boundingBox);
      if (bboxCorners) {
        return { points: bboxCorners, isRealCorners: false };
      }
    }
    return null;
  }

  function projectSourcePoints(sourcePoints, coordSpace, sourceWidth, sourceHeight, metrics) {
    if (!Array.isArray(sourcePoints) || sourcePoints.length === 0 || !metrics) {
      return null;
    }

    if (coordSpace === "video") {
      const vm = metrics.videoMetrics;
      if (!vm || vm.renderWidth <= 0 || vm.renderHeight <= 0) {
        return null;
      }
      const refW = sourceWidth > 0 ? sourceWidth : vm.videoWidth;
      const refH = sourceHeight > 0 ? sourceHeight : vm.videoHeight;
      if (refW <= 0 || refH <= 0) {
        return null;
      }
      return sourcePoints.map(function (pt) {
        return {
          x: vm.renderLeft + (pt.x / refW) * vm.renderWidth,
          y: vm.renderTop + (pt.y / refH) * vm.renderHeight,
        };
      });
    }

    if (coordSpace === "qrbox") {
      const tb = metrics.targetBox;
      if (!tb || tb.width <= 0 || tb.height <= 0) {
        return null;
      }
      const refW = sourceWidth > 0 ? sourceWidth : tb.width;
      const refH = sourceHeight > 0 ? sourceHeight : tb.height;
      return sourcePoints.map(function (pt) {
        return {
          x: tb.x + (pt.x / refW) * tb.width,
          y: tb.y + (pt.y / refH) * tb.height,
        };
      });
    }

    return null;
  }

  function computePolygonStats(points) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let sumX = 0;
    let sumY = 0;

    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
      sumX += pt.x;
      sumY += pt.y;
    }

    const count = points.length || 1;
    return {
      minX: minX,
      minY: minY,
      maxX: maxX,
      maxY: maxY,
      width: maxX - minX,
      height: maxY - minY,
      centerX: sumX / count,
      centerY: sumY / count,
    };
  }

  function isPointInRect(x, y, rect) {
    return (
      x >= rect.x &&
      x <= rect.x + rect.width &&
      y >= rect.y &&
      y <= rect.y + rect.height
    );
  }

  function isPointInPolygon(x, y, polygon) {
    if (!Array.isArray(polygon) || polygon.length < 3) {
      return false;
    }
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const xi = polygon[i].x;
      const yi = polygon[i].y;
      const xj = polygon[j].x;
      const yj = polygon[j].y;
      const intersect =
        yi > y !== yj > y &&
        x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
      if (intersect) {
        inside = !inside;
      }
    }
    return inside;
  }

  // 1次元バーコード等で高さ/幅が極端に薄い線分として返された場合でも視認可能な枠にする
  function ensureVisiblePolygon(points) {
    if (!Array.isArray(points) || points.length === 0) {
      return null;
    }
    const stats = computePolygonStats(points);
    if (points.length === 2 || stats.width < 10 || stats.height < 10) {
      const padX = stats.width < 14 ? (14 - stats.width) / 2 : 0;
      const padY = stats.height < 14 ? (14 - stats.height) / 2 : 0;
      return [
        { x: stats.minX - padX, y: stats.minY - padY },
        { x: stats.maxX + padX, y: stats.minY - padY },
        { x: stats.maxX + padX, y: stats.maxY + padY },
        { x: stats.minX - padX, y: stats.maxY + padY },
      ];
    }
    return points;
  }

  function traceRoundedRect(ctx, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function tracePolygon(ctx, points) {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(points[i].x, points[i].y);
    }
    ctx.closePath();
  }

  function drawCodeLabelPill(ctx, codeText, centerX, topY, bottomY, canvasWidth, canvasHeight) {
    if (!codeText) {
      return;
    }
    const label =
      codeText.length > 24 ? codeText.slice(0, 23) + "…" : codeText;

    ctx.save();
    ctx.font =
      '700 12px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
    const textWidth = ctx.measureText(label).width;
    const padX = 8;
    const pillW = Math.min(canvasWidth - 16, textWidth + padX * 2);
    const pillH = 22;

    let x = centerX - pillW / 2;
    x = Math.max(8, Math.min(canvasWidth - pillW - 8, x));

    let y = topY - pillH - 6;
    if (y < 6) {
      y = Math.min(canvasHeight - pillH - 6, bottomY + 6);
    }
    y = Math.max(6, y);

    traceRoundedRect(ctx, x, y, pillW, pillH, 6);
    ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#ef4444";
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + pillW / 2, y + pillH / 2 + 0.5, pillW - padX);
    ctx.restore();
  }

  function drawSecondaryPolygon(ctx, points) {
    const drawPts = ensureVisiblePolygon(points);
    if (!drawPts || drawPts.length < 3) {
      return;
    }
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    // 背景コントラスト確保用の暗色アウトライン
    tracePolygon(ctx, drawPts);
    ctx.fillStyle = "rgba(245, 158, 11, 0.10)";
    ctx.fill();
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 4;
    ctx.strokeStyle = "rgba(15, 23, 42, 0.72)";
    ctx.stroke();

    // 枠外・非選択コードをオレンジ破線で区別表示
    tracePolygon(ctx, drawPts);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(251, 146, 60, 0.95)";
    ctx.stroke();
    ctx.restore();
  }

  function computeDetectionAlpha(detectedAt, nowMs) {
    const ageMs = Math.max(0, nowMs - detectedAt);
    if (ageMs <= DETECTION_FADE_START_MS) {
      return 1;
    }
    if (ageMs >= DETECTION_HOLD_MS) {
      return 0;
    }
    const progress =
      (ageMs - DETECTION_FADE_START_MS) /
      Math.max(1, DETECTION_HOLD_MS - DETECTION_FADE_START_MS);
    return 1 - progress * (1 - DETECTION_MIN_ALPHA);
  }

  function drawTargetOverlay(ctx, detection, metrics, nowMs) {
    if (!detection || !metrics || !metrics.targetBox) {
      return;
    }

    let drawPts = null;
    let isRealCorners = false;

    if (
      detection.coordSpace !== "approx-target" &&
      Array.isArray(detection.sourcePoints) &&
      detection.sourcePoints.length >= 2
    ) {
      const projected = projectSourcePoints(
        detection.sourcePoints,
        detection.coordSpace,
        detection.sourceWidth,
        detection.sourceHeight,
        metrics
      );
      if (projected && projected.length >= 2) {
        drawPts = ensureVisiblePolygon(projected);
        isRealCorners = Boolean(detection.isRealCorners && projected.length >= 3);
      }
    }

    const currentMs = typeof nowMs === "number" ? nowMs : Date.now();
    const alpha = computeDetectionAlpha(detection.detectedAt, currentMs);
    if (alpha <= 0) {
      return;
    }

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    if (drawPts && drawPts.length >= 3) {
      // 実コーナーポイント／バウンディングボックスに基づく赤枠ポリゴン
      tracePolygon(ctx, drawPts);
      ctx.fillStyle = "rgba(239, 68, 68, 0.15)";
      ctx.fill();

      ctx.lineWidth = 6;
      ctx.strokeStyle = "rgba(15, 23, 42, 0.72)";
      ctx.stroke();

      tracePolygon(ctx, drawPts);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "#ef4444";
      ctx.stroke();

      if (isRealCorners) {
        for (let i = 0; i < drawPts.length; i++) {
          ctx.beginPath();
          ctx.arc(drawPts[i].x, drawPts[i].y, 3.8, 0, Math.PI * 2);
          ctx.fillStyle = "#ef4444";
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
        }
      }

      const stats = computePolygonStats(drawPts);
      drawCodeLabelPill(
        ctx,
        detection.code,
        (stats.minX + stats.maxX) / 2,
        stats.minY,
        stats.maxY,
        metrics.canvasWidth,
        metrics.canvasHeight
      );
    } else {
      // html5-qrcode v2.3.8 フォールバック時の近似赤枠（中央 qrbox 領域を表示）
      const tb = metrics.targetBox;
      const inset = 4;
      const rx = tb.x + inset;
      const ry = tb.y + inset;
      const rw = Math.max(24, tb.width - inset * 2);
      const rh = Math.max(24, tb.height - inset * 2);

      traceRoundedRect(ctx, rx, ry, rw, rh, 6);
      ctx.fillStyle = "rgba(239, 68, 68, 0.12)";
      ctx.fill();

      ctx.lineWidth = 5.5;
      ctx.strokeStyle = "rgba(15, 23, 42, 0.68)";
      ctx.stroke();

      traceRoundedRect(ctx, rx, ry, rw, rh, 6);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "#ef4444";
      ctx.stroke();

      drawCodeLabelPill(
        ctx,
        detection.code,
        rx + rw / 2,
        ry,
        ry + rh,
        metrics.canvasWidth,
        metrics.canvasHeight
      );
    }

    ctx.restore();
  }

  function renderOverlay() {
    const canvas = elements.scannerOverlay;
    if (!canvas) {
      return;
    }
    if (!isScanPanelVisible()) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }

    if (!isScanning || isTransitioning || !overlayMetrics) {
      clearOverlayCanvas();
      return;
    }

    const metrics = overlayMetrics;
    const nowMs = Date.now();
    ctx.save();
    ctx.setTransform(metrics.dpr, 0, 0, metrics.dpr, 0, 0);
    ctx.clearRect(0, 0, metrics.canvasWidth, metrics.canvasHeight);

    // 1. 枠外・非選択コード（オレンジ破線）を背面に描画
    for (let i = 0; i < secondaryDetections.length; i++) {
      const item = secondaryDetections[i];
      if (nowMs - item.detectedAt > SECONDARY_HOLD_MS) {
        continue;
      }
      const projected = projectSourcePoints(
        item.sourcePoints,
        item.coordSpace,
        item.sourceWidth,
        item.sourceHeight,
        metrics
      );
      if (projected && projected.length >= 2) {
        drawSecondaryPolygon(ctx, projected);
      }
    }

    // 2. 中央ターゲットとして認識・選択中のコード（赤枠）を前面に描画
    const activeTarget = getActiveTargetDetection(nowMs);
    if (activeTarget) {
      drawTargetOverlay(ctx, activeTarget, metrics, nowMs);
    }

    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // 検出状態の管理（赤枠 & シャッタープレビューの単一ソース）
  // ---------------------------------------------------------------------------

  function getActiveTargetDetection(nowMs) {
    if (!isScanning || isTransitioning || !activeTargetDetection) {
      return null;
    }
    const currentMs = typeof nowMs === "number" ? nowMs : Date.now();
    if (currentMs - activeTargetDetection.detectedAt > DETECTION_HOLD_MS) {
      return null;
    }
    return activeTargetDetection;
  }

  function hasActiveSecondaryDetections(nowMs) {
    if (!isScanning || isTransitioning || secondaryDetections.length === 0) {
      return false;
    }
    const currentMs = typeof nowMs === "number" ? nowMs : Date.now();
    for (let i = 0; i < secondaryDetections.length; i++) {
      if (currentMs - secondaryDetections[i].detectedAt <= SECONDARY_HOLD_MS) {
        return true;
      }
    }
    return false;
  }

  function clearDetections() {
    activeTargetDetection = null;
    secondaryDetections = [];
    renderOverlay();
    updateShutterUi();
  }

  function startDetectionPolling() {
    if (detectionPollTimer !== null) {
      return;
    }
    detectionPollTimer = setInterval(function () {
      const nowMs = Date.now();
      let changed = false;
      let needsFadeRedraw = false;

      if (activeTargetDetection) {
        const ageMs = nowMs - activeTargetDetection.detectedAt;
        if (ageMs > DETECTION_HOLD_MS) {
          activeTargetDetection = null;
          changed = true;
        } else if (ageMs > DETECTION_FADE_START_MS) {
          // 保持中は経過時間に応じた赤枠フェードを滑らかに更新する
          needsFadeRedraw = true;
        }
      }

      if (secondaryDetections.length > 0) {
        const alive = secondaryDetections.filter(function (item) {
          return nowMs - item.detectedAt <= SECONDARY_HOLD_MS;
        });
        if (alive.length !== secondaryDetections.length) {
          secondaryDetections = alive;
          changed = true;
        }
      }

      if (changed) {
        renderOverlay();
        updateShutterUi();
      } else if (needsFadeRedraw) {
        renderOverlay();
      }
    }, DETECTION_POLL_INTERVAL_MS);
  }

  function stopDetectionPolling() {
    if (detectionPollTimer !== null) {
      clearInterval(detectionPollTimer);
      detectionPollTimer = null;
    }
  }

  function syncDetectionPolling() {
    if (isScanning) {
      startDetectionPolling();
    } else {
      stopDetectionPolling();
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

    if (elements.cameraSelect) {
      elements.cameraSelect.disabled = state === "starting";
    }

    syncDetectionPolling();
    if (state === "active") {
      scheduleOverlaySync();
    } else {
      overlayMetrics = null;
      clearOverlayCanvas();
    }
    updateShutterUi();
    updateTorchUi();
    updateZoomUi();
  }

  // ---------------------------------------------------------------------------
  // スキャンモード・シャッター制御
  // ---------------------------------------------------------------------------

  function updateModeUi() {
    const isShutter = scanMode === SCAN_MODES.SHUTTER;

    elements.btnModeAuto.classList.toggle("is-active", !isShutter);
    elements.btnModeAuto.setAttribute("aria-pressed", String(!isShutter));

    elements.btnModeShutter.classList.toggle("is-active", isShutter);
    elements.btnModeShutter.setAttribute("aria-pressed", String(isShutter));

    elements.shutterPanel.classList.toggle("hidden", !isShutter);
  }

  function updateShutterUi() {
    const nowMs = Date.now();
    const isShutter = scanMode === SCAN_MODES.SHUTTER;
    const active = getActiveTargetDetection(nowMs);
    const hasOutOfZone = !active && hasActiveSecondaryDetections(nowMs);

    // ビューポートの検出ハイライトは赤枠の有効状態と常時同期
    elements.scannerViewport.classList.toggle("is-detecting", Boolean(active));

    let state = "waiting";
    if (!isShutter) {
      state = "hidden";
    } else if (!isScanning) {
      state = cameraUiState === "starting" ? "starting" : "idle";
    } else if (active) {
      state = "detected";
    } else if (hasOutOfZone) {
      state = "out-of-zone";
    }

    const signature =
      state + "|" + (active ? active.code + "|" + active.format : "");
    if (signature === lastShutterUiSignature) {
      return;
    }
    lastShutterUiSignature = signature;

    const isDetected = state === "detected";
    elements.shutterPanel.dataset.detected = isDetected ? "true" : "false";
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
    } else if (state === "out-of-zone") {
      elements.shutterStatusBadge.textContent = "枠外検出";
      elements.shutterPreview.textContent = "中央の枠内に合わせてください（枠外にコードあり）";
      elements.shutterPreview.title = "";
      elements.shutterBtnLabel.textContent = "シャッター（中央に合わせると有効）";
    } else if (state === "waiting") {
      elements.shutterStatusBadge.textContent = "未検出";
      elements.shutterPreview.textContent = "中央の枠内にコードをかざしてください";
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
    scanModeVersion += 1;
    markUserControlActivity();
    if (shouldPersist) {
      saveScanMode(scanMode);
    }

    activeTargetDetection = null;
    secondaryDetections = [];
    updateModeUi();
    syncDetectionPolling();
    if (isScanning) {
      scheduleOverlaySync();
    } else {
      clearOverlayCanvas();
    }
    updateShutterUi();
  }

  function handleShutterCapture() {
    if (scanMode !== SCAN_MODES.SHUTTER) {
      return;
    }
    ensureAudioContext();

    // 赤枠で現在ハイライトされているコード（単一ソース）をそのまま登録する
    const active = getActiveTargetDetection();
    if (!active) {
      clearDetections();
      return;
    }

    registerCode(active.code, active.format, "shutter");
  }

  // ---------------------------------------------------------------------------
  // タブ切替制御（カメラストリームを維持したまま CSS でパネル切替）
  // ---------------------------------------------------------------------------

  function setActiveTab(nextTab, options) {
    cancelActiveMouseCellDrag();
    let target = TABS.SCAN;
    if (nextTab === TABS.TABLE) {
      target = TABS.TABLE;
    } else if (nextTab === TABS.MAC) {
      target = TABS.MAC;
    }

    const tabEntries = [
      { key: TABS.SCAN, btn: elements.tabScan, panel: elements.panelScan },
      { key: TABS.TABLE, btn: elements.tabTable, panel: elements.panelTable },
      { key: TABS.MAC, btn: elements.tabMac, panel: elements.panelMac },
    ];

    activeTab = target;

    for (let i = 0; i < tabEntries.length; i++) {
      const entry = tabEntries[i];
      const isSelected = entry.key === target;
      if (entry.btn) {
        entry.btn.classList.toggle("is-active", isSelected);
        entry.btn.setAttribute("aria-selected", String(isSelected));
        entry.btn.tabIndex = isSelected ? 0 : -1;
        if (isSelected && options && options.focus) {
          entry.btn.focus();
        }
      }
      if (entry.panel) {
        entry.panel.classList.toggle("hidden", !isSelected);
        entry.panel.hidden = !isSelected;
      }
    }

    // スキャンタブ復帰時はカメラを再起動せず、非表示中にスキップされたオーバーレイ・レティクルを再計算
    if (target === TABS.SCAN && (isScanning || cameraUiState === "active")) {
      const video = getActiveVideoElement();
      if (video && video.paused && video.srcObject) {
        try {
          const playPromise = video.play();
          if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch(function () {});
          }
        } catch (_playErr) {
          // 再生復帰の軽微な例外は無視
        }
      }
      syncOverlayLayout();
      scheduleOverlaySync();
      setTimeout(function () {
        if (isScanPanelVisible() && (isScanning || cameraUiState === "active")) {
          syncOverlayLayout();
        }
      }, 80);
      updateShutterUi();
    }
  }

  // ---------------------------------------------------------------------------
  // MAC アドレス抽出・集計・TSV / CSV 生成（純粋関数）
  // ---------------------------------------------------------------------------

  function isAsciiAlnum(ch) {
    if (!ch) {
      return false;
    }
    return /[0-9A-Za-z]/.test(ch);
  }

  function formatNormalizedMac(hex12) {
    const upper = hex12.toUpperCase();
    return (
      upper.slice(0, 2) +
      ":" +
      upper.slice(2, 4) +
      ":" +
      upper.slice(4, 6) +
      ":" +
      upper.slice(6, 8) +
      ":" +
      upper.slice(8, 10) +
      ":" +
      upper.slice(10, 12)
    );
  }

  function getContiguousAlnumBefore(str, exclusiveEndIndex) {
    let pos = exclusiveEndIndex - 1;
    while (pos >= 0 && isAsciiAlnum(str.charAt(pos))) {
      pos -= 1;
    }
    return str.slice(pos + 1, exclusiveEndIndex);
  }

  function getContiguousAlnumAfter(str, startIndex) {
    let pos = startIndex;
    while (pos < str.length && isAsciiAlnum(str.charAt(pos))) {
      pos += 1;
    }
    return str.slice(startIndex, pos);
  }

  function isUuidTailAt(str, start) {
    // 標準 UUID (8-4-4-4-12) の末尾12桁16進ノード部を裸のMACとして誤検出しない
    if (start < 24) {
      return false;
    }
    const uuidStart = start - 24;
    if (uuidStart > 0 && isAsciiAlnum(str.charAt(uuidStart - 1))) {
      return false;
    }
    const prefix = str.slice(uuidStart, start);
    return /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-$/.test(
      prefix
    );
  }

  function findBoundedPatternMatch(str, regex, options) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(str)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const prevChar = start > 0 ? str.charAt(start - 1) : "";
      const nextChar = end < str.length ? str.charAt(end) : "";

      // lookbehind を使わずに前後境界を確認（英数字の途中や13桁以上の16進列の一部を除外）
      let valid = !isAsciiAlnum(prevChar) && !isAsciiAlnum(nextChar);

      if (valid && options && options.separator) {
        const sep = options.separator;
        // 同一区切りでさらに16進グループや IPv6 の "::" が連続する文字列（7オクテット・EUI-64・IPv6 等）を除外
        if (prevChar === sep) {
          if (sep === ":" && start >= 2 && str.charAt(start - 2) === ":") {
            valid = false;
          } else {
            const beforeToken = getContiguousAlnumBefore(str, start - 1);
            if (beforeToken.length > 0 && /^[0-9A-Fa-f]+$/.test(beforeToken)) {
              valid = false;
            }
          }
        }
        if (valid && nextChar === sep) {
          if (sep === ":" && end + 1 < str.length && str.charAt(end + 1) === ":") {
            valid = false;
          } else {
            const afterToken = getContiguousAlnumAfter(str, end + 1);
            if (afterToken.length > 0 && /^[0-9A-Fa-f]+$/.test(afterToken)) {
              valid = false;
            }
          }
        }
      }

      if (valid && options && options.excludeUuidTail && isUuidTailAt(str, start)) {
        valid = false;
      }

      if (valid) {
        return match[0];
      }
      regex.lastIndex = start + 1;
    }
    return null;
  }

  function extractMacAddress(value) {
    if (typeof value !== "string" || value.length < 12) {
      return null;
    }

    // 1. コロン区切り (AA:BB:CC:DD:EE:FF)
    const colonMatch = findBoundedPatternMatch(
      value,
      /(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}/g,
      { separator: ":" }
    );
    if (colonMatch) {
      return formatNormalizedMac(colonMatch.replace(/:/g, ""));
    }

    // 2. ハイフン区切り (AA-BB-CC-DD-EE-FF)
    const hyphenMatch = findBoundedPatternMatch(
      value,
      /(?:[0-9A-Fa-f]{2}-){5}[0-9A-Fa-f]{2}/g,
      { separator: "-" }
    );
    if (hyphenMatch) {
      return formatNormalizedMac(hyphenMatch.replace(/-/g, ""));
    }

    // 3. Cisco ドット区切り (aabb.ccdd.eeff)
    const dotMatch = findBoundedPatternMatch(
      value,
      /(?:[0-9A-Fa-f]{4}\.){2}[0-9A-Fa-f]{4}/g,
      { separator: "." }
    );
    if (dotMatch) {
      return formatNormalizedMac(dotMatch.replace(/\./g, ""));
    }

    // 4. 裸の12桁16進 (A85BF7C6DC22)
    const bareMatch = findBoundedPatternMatch(value, /[0-9A-Fa-f]{12}/g, {
      excludeUuidTail: true,
    });
    if (bareMatch) {
      return formatNormalizedMac(bareMatch);
    }

    return null;
  }

  function collectMacEntries(recordList) {
    if (!Array.isArray(recordList) || recordList.length === 0) {
      return [];
    }

    // records は新しい順（unshift）なので逆順に走査し、初出順（古い→新しい）で集計する
    const entries = [];
    const byMac = Object.create(null);

    for (let i = recordList.length - 1; i >= 0; i--) {
      const record = recordList[i];
      if (!record || typeof record.code !== "string") {
        continue;
      }
      const normalizedMac = extractMacAddress(record.code);
      if (!normalizedMac) {
        continue;
      }

      const dupCount =
        typeof record.duplicateCount === "number" && record.duplicateCount > 0
          ? record.duplicateCount
          : 0;
      const contribution = 1 + dupCount;

      if (byMac[normalizedMac]) {
        byMac[normalizedMac].count += contribution;
        if (record.id) {
          byMac[normalizedMac].recordIds.push(record.id);
        }
      } else {
        const entry = {
          mac: normalizedMac,
          originalValue: record.code,
          format: record.format || "UNKNOWN",
          timestamp: record.timestamp || "",
          count: contribution,
          recordIds: record.id ? [record.id] : [],
        };
        byMac[normalizedMac] = entry;
        entries.push(entry);
      }
    }

    return entries;
  }

  function sanitizeTsvField(value) {
    return String(value == null ? "" : value).replace(/\r\n|[\t\r\n]/g, " ");
  }

  function toKeySet(keys) {
    if (keys instanceof Set) {
      return keys;
    }
    const set = new Set();
    if (Array.isArray(keys)) {
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] != null && keys[i] !== "") {
          set.add(String(keys[i]));
        }
      }
    } else if (
      keys &&
      typeof keys.forEach === "function" &&
      typeof keys.has === "function"
    ) {
      keys.forEach(function (item) {
        if (item != null && item !== "") {
          set.add(String(item));
        }
      });
    }
    return set;
  }

  function getRecordsTableRows(recordList) {
    if (!Array.isArray(recordList) || recordList.length === 0) {
      return [];
    }
    const rows = [];
    // 一覧表と同じくスキャン順（古い→新しい）で生成し、チェック列・操作列は含めない
    for (let i = recordList.length - 1; i >= 0; i--) {
      const record = recordList[i];
      if (!record) {
        continue;
      }
      const dupCount =
        typeof record.duplicateCount === "number" && record.duplicateCount > 0
          ? record.duplicateCount
          : 0;
      rows.push({
        key: record.id != null ? String(record.id) : "",
        cells: [
          record.timestamp != null ? String(record.timestamp) : "",
          record.code != null ? String(record.code) : "",
          getFormatLabel(record.format),
          String(dupCount),
        ],
      });
    }
    return rows;
  }

  function getMacTableRows(macEntries) {
    if (!Array.isArray(macEntries) || macEntries.length === 0) {
      return [];
    }
    const rows = [];
    for (let i = 0; i < macEntries.length; i++) {
      const entry = macEntries[i];
      if (!entry) {
        continue;
      }
      rows.push({
        key: entry.mac != null ? String(entry.mac) : "",
        cells: [
          entry.mac != null ? String(entry.mac) : "",
          entry.originalValue != null ? String(entry.originalValue) : "",
          getFormatLabel(entry.format),
          entry.timestamp != null ? String(entry.timestamp) : "",
          String(entry.count != null ? entry.count : 0),
        ],
      });
    }
    return rows;
  }

  function pruneSelectedKeys(selectedKeys, validKeys) {
    const validSet = toKeySet(validKeys);
    const next = new Set();
    if (validSet.size === 0) {
      return next;
    }
    const currentSet = toKeySet(selectedKeys);
    currentSet.forEach(function (key) {
      if (validSet.has(key)) {
        next.add(key);
      }
    });
    return next;
  }

  function normalizeCellRange(range, rowCount, colCount) {
    if (!range || typeof range !== "object" || rowCount <= 0 || colCount <= 0) {
      return null;
    }
    const maxRow = rowCount - 1;
    const maxCol = colCount - 1;
    const mode = range.mode === "column" ? "column" : "cell";

    if (mode === "column") {
      const rawC1 = range.anchorCol != null ? range.anchorCol : range.startCol;
      const rawC2 = range.endCol != null ? range.endCol : rawC1;
      if (
        rawC1 == null ||
        rawC2 == null ||
        !Number.isFinite(Number(rawC1)) ||
        !Number.isFinite(Number(rawC2))
      ) {
        return null;
      }
      const c1 = Math.max(0, Math.min(maxCol, Math.trunc(Number(rawC1))));
      const c2 = Math.max(0, Math.min(maxCol, Math.trunc(Number(rawC2))));
      const startCol = Math.min(c1, c2);
      const endCol = Math.max(c1, c2);
      const includeHeader =
        range.includeHeader !== undefined ? Boolean(range.includeHeader) : true;
      return {
        mode: "column",
        startRow: 0,
        endRow: maxRow,
        startCol: startCol,
        endCol: endCol,
        rowCount: rowCount,
        colCount: endCol - startCol + 1,
        includeHeader: includeHeader,
      };
    }

    const rawR1 = range.anchorRow != null ? range.anchorRow : range.startRow;
    const rawR2 = range.endRow != null ? range.endRow : rawR1;
    const rawC1 = range.anchorCol != null ? range.anchorCol : range.startCol;
    const rawC2 = range.endCol != null ? range.endCol : rawC1;
    if (
      rawR1 == null ||
      rawR2 == null ||
      rawC1 == null ||
      rawC2 == null ||
      !Number.isFinite(Number(rawR1)) ||
      !Number.isFinite(Number(rawR2)) ||
      !Number.isFinite(Number(rawC1)) ||
      !Number.isFinite(Number(rawC2))
    ) {
      return null;
    }
    const r1 = Math.max(0, Math.min(maxRow, Math.trunc(Number(rawR1))));
    const r2 = Math.max(0, Math.min(maxRow, Math.trunc(Number(rawR2))));
    const c1 = Math.max(0, Math.min(maxCol, Math.trunc(Number(rawC1))));
    const c2 = Math.max(0, Math.min(maxCol, Math.trunc(Number(rawC2))));
    const startRow = Math.min(r1, r2);
    const endRow = Math.max(r1, r2);
    const startCol = Math.min(c1, c2);
    const endCol = Math.max(c1, c2);

    return {
      mode: "cell",
      startRow: startRow,
      endRow: endRow,
      startCol: startCol,
      endCol: endCol,
      rowCount: endRow - startRow + 1,
      colCount: endCol - startCol + 1,
      includeHeader: Boolean(range.includeHeader),
    };
  }

  function areKeyListsEqual(prevKeys, nextKeys) {
    if (!Array.isArray(prevKeys) || !Array.isArray(nextKeys)) {
      return false;
    }
    if (prevKeys.length !== nextKeys.length) {
      return false;
    }
    for (let i = 0; i < prevKeys.length; i++) {
      if (prevKeys[i] !== nextKeys[i]) {
        return false;
      }
    }
    return true;
  }

  function reconcileCellSelection(cellSelection, prevRowKeys, nextRowKeys, colCount) {
    if (
      !cellSelection ||
      !Array.isArray(nextRowKeys) ||
      nextRowKeys.length === 0 ||
      colCount <= 0
    ) {
      return null;
    }
    // 行追加・削除・順序変化など表構造が変わった場合は安全にセル選択をクリアする
    if (!areKeyListsEqual(prevRowKeys, nextRowKeys)) {
      return null;
    }
    const normalized = normalizeCellRange(
      cellSelection,
      nextRowKeys.length,
      colCount
    );
    return normalized ? cellSelection : null;
  }

  function applyCellTapSelection(
    currentSelection,
    row,
    col,
    rowCount,
    colCount,
    options
  ) {
    if (
      rowCount <= 0 ||
      colCount <= 0 ||
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      row < 0 ||
      row >= rowCount ||
      col < 0 ||
      col >= colCount
    ) {
      return currentSelection || null;
    }

    const shiftKey = Boolean(options && options.shiftKey);
    if (shiftKey && currentSelection) {
      const anchorRow =
        currentSelection.mode === "column"
          ? 0
          : Math.max(
              0,
              Math.min(rowCount - 1, Math.trunc(Number(currentSelection.anchorRow) || 0))
            );
      const anchorCol = Math.max(
        0,
        Math.min(colCount - 1, Math.trunc(Number(currentSelection.anchorCol) || 0))
      );
      return {
        mode: "cell",
        anchorRow: anchorRow,
        anchorCol: anchorCol,
        endRow: row,
        endCol: col,
        stage: "extended",
        includeHeader: false,
      };
    }

    // タップ-タップ方式: アンカー設定直後の別セルタップで矩形拡張、同じセル再タップで解除
    if (
      currentSelection &&
      currentSelection.mode === "cell" &&
      currentSelection.stage === "anchor"
    ) {
      if (
        currentSelection.anchorRow === row &&
        currentSelection.anchorCol === col
      ) {
        return null;
      }
      return {
        mode: "cell",
        anchorRow: currentSelection.anchorRow,
        anchorCol: currentSelection.anchorCol,
        endRow: row,
        endCol: col,
        stage: "extended",
        includeHeader: false,
      };
    }

    // 未選択・既存範囲確定後・列選択後は新しいアンカー（1×1）を開始
    return {
      mode: "cell",
      anchorRow: row,
      anchorCol: col,
      endRow: row,
      endCol: col,
      stage: "anchor",
      includeHeader: false,
    };
  }

  function applyHeaderTapSelection(
    currentSelection,
    col,
    rowCount,
    colCount,
    options
  ) {
    if (
      rowCount <= 0 ||
      colCount <= 0 ||
      !Number.isInteger(col) ||
      col < 0 ||
      col >= colCount
    ) {
      return null;
    }

    const shiftKey = Boolean(options && options.shiftKey);
    if (shiftKey && currentSelection && currentSelection.mode === "column") {
      const anchorCol = Math.max(
        0,
        Math.min(colCount - 1, Math.trunc(Number(currentSelection.anchorCol) || 0))
      );
      return {
        mode: "column",
        anchorRow: 0,
        anchorCol: anchorCol,
        endRow: rowCount - 1,
        endCol: col,
        stage: "extended",
        includeHeader: true,
      };
    }

    // 単一列選択中に同じ列見出しを再タップした場合は解除
    if (
      currentSelection &&
      currentSelection.mode === "column" &&
      currentSelection.anchorCol === col &&
      currentSelection.endCol === col
    ) {
      return null;
    }

    // 列選択は仕様としてヘッダーを含める（includeHeader: true）
    return {
      mode: "column",
      anchorRow: 0,
      anchorCol: col,
      endRow: rowCount - 1,
      endCol: col,
      stage: "extended",
      includeHeader: true,
    };
  }

  function computeSelectAllCheckboxState(checkedCount, totalCount) {
    if (!Number.isFinite(totalCount) || totalCount <= 0) {
      return { checked: false, indeterminate: false, disabled: true };
    }
    const safeChecked = Number.isFinite(checkedCount) ? checkedCount : 0;
    if (safeChecked <= 0) {
      return { checked: false, indeterminate: false, disabled: false };
    }
    if (safeChecked >= totalCount) {
      return { checked: true, indeterminate: false, disabled: false };
    }
    return { checked: false, indeterminate: true, disabled: false };
  }

  function buildCellRangeTsv(headers, rows, range) {
    if (
      !Array.isArray(headers) ||
      headers.length === 0 ||
      !Array.isArray(rows) ||
      rows.length === 0
    ) {
      return "";
    }
    const norm = normalizeCellRange(range, rows.length, headers.length);
    if (!norm) {
      return "";
    }

    const lines = [];
    if (norm.includeHeader) {
      const headerCols = [];
      for (let c = norm.startCol; c <= norm.endCol; c++) {
        headerCols.push(sanitizeTsvField(headers[c]));
      }
      lines.push(headerCols.join("\t"));
    }

    for (let r = norm.startRow; r <= norm.endRow; r++) {
      const rowItem = rows[r];
      const cells = Array.isArray(rowItem)
        ? rowItem
        : rowItem && Array.isArray(rowItem.cells)
          ? rowItem.cells
          : [];
      const rowCols = [];
      for (let c = norm.startCol; c <= norm.endCol; c++) {
        rowCols.push(sanitizeTsvField(cells[c]));
      }
      lines.push(rowCols.join("\t"));
    }

    return lines.join("\n");
  }

  function buildCheckedRowsTsv(headers, rows, selectedKeys) {
    if (
      !Array.isArray(headers) ||
      headers.length === 0 ||
      !Array.isArray(rows) ||
      rows.length === 0
    ) {
      return "";
    }
    const keySet = toKeySet(selectedKeys);
    if (keySet.size === 0) {
      return "";
    }

    const matchedRows = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row && keySet.has(String(row.key))) {
        matchedRows.push(row);
      }
    }
    if (matchedRows.length === 0) {
      return "";
    }

    const headerLine = headers.map(sanitizeTsvField).join("\t");
    const lines = [headerLine];
    for (let r = 0; r < matchedRows.length; r++) {
      const cells = Array.isArray(matchedRows[r].cells) ? matchedRows[r].cells : [];
      const cols = [];
      for (let c = 0; c < headers.length; c++) {
        cols.push(sanitizeTsvField(cells[c]));
      }
      lines.push(cols.join("\t"));
    }
    return lines.join("\n");
  }

  function buildRecordsRangeTsv(recordList, range) {
    return buildCellRangeTsv(
      RECORDS_TABLE_HEADERS,
      getRecordsTableRows(recordList),
      range
    );
  }

  function buildMacRangeTsv(macEntries, range) {
    return buildCellRangeTsv(
      MAC_TABLE_HEADERS,
      getMacTableRows(macEntries),
      range
    );
  }

  function buildRecordsCheckedTsv(recordList, selectedIds) {
    return buildCheckedRowsTsv(
      RECORDS_TABLE_HEADERS,
      getRecordsTableRows(recordList),
      selectedIds
    );
  }

  function buildMacCheckedTsv(macEntries, selectedMacs) {
    return buildCheckedRowsTsv(
      MAC_TABLE_HEADERS,
      getMacTableRows(macEntries),
      selectedMacs
    );
  }

  function resolveTableCopyPlan(headers, rows, cellSelection, selectedKeys) {
    const safeHeaders = Array.isArray(headers) ? headers : [];
    const safeRows = Array.isArray(rows) ? rows : [];
    const totalCount = safeRows.length;
    const colCount = safeHeaders.length;
    const keySet = toKeySet(selectedKeys);

    let checkedCount = 0;
    for (let i = 0; i < totalCount; i++) {
      if (safeRows[i] && keySet.has(String(safeRows[i].key))) {
        checkedCount += 1;
      }
    }

    if (totalCount === 0 || colCount === 0) {
      return {
        kind: "empty",
        buttonLabel: "全件コピー",
        tsv: "",
        rowCount: 0,
        colCount: colCount,
        checkedCount: 0,
        totalCount: 0,
        includeHeader: false,
        selectedHeaders: [],
        range: null,
      };
    }

    // 優先順位 1: セル範囲選択（矩形選択または列選択）
    const norm = normalizeCellRange(cellSelection, totalCount, colCount);
    if (norm) {
      const selectedHeaders = safeHeaders.slice(norm.startCol, norm.endCol + 1);
      const isColumn = norm.mode === "column";
      const headerSuffix = norm.includeHeader ? "・見出し付" : "";
      const buttonLabel = isColumn
        ? "選択列をコピー（" +
          norm.rowCount +
          "行×" +
          norm.colCount +
          "列" +
          headerSuffix +
          "）"
        : "選択範囲をコピー（" +
          norm.rowCount +
          "行×" +
          norm.colCount +
          "列" +
          headerSuffix +
          "）";
      return {
        kind: isColumn ? "column" : "cell",
        buttonLabel: buttonLabel,
        tsv: buildCellRangeTsv(safeHeaders, safeRows, norm),
        rowCount: norm.rowCount,
        colCount: norm.colCount,
        checkedCount: checkedCount,
        totalCount: totalCount,
        includeHeader: norm.includeHeader,
        selectedHeaders: selectedHeaders,
        range: norm,
      };
    }

    // 優先順位 2: チェック済み行（見出し＋チェック行）
    if (checkedCount > 0) {
      return {
        kind: "checked",
        buttonLabel: "選択した" + checkedCount + "件をコピー",
        tsv: buildCheckedRowsTsv(safeHeaders, safeRows, keySet),
        rowCount: checkedCount,
        colCount: colCount,
        checkedCount: checkedCount,
        totalCount: totalCount,
        includeHeader: true,
        selectedHeaders: safeHeaders.slice(),
        range: null,
      };
    }

    // 優先順位 3: 全件（見出し＋全データ行）
    const allRange = {
      mode: "cell",
      startRow: 0,
      endRow: totalCount - 1,
      startCol: 0,
      endCol: colCount - 1,
      includeHeader: true,
    };
    return {
      kind: "all",
      buttonLabel: "全件コピー",
      tsv: buildCellRangeTsv(safeHeaders, safeRows, allRange),
      rowCount: totalCount,
      colCount: colCount,
      checkedCount: 0,
      totalCount: totalCount,
      includeHeader: true,
      selectedHeaders: safeHeaders.slice(),
      range: null,
    };
  }

  function updateSelectionAfterRecordDeletion(
    selectedRecordIds,
    selectedMacKeys,
    remainingRecords
  ) {
    const safeRecords = Array.isArray(remainingRecords) ? remainingRecords : [];
    const validRecordIds = safeRecords
      .filter(function (item) {
        return item && item.id != null && item.id !== "";
      })
      .map(function (item) {
        return String(item.id);
      });
    const remainingMacEntries = collectMacEntries(safeRecords);
    const validMacKeys = remainingMacEntries.map(function (entry) {
      return entry.mac;
    });
    return {
      selectedRecordIds: pruneSelectedKeys(selectedRecordIds, validRecordIds),
      selectedMacKeys: pruneSelectedKeys(selectedMacKeys, validMacKeys),
    };
  }

  function buildRecordsTsv(recordList) {
    const rows = getRecordsTableRows(recordList);
    if (rows.length === 0) {
      return "";
    }
    return buildCellRangeTsv(RECORDS_TABLE_HEADERS, rows, {
      mode: "cell",
      startRow: 0,
      endRow: rows.length - 1,
      startCol: 0,
      endCol: RECORDS_TABLE_HEADERS.length - 1,
      includeHeader: true,
    });
  }

  function buildMacTsv(macEntries) {
    const rows = getMacTableRows(macEntries);
    if (rows.length === 0) {
      return "";
    }
    return buildCellRangeTsv(MAC_TABLE_HEADERS, rows, {
      mode: "cell",
      startRow: 0,
      endRow: rows.length - 1,
      startCol: 0,
      endCol: MAC_TABLE_HEADERS.length - 1,
      includeHeader: true,
    });
  }

  function buildMacCsv(macEntries) {
    if (!Array.isArray(macEntries) || macEntries.length === 0) {
      return "";
    }
    const lines = ["mac_address,original_value,format,timestamp,count"];
    for (let i = 0; i < macEntries.length; i++) {
      const entry = macEntries[i];
      if (!entry) {
        continue;
      }
      lines.push(
        [
          escapeCsvField(entry.mac),
          escapeCsvField(entry.originalValue),
          escapeCsvField(entry.format),
          escapeCsvField(entry.timestamp),
          escapeCsvField(entry.count),
        ].join(",")
      );
    }
    return "\uFEFF" + lines.join("\r\n") + "\r\n";
  }

  // ---------------------------------------------------------------------------
  // 一覧表・MACアドレス表の描画、選択状態同期、クリップボードコピー
  // ---------------------------------------------------------------------------

  function getTableUiContext(tableKey) {
    if (tableKey === "mac") {
      return {
        key: "mac",
        label: "MACアドレス一覧",
        feedbackKind: "mac",
        btnTimerKey: "macBtn",
        headers: MAC_TABLE_HEADERS,
        tableEl: elements.macTable,
        tbodyEl: elements.macTableBody,
        selectAllEl: elements.macSelectAll,
        copyBtnEl: elements.btnCopyMacTable,
        clearBtnEl: elements.btnClearMacSelection,
        selectionBarEl: elements.macSelectionBar,
        hintEl: elements.macSelectionHint,
        state: tableSelectionState.mac,
      };
    }
    return {
      key: "records",
      label: "一覧表",
      feedbackKind: "table",
      btnTimerKey: "tableBtn",
      headers: RECORDS_TABLE_HEADERS,
      tableEl: elements.recordsTable,
      tbodyEl: elements.recordsTableBody,
      selectAllEl: elements.recordsSelectAll,
      copyBtnEl: elements.btnCopyRecordsTable,
      clearBtnEl: elements.btnClearRecordsSelection,
      selectionBarEl: elements.recordsSelectionBar,
      hintEl: elements.recordsSelectionHint,
      state: tableSelectionState.records,
    };
  }

  function clearNativeTextSelection() {
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel && typeof sel.removeAllRanges === "function") {
        sel.removeAllRanges();
      }
    } catch (_err) {
      // 無視
    }
  }

  function hasNonEmptyTextSelectionInsideCell(cellEl) {
    if (!cellEl) {
      return false;
    }
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || !String(sel.toString() || "").trim()) {
        return false;
      }
      const anchorInCell = Boolean(
        sel.anchorNode &&
          typeof cellEl.contains === "function" &&
          cellEl.contains(sel.anchorNode)
      );
      const focusInCell = Boolean(
        sel.focusNode &&
          typeof cellEl.contains === "function" &&
          cellEl.contains(sel.focusNode)
      );
      return anchorInCell && focusInCell;
    } catch (_err) {
      return false;
    }
  }

  function cancelActiveMouseCellDrag() {
    if (!activeMouseCellDrag) {
      return;
    }
    const ctx = getTableUiContext(activeMouseCellDrag.tableKey);
    if (ctx && ctx.tableEl && ctx.tableEl.classList) {
      ctx.tableEl.classList.remove("is-dragging-cells");
    }
    activeMouseCellDrag = null;
  }

  function resetCopyButtonFeedbackTimer(tableKey) {
    const ctx = getTableUiContext(tableKey);
    if (!ctx) {
      return;
    }
    if (copyFeedbackTimers[ctx.btnTimerKey]) {
      clearTimeout(copyFeedbackTimers[ctx.btnTimerKey]);
      copyFeedbackTimers[ctx.btnTimerKey] = null;
    }
    if (ctx.copyBtnEl && ctx.copyBtnEl.classList) {
      ctx.copyBtnEl.classList.remove("btn-copy-success", "btn-copy-error");
    }
  }

  function formatSelectionStatusText(plan, cellSelection) {
    if (!plan || plan.totalCount === 0) {
      return "";
    }
    if (plan.kind === "cell") {
      if (cellSelection && cellSelection.stage === "anchor") {
        return plan.checkedCount > 0
          ? "セル選択中: 1行×1列（コピー優先・別のマスをタップで拡張）／チェック済み: " +
              plan.checkedCount +
              "件"
          : "セル選択中: 1行×1列（別のマスをタップで範囲拡張／同じマスで解除）";
      }
      return plan.checkedCount > 0
        ? "セル範囲選択中: " +
            plan.rowCount +
            "行×" +
            plan.colCount +
            "列（コピー優先）／チェック済み: " +
            plan.checkedCount +
            "件"
        : "セル範囲選択中: " +
            plan.rowCount +
            "行×" +
            plan.colCount +
            "列（見出しなし）";
    }
    if (plan.kind === "column") {
      const colNames = plan.selectedHeaders.join("・");
      return plan.checkedCount > 0
        ? "列選択中: " +
            colNames +
            "（コピー優先・見出し付）／チェック済み: " +
            plan.checkedCount +
            "件"
        : "列選択中: " +
            colNames +
            "（見出し＋" +
            plan.rowCount +
            "行×" +
            plan.colCount +
            "列）";
    }
    if (plan.kind === "checked") {
      return (
        "チェック選択中: " +
        plan.checkedCount +
        "件 / 全" +
        plan.totalCount +
        "件（見出し含む）"
      );
    }
    return "";
  }

  function syncTableSelectionUi(tableKey, options) {
    const ctx = getTableUiContext(tableKey);
    if (!ctx) {
      return;
    }

    const plan = resolveTableCopyPlan(
      ctx.headers,
      ctx.state.rows,
      ctx.state.cellSelection,
      ctx.state.selectedKeys
    );
    const isEmpty = plan.totalCount === 0;
    const hasAnySelection = Boolean(plan.range) || plan.checkedCount > 0;

    if (ctx.selectAllEl) {
      const cbState = computeSelectAllCheckboxState(
        plan.checkedCount,
        plan.totalCount
      );
      ctx.selectAllEl.checked = cbState.checked;
      ctx.selectAllEl.indeterminate = cbState.indeterminate;
      ctx.selectAllEl.disabled = cbState.disabled;
    }

    if (ctx.copyBtnEl) {
      ctx.copyBtnEl.disabled = isEmpty;
      if (isEmpty || (options && options.resetCopyButtonTimer)) {
        resetCopyButtonFeedbackTimer(tableKey);
      }
      if (!copyFeedbackTimers[ctx.btnTimerKey]) {
        ctx.copyBtnEl.textContent = plan.buttonLabel;
      }
    }

    if (ctx.clearBtnEl) {
      ctx.clearBtnEl.disabled = isEmpty || !hasAnySelection;
    }

    if (ctx.hintEl) {
      ctx.hintEl.classList.toggle("hidden", isEmpty);
    }

    if (ctx.selectionBarEl) {
      const statusText = hasAnySelection
        ? formatSelectionStatusText(plan, ctx.state.cellSelection)
        : "";
      ctx.selectionBarEl.classList.toggle("hidden", !statusText);
      ctx.selectionBarEl.textContent = statusText;
    }

    const range = plan.range;
    const isColumnWithHeader = Boolean(
      range && range.mode === "column" && range.includeHeader
    );

    if (ctx.tableEl && typeof ctx.tableEl.querySelectorAll === "function") {
      const headerCells = ctx.tableEl.querySelectorAll(
        "thead th.col-selectable[data-col]"
      );
      for (let i = 0; i < headerCells.length; i++) {
        const th = headerCells[i];
        const col = Number(th.dataset.col);
        const isColSelected = Boolean(
          isColumnWithHeader && col >= range.startCol && col <= range.endCol
        );
        th.classList.toggle("is-col-selected", isColSelected);
        th.classList.toggle("is-range-top", isColSelected);
        th.classList.toggle(
          "is-range-left",
          Boolean(isColSelected && col === range.startCol)
        );
        th.classList.toggle(
          "is-range-right",
          Boolean(isColSelected && col === range.endCol)
        );
        th.classList.toggle("is-range-bottom", false);
        th.dataset.selected = isColSelected ? "true" : "false";
      }
    }

    if (ctx.tbodyEl && ctx.tbodyEl.children) {
      const trList = ctx.tbodyEl.children;
      for (let r = 0; r < trList.length; r++) {
        const tr = trList[r];
        const rowKey = tr.dataset ? tr.dataset.rowKey || "" : "";
        const isChecked = Boolean(rowKey && ctx.state.selectedKeys.has(rowKey));
        if (tr.classList) {
          tr.classList.toggle("is-row-checked", isChecked);
        }
        if (typeof tr.querySelector === "function") {
          const rowCb = tr.querySelector("input[data-row-select-key]");
          if (rowCb && rowCb.checked !== isChecked) {
            rowCb.checked = isChecked;
          }
        }
        if (typeof tr.querySelectorAll === "function") {
          const dataCells = tr.querySelectorAll("td.cell-selectable[data-col]");
          for (let j = 0; j < dataCells.length; j++) {
            const td = dataCells[j];
            const c = Number(td.dataset.col);
            const inRange = Boolean(
              range &&
                r >= range.startRow &&
                r <= range.endRow &&
                c >= range.startCol &&
                c <= range.endCol
            );
            const isAnchor = Boolean(
              inRange &&
                range.mode === "cell" &&
                ctx.state.cellSelection &&
                r === ctx.state.cellSelection.anchorRow &&
                c === ctx.state.cellSelection.anchorCol
            );
            td.classList.toggle("is-cell-selected", inRange);
            td.classList.toggle("is-cell-anchor", isAnchor);
            td.classList.toggle(
              "is-range-top",
              Boolean(inRange && !isColumnWithHeader && r === range.startRow)
            );
            td.classList.toggle(
              "is-range-bottom",
              Boolean(inRange && r === range.endRow)
            );
            td.classList.toggle(
              "is-range-left",
              Boolean(inRange && c === range.startCol)
            );
            td.classList.toggle(
              "is-range-right",
              Boolean(inRange && c === range.endCol)
            );
          }
        }
      }
    }
  }

  function clearTableSelection(tableKey) {
    const ctx = getTableUiContext(tableKey);
    if (!ctx) {
      return;
    }
    cancelActiveMouseCellDrag();
    ctx.state.selectedKeys.clear();
    ctx.state.cellSelection = null;
    syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
  }

  function setAllRowsSelected(tableKey, checked) {
    const ctx = getTableUiContext(tableKey);
    if (!ctx) {
      return;
    }
    ctx.state.selectedKeys.clear();
    if (checked) {
      for (let i = 0; i < ctx.state.rowKeys.length; i++) {
        if (ctx.state.rowKeys[i]) {
          ctx.state.selectedKeys.add(ctx.state.rowKeys[i]);
        }
      }
    }
    syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
  }

  function renderRecordsTable() {
    if (!elements.recordsTableBody) {
      return;
    }
    const rows = getRecordsTableRows(records);
    const nextRowKeys = rows.map(function (row) {
      return row.key;
    });
    const state = tableSelectionState.records;
    const prevRowKeys = state.rowKeys;

    if (!areKeyListsEqual(prevRowKeys, nextRowKeys) && activeMouseCellDrag && activeMouseCellDrag.tableKey === "records") {
      cancelActiveMouseCellDrag();
    }
    state.selectedKeys = pruneSelectedKeys(state.selectedKeys, nextRowKeys);
    state.cellSelection = reconcileCellSelection(
      state.cellSelection,
      prevRowKeys,
      nextRowKeys,
      RECORDS_TABLE_HEADERS.length
    );
    state.rowKeys = nextRowKeys;
    state.rows = rows;

    const count = rows.length;
    const isEmpty = count === 0;

    if (elements.tableCount) {
      elements.tableCount.textContent = count + "件";
    }
    if (elements.tableEmptyState) {
      elements.tableEmptyState.classList.toggle("hidden", !isEmpty);
    }
    if (elements.recordsTableWrapper) {
      elements.recordsTableWrapper.classList.toggle("hidden", isEmpty);
    }

    elements.recordsTableBody.textContent = "";
    if (isEmpty) {
      syncTableSelectionUi("records");
      return;
    }

    const fragment = document.createDocumentFragment();
    // スキャン順（古い→新しい）で表示
    for (let displayRow = 0; displayRow < count; displayRow++) {
      const record = records[records.length - 1 - displayRow];
      const tr = document.createElement("tr");
      tr.dataset.recordId = record.id;
      tr.dataset.rowKey = record.id;
      tr.dataset.row = String(displayRow);

      const tdSelect = document.createElement("td");
      tdSelect.className = "cell-select";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "table-checkbox";
      checkbox.dataset.rowSelectKey = record.id;
      checkbox.checked = state.selectedKeys.has(record.id);
      checkbox.setAttribute("aria-label", "コード " + record.code + " を選択");
      tdSelect.appendChild(checkbox);
      tr.appendChild(tdSelect);

      const tdTime = document.createElement("td");
      tdTime.className = "cell-time cell-selectable";
      tdTime.dataset.row = String(displayRow);
      tdTime.dataset.col = "0";
      tdTime.textContent = record.timestamp;
      tr.appendChild(tdTime);

      const tdCode = document.createElement("td");
      tdCode.className = "cell-code cell-selectable";
      tdCode.dataset.row = String(displayRow);
      tdCode.dataset.col = "1";
      tdCode.textContent = record.code;
      tr.appendChild(tdCode);

      const tdFormat = document.createElement("td");
      tdFormat.className = "cell-format cell-selectable";
      tdFormat.dataset.row = String(displayRow);
      tdFormat.dataset.col = "2";
      tdFormat.textContent = getFormatLabel(record.format);
      tr.appendChild(tdFormat);

      const dupCount =
        typeof record.duplicateCount === "number" && record.duplicateCount > 0
          ? record.duplicateCount
          : 0;
      const tdDup = document.createElement("td");
      tdDup.className =
        "cell-num cell-selectable" + (dupCount > 0 ? " cell-dup-nonzero" : "");
      tdDup.dataset.row = String(displayRow);
      tdDup.dataset.col = "3";
      tdDup.textContent = String(dupCount);
      tr.appendChild(tdDup);

      const tdAction = document.createElement("td");
      tdAction.className = "cell-action";
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-table-delete";
      delBtn.dataset.deleteId = record.id;
      delBtn.textContent = "削除";
      delBtn.setAttribute("aria-label", "コード " + record.code + " を削除");
      tdAction.appendChild(delBtn);
      tr.appendChild(tdAction);

      fragment.appendChild(tr);
    }

    elements.recordsTableBody.appendChild(fragment);
    syncTableSelectionUi("records");
  }

  function renderMacTable(macEntries) {
    if (!elements.macTableBody) {
      return;
    }
    const list = Array.isArray(macEntries) ? macEntries : [];
    const rows = getMacTableRows(list);
    const nextRowKeys = rows.map(function (row) {
      return row.key;
    });
    const state = tableSelectionState.mac;
    const prevRowKeys = state.rowKeys;

    if (!areKeyListsEqual(prevRowKeys, nextRowKeys) && activeMouseCellDrag && activeMouseCellDrag.tableKey === "mac") {
      cancelActiveMouseCellDrag();
    }
    state.selectedKeys = pruneSelectedKeys(state.selectedKeys, nextRowKeys);
    state.cellSelection = reconcileCellSelection(
      state.cellSelection,
      prevRowKeys,
      nextRowKeys,
      MAC_TABLE_HEADERS.length
    );
    state.rowKeys = nextRowKeys;
    state.rows = rows;

    const count = list.length;
    const isEmpty = count === 0;

    if (elements.macCount) {
      elements.macCount.textContent = count + "件";
    }
    if (elements.macEmptyState) {
      elements.macEmptyState.classList.toggle("hidden", !isEmpty);
    }
    if (elements.macTableWrapper) {
      elements.macTableWrapper.classList.toggle("hidden", isEmpty);
    }
    if (elements.btnExportMacCsv) {
      elements.btnExportMacCsv.disabled = isEmpty;
    }

    elements.macTableBody.textContent = "";
    if (isEmpty) {
      syncTableSelectionUi("mac");
      return;
    }

    const fragment = document.createDocumentFragment();
    for (let displayRow = 0; displayRow < list.length; displayRow++) {
      const entry = list[displayRow];
      const tr = document.createElement("tr");
      tr.dataset.mac = entry.mac;
      tr.dataset.rowKey = entry.mac;
      tr.dataset.row = String(displayRow);

      const tdSelect = document.createElement("td");
      tdSelect.className = "cell-select";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "table-checkbox";
      checkbox.dataset.rowSelectKey = entry.mac;
      checkbox.checked = state.selectedKeys.has(entry.mac);
      checkbox.setAttribute(
        "aria-label",
        "MACアドレス " + entry.mac + " を選択"
      );
      tdSelect.appendChild(checkbox);
      tr.appendChild(tdSelect);

      const tdMac = document.createElement("td");
      tdMac.className = "cell-mac cell-selectable";
      tdMac.dataset.row = String(displayRow);
      tdMac.dataset.col = "0";
      tdMac.textContent = entry.mac;
      tr.appendChild(tdMac);

      const tdOrig = document.createElement("td");
      tdOrig.className = "cell-code cell-selectable";
      tdOrig.dataset.row = String(displayRow);
      tdOrig.dataset.col = "1";
      tdOrig.textContent = entry.originalValue;
      tr.appendChild(tdOrig);

      const tdFormat = document.createElement("td");
      tdFormat.className = "cell-format cell-selectable";
      tdFormat.dataset.row = String(displayRow);
      tdFormat.dataset.col = "2";
      tdFormat.textContent = getFormatLabel(entry.format);
      tr.appendChild(tdFormat);

      const tdTime = document.createElement("td");
      tdTime.className = "cell-time cell-selectable";
      tdTime.dataset.row = String(displayRow);
      tdTime.dataset.col = "3";
      tdTime.textContent = entry.timestamp;
      tr.appendChild(tdTime);

      const tdCount = document.createElement("td");
      tdCount.className = "cell-num cell-selectable";
      tdCount.dataset.row = String(displayRow);
      tdCount.dataset.col = "4";
      tdCount.textContent = String(entry.count);
      tr.appendChild(tdCount);

      const tdAction = document.createElement("td");
      tdAction.className = "cell-action";
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-table-delete";
      delBtn.dataset.deleteMac = entry.mac;
      delBtn.textContent = "削除";
      delBtn.title = "このMACアドレスを持つ元レコードを削除";
      delBtn.setAttribute(
        "aria-label",
        "MACアドレス " + entry.mac + " の元レコードを削除"
      );
      tdAction.appendChild(delBtn);
      tr.appendChild(tdAction);

      fragment.appendChild(tr);
    }

    elements.macTableBody.appendChild(fragment);
    syncTableSelectionUi("mac");
  }

  function fallbackCopyText(text) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.width = "1px";
    textarea.style.height = "1px";
    textarea.style.padding = "0";
    textarea.style.border = "0";
    textarea.style.opacity = "0";
    textarea.style.fontSize = "16px";
    document.body.appendChild(textarea);

    const selection = document.getSelection ? document.getSelection() : null;
    const prevRange =
      selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    try {
      textarea.focus({ preventScroll: true });
    } catch (_focusErr) {
      textarea.focus();
    }
    textarea.select();
    try {
      textarea.setSelectionRange(0, textarea.value.length);
    } catch (_rangeErr) {
      // 非対応ブラウザは無視
    }

    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch (_copyErr) {
      copied = false;
    }

    document.body.removeChild(textarea);
    if (selection && prevRange) {
      try {
        selection.removeAllRanges();
        selection.addRange(prevRange);
      } catch (_restoreErr) {
        // 選択復元失敗は無視
      }
    }
    return Boolean(copied);
  }

  async function copyTextToClipboard(text) {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_err) {
        // 権限拒否や非セキュアコンテキスト時は execCommand へフォールバック
      }
    }
    return fallbackCopyText(text);
  }

  function showCopyFeedback(kind, success, message) {
    const isMac = kind === "mac";
    const btn = isMac ? elements.btnCopyMacTable : elements.btnCopyRecordsTable;
    const banner = isMac ? elements.macFeedback : elements.tableFeedback;
    const btnTimerKey = isMac ? "macBtn" : "tableBtn";
    const bannerTimerKey = isMac ? "macBanner" : "tableBanner";

    if (btn) {
      if (copyFeedbackTimers[btnTimerKey]) {
        clearTimeout(copyFeedbackTimers[btnTimerKey]);
      }
      btn.classList.remove("btn-copy-success", "btn-copy-error");
      btn.classList.add(success ? "btn-copy-success" : "btn-copy-error");
      btn.textContent = success ? "コピーしました" : "コピー失敗";
      copyFeedbackTimers[btnTimerKey] = setTimeout(function () {
        btn.classList.remove("btn-copy-success", "btn-copy-error");
        copyFeedbackTimers[btnTimerKey] = null;
        syncTableSelectionUi(isMac ? "mac" : "records");
      }, 2000);
    }

    if (banner) {
      if (copyFeedbackTimers[bannerTimerKey]) {
        clearTimeout(copyFeedbackTimers[bannerTimerKey]);
      }
      banner.className =
        "copy-feedback " +
        (success ? "copy-feedback-success" : "copy-feedback-error");
      banner.textContent = message;
      copyFeedbackTimers[bannerTimerKey] = setTimeout(function () {
        banner.classList.add("hidden");
        copyFeedbackTimers[bannerTimerKey] = null;
      }, 3500);
    }
  }

  async function handleCopyTable(tableKey) {
    const ctx = getTableUiContext(tableKey);
    if (!ctx || ctx.state.rows.length === 0) {
      return;
    }
    const plan = resolveTableCopyPlan(
      ctx.headers,
      ctx.state.rows,
      ctx.state.cellSelection,
      ctx.state.selectedKeys
    );
    if (!plan.tsv) {
      return;
    }
    const ok = await copyTextToClipboard(plan.tsv);
    let successMsg = "";
    if (plan.kind === "cell") {
      successMsg =
        "選択範囲（" +
        plan.rowCount +
        "行×" +
        plan.colCount +
        "列" +
        (plan.includeHeader ? "・見出し含む" : "・見出しなし") +
        "）をタブ区切り（TSV）でコピーしました。Excel や Google スプレッドシートに貼り付けできます。";
    } else if (plan.kind === "column") {
      successMsg =
        "選択列（" +
        plan.selectedHeaders.join("・") +
        "／見出し＋" +
        plan.rowCount +
        "行×" +
        plan.colCount +
        "列）をタブ区切り（TSV）でコピーしました。Excel や Google スプレッドシートに貼り付けできます。";
    } else if (plan.kind === "checked") {
      successMsg =
        "選択した" +
        plan.rowCount +
        "件（見出し含む）をタブ区切り（TSV）でコピーしました。Excel や Google スプレッドシートに貼り付けできます。";
    } else {
      successMsg =
        ctx.label +
        "の全件（" +
        plan.rowCount +
        "件・見出し含む）をタブ区切り（TSV）でコピーしました。Excel や Google スプレッドシートに貼り付けできます。";
    }
    showCopyFeedback(
      ctx.feedbackKind,
      ok,
      ok
        ? successMsg
        : "クリップボードへのコピーに失敗しました。表のテキストを選択して手動でコピーしてください。"
    );
  }

  async function handleCopyRecordsTable() {
    return handleCopyTable("records");
  }

  async function handleCopyMacTable() {
    return handleCopyTable("mac");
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

    // 一覧表・MACアドレス表・タブ件数バッジを単一状態 records から同期再描画
    const macEntries = collectMacEntries(records);
    if (elements.tabBadgeTable) {
      elements.tabBadgeTable.textContent = String(count);
    }
    if (elements.tabBadgeMac) {
      elements.tabBadgeMac.textContent = String(macEntries.length);
    }
    renderRecordsTable();
    renderMacTable(macEntries);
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

  function deleteRecordsByMac(normalizedMac) {
    if (!normalizedMac) {
      return;
    }
    const deletedCodes = [];
    const remaining = [];
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (extractMacAddress(rec.code) === normalizedMac) {
        deletedCodes.push(rec.code);
      } else {
        remaining.push(rec);
      }
    }
    if (deletedCodes.length === 0) {
      return;
    }
    records = remaining;
    if (lastDetectedCode && deletedCodes.indexOf(lastDetectedCode) !== -1) {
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

  function downloadCsvContent(csvContent, filename) {
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    // iOS Safari ではダウンロード確認ダイアログ表示中に失効しないよう長めに保持してから解放する
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 60000);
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
    downloadCsvContent(
      csvContent,
      "barcode-scans-" + formatFilenameTimestamp(new Date()) + ".csv"
    );
  }

  function exportMacCsv() {
    const macEntries = collectMacEntries(records);
    if (macEntries.length === 0) {
      return;
    }
    const csvContent = buildMacCsv(macEntries);
    downloadCsvContent(
      csvContent,
      "mac-addresses-" + formatFilenameTimestamp(new Date()) + ".csv"
    );
  }

  // ---------------------------------------------------------------------------
  // カメラ環境チェック・エラー分類
  // ---------------------------------------------------------------------------

  function checkCameraEnvironment() {
    if (
      typeof window.Html5Qrcode === "undefined" ||
      typeof window.Html5QrcodeSupportedFormats === "undefined"
    ) {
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
  // ネイティブ BarcodeDetector API による複数コード同時検出エンジン
  // ---------------------------------------------------------------------------

  async function createNativeBarcodeDetector() {
    if (
      typeof window.BarcodeDetector !== "function" ||
      typeof window.BarcodeDetector.getSupportedFormats !== "function"
    ) {
      return null;
    }

    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      if (!Array.isArray(supported) || supported.length === 0) {
        return null;
      }

      const supportsCore = CORE_BD_FORMATS.every(function (fmt) {
        return supported.indexOf(fmt) !== -1;
      });
      if (!supportsCore) {
        return null;
      }

      const enabledFormats = REQUESTED_BD_FORMATS.filter(function (fmt) {
        return supported.indexOf(fmt) !== -1;
      });
      if (enabledFormats.length === 0) {
        return null;
      }

      const detector = new window.BarcodeDetector({ formats: enabledFormats });
      if (!detector || typeof detector.detect !== "function") {
        return null;
      }
      return detector;
    } catch (_err) {
      return null;
    }
  }

  async function enumerateVideoCameras() {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== "function"
    ) {
      return [];
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter(function (device) {
        return device.kind === "videoinput" && device.deviceId;
      })
      .map(function (device, index) {
        return {
          id: device.deviceId,
          label: device.label || "カメラ " + (index + 1),
        };
      });
  }

  function isPermissionOrSecurityCameraError(err) {
    const name = err && typeof err === "object" && err.name ? String(err.name) : "";
    const rawMsg =
      err && typeof err === "object" && err.message
        ? String(err.message)
        : String(err || "");
    const combined = (name + " " + rawMsg).toLowerCase();
    return (
      name === "NotAllowedError" ||
      name === "PermissionDeniedError" ||
      name === "SecurityError" ||
      combined.includes("notallowederror") ||
      combined.includes("permission denied") ||
      combined.includes("permission dismissed") ||
      combined.includes("secure context") ||
      combined.includes("only secure origins")
    );
  }

  function buildVideoConstraints(baseConstraint, resolutionProfile) {
    const constraints = Object.assign({}, baseConstraint);
    if (resolutionProfile) {
      if (resolutionProfile.width && resolutionProfile.height) {
        constraints.width = { ideal: resolutionProfile.width };
        constraints.height = { ideal: resolutionProfile.height };
      }
      if (resolutionProfile.frameRate) {
        constraints.frameRate = { ideal: resolutionProfile.frameRate };
      }
    }
    return constraints;
  }

  async function acquireNativeCameraStream(sessionId) {
    const baseConstraint = selectedCameraId
      ? { deviceId: { exact: selectedCameraId } }
      : { facingMode: { ideal: "environment" } };

    let lastErr = null;

    // 1. 段階的解像度フォールバック: 2560x1440 → 1920x1080 → 1280x720 → 解像度制約なし
    for (let i = 0; i < CAMERA_RESOLUTION_PROFILES.length; i++) {
      if (typeof sessionId === "number" && sessionId !== scanSessionId) {
        return null;
      }
      const videoConstraints = buildVideoConstraints(
        baseConstraint,
        CAMERA_RESOLUTION_PROFILES[i]
      );
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: videoConstraints,
        });
      } catch (err) {
        lastErr = err;
        if (isPermissionOrSecurityCameraError(err)) {
          throw err;
        }
      }
    }

    // 2. facingMode 指定（カメラ未固定）で失敗した場合、列挙した背面優先カメラで再試行
    if (!selectedCameraId) {
      if (typeof sessionId === "number" && sessionId !== scanSessionId) {
        return null;
      }
      try {
        const cameras = await enumerateVideoCameras();
        const fallbackCam = pickPreferredCamera(cameras);
        if (fallbackCam) {
          if (typeof sessionId === "number" && sessionId !== scanSessionId) {
            return null;
          }
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { deviceId: { exact: fallbackCam.id } },
          });
          if (typeof sessionId === "number" && sessionId !== scanSessionId) {
            stream.getTracks().forEach(function (t) {
              t.stop();
            });
            return null;
          }
          selectedCameraId = fallbackCam.id;
          return stream;
        }
      } catch (enumErr) {
        if (isPermissionOrSecurityCameraError(enumErr)) {
          throw enumErr;
        }
        lastErr = enumErr;
      }
    }

    if (typeof sessionId === "number" && sessionId !== scanSessionId) {
      return null;
    }

    // 3. 最終フォールバック: 完全に制約なし（video: true）
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: true,
      });
      if (typeof sessionId === "number" && sessionId !== scanSessionId) {
        stream.getTracks().forEach(function (t) {
          t.stop();
        });
        return null;
      }
      if (selectedCameraId) {
        selectedCameraId = "";
      }
      return stream;
    } catch (unconstrainedErr) {
      throw lastErr || unconstrainedErr;
    }
  }

  function applyBestEffortAutofocus(streamOrTrack) {
    try {
      let track = null;
      if (streamOrTrack && typeof streamOrTrack.getVideoTracks === "function") {
        const tracks = streamOrTrack.getVideoTracks();
        track = tracks && tracks.length > 0 ? tracks[0] : null;
      } else if (
        streamOrTrack &&
        typeof streamOrTrack.getCapabilities === "function"
      ) {
        track = streamOrTrack;
      } else {
        track = getActiveVideoTrack();
      }

      if (
        track &&
        typeof track.getCapabilities === "function" &&
        typeof track.applyConstraints === "function"
      ) {
        const caps = track.getCapabilities();
        if (
          caps &&
          Array.isArray(caps.focusMode) &&
          caps.focusMode.indexOf("continuous") !== -1
        ) {
          track
            .applyConstraints({ advanced: [{ focusMode: "continuous" }] })
            .catch(function () {
              return track
                .applyConstraints({ focusMode: "continuous" })
                .catch(function () {});
            });
          return;
        }
      }

      // html5-qrcode 経路でトラック直接参照に失敗した場合のフォールバック適用
      if (
        activeBackend === "html5-qrcode" &&
        html5Qrcode &&
        typeof html5Qrcode.getRunningTrackCapabilities === "function" &&
        typeof html5Qrcode.applyVideoConstraints === "function"
      ) {
        const caps = html5Qrcode.getRunningTrackCapabilities();
        if (
          caps &&
          Array.isArray(caps.focusMode) &&
          caps.focusMode.indexOf("continuous") !== -1
        ) {
          html5Qrcode
            .applyVideoConstraints({ advanced: [{ focusMode: "continuous" }] })
            .catch(function () {});
        }
      }
    } catch (_err) {
      // 非対応端末は無視
    }
  }

  function getActiveVideoTrack() {
    if (nativeStream && typeof nativeStream.getVideoTracks === "function") {
      const tracks = nativeStream.getVideoTracks();
      if (tracks && tracks.length > 0 && tracks[0].readyState === "live") {
        return tracks[0];
      }
    }
    const video = getActiveVideoElement();
    if (
      video &&
      video.srcObject &&
      typeof video.srcObject.getVideoTracks === "function"
    ) {
      const tracks = video.srcObject.getVideoTracks();
      if (tracks && tracks.length > 0 && tracks[0].readyState === "live") {
        return tracks[0];
      }
    }
    return null;
  }

  function isTorchSupportedOnTrack(track) {
    if (
      !track ||
      typeof track.getCapabilities !== "function" ||
      typeof track.applyConstraints !== "function"
    ) {
      return false;
    }
    try {
      const caps = track.getCapabilities();
      if (!caps) {
        return false;
      }
      if (caps.torch === true) {
        return true;
      }
      if (Array.isArray(caps.torch) && caps.torch.indexOf(true) !== -1) {
        return true;
      }
      return false;
    } catch (_err) {
      return false;
    }
  }

  function updateTorchUi() {
    if (!elements.btnTorch) {
      return;
    }
    const visible = Boolean(isScanning && cameraUiState === "active" && torchSupported);
    elements.btnTorch.classList.toggle("hidden", !visible);
    elements.btnTorch.classList.toggle("is-on", visible && torchEnabled);
    elements.btnTorch.setAttribute("aria-pressed", String(Boolean(visible && torchEnabled)));
    elements.btnTorch.disabled = !visible || torchBusy;
    if (elements.torchBtnLabel) {
      elements.torchBtnLabel.textContent = torchEnabled ? "ライト ON" : "ライト OFF";
    }
  }

  function resetTorchState() {
    torchSupported = false;
    torchEnabled = false;
    torchBusy = false;
    updateTorchUi();
  }

  function turnOffTorchBestEffort() {
    if (!torchEnabled) {
      return;
    }
    try {
      const track = getActiveVideoTrack();
      if (track && typeof track.applyConstraints === "function") {
        track
          .applyConstraints({ advanced: [{ torch: false }] })
          .catch(function () {});
      }
    } catch (_err) {
      // 停止時のトーチ消灯エラーは無視
    }
    torchEnabled = false;
  }

  function syncTorchCapability() {
    const track = getActiveVideoTrack();
    if (!isScanning || !isTorchSupportedOnTrack(track)) {
      resetTorchState();
      return;
    }
    torchSupported = true;
    torchBusy = false;
    try {
      const settings =
        typeof track.getSettings === "function" ? track.getSettings() : null;
      torchEnabled = Boolean(settings && settings.torch === true);
    } catch (_err) {
      torchEnabled = false;
    }
    updateTorchUi();
  }

  async function toggleTorch() {
    if (!isScanning || isTransitioning || !torchSupported || torchBusy) {
      return;
    }
    const track = getActiveVideoTrack();
    if (!isTorchSupportedOnTrack(track)) {
      resetTorchState();
      return;
    }

    const sessionId = scanSessionId;
    const nextState = !torchEnabled;
    markUserControlActivity();
    torchBusy = true;
    updateTorchUi();

    try {
      await track.applyConstraints({ advanced: [{ torch: nextState }] });
      if (sessionId !== scanSessionId || !isScanning) {
        return;
      }
      torchEnabled = nextState;
    } catch (_err) {
      if (sessionId !== scanSessionId || !isScanning) {
        return;
      }
      showScanFeedback(
        "info",
        "ライトを切り替えられませんでした",
        "この端末またはカメラではライト制御が制限されている可能性があります。"
      );
    } finally {
      if (sessionId === scanSessionId) {
        torchBusy = false;
        updateTorchUi();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // カメラズーム制御（対応カメラのみ表示・ネイティブ / html5-qrcode 共通）
  // ---------------------------------------------------------------------------

  function getZoomCapabilityFromTrack(track) {
    if (
      !track ||
      typeof track.getCapabilities !== "function" ||
      typeof track.applyConstraints !== "function"
    ) {
      return null;
    }
    try {
      const caps = track.getCapabilities();
      if (!caps || !caps.zoom || typeof caps.zoom !== "object") {
        return null;
      }
      const min = Number(caps.zoom.min);
      const max = Number(caps.zoom.max);
      const rawStep = Number(caps.zoom.step);
      if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
        return null;
      }
      const step =
        Number.isFinite(rawStep) && rawStep > 0
          ? rawStep
          : Math.max(0.1, (max - min) / 20);
      return { min: min, max: max, step: step };
    } catch (_err) {
      return null;
    }
  }

  function clampAndSnapZoom(rawValue) {
    const num = Number(rawValue);
    if (!Number.isFinite(num)) {
      return zoomValue;
    }
    const clamped = Math.max(zoomMin, Math.min(zoomMax, num));
    if (!Number.isFinite(zoomStep) || zoomStep <= 0) {
      return clamped;
    }
    const steps = Math.round((clamped - zoomMin) / zoomStep);
    const snapped = zoomMin + steps * zoomStep;
    const bounded = Math.max(zoomMin, Math.min(zoomMax, snapped));
    return Math.round(bounded * 10000) / 10000;
  }

  function formatZoomLabel(value) {
    if (!Number.isFinite(value)) {
      return "1.0×";
    }
    if (zoomMin > 0 && zoomMax <= 50) {
      return value.toFixed(1) + "×";
    }
    if (zoomMin > 0) {
      return (value / zoomMin).toFixed(1) + "×";
    }
    return String(Math.round(value));
  }

  function updateZoomUi() {
    if (!elements.zoomControl) {
      return;
    }
    const visible = Boolean(isScanning && cameraUiState === "active" && zoomSupported);
    elements.zoomControl.classList.toggle("hidden", !visible);
    if (!visible) {
      return;
    }

    if (elements.zoomSlider) {
      const sliderStep =
        zoomStep < 0.05 ? Math.ceil(0.05 / zoomStep) * zoomStep : zoomStep;
      elements.zoomSlider.min = String(zoomMin);
      elements.zoomSlider.max = String(zoomMax);
      elements.zoomSlider.step = String(Math.round(sliderStep * 10000) / 10000);
      elements.zoomSlider.value = String(zoomValue);
      elements.zoomSlider.disabled = false;
    }
    if (elements.btnZoomOut) {
      elements.btnZoomOut.disabled = zoomValue <= zoomMin + zoomStep * 0.25;
    }
    if (elements.btnZoomIn) {
      elements.btnZoomIn.disabled = zoomValue >= zoomMax - zoomStep * 0.25;
    }
    if (elements.zoomValue) {
      elements.zoomValue.textContent = formatZoomLabel(zoomValue);
    }
  }

  function resetZoomState() {
    zoomSupported = false;
    zoomMin = 1;
    zoomMax = 1;
    zoomStep = 0.1;
    zoomButtonDelta = 0.5;
    zoomValue = 1;
    zoomLastAppliedValue = null;
    zoomApplyInFlight = false;
    zoomPendingValue = null;
    updateZoomUi();
  }

  function syncZoomCapability() {
    const track = getActiveVideoTrack();
    const cap = isScanning ? getZoomCapabilityFromTrack(track) : null;
    if (!cap) {
      resetZoomState();
      return;
    }

    zoomSupported = true;
    zoomMin = cap.min;
    zoomMax = cap.max;
    zoomStep = cap.step;

    const range = zoomMax - zoomMin;
    let rawBtnDelta = range / 8;
    if (zoomMin >= 1 && zoomMax <= 20) {
      rawBtnDelta = range >= 2 ? 0.5 : Math.max(0.2, range / 5);
    }
    const snappedDelta = Math.max(
      zoomStep,
      Math.round(rawBtnDelta / zoomStep) * zoomStep
    );
    zoomButtonDelta = Math.round(snappedDelta * 10000) / 10000;

    let current = zoomMin;
    try {
      const settings =
        typeof track.getSettings === "function" ? track.getSettings() : null;
      if (settings && typeof settings.zoom === "number" && Number.isFinite(settings.zoom)) {
        current = settings.zoom;
      }
    } catch (_err) {
      current = zoomMin;
    }

    zoomValue = clampAndSnapZoom(current);
    zoomLastAppliedValue = zoomValue;
    zoomApplyInFlight = false;
    zoomPendingValue = null;
    updateZoomUi();
  }

  async function flushPendingZoomApply(sessionId) {
    if (zoomApplyInFlight) {
      return;
    }
    zoomApplyInFlight = true;
    try {
      while (
        zoomPendingValue !== null &&
        sessionId === scanSessionId &&
        isScanning &&
        zoomSupported
      ) {
        const target = zoomPendingValue;
        zoomPendingValue = null;
        const track = getActiveVideoTrack();
        if (!getZoomCapabilityFromTrack(track)) {
          resetZoomState();
          return;
        }
        try {
          await track.applyConstraints({ advanced: [{ zoom: target }] });
          if (sessionId !== scanSessionId || !isScanning) {
            return;
          }
          zoomLastAppliedValue = target;
          if (zoomPendingValue === null) {
            zoomValue = target;
            updateZoomUi();
          }
        } catch (_err) {
          if (sessionId !== scanSessionId || !isScanning) {
            return;
          }
          // 新たな操作値が待機していない場合のみ、現在のトラック設定へ戻す
          if (zoomPendingValue === null) {
            try {
              const settings =
                typeof track.getSettings === "function" ? track.getSettings() : null;
              if (
                settings &&
                typeof settings.zoom === "number" &&
                Number.isFinite(settings.zoom)
              ) {
                zoomValue = clampAndSnapZoom(settings.zoom);
              }
            } catch (_ignore) {
              // 無視
            }
            updateZoomUi();
          }
        }
      }
    } finally {
      if (sessionId === scanSessionId) {
        zoomApplyInFlight = false;
      }
    }
  }

  function requestZoomValue(nextRawValue) {
    if (!isScanning || isTransitioning || !zoomSupported) {
      return;
    }
    const target = clampAndSnapZoom(nextRawValue);
    if (
      target === zoomLastAppliedValue &&
      !zoomApplyInFlight &&
      zoomPendingValue === null
    ) {
      return;
    }
    markUserControlActivity();
    zoomValue = target;
    updateZoomUi();
    zoomPendingValue = target;
    flushPendingZoomApply(scanSessionId);
  }

  function stepZoom(direction) {
    if (!isScanning || isTransitioning || !zoomSupported) {
      return;
    }
    const delta = direction < 0 ? -zoomButtonDelta : zoomButtonDelta;
    requestZoomValue(zoomValue + delta);
  }

  function playVideoAndWaitReady(video) {
    return new Promise(function (resolve, reject) {
      let settled = false;
      const timeoutId = setTimeout(function () {
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      }, 4000);

      function cleanup() {
        clearTimeout(timeoutId);
        video.removeEventListener("playing", onReady);
        video.removeEventListener("loadedmetadata", onReady);
        video.removeEventListener("error", onError);
      }

      function onReady() {
        if (video.videoWidth > 0 && video.videoHeight > 0 && !settled) {
          settled = true;
          cleanup();
          resolve();
        }
      }

      function onError() {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error("カメラ映像の再生に失敗しました"));
        }
      }

      video.addEventListener("playing", onReady);
      video.addEventListener("loadedmetadata", onReady);
      video.addEventListener("error", onError);

      const playPromise = video.play();
      if (playPromise && typeof playPromise.then === "function") {
        playPromise
          .then(function () {
            onReady();
          })
          .catch(function (err) {
            if (!settled) {
              settled = true;
              cleanup();
              reject(err);
            }
          });
      } else {
        onReady();
      }
    });
  }

  function releaseNativeCanvasBuffers() {
    if (nativeEnhancedCanvas) {
      nativeEnhancedCanvas.width = 0;
      nativeEnhancedCanvas.height = 0;
    }
    if (nativeOffscreenCanvas) {
      nativeOffscreenCanvas.width = 0;
      nativeOffscreenCanvas.height = 0;
    }
    if (zxingScaledCanvas) {
      zxingScaledCanvas.width = 0;
      zxingScaledCanvas.height = 0;
    }
  }

  function stopNativeStreamResources() {
    if (nativeDetectTimer !== null) {
      clearTimeout(nativeDetectTimer);
      nativeDetectTimer = null;
    }
    const wasInFlight = nativeDetectInFlight;
    nativeDetectInFlight = false;
    nativeDetectInFlightToken = 0;
    nativeConsecutiveErrors = 0;
    nativeHasSucceeded = false;
    nativeUseCanvasSource = false;
    nativeCycleIndex = 0;
    nativeLastStepStartMs = 0;
    lastNativeBdSnapshot = null;
    zxingLastDispatchCycle = -999;
    resetLoadSheddingState();
    // 単一 Worker は再利用し、回転角ヒントのみリセットする（進行中リクエストは sessionId 不一致で破棄）
    if (zxingWorker && zxingWorkerState === "ready") {
      try {
        zxingWorker.postMessage({ type: "reset" });
      } catch (_ignore) {
        // 無視
      }
    }
    turnOffTorchBestEffort();
    resetTorchState();
    resetZoomState();
    disconnectVideoResizeObserver();

    if (!wasInFlight) {
      releaseNativeCanvasBuffers();
    }

    if (nativeVideoElement) {
      try {
        nativeVideoElement.pause();
        nativeVideoElement.srcObject = null;
      } catch (_err) {
        // 無視
      }
      nativeVideoElement = null;
    }

    if (nativeStream) {
      try {
        nativeStream.getTracks().forEach(function (track) {
          track.stop();
        });
      } catch (_err) {
        // 無視
      }
      nativeStream = null;
    }

    if (elements.reader) {
      elements.reader.textContent = "";
    }
  }

  function processNativeFrameDetections(barcodes, sourceWidth, sourceHeight, passInfo) {
    let metrics = overlayMetrics;
    if (
      !metrics ||
      !metrics.videoMetrics ||
      !metrics.targetBox ||
      metrics.videoMetrics.videoWidth !== sourceWidth ||
      metrics.videoMetrics.videoHeight !== sourceHeight
    ) {
      metrics = syncOverlayLayout();
    }
    if (!metrics || !metrics.videoMetrics || !metrics.targetBox) {
      return { winner: null, hasInZoneHit: false, hasCrosshairHit: false };
    }

    const nowMs = Date.now();
    const ranFullFrame = !passInfo || passInfo.ranFullFrame !== false;
    const targetBox = metrics.targetBox;
    const targetCenterX = targetBox.x + targetBox.width / 2;
    const targetCenterY = targetBox.y + targetBox.height / 2;
    // 現行の有効ターゲット（ヒステリシス距離割引の対象）
    const currentTarget = getActiveTargetDetection(nowMs);

    const inZoneCandidates = [];
    const outOfZoneCandidates = [];

    if (Array.isArray(barcodes)) {
      for (let i = 0; i < barcodes.length; i++) {
        const raw = barcodes[i];
        const code = String((raw && raw.rawValue) || "").trim();
        if (!code) {
          continue;
        }
        const extracted = extractRawPointsFromDetectedBarcode(raw);
        if (!extracted || !extracted.points || extracted.points.length < 2) {
          continue;
        }
        const displayPoints = projectSourcePoints(
          extracted.points,
          "video",
          sourceWidth,
          sourceHeight,
          metrics
        );
        if (!displayPoints || displayPoints.length < 2) {
          continue;
        }

        const stats = computePolygonStats(displayPoints);
        const centerInBox = isPointInRect(stats.centerX, stats.centerY, targetBox);
        const crosshairHit = isPointInPolygon(
          targetCenterX,
          targetCenterY,
          displayPoints
        );
        const inTargetZone = centerInBox || crosshairHit;
        const distance = Math.hypot(
          stats.centerX - targetCenterX,
          stats.centerY - targetCenterY
        );
        const isCurrentTarget = Boolean(
          currentTarget && currentTarget.code === code
        );
        const effectiveDistance = isCurrentTarget
          ? distance * TARGET_HYSTERESIS_DISTANCE_FACTOR
          : distance;

        const candidate = {
          code: code,
          format: mapBarcodeDetectorFormat(raw.format),
          sourcePoints: extracted.points,
          isRealCorners: extracted.isRealCorners,
          sourceWidth: sourceWidth,
          sourceHeight: sourceHeight,
          crosshairHit: crosshairHit,
          distance: distance,
          effectiveDistance: effectiveDistance,
        };

        if (inTargetZone) {
          inZoneCandidates.push(candidate);
        } else {
          outOfZoneCandidates.push(candidate);
        }
      }
    }

    // 中央ターゲットゾーン内に複数コードがある場合は、
    // 中央の十字に直撃しているコード → 実効距離（現行ターゲットにヒステリシス割引適用）が最小のコード
    // の優先順で1件を選択
    inZoneCandidates.sort(function (a, b) {
      if (a.crosshairHit !== b.crosshairHit) {
        return a.crosshairHit ? -1 : 1;
      }
      if (a.effectiveDistance !== b.effectiveDistance) {
        return a.effectiveDistance - b.effectiveDistance;
      }
      return a.distance - b.distance;
    });

    const winner = inZoneCandidates.length > 0 ? inZoneCandidates[0] : null;
    const nextSecondaries = [];

    for (let i = 1; i < inZoneCandidates.length; i++) {
      nextSecondaries.push({
        code: inZoneCandidates[i].code,
        format: inZoneCandidates[i].format,
        detectedAt: nowMs,
        status: "secondary",
        coordSpace: "video",
        sourcePoints: inZoneCandidates[i].sourcePoints,
        sourceWidth: sourceWidth,
        sourceHeight: sourceHeight,
      });
    }

    for (let i = 0; i < outOfZoneCandidates.length; i++) {
      nextSecondaries.push({
        code: outOfZoneCandidates[i].code,
        format: outOfZoneCandidates[i].format,
        detectedAt: nowMs,
        status: "out-of-zone",
        coordSpace: "video",
        sourcePoints: outOfZoneCandidates[i].sourcePoints,
        sourceWidth: sourceWidth,
        sourceHeight: sourceHeight,
      });
    }

    if (ranFullFrame) {
      secondaryDetections = nextSecondaries;
    } else {
      // 全フレーム未実行サイクルでは、保持時間内の既存副次検出を維持してちらつきを防ぐ
      const mergedSecondaries = nextSecondaries.slice();
      const freshKeys = new Set();
      for (let i = 0; i < nextSecondaries.length; i++) {
        freshKeys.add(nextSecondaries[i].code + "\u0000" + nextSecondaries[i].format);
      }
      const winnerKey = winner ? winner.code + "\u0000" + winner.format : "";
      for (let i = 0; i < secondaryDetections.length; i++) {
        const prev = secondaryDetections[i];
        if (nowMs - prev.detectedAt > SECONDARY_HOLD_MS) {
          continue;
        }
        const prevKey = prev.code + "\u0000" + prev.format;
        if (prevKey === winnerKey || freshKeys.has(prevKey)) {
          continue;
        }
        mergedSecondaries.push(prev);
      }
      secondaryDetections = mergedSecondaries;
    }

    if (winner) {
      activeTargetDetection = {
        code: winner.code,
        format: winner.format,
        detectedAt: nowMs,
        detectedPerfMs: getNowPerfMs(),
        coordSpace: "video",
        sourcePoints: winner.sourcePoints,
        sourceWidth: sourceWidth,
        sourceHeight: sourceHeight,
        isRealCorners: winner.isRealCorners,
      };
      renderOverlay();
      updateShutterUi();

      // 自動モードの登録は新規鮮度のある検出（今サイクルの winner）でのみ実行する
      if (scanMode === SCAN_MODES.AUTO) {
        registerCode(winner.code, winner.format, "camera");
      }
      return {
        winner: winner,
        hasInZoneHit: true,
        hasCrosshairHit: Boolean(winner.crosshairHit),
      };
    }

    // 直前まで赤枠対象だったコードが枠外へ移動したことが確認できた場合は即座に解除する
    // （検出が途切れた場合のみ DETECTION_HOLD_MS まで保持し、自動登録は行わない）
    if (activeTargetDetection) {
      const movedOut = outOfZoneCandidates.some(function (item) {
        return item.code === activeTargetDetection.code;
      });
      if (
        movedOut ||
        nowMs - activeTargetDetection.detectedAt > DETECTION_HOLD_MS
      ) {
        activeTargetDetection = null;
      }
    }

    renderOverlay();
    updateShutterUi();
    return {
      winner: null,
      hasInZoneHit: false,
      hasCrosshairHit: false,
    };
  }

  function markUserControlActivity() {
    lastUserControlPerfMs = getNowPerfMs();
  }

  function getCurrentLoadProfile() {
    const idx = Math.max(
      0,
      Math.min(LOAD_SHEDDING_PROFILES.length - 1, loadSheddingLevel)
    );
    return LOAD_SHEDDING_PROFILES[idx];
  }

  function syncLoadSheddingStats() {
    if (!scanStats) {
      return;
    }
    const profile = getCurrentLoadProfile();
    scanStats.loadShedding = {
      level: profile.level,
      label: profile.label,
      cycleEmaMs: roundStatMs(loadCycleEmaMs),
      syncEmaMs: roundStatMs(loadSyncEmaMs),
      overBudgetStreak: loadOverBudgetStreak,
      underBudgetStreak: loadUnderBudgetStreak,
      escalations: loadEscalationCount,
      recoveries: loadRecoveryCount,
      enhancedMaxEdge: profile.enhancedMaxEdge,
      enhancedMaxPixels: profile.enhancedMaxPixels,
      fullFrameEvery: profile.fullFrameEvery,
      zxingEvery: profile.zxingEvery,
      zxingMaxLongEdge: profile.zxingMaxLongEdge,
    };
  }

  function resetLoadSheddingState() {
    loadSheddingLevel = 0;
    loadCycleEmaMs = 0;
    loadSyncEmaMs = 0;
    loadOverBudgetStreak = 0;
    loadUnderBudgetStreak = 0;
    loadCooldownCycles = 0;
    loadEscalationCount = 0;
    loadRecoveryCount = 0;
    syncLoadSheddingStats();
  }

  function updateLoadSheddingState(cycleElapsedMs, syncWorkMs) {
    if (!Number.isFinite(cycleElapsedMs) || cycleElapsedMs < 0) {
      return;
    }
    const safeSyncMs =
      Number.isFinite(syncWorkMs) && syncWorkMs >= 0 ? syncWorkMs : 0;

    loadCycleEmaMs =
      loadCycleEmaMs === 0
        ? cycleElapsedMs
        : loadCycleEmaMs * 0.7 + cycleElapsedMs * 0.3;
    loadSyncEmaMs =
      loadSyncEmaMs === 0
        ? safeSyncMs
        : loadSyncEmaMs * 0.7 + safeSyncMs * 0.3;

    const isOverBudget =
      cycleElapsedMs > NATIVE_DETECT_CYCLE_MS ||
      safeSyncMs > LOAD_SYNC_BUDGET_MS;
    const isSevereOverBudget =
      cycleElapsedMs > NATIVE_DETECT_CYCLE_MS * 1.75 ||
      safeSyncMs > LOAD_SYNC_BUDGET_MS * 1.8;
    const hasHeadroom =
      cycleElapsedMs < NATIVE_DETECT_CYCLE_MS * 0.65 &&
      safeSyncMs < LOAD_SYNC_BUDGET_MS * 0.55 &&
      loadCycleEmaMs < NATIVE_DETECT_CYCLE_MS * 0.75;

    if (isOverBudget) {
      loadOverBudgetStreak += 1;
      loadUnderBudgetStreak = 0;
      if (
        loadCooldownCycles <= 0 &&
        loadSheddingLevel < LOAD_SHEDDING_PROFILES.length - 1 &&
        (loadOverBudgetStreak >= LOAD_ESCALATE_STREAK ||
          (isSevereOverBudget &&
            loadOverBudgetStreak >= LOAD_SEVERE_ESCALATE_STREAK))
      ) {
        loadSheddingLevel += 1;
        loadOverBudgetStreak = 0;
        loadCooldownCycles = LOAD_ESCALATE_COOLDOWN_CYCLES;
        loadEscalationCount += 1;
      }
    } else if (hasHeadroom) {
      loadOverBudgetStreak = 0;
      if (loadSheddingLevel > 0) {
        loadUnderBudgetStreak += 1;
        if (
          loadCooldownCycles <= 0 &&
          loadUnderBudgetStreak >= LOAD_RECOVER_STREAK
        ) {
          loadSheddingLevel -= 1;
          loadUnderBudgetStreak = 0;
          loadCooldownCycles = LOAD_RECOVER_COOLDOWN_CYCLES;
          loadRecoveryCount += 1;
        }
      }
    } else {
      // 中立帯: 単発スパイクでの誤発動を防ぎつつ、早すぎる回復も抑える
      loadOverBudgetStreak = 0;
      loadUnderBudgetStreak = Math.max(0, loadUnderBudgetStreak - 1);
    }

    if (loadCooldownCycles > 0) {
      loadCooldownCycles -= 1;
    }

    syncLoadSheddingStats();
  }

  function closeImageBitmapSafe(bitmap) {
    if (bitmap && typeof bitmap.close === "function") {
      try {
        bitmap.close();
      } catch (_err) {
        // 既にクローズ済み等の例外は無視
      }
    }
  }

  function computeEnhancedCropRect(sourceW, sourceH, metrics, loadProfile) {
    if (sourceW <= 0 || sourceH <= 0) {
      return null;
    }

    const profile = loadProfile || getCurrentLoadProfile();
    let centerX = sourceW / 2;
    let centerY = sourceH / 2;
    let tbVideoW = sourceW * 0.64;
    let tbVideoH = sourceH * 0.36;

    if (
      metrics &&
      metrics.videoMetrics &&
      metrics.targetBox &&
      metrics.videoMetrics.renderWidth > 0 &&
      metrics.videoMetrics.renderHeight > 0
    ) {
      const vm = metrics.videoMetrics;
      const tb = metrics.targetBox;
      const tbLeft = ((tb.x - vm.renderLeft) / vm.renderWidth) * sourceW;
      const tbTop = ((tb.y - vm.renderTop) / vm.renderHeight) * sourceH;
      tbVideoW = (tb.width / vm.renderWidth) * sourceW;
      tbVideoH = (tb.height / vm.renderHeight) * sourceH;
      centerX = tbLeft + tbVideoW / 2;
      centerY = tbTop + tbVideoH / 2;
    }

    // 扁平コード（Code 39 等）は横に広く左右のクワイエットゾーンも必要なため、
    // 横方向はフレーム幅の80%以上を確保して中央レティクル周辺を切り出す
    const rawCropW = Math.max(
      sourceW * ENHANCED_CROP_MIN_WIDTH_RATIO,
      Math.min(sourceW * ENHANCED_CROP_MAX_WIDTH_RATIO, tbVideoW * 1.25)
    );
    const sw = Math.max(1, Math.min(sourceW, Math.round(rawCropW)));

    // 縦方向はターゲット枠全体＋上下余白をカバーしつつ中央帯に絞る
    const rawCropH = Math.max(
      tbVideoH,
      Math.min(
        sourceH * ENHANCED_CROP_MAX_HEIGHT_RATIO,
        Math.max(sourceH * ENHANCED_CROP_MIN_HEIGHT_RATIO, tbVideoH * 1.25)
      )
    );
    const sh = Math.max(1, Math.min(sourceH, Math.round(rawCropH)));

    const sx = Math.max(0, Math.min(sourceW - sw, Math.round(centerX - sw / 2)));
    const sy = Math.max(0, Math.min(sourceH - sh, Math.round(centerY - sh / 2)));

    // 低解像度時は強め（3倍）、中解像度は2.5倍、高解像度時は2倍を目標としつつ、
    // 長辺上限と総ピクセル上限（縦持ち高解像度での過大化防止）および負荷レベルで適正サイズに収める
    let baseTargetScale = 2.5;
    if (sw <= 640) {
      baseTargetScale = 3.0;
    } else if (sw > 1000) {
      baseTargetScale = 2.0;
    }
    const desiredScale = Math.max(
      0.5,
      baseTargetScale * profile.enhancedScaleMultiplier
    );
    const maxEdgeScale = Math.min(
      profile.enhancedMaxEdge / sw,
      profile.enhancedMaxEdge / sh
    );
    const maxPixelScale = Math.sqrt(
      profile.enhancedMaxPixels / Math.max(1, sw * sh)
    );
    const scale = Math.max(
      0.25,
      Math.min(desiredScale, maxEdgeScale, maxPixelScale)
    );
    const dstW = Math.max(1, Math.round(sw * scale));
    const dstH = Math.max(1, Math.round(sh * scale));

    return {
      sx: sx,
      sy: sy,
      sw: sw,
      sh: sh,
      dstW: dstW,
      dstH: dstH,
      scaleX: dstW / sw,
      scaleY: dstH / sh,
    };
  }

  function drawEnhancedCropToCanvas(sourceElement, cropInfo, smoothingQuality) {
    if (!sourceElement || !cropInfo) {
      return false;
    }

    if (!nativeEnhancedCanvas) {
      nativeEnhancedCanvas = document.createElement("canvas");
      nativeEnhancedCtx = nativeEnhancedCanvas.getContext("2d");
    }
    if (!nativeEnhancedCtx) {
      return false;
    }

    if (
      nativeEnhancedCanvas.width !== cropInfo.dstW ||
      nativeEnhancedCanvas.height !== cropInfo.dstH
    ) {
      nativeEnhancedCanvas.width = cropInfo.dstW;
      nativeEnhancedCanvas.height = cropInfo.dstH;
    }

    // キャンバスリサイズ時にコンテキスト状態がリセットされるため毎回設定する
    nativeEnhancedCtx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in nativeEnhancedCtx) {
      nativeEnhancedCtx.imageSmoothingQuality = smoothingQuality || "high";
    }

    nativeEnhancedCtx.drawImage(
      sourceElement,
      cropInfo.sx,
      cropInfo.sy,
      cropInfo.sw,
      cropInfo.sh,
      0,
      0,
      cropInfo.dstW,
      cropInfo.dstH
    );

    return true;
  }

  async function prepareEnhancedCrop(
    sourceElement,
    sourceW,
    sourceH,
    metrics,
    loadProfile
  ) {
    const profile = loadProfile || getCurrentLoadProfile();
    const cropInfo = computeEnhancedCropRect(sourceW, sourceH, metrics, profile);
    if (!cropInfo) {
      return null;
    }

    // 対応環境では createImageBitmap の resize オプションでクロップ＋スケールを非同期/GPU 化する
    if (
      typeof window.createImageBitmap === "function" &&
      nativeImageBitmapSupport !== "unsupported"
    ) {
      const t0 = getNowPerfMs();
      let bitmap = null;
      try {
        bitmap = await window.createImageBitmap(
          sourceElement,
          cropInfo.sx,
          cropInfo.sy,
          cropInfo.sw,
          cropInfo.sh,
          {
            resizeWidth: cropInfo.dstW,
            resizeHeight: cropInfo.dstH,
            resizeQuality: profile.enhancedQuality,
          }
        );
        if (
          bitmap &&
          bitmap.width === cropInfo.dstW &&
          bitmap.height === cropInfo.dstH
        ) {
          return {
            input: bitmap,
            isBitmap: true,
            cropInfo: cropInfo,
            prepMs: getNowPerfMs() - t0,
            syncMs: 0,
          };
        }
        // resizeWidth/resizeHeight オプションが無視された環境では従来キャンバス方式へ切替
        closeImageBitmapSafe(bitmap);
        bitmap = null;
        nativeImageBitmapSupport = "unsupported";
      } catch (_bitmapErr) {
        closeImageBitmapSafe(bitmap);
        if (nativeImageBitmapSupport === "unknown") {
          nativeImageBitmapSupport = "unsupported";
        } else {
          nativeImageBitmapErrors += 1;
          if (nativeImageBitmapErrors >= 3) {
            nativeImageBitmapSupport = "unsupported";
          }
        }
      }
    }

    // フォールバック: 再利用キャンバスへクロップ＋スケール描画
    const tSync0 = getNowPerfMs();
    const ok = drawEnhancedCropToCanvas(
      sourceElement,
      cropInfo,
      profile.enhancedQuality
    );
    const syncMs = getNowPerfMs() - tSync0;
    if (!ok || !nativeEnhancedCanvas) {
      return null;
    }

    return {
      input: nativeEnhancedCanvas,
      isBitmap: false,
      cropInfo: cropInfo,
      prepMs: syncMs,
      syncMs: syncMs,
    };
  }

  function inverseTransformBarcodeFromCrop(barcode, cropInfo) {
    if (!barcode || typeof barcode !== "object" || !cropInfo) {
      return null;
    }

    let cornerPoints = null;
    if (Array.isArray(barcode.cornerPoints) && barcode.cornerPoints.length > 0) {
      const transformed = [];
      for (let i = 0; i < barcode.cornerPoints.length; i++) {
        const pt = normalizePoint(barcode.cornerPoints[i]);
        if (pt) {
          transformed.push({
            x: cropInfo.sx + pt.x / cropInfo.scaleX,
            y: cropInfo.sy + pt.y / cropInfo.scaleY,
          });
        }
      }
      if (transformed.length > 0) {
        cornerPoints = transformed;
      }
    }

    let boundingBox = null;
    if (barcode.boundingBox && typeof barcode.boundingBox === "object") {
      const bx = Number(
        barcode.boundingBox.x != null
          ? barcode.boundingBox.x
          : barcode.boundingBox.left
      );
      const by = Number(
        barcode.boundingBox.y != null
          ? barcode.boundingBox.y
          : barcode.boundingBox.top
      );
      const bw = Number(barcode.boundingBox.width);
      const bh = Number(barcode.boundingBox.height);
      if (
        Number.isFinite(bx) &&
        Number.isFinite(by) &&
        Number.isFinite(bw) &&
        Number.isFinite(bh)
      ) {
        boundingBox = {
          x: cropInfo.sx + bx / cropInfo.scaleX,
          y: cropInfo.sy + by / cropInfo.scaleY,
          width: bw / cropInfo.scaleX,
          height: bh / cropInfo.scaleY,
        };
      }
    }

    return {
      rawValue: barcode.rawValue,
      format: barcode.format,
      cornerPoints: cornerPoints,
      boundingBox: boundingBox,
    };
  }

  function getNowPerfMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function roundStatMs(ms) {
    return Math.round(ms * 10) / 10;
  }

  function createPassStat() {
    return {
      count: 0,
      lastMs: 0,
      avgMs: 0,
      minMs: null,
      maxMs: 0,
      totalMs: 0,
    };
  }

  function recordPassStat(stat, durationMs) {
    if (!stat || !Number.isFinite(durationMs) || durationMs < 0) {
      return;
    }
    stat.count += 1;
    stat.totalMs += durationMs;
    stat.lastMs = roundStatMs(durationMs);
    stat.avgMs = roundStatMs(stat.totalMs / stat.count);
    stat.minMs =
      stat.minMs === null
        ? roundStatMs(durationMs)
        : Math.min(stat.minMs, roundStatMs(durationMs));
    stat.maxMs = Math.max(stat.maxMs, roundStatMs(durationMs));
  }

  function resetScanStats(backendName) {
    const hitAngles = {};
    for (let i = 0; i < ZXING_ROTATION_ANGLES.length; i++) {
      hitAngles[String(ZXING_ROTATION_ANGLES[i])] = 0;
    }
    scanStats = {
      backend: backendName || activeBackend || "idle",
      targetCycleMs: NATIVE_DETECT_CYCLE_MS,
      minDelayMs: NATIVE_DETECT_MIN_DELAY_MS,
      cycleCount: 0,
      imageBitmapMode: nativeImageBitmapSupport,
      zxingAvailable: zxingAvailable,
      zxingState: zxingWorkerState,
      zxingDisabledReason: zxingDisabledReason,
      zxingDispatches: 0,
      zxingDroppedBusy: 0,
      zxingHits: 0,
      zxingHitAngles: hitAngles,
      loadShedding: null,
      passes: {
        enhanced: createPassStat(),
        enhancedPrep: createPassStat(),
        fullFrame: createPassStat(),
        zxingPrep: createPassStat(),
        zxing: createPassStat(),
        zxingRoundTrip: createPassStat(),
        syncWork: createPassStat(),
        cycle: createPassStat(),
        interval: createPassStat(),
      },
      lastCycle: {
        index: 0,
        ranEnhanced: false,
        ranFullFrame: false,
        ranZxing: false,
        zxingMatchedAngle: null,
        loadLevel: loadSheddingLevel,
        counts: {
          enhanced: 0,
          fullFrame: 0,
          zxing: 0,
          merged: 0,
        },
      },
    };
    syncLoadSheddingStats();
    window.__barcodeScanStats = scanStats;
  }

  // ---------------------------------------------------------------------------
  // ZXing 補助エンジン（Web Worker・単一インスタンス再利用・傾き耐性用回転補正パス）
  // ---------------------------------------------------------------------------

  function clearZxingWatchdog() {
    if (zxingWatchdogTimer !== null) {
      clearTimeout(zxingWatchdogTimer);
      zxingWatchdogTimer = null;
    }
  }

  function syncZxingStatsFlags() {
    if (!scanStats) {
      return;
    }
    scanStats.zxingAvailable = zxingAvailable;
    scanStats.zxingState = zxingWorkerState;
    scanStats.zxingDisabledReason = zxingDisabledReason;
  }

  function disableZxingWorker(reason) {
    clearZxingWatchdog();
    zxingWorkerBusy = false;
    zxingInFlightMeta = null;
    zxingAvailable = false;
    zxingWorkerState = "disabled";
    zxingDisabledReason = reason ? String(reason) : "worker disabled";
    if (zxingWorker) {
      try {
        zxingWorker.terminate();
      } catch (_err) {
        // 無視
      }
      zxingWorker = null;
    }
    syncZxingStatsFlags();
  }

  function terminateZxingWorker() {
    clearZxingWatchdog();
    zxingWorkerBusy = false;
    zxingInFlightMeta = null;
    if (zxingWorker) {
      try {
        zxingWorker.terminate();
      } catch (_err) {
        // 無視
      }
      zxingWorker = null;
    }
    if (zxingWorkerState !== "disabled") {
      zxingWorkerState = "idle";
      zxingAvailable = false;
    }
    syncZxingStatsFlags();
  }

  function clampFullFramePoint(pt, sourceW, sourceH) {
    return {
      x: Math.max(0, Math.min(sourceW, pt.x)),
      y: Math.max(0, Math.min(sourceH, pt.y)),
    };
  }

  // 回転済み画像座標 (x_rot, y_rot) → 縮小済みクロップ座標 (x_in, y_in)
  // 順変換: x_rot = rotW/2 + (x_in - inW/2)*cos - (y_in - inH/2)*sin
  //         y_rot = rotH/2 + (x_in - inW/2)*sin + (y_in - inH/2)*cos
  // 逆変換（-θ回転）:
  //         x_in = inW/2 + (x_rot - rotW/2)*cos + (y_rot - rotH/2)*sin
  //         y_in = inH/2 - (x_rot - rotW/2)*sin + (y_rot - rotH/2)*cos
  function inverseRotatePoint(pt, rotW, rotH, inW, inH, cosA, sinA) {
    const dx = pt.x - rotW / 2;
    const dy = pt.y - rotH / 2;
    return {
      x: inW / 2 + dx * cosA + dy * sinA,
      y: inH / 2 - dx * sinA + dy * cosA,
    };
  }

  // 縮小済みクロップ座標 (x_in, y_in) → 全フレーム動画座標 (x_full, y_full)
  // 強化クロップ倍率 scaleX = dstW/sw、ZXing 縮小率 zxingScaleX = inW/dstW より
  // 合成倍率 scaleX * zxingScaleX = inW / sw となるため、
  // fullX = sx + (x_in / zxingScaleX) / scaleX = sx + (x_in / inW) * sw
  function inverseScaleAndCropPoint(ptIn, zxingScaleX, zxingScaleY, cropInfo, sourceW, sourceH) {
    const cropX = ptIn.x / zxingScaleX;
    const cropY = ptIn.y / zxingScaleY;
    return clampFullFramePoint(
      {
        x: cropInfo.sx + cropX / cropInfo.scaleX,
        y: cropInfo.sy + cropY / cropInfo.scaleY,
      },
      sourceW,
      sourceH
    );
  }

  // 1D バーコード等で resultPoints が2点のみの場合、バーコード軸に直交する方向へ
  // 適切な厚み（halfH）を持たせて傾きを保った4点ポリゴンを構築する
  function expandTwoPointsToQuad(p0, p1, cropInfo, sourceW, sourceH) {
    const vx = p1.x - p0.x;
    const vy = p1.y - p0.y;
    const len = Math.hypot(vx, vy);
    const minHalfH = Math.max(8, sourceH * 0.025);
    const maxHalfH = Math.max(minHalfH, cropInfo.sh * 0.22);
    const halfH = Math.max(minHalfH, Math.min(len * 0.12, maxHalfH));

    if (len < 1e-3) {
      return [
        clampFullFramePoint({ x: p0.x - halfH, y: p0.y - halfH }, sourceW, sourceH),
        clampFullFramePoint({ x: p0.x + halfH, y: p0.y - halfH }, sourceW, sourceH),
        clampFullFramePoint({ x: p0.x + halfH, y: p0.y + halfH }, sourceW, sourceH),
        clampFullFramePoint({ x: p0.x - halfH, y: p0.y + halfH }, sourceW, sourceH),
      ];
    }

    const nx = -vy / len;
    const ny = vx / len;
    return [
      clampFullFramePoint({ x: p0.x - nx * halfH, y: p0.y - ny * halfH }, sourceW, sourceH),
      clampFullFramePoint({ x: p1.x - nx * halfH, y: p1.y - ny * halfH }, sourceW, sourceH),
      clampFullFramePoint({ x: p1.x + nx * halfH, y: p1.y + ny * halfH }, sourceW, sourceH),
      clampFullFramePoint({ x: p0.x + nx * halfH, y: p0.y + ny * halfH }, sourceW, sourceH),
    ];
  }

  function buildBarcodeFromZxingWorkerPayload(data, meta) {
    const rawValue = String((data && data.rawValue) || "").trim();
    if (!rawValue || !meta || !meta.cropInfo) {
      return null;
    }

    const bdFormat =
      typeof data.format === "string" && data.format
        ? data.format.toLowerCase()
        : "unknown";
    const cosA = Number.isFinite(Number(data.cosA)) ? Number(data.cosA) : 1;
    const sinA = Number.isFinite(Number(data.sinA)) ? Number(data.sinA) : 0;
    const rotW = Number(data.rotW) || meta.inW;
    const rotH = Number(data.rotH) || meta.inH;
    const inW = Number(data.inW) || meta.inW;
    const inH = Number(data.inH) || meta.inH;
    const cropInfo = meta.cropInfo;
    const sourceW = meta.sourceW;
    const sourceH = meta.sourceH;

    const rotPts = Array.isArray(data.resultPoints)
      ? data.resultPoints.map(normalizePoint).filter(Boolean)
      : [];
    const fullPts = rotPts.map(function (pt) {
      const ptIn = inverseRotatePoint(pt, rotW, rotH, inW, inH, cosA, sinA);
      return inverseScaleAndCropPoint(
        ptIn,
        meta.zxingScaleX,
        meta.zxingScaleY,
        cropInfo,
        sourceW,
        sourceH
      );
    });

    let cornerPoints = null;
    if (fullPts.length === 2) {
      cornerPoints = expandTwoPointsToQuad(
        fullPts[0],
        fullPts[1],
        cropInfo,
        sourceW,
        sourceH
      );
    } else if (fullPts.length === 3 && bdFormat === "qr_code") {
      // ZXing QRCodeReader は [bottomLeft, topLeft, topRight] の3点を返すため4点目を補完
      const bl = fullPts[0];
      const tl = fullPts[1];
      const tr = fullPts[2];
      const br = clampFullFramePoint(
        { x: bl.x + tr.x - tl.x, y: bl.y + tr.y - tl.y },
        sourceW,
        sourceH
      );
      cornerPoints = [tl, tr, br, bl];
    } else if (fullPts.length >= 3) {
      cornerPoints = fullPts;
    } else {
      // 点が取得できなかった場合のフォールバック（クロップ中央領域）
      const fx = cropInfo.sx + cropInfo.sw * 0.25;
      const fy = cropInfo.sy + cropInfo.sh * 0.3;
      const fw = cropInfo.sw * 0.5;
      const fh = cropInfo.sh * 0.4;
      cornerPoints = [
        { x: fx, y: fy },
        { x: fx + fw, y: fy },
        { x: fx + fw, y: fy + fh },
        { x: fx, y: fy + fh },
      ];
    }

    const stats = computePolygonStats(cornerPoints);
    const boundingBox = {
      x: stats.minX,
      y: stats.minY,
      width: Math.max(1, stats.width),
      height: Math.max(1, stats.height),
    };

    return {
      rawValue: rawValue,
      format: bdFormat,
      cornerPoints: cornerPoints,
      boundingBox: boundingBox,
    };
  }

  function hasBarcodeKeyInList(list, targetKey) {
    if (!targetKey || !Array.isArray(list) || list.length === 0) {
      return false;
    }
    for (let i = 0; i < list.length; i++) {
      if (buildBarcodeDedupeKey(list[i]) === targetKey) {
        return true;
      }
    }
    return false;
  }

  function handleZxingWorkerResult(data) {
    const reqId = data.requestId;
    const meta =
      zxingInFlightMeta && zxingInFlightMeta.requestId === reqId
        ? zxingInFlightMeta
        : null;

    if (meta || reqId === zxingWorkerRequestSeq) {
      clearZxingWatchdog();
      zxingInFlightMeta = null;
      zxingWorkerBusy = false;
    }

    if (scanStats) {
      if (typeof data.durationMs === "number" && Number.isFinite(data.durationMs)) {
        recordPassStat(scanStats.passes.zxing, data.durationMs);
      }
      if (meta && typeof meta.sentPerfMs === "number") {
        recordPassStat(
          scanStats.passes.zxingRoundTrip,
          Math.max(0, getNowPerfMs() - meta.sentPerfMs)
        );
      }
    }

    if (!data.ok) {
      zxingConsecutiveErrors += 1;
      if (zxingConsecutiveErrors >= 5) {
        disableZxingWorker(data.error || "worker decode failures");
      }
      return;
    }

    zxingConsecutiveErrors = 0;

    if (!data.found || !meta) {
      return;
    }

    if (
      meta.sessionId !== scanSessionId ||
      meta.modeVersion !== scanModeVersion ||
      !isScanning ||
      isTransitioning ||
      activeBackend !== "native"
    ) {
      return;
    }

    const nowMs = Date.now();
    if (nowMs - meta.sentAtMs > ZXING_RESULT_MAX_AGE_MS) {
      return;
    }

    const converted = buildBarcodeFromZxingWorkerPayload(data, meta);
    if (!converted) {
      return;
    }

    // より新しいフレームで既にターゲット検出済みなら、BD スナップショット TTL 経過後でも古い ZXing 結果で上書きしない
    if (
      activeTargetDetection &&
      typeof activeTargetDetection.detectedPerfMs === "number" &&
      activeTargetDetection.detectedPerfMs > meta.sentPerfMs &&
      nowMs - activeTargetDetection.detectedAt <= DETECTION_HOLD_MS
    ) {
      return;
    }

    if (scanStats && data.matchedAngle !== null && data.matchedAngle !== undefined) {
      scanStats.zxingHits += 1;
      const angleKey = String(data.matchedAngle);
      scanStats.zxingHitAngles[angleKey] =
        (scanStats.zxingHitAngles[angleKey] || 0) + 1;
      if (scanStats.lastCycle) {
        scanStats.lastCycle.zxingMatchedAngle = data.matchedAngle;
        scanStats.lastCycle.counts.zxing = 1;
      }
    }

    const convertedKey = buildBarcodeDedupeKey(converted);
    const hasFreshBdSnapshot = Boolean(
      lastNativeBdSnapshot &&
        nowMs - lastNativeBdSnapshot.atMs <= ZXING_BD_SNAPSHOT_TTL_MS &&
        lastNativeBdSnapshot.sourceW === meta.sourceW &&
        lastNativeBdSnapshot.sourceH === meta.sourceH
    );

    if (hasFreshBdSnapshot) {
      // より新しいフレームで BarcodeDetector が既に中央枠内ターゲットを検出済みなら、古い ZXing 結果で上書きしない
      if (
        lastNativeBdSnapshot.hasInZoneHit &&
        lastNativeBdSnapshot.atMs > meta.sentAtMs
      ) {
        return;
      }
      // 直近の BarcodeDetector が既に同一コードを実 cornerPoints で検出済みなら古い座標で上書きしない
      if (
        hasBarcodeKeyInList(lastNativeBdSnapshot.fullBarcodes, convertedKey) ||
        hasBarcodeKeyInList(lastNativeBdSnapshot.enhancedBarcodes, convertedKey)
      ) {
        return;
      }
      const merged = mergeNativePassDetections(
        lastNativeBdSnapshot.fullBarcodes,
        lastNativeBdSnapshot.enhancedBarcodes,
        [converted]
      );
      processNativeFrameDetections(merged, meta.sourceW, meta.sourceH, {
        ranFullFrame: false,
      });
    } else {
      processNativeFrameDetections([converted], meta.sourceW, meta.sourceH, {
        ranFullFrame: false,
      });
    }

    if (
      scanStats &&
      typeof console !== "undefined" &&
      typeof console.debug === "function"
    ) {
      console.debug("[barcode-scanner] zxing-worker hit", {
        matchedAngle: data.matchedAngle,
        workerMs: roundStatMs(data.durationMs || 0),
        roundTripMs: roundStatMs(getNowPerfMs() - meta.sentPerfMs),
        zxingHits: scanStats.zxingHits,
        loadLevel: loadSheddingLevel,
      });
    }
  }

  function handleZxingWorkerMessage(event) {
    const data = event && event.data;
    if (!data || typeof data !== "object") {
      return;
    }

    if (data.type === "ready") {
      if (data.ok) {
        zxingWorkerState = "ready";
        zxingAvailable = true;
        zxingDisabledReason = null;
        zxingConsecutiveErrors = 0;
        syncZxingStatsFlags();
      } else {
        disableZxingWorker(data.error || "worker init failed");
      }
      return;
    }

    if (data.type === "result") {
      handleZxingWorkerResult(data);
    }
  }

  function handleZxingWorkerError(err) {
    if (err && typeof err.preventDefault === "function") {
      err.preventDefault();
    }
    const reason =
      err && err.message
        ? "worker error: " + err.message
        : "worker runtime error";
    disableZxingWorker(reason);
  }

  function ensureZxingWorker() {
    if (zxingWorkerState === "disabled") {
      return false;
    }
    if (zxingWorkerState === "ready" && zxingWorker) {
      return true;
    }
    if (zxingWorkerState === "initializing" && zxingWorker) {
      return false;
    }

    if (typeof window.Worker !== "function") {
      disableZxingWorker("Web Worker API unavailable");
      return false;
    }

    try {
      const worker = new window.Worker(ZXING_WORKER_URL);
      zxingWorker = worker;
      zxingWorkerState = "initializing";
      zxingAvailable = false;
      zxingWorkerBusy = false;
      zxingInFlightMeta = null;
      zxingConsecutiveErrors = 0;

      worker.onmessage = function (event) {
        if (worker !== zxingWorker) {
          return;
        }
        handleZxingWorkerMessage(event);
      };
      worker.onerror = function (err) {
        if (worker !== zxingWorker) {
          return;
        }
        handleZxingWorkerError(err);
      };
      worker.onmessageerror = function () {
        if (worker !== zxingWorker) {
          return;
        }
        clearZxingWatchdog();
        zxingWorkerBusy = false;
        zxingInFlightMeta = null;
        zxingConsecutiveErrors += 1;
        if (zxingConsecutiveErrors >= 5) {
          disableZxingWorker("worker messageerror");
        }
      };

      syncZxingStatsFlags();
      return false;
    } catch (err) {
      const reason =
        err && err.message
          ? "worker creation failed: " + err.message
          : "worker creation failed";
      disableZxingWorker(reason);
      return false;
    }
  }

  async function dispatchZxingWorkerFrame(
    sourceInput,
    cropInfo,
    sourceW,
    sourceH,
    loadProfile,
    sessionId
  ) {
    if (
      !zxingWorker ||
      zxingWorkerState !== "ready" ||
      zxingWorkerBusy ||
      !sourceInput ||
      !cropInfo
    ) {
      return { dispatched: false, syncMs: 0 };
    }

    const dstW = cropInfo.dstW;
    const dstH = cropInfo.dstH;
    if (dstW <= 0 || dstH <= 0) {
      return { dispatched: false, syncMs: 0 };
    }

    const tPrepTotal0 = getNowPerfMs();
    const maxLongEdge =
      loadProfile && loadProfile.zxingMaxLongEdge
        ? loadProfile.zxingMaxLongEdge
        : 1280;
    const longEdge = Math.max(dstW, dstH);
    const downScale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
    const inW = Math.max(1, Math.round(dstW * downScale));
    const inH = Math.max(1, Math.round(dstH * downScale));
    const zxingScaleX = inW / dstW;
    const zxingScaleY = inH / dstH;

    let drawSource = sourceInput;
    let tempBitmap = null;

    // 縮小が必要な場合は createImageBitmap で GPU/非同期縮小してから 1:1 読み出しする
    if (
      downScale < 1 &&
      nativeImageBitmapSupport === "supported" &&
      typeof window.createImageBitmap === "function"
    ) {
      try {
        const resized = await window.createImageBitmap(sourceInput, {
          resizeWidth: inW,
          resizeHeight: inH,
          resizeQuality: "medium",
        });
        if (resized && resized.width === inW && resized.height === inH) {
          tempBitmap = resized;
          drawSource = resized;
        } else {
          closeImageBitmapSafe(resized);
        }
      } catch (_resizeErr) {
        // 縮小フォールバックとして drawImage を使用
      }
    }

    try {
      if (
        sessionId !== scanSessionId ||
        !isScanning ||
        activeBackend !== "native" ||
        !zxingWorker ||
        zxingWorkerState !== "ready" ||
        zxingWorkerBusy
      ) {
        return { dispatched: false, syncMs: 0 };
      }

      const tSync0 = getNowPerfMs();
      if (!zxingScaledCanvas) {
        zxingScaledCanvas = document.createElement("canvas");
        zxingScaledCtx = zxingScaledCanvas.getContext("2d", {
          willReadFrequently: true,
        });
      }
      if (!zxingScaledCtx) {
        return { dispatched: false, syncMs: getNowPerfMs() - tSync0 };
      }
      if (zxingScaledCanvas.width !== inW || zxingScaledCanvas.height !== inH) {
        zxingScaledCanvas.width = inW;
        zxingScaledCanvas.height = inH;
      }

      if (tempBitmap || (inW === dstW && inH === dstH)) {
        zxingScaledCtx.drawImage(drawSource, 0, 0);
      } else {
        zxingScaledCtx.imageSmoothingEnabled = true;
        if ("imageSmoothingQuality" in zxingScaledCtx) {
          zxingScaledCtx.imageSmoothingQuality = "medium";
        }
        zxingScaledCtx.drawImage(drawSource, 0, 0, dstW, dstH, 0, 0, inW, inH);
      }

      const imageData = zxingScaledCtx.getImageData(0, 0, inW, inH);
      const rgbaBuffer = imageData.data.buffer;

      zxingWorkerRequestSeq += 1;
      const requestId = zxingWorkerRequestSeq;
      const sentAtMs = Date.now();
      const sentPerfMs = getNowPerfMs();

      zxingWorkerBusy = true;
      zxingInFlightMeta = {
        requestId: requestId,
        sessionId: sessionId,
        modeVersion: scanModeVersion,
        sentAtMs: sentAtMs,
        sentPerfMs: sentPerfMs,
        cropInfo: cropInfo,
        inW: inW,
        inH: inH,
        zxingScaleX: zxingScaleX,
        zxingScaleY: zxingScaleY,
        sourceW: sourceW,
        sourceH: sourceH,
      };

      clearZxingWatchdog();
      zxingWatchdogTimer = setTimeout(function () {
        if (
          zxingWorkerBusy &&
          zxingInFlightMeta &&
          zxingInFlightMeta.requestId === requestId
        ) {
          disableZxingWorker("worker decode timeout");
        }
      }, ZXING_WORKER_TIMEOUT_MS);

      try {
        zxingWorker.postMessage(
          {
            type: "decode",
            requestId: requestId,
            sessionId: sessionId,
            width: inW,
            height: inH,
            rgbaBuffer: rgbaBuffer,
            angles: ZXING_ROTATION_ANGLES,
          },
          [rgbaBuffer]
        );
      } catch (postErr) {
        disableZxingWorker(
          postErr && postErr.message
            ? "worker postMessage failed: " + postErr.message
            : "worker postMessage failed"
        );
        return { dispatched: false, syncMs: getNowPerfMs() - tSync0 };
      }

      const syncMs = getNowPerfMs() - tSync0;
      if (scanStats) {
        scanStats.zxingDispatches += 1;
        recordPassStat(scanStats.passes.zxingPrep, getNowPerfMs() - tPrepTotal0);
      }
      return { dispatched: true, syncMs: syncMs };
    } finally {
      closeImageBitmapSafe(tempBitmap);
    }
  }

  function buildBarcodeDedupeKey(barcode) {
    if (!barcode || typeof barcode !== "object") {
      return "";
    }
    const value = String(barcode.rawValue || "").trim();
    if (!value) {
      return "";
    }
    const format = mapBarcodeDetectorFormat(barcode.format);
    return value + "\u0000" + format;
  }

  function mergeNativePassDetections(fullBarcodes, enhancedBarcodes, zxingBarcodes) {
    const merged = [];
    const fullSeenKeys = new Set();

    // 1. 全フレーム BarcodeDetector を最優先（実 cornerPoints・同一ラベル上同値複数も保持）
    if (Array.isArray(fullBarcodes)) {
      for (let i = 0; i < fullBarcodes.length; i++) {
        const item = fullBarcodes[i];
        const key = buildBarcodeDedupeKey(item);
        if (!key) {
          continue;
        }
        const extracted = extractRawPointsFromDetectedBarcode(item);
        if (!extracted || !extracted.points || extracted.points.length < 2) {
          continue;
        }
        fullSeenKeys.add(key);
        merged.push(item);
      }
    }

    // 2. 強化クロップ BarcodeDetector（扁平 Code 39 等の実 cornerPoints を補完）
    const enhancedSeenKeys = new Set();
    if (Array.isArray(enhancedBarcodes)) {
      for (let i = 0; i < enhancedBarcodes.length; i++) {
        const item = enhancedBarcodes[i];
        const key = buildBarcodeDedupeKey(item);
        if (!key || fullSeenKeys.has(key) || enhancedSeenKeys.has(key)) {
          continue;
        }
        const extracted = extractRawPointsFromDetectedBarcode(item);
        if (!extracted || !extracted.points || extracted.points.length < 2) {
          continue;
        }
        enhancedSeenKeys.add(key);
        merged.push(item);
      }
    }

    // 3. ZXing 補助パス（傾き補正デコード結果。BarcodeDetector 側で未検出のキーのみ追加）
    const zxingSeenKeys = new Set();
    if (Array.isArray(zxingBarcodes)) {
      for (let i = 0; i < zxingBarcodes.length; i++) {
        const item = zxingBarcodes[i];
        const key = buildBarcodeDedupeKey(item);
        if (
          !key ||
          fullSeenKeys.has(key) ||
          enhancedSeenKeys.has(key) ||
          zxingSeenKeys.has(key)
        ) {
          continue;
        }
        const extracted = extractRawPointsFromDetectedBarcode(item);
        if (!extracted || !extracted.points || extracted.points.length < 2) {
          continue;
        }
        zxingSeenKeys.add(key);
        merged.push(item);
      }
    }

    return merged;
  }

  function scheduleNextNativeDetect(sessionId, delayMs) {
    if (nativeDetectTimer !== null) {
      clearTimeout(nativeDetectTimer);
      nativeDetectTimer = null;
    }
    if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
      return;
    }
    const waitMs =
      typeof delayMs === "number" && Number.isFinite(delayMs)
        ? Math.max(NATIVE_DETECT_MIN_DELAY_MS, Math.round(delayMs))
        : NATIVE_DETECT_CYCLE_MS;
    nativeDetectTimer = setTimeout(function () {
      nativeDetectTimer = null;
      runNativeDetectStep(sessionId);
    }, waitMs);
  }

  async function runNativeDetectStep(sessionId) {
    if (
      sessionId !== scanSessionId ||
      !isScanning ||
      isTransitioning ||
      activeBackend !== "native" ||
      !nativeDetector ||
      !nativeVideoElement
    ) {
      return;
    }

    // 進行中のステップがあれば重複実行・タイマー積み残しをせず終了（進行中ステップが次を予約する）
    if (nativeDetectInFlight) {
      return;
    }

    const video = nativeVideoElement;
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      scheduleNextNativeDetect(sessionId, NATIVE_DETECT_CYCLE_MS);
      return;
    }

    nativeDetectStepSeq += 1;
    const stepToken = nativeDetectStepSeq;
    nativeDetectInFlight = true;
    nativeDetectInFlightToken = stepToken;
    const stepStartMs = getNowPerfMs();
    if (nativeLastStepStartMs > 0 && scanStats) {
      recordPassStat(scanStats.passes.interval, stepStartMs - nativeLastStepStartMs);
    }
    nativeLastStepStartMs = stepStartMs;

    const cycleIndex = nativeCycleIndex;
    nativeCycleIndex += 1;

    const loadProfile = getCurrentLoadProfile();
    // トーチ・ズーム・モード切替直後は非必須パスを一時抑制し UI 操作応答を最優先する
    const isUserInteracting =
      lastUserControlPerfMs > 0 &&
      stepStartMs - lastUserControlPerfMs < USER_CONTROL_PRIORITY_MS;

    // 適応的スケジューリング:
    // - 毎サイクル: 強化クロップ BarcodeDetector（createImageBitmap GPU/非同期優先）
    // - 負荷レベルに応じた頻度: 全フレーム BarcodeDetector（重負荷・操作中はスキップ）
    // - 非全フレームサイクルかつ Worker アイドル時: ZXing 補助デコードを Web Worker へ非同期投入
    const shouldRunFullFrame =
      !isUserInteracting &&
      loadProfile.fullFrameEvery > 0 &&
      cycleIndex % loadProfile.fullFrameEvery === 0;

    const sourceW = video.videoWidth;
    const sourceH = video.videoHeight;

    let enhancedBarcodes = [];
    let fullBarcodes = [];
    let enhancedSucceeded = false;
    let fullSucceeded = false;
    let switchedToCanvasSource = false;
    let zxingDispatched = false;
    let syncWorkMs = 0;
    let preparedEnhanced = null;

    try {
      let metrics = overlayMetrics;
      if (
        !metrics ||
        !metrics.videoMetrics ||
        !metrics.targetBox ||
        metrics.videoMetrics.videoWidth !== sourceW ||
        metrics.videoMetrics.videoHeight !== sourceH
      ) {
        metrics = syncOverlayLayout();
      }

      // 全フレーム canvas コピーは video 直接入力非対応端末かつ全フレーム実行サイクル時のみ行う
      let detectInput = video;
      if (shouldRunFullFrame && nativeUseCanvasSource) {
        const tFullCopy0 = getNowPerfMs();
        if (!nativeOffscreenCanvas) {
          nativeOffscreenCanvas = document.createElement("canvas");
          nativeOffscreenCtx = nativeOffscreenCanvas.getContext("2d", {
            willReadFrequently: true,
          });
        }
        if (nativeOffscreenCtx) {
          if (
            nativeOffscreenCanvas.width !== sourceW ||
            nativeOffscreenCanvas.height !== sourceH
          ) {
            nativeOffscreenCanvas.width = sourceW;
            nativeOffscreenCanvas.height = sourceH;
          }
          nativeOffscreenCtx.drawImage(video, 0, 0, sourceW, sourceH);
          detectInput = nativeOffscreenCanvas;
        }
        syncWorkMs += getNowPerfMs() - tFullCopy0;
      }

      const cropSource =
        shouldRunFullFrame && nativeUseCanvasSource ? nativeOffscreenCanvas : video;

      // 中央ターゲット周辺をクロップ・適正サイズへスケール（対応環境は createImageBitmap で非同期/GPU 化）
      try {
        preparedEnhanced = await prepareEnhancedCrop(
          cropSource,
          sourceW,
          sourceH,
          metrics,
          loadProfile
        );
      } catch (_cropErr) {
        preparedEnhanced = null;
      }

      if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
        return;
      }

      if (preparedEnhanced) {
        syncWorkMs += preparedEnhanced.syncMs || 0;
        if (scanStats) {
          recordPassStat(scanStats.passes.enhancedPrep, preparedEnhanced.prepMs || 0);
          scanStats.imageBitmapMode = nativeImageBitmapSupport;
        }
      }

      const enhancedCropInfo = preparedEnhanced ? preparedEnhanced.cropInfo : null;

      // パス1（毎サイクル）: 中央強化クロップ BarcodeDetector
      if (preparedEnhanced && preparedEnhanced.input && enhancedCropInfo) {
        const t0 = getNowPerfMs();
        try {
          const rawEnhanced = await nativeDetector.detect(preparedEnhanced.input);
          if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
            return;
          }
          if (preparedEnhanced.isBitmap) {
            nativeImageBitmapSupport = "supported";
            nativeImageBitmapErrors = 0;
          }
          enhancedSucceeded = true;
          if (Array.isArray(rawEnhanced) && rawEnhanced.length > 0) {
            enhancedBarcodes = rawEnhanced
              .map(function (item) {
                return inverseTransformBarcodeFromCrop(item, enhancedCropInfo);
              })
              .filter(Boolean);
          }
        } catch (_enhancedErr) {
          if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
            return;
          }
          // ImageBitmap 入力非対応の BarcodeDetector 実装なら即座に従来キャンバス方式へフォールバック再試行
          if (preparedEnhanced.isBitmap) {
            closeImageBitmapSafe(preparedEnhanced.input);
            preparedEnhanced.input = null;
            preparedEnhanced.isBitmap = false;
            if (nativeImageBitmapSupport === "unknown") {
              nativeImageBitmapSupport = "unsupported";
            } else {
              nativeImageBitmapErrors += 1;
              if (nativeImageBitmapErrors >= 3) {
                nativeImageBitmapSupport = "unsupported";
              }
            }
            const tRetry0 = getNowPerfMs();
            const fallbackOk = drawEnhancedCropToCanvas(
              cropSource,
              enhancedCropInfo,
              loadProfile.enhancedQuality
            );
            syncWorkMs += getNowPerfMs() - tRetry0;
            if (fallbackOk && nativeEnhancedCanvas) {
              preparedEnhanced.input = nativeEnhancedCanvas;
              try {
                const rawFallback = await nativeDetector.detect(nativeEnhancedCanvas);
                if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
                  return;
                }
                enhancedSucceeded = true;
                if (Array.isArray(rawFallback) && rawFallback.length > 0) {
                  enhancedBarcodes = rawFallback
                    .map(function (item) {
                      return inverseTransformBarcodeFromCrop(item, enhancedCropInfo);
                    })
                    .filter(Boolean);
                }
              } catch (_fallbackErr) {
                enhancedBarcodes = [];
              }
            }
          } else {
            enhancedBarcodes = [];
          }
        } finally {
          if (scanStats) {
            recordPassStat(scanStats.passes.enhanced, getNowPerfMs() - t0);
            scanStats.imageBitmapMode = nativeImageBitmapSupport;
          }
        }
      }

      // パス2（負荷に応じた間隔）: 全フレーム BarcodeDetector（枠外・副次コード把握用）
      if (shouldRunFullFrame) {
        const t0 = getNowPerfMs();
        try {
          const rawFull = await nativeDetector.detect(detectInput);
          if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
            return;
          }
          fullSucceeded = true;
          fullBarcodes = Array.isArray(rawFull) ? rawFull : [];
        } catch (fullErr) {
          if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
            return;
          }
          const errName = fullErr && fullErr.name ? String(fullErr.name) : "";
          if (
            !nativeUseCanvasSource &&
            (errName === "NotSupportedError" || errName === "TypeError")
          ) {
            // video 直接入力に非対応な実装ではオフスクリーン canvas 経由に自動切替
            nativeUseCanvasSource = true;
            switchedToCanvasSource = true;
          }
          fullBarcodes = [];
        } finally {
          if (scanStats) {
            recordPassStat(scanStats.passes.fullFrame, getNowPerfMs() - t0);
          }
        }
      }

      if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
        return;
      }

      if (enhancedSucceeded || fullSucceeded) {
        nativeConsecutiveErrors = 0;
        nativeHasSucceeded = true;
      } else if (!switchedToCanvasSource) {
        nativeConsecutiveErrors += 1;
        if (!nativeHasSucceeded && nativeConsecutiveErrors >= 5) {
          // 実行時に BarcodeDetector が継続失敗する場合は html5-qrcode へ安全にフォールバック
          if (nativeDetectInFlightToken === stepToken) {
            nativeDetectInFlight = false;
            nativeDetectInFlightToken = 0;
          }
          fallbackFromNativeToHtml5Qrcode(sessionId);
          return;
        }
      }

      // BarcodeDetector 結果を即座に UI へ反映（通常コードの認識ラグをゼロにする）
      const tPost0 = getNowPerfMs();
      const mergedBarcodes = mergeNativePassDetections(
        fullBarcodes,
        enhancedBarcodes,
        null
      );
      const bdProcessResult = processNativeFrameDetections(
        mergedBarcodes,
        sourceW,
        sourceH,
        { ranFullFrame: shouldRunFullFrame && fullSucceeded }
      );
      syncWorkMs += getNowPerfMs() - tPost0;

      lastNativeBdSnapshot = {
        atMs: Date.now(),
        sourceW: sourceW,
        sourceH: sourceH,
        fullBarcodes: fullBarcodes,
        enhancedBarcodes: enhancedBarcodes,
        hasInZoneHit: Boolean(bdProcessResult && bdProcessResult.hasInZoneHit),
        hasCrosshairHit: Boolean(
          bdProcessResult && bdProcessResult.hasCrosshairHit
        ),
      };

      // パス3（非同期 Web Worker・全フレーム非重複）: ZXing 回転補正補助パス
      // メインスレッドはデコード完了を待たず、Worker がアイドル状態のときだけ最新フレームを投入する
      if (
        !isUserInteracting &&
        !shouldRunFullFrame &&
        preparedEnhanced &&
        preparedEnhanced.input &&
        enhancedCropInfo &&
        zxingWorkerState === "ready"
      ) {
        const hasInZoneHit = Boolean(
          bdProcessResult && bdProcessResult.hasInZoneHit
        );
        const hasCrosshairHit = Boolean(
          bdProcessResult && bdProcessResult.hasCrosshairHit
        );
        let zxingInterval = 0;
        if (!hasInZoneHit) {
          zxingInterval = loadProfile.zxingEvery;
        } else if (!hasCrosshairHit) {
          zxingInterval = loadProfile.zxingWhenBdHitEvery;
        }

        const isZxingDue =
          zxingInterval > 0 &&
          cycleIndex - zxingLastDispatchCycle >= zxingInterval;
        if (isZxingDue) {
          if (zxingWorkerBusy) {
            if (scanStats) {
              scanStats.zxingDroppedBusy += 1;
            }
          } else {
            const dispatchRes = await dispatchZxingWorkerFrame(
              preparedEnhanced.input,
              enhancedCropInfo,
              sourceW,
              sourceH,
              loadProfile,
              sessionId
            );
            syncWorkMs += dispatchRes.syncMs || 0;
            if (dispatchRes.dispatched) {
              zxingDispatched = true;
              zxingLastDispatchCycle = cycleIndex;
            }
          }
        }
      }

      if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
        return;
      }

      if (scanStats) {
        scanStats.cycleCount += 1;
        scanStats.lastCycle = {
          index: cycleIndex,
          ranEnhanced: Boolean(preparedEnhanced && enhancedCropInfo),
          ranFullFrame: shouldRunFullFrame && fullSucceeded,
          ranZxing: zxingDispatched,
          zxingMatchedAngle: scanStats.lastCycle
            ? scanStats.lastCycle.zxingMatchedAngle
            : null,
          loadLevel: loadSheddingLevel,
          counts: {
            enhanced: enhancedBarcodes.length,
            fullFrame: fullBarcodes.length,
            zxing: 0,
            merged: mergedBarcodes.length,
          },
        };
      }
    } catch (_err) {
      if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
        return;
      }
      nativeConsecutiveErrors += 1;
      if (!nativeHasSucceeded && nativeConsecutiveErrors >= 5) {
        if (nativeDetectInFlightToken === stepToken) {
          nativeDetectInFlight = false;
          nativeDetectInFlightToken = 0;
        }
        fallbackFromNativeToHtml5Qrcode(sessionId);
        return;
      }
    } finally {
      if (preparedEnhanced && preparedEnhanced.isBitmap) {
        closeImageBitmapSafe(preparedEnhanced.input);
      }
      if (nativeDetectInFlightToken === stepToken) {
        nativeDetectInFlight = false;
        nativeDetectInFlightToken = 0;
      }
      if (!isScanning && activeBackend !== "native") {
        releaseNativeCanvasBuffers();
      }
    }

    const elapsedMs = Math.max(0, getNowPerfMs() - stepStartMs);
    if (scanStats) {
      recordPassStat(scanStats.passes.cycle, elapsedMs);
      recordPassStat(scanStats.passes.syncWork, syncWorkMs);
    }
    updateLoadSheddingState(elapsedMs, syncWorkMs);

    if (
      scanStats &&
      scanStats.cycleCount > 0 &&
      scanStats.cycleCount % SCAN_STATS_DEBUG_LOG_EVERY === 0
    ) {
      if (typeof console !== "undefined" && typeof console.debug === "function") {
        console.debug("[barcode-scanner] stats", {
          cycle: scanStats.cycleCount,
          loadLevel: loadSheddingLevel,
          imageBitmapMode: nativeImageBitmapSupport,
          intervalAvgMs: scanStats.passes.interval.avgMs,
          cycleAvgMs: scanStats.passes.cycle.avgMs,
          syncWorkAvgMs: scanStats.passes.syncWork.avgMs,
          enhancedAvgMs: scanStats.passes.enhanced.avgMs,
          fullFrameAvgMs: scanStats.passes.fullFrame.avgMs,
          zxingWorkerAvgMs: scanStats.passes.zxing.avgMs,
          zxingHits: scanStats.zxingHits,
          zxingDroppedBusy: scanStats.zxingDroppedBusy,
        });
      }
    }
    scheduleNextNativeDetect(sessionId, NATIVE_DETECT_CYCLE_MS - elapsedMs);
  }

  async function fallbackFromNativeToHtml5Qrcode(failedSessionId) {
    if (failedSessionId !== scanSessionId || isTransitioning) {
      return;
    }
    isTransitioning = true;
    scanSessionId += 1;
    const nextSession = scanSessionId;

    stopNativeStreamResources();
    activeBackend = null;
    isScanning = false;
    activeTargetDetection = null;
    secondaryDetections = [];
    clearOverlayCanvas();
    updateCameraUiState("starting");

    try {
      await startHtml5QrcodeScanner(nextSession);
    } catch (err) {
      if (nextSession !== scanSessionId) {
        return;
      }
      isScanning = false;
      activeBackend = null;
      updateCameraUiState("idle");
      const described = describeCameraError(err);
      showError(described.title, described.message);
    } finally {
      if (nextSession === scanSessionId) {
        isTransitioning = false;
        if (isScanning) {
          syncOverlayLayout();
          syncTorchCapability();
          syncZoomCapability();
          updateShutterUi();
        } else {
          updateCameraUiState("idle");
        }
      }
    }
  }

  async function startNativeScanner(detector, sessionId) {
    const stream = await acquireNativeCameraStream(sessionId);
    if (!stream || sessionId !== scanSessionId) {
      if (stream) {
        stream.getTracks().forEach(function (t) {
          t.stop();
        });
      }
      return;
    }

    applyBestEffortAutofocus(stream);

    const video = document.createElement("video");
    video.muted = true;
    video.setAttribute("muted", "true");
    video.playsInline = true;
    video.setAttribute("playsinline", "true");
    video.autoplay = true;
    video.setAttribute("autoplay", "true");
    video.srcObject = stream;

    elements.reader.textContent = "";
    elements.reader.appendChild(video);

    nativeStream = stream;
    nativeVideoElement = video;
    nativeDetector = detector;
    nativeUseCanvasSource = false;
    nativeConsecutiveErrors = 0;
    nativeHasSucceeded = false;
    nativeCycleIndex = 0;
    nativeLastStepStartMs = 0;

    try {
      await playVideoAndWaitReady(video);
    } catch (playErr) {
      stopNativeStreamResources();
      throw playErr;
    }

    if (sessionId !== scanSessionId) {
      stopNativeStreamResources();
      return;
    }

    activeBackend = "native";
    isScanning = true;
    activeTargetDetection = null;
    secondaryDetections = [];
    lastNativeBdSnapshot = null;
    zxingLastDispatchCycle = -999;
    resetLoadSheddingState();
    ensureZxingWorker();
    resetScanStats("native");
    applyBestEffortAutofocus(stream);
    attachVideoResizeObserver(video);
    updateCameraUiState("active");
    syncOverlayLayout();
    syncTorchCapability();
    syncZoomCapability();
    refreshCameraList();
    scheduleNextNativeDetect(sessionId, NATIVE_DETECT_MIN_DELAY_MS);
  }

  // ---------------------------------------------------------------------------
  // html5-qrcode フォールバックエンジン（iOS Safari / Firefox 等）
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
      // ネイティブ BarcodeDetector 利用は startNativeScanner 側で完結しているため、
      // html5-qrcode フォールバック経路では壊れた/一部形式欠落の BarcodeDetector を再使用せず ZXing を用いる
      html5Qrcode = new window.Html5Qrcode("reader", {
        formatsToSupport: getSupportedFormats(),
        useBarCodeDetectorIfSupported: false,
        verbose: false,
      });
    }
    return html5Qrcode;
  }

  function getScanConfig(videoConstraints) {
    const config = {
      fps: 10,
      qrbox: function (viewfinderWidth, viewfinderHeight) {
        return computeTargetBoxDimensions(viewfinderWidth, viewfinderHeight);
      },
    };
    if (videoConstraints && typeof videoConstraints === "object") {
      config.videoConstraints = videoConstraints;
    }
    return config;
  }

  function onHtml5QrcodeSuccess(decodedText, decodedResult) {
    if (!isScanning || isTransitioning || activeBackend !== "html5-qrcode") {
      return;
    }
    const code = String(decodedText || "").trim();
    if (!code) {
      return;
    }
    const format = extractFormatName(decodedResult);
    const nowMs = Date.now();
    let metrics = overlayMetrics;
    if (!metrics || !metrics.videoMetrics || !metrics.targetBox || metrics.videoMetrics.videoWidth === 0) {
      metrics = syncOverlayLayout();
    }

    // 防御的座標処理: html5-qrcode v2.3.8 は座標を返さないため通常は approx-target となるが、
    // 座標情報が含まれていた場合は qrbox 切り抜き座標として変換し中央ゾーン判定も行う。
    const extracted = extractPointsFromHtml5QrcodeResult(decodedResult);
    if (extracted && metrics && metrics.targetBox) {
      const qrW = metrics.targetBox.width;
      const qrH = metrics.targetBox.height;
      const projected = projectSourcePoints(
        extracted.points,
        "qrbox",
        qrW,
        qrH,
        metrics
      );
      if (projected && projected.length >= 2) {
        const stats = computePolygonStats(projected);
        const centerInBox = isPointInRect(
          stats.centerX,
          stats.centerY,
          metrics.targetBox
        );
        if (!centerInBox) {
          secondaryDetections = [
            {
              code: code,
              format: format,
              detectedAt: nowMs,
              status: "out-of-zone",
              coordSpace: "qrbox",
              sourcePoints: extracted.points,
              sourceWidth: qrW,
              sourceHeight: qrH,
            },
          ];
          renderOverlay();
          updateShutterUi();
          return;
        }
        activeTargetDetection = {
          code: code,
          format: format,
          detectedAt: nowMs,
          coordSpace: "qrbox",
          sourcePoints: extracted.points,
          sourceWidth: qrW,
          sourceHeight: qrH,
          isRealCorners: extracted.isRealCorners,
        };
      }
    } else {
      // html5-qrcode v2.3.8 のスキャン対象は中央 qrbox 切り抜き領域のみのため、
      // 近似として中央ターゲット枠内に赤枠を描画する
      activeTargetDetection = {
        code: code,
        format: format,
        detectedAt: nowMs,
        coordSpace: "approx-target",
        sourcePoints: null,
        sourceWidth: 0,
        sourceHeight: 0,
        isRealCorners: false,
      };
    }

    secondaryDetections = [];
    renderOverlay();
    updateShutterUi();

    if (scanMode === SCAN_MODES.AUTO) {
      registerCode(code, format, "camera");
    }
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
      const cameras = await enumerateVideoCameras();

      if (cameras.length <= 1) {
        elements.cameraSelectWrap.classList.add("hidden");
        return;
      }

      const previousValue = selectedCameraId;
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

  async function startHtml5QrcodeScanner(sessionId) {
    const scanner = getScannerInstance();
    const cameraTarget = selectedCameraId
      ? selectedCameraId
      : { facingMode: "environment" };
    const baseConstraint = selectedCameraId
      ? { deviceId: { exact: selectedCameraId } }
      : { facingMode: { ideal: "environment" } };

    // 段階的解像度＋frameRateフォールバック:
    // ideal 2560x1440@30 → 1920x1080@30 → 1280x720@30 → frameRate@30のみ → videoConstraintsなし
    const attempts = [];
    for (let i = 0; i < CAMERA_RESOLUTION_PROFILES.length; i++) {
      const profile = CAMERA_RESOLUTION_PROFILES[i];
      attempts.push({
        target: cameraTarget,
        config: getScanConfig(
          profile ? buildVideoConstraints(baseConstraint, profile) : null
        ),
      });
    }

    let lastErr = null;
    let started = false;

    for (let i = 0; i < attempts.length; i++) {
      if (sessionId !== scanSessionId) {
        return;
      }
      try {
        await scanner.start(
          attempts[i].target,
          attempts[i].config,
          onHtml5QrcodeSuccess,
          onScanFailure
        );
        started = true;
        break;
      } catch (err) {
        lastErr = err;
        if (isPermissionOrSecurityCameraError(err)) {
          try {
            scanner.clear();
          } catch (_clearErr) {
            // クリアエラーは無視
          }
          throw err;
        }
      }
    }

    // 背面カメラ制約で失敗した場合（前面カメラのみの端末など）は検出したカメラで再試行
    if (!started && !selectedCameraId && sessionId === scanSessionId) {
      try {
        const cameras = await window.Html5Qrcode.getCameras();
        const fallbackCam = pickPreferredCamera(cameras);
        if (fallbackCam && sessionId === scanSessionId) {
          await scanner.start(
            fallbackCam.id,
            getScanConfig(null),
            onHtml5QrcodeSuccess,
            onScanFailure
          );
          if (sessionId === scanSessionId) {
            selectedCameraId = fallbackCam.id;
          }
          started = true;
        }
      } catch (fallbackErr) {
        if (isPermissionOrSecurityCameraError(fallbackErr)) {
          try {
            scanner.clear();
          } catch (_clearErr) {
            // クリアエラーは無視
          }
          throw fallbackErr;
        }
        lastErr = fallbackErr;
      }
    }

    // 最終フォールバック: 制約なし（videoConstraints: {} -> getUserMedia({ audio: false, video: {} })）
    if (!started && sessionId === scanSessionId) {
      try {
        await scanner.start(
          cameraTarget,
          getScanConfig({}),
          onHtml5QrcodeSuccess,
          onScanFailure
        );
        if (sessionId === scanSessionId && selectedCameraId) {
          selectedCameraId = "";
        }
        started = true;
      } catch (unconstrainedErr) {
        lastErr = lastErr || unconstrainedErr;
      }
    }

    if (!started) {
      try {
        scanner.clear();
      } catch (_clearErr) {
        // クリアエラーは無視
      }
      throw lastErr || new Error("カメラを開始できませんでした");
    }

    if (sessionId !== scanSessionId) {
      try {
        await scanner.stop();
        scanner.clear();
      } catch (_ignore) {
        // 無視
      }
      return;
    }

    const videoEl = getActiveVideoElement();
    activeBackend = "html5-qrcode";
    isScanning = true;
    activeTargetDetection = null;
    secondaryDetections = [];
    resetScanStats("html5-qrcode");
    applyBestEffortAutofocus(videoEl && videoEl.srcObject ? videoEl.srcObject : null);
    if (videoEl && videoEl.readyState < 2) {
      videoEl.addEventListener(
        "playing",
        function () {
          if (sessionId !== scanSessionId || !isScanning) {
            return;
          }
          applyBestEffortAutofocus(videoEl.srcObject);
          syncTorchCapability();
          syncZoomCapability();
        },
        { once: true }
      );
    }
    attachVideoResizeObserver(videoEl);
    updateCameraUiState("active");
    syncOverlayLayout();
    syncTorchCapability();
    syncZoomCapability();
    refreshCameraList();
  }

  // ---------------------------------------------------------------------------
  // 統合カメラ開始・停止制御
  // ---------------------------------------------------------------------------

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
    scanSessionId += 1;
    const currentSession = scanSessionId;
    activeTargetDetection = null;
    secondaryDetections = [];
    updateCameraUiState("starting");

    try {
      const detector = await createNativeBarcodeDetector();
      if (currentSession !== scanSessionId) {
        return;
      }

      if (detector) {
        await startNativeScanner(detector, currentSession);
      } else {
        await startHtml5QrcodeScanner(currentSession);
      }
    } catch (err) {
      if (currentSession !== scanSessionId) {
        return;
      }
      stopNativeStreamResources();
      resetTorchState();
      resetZoomState();
      isScanning = false;
      activeBackend = null;
      activeTargetDetection = null;
      secondaryDetections = [];
      updateCameraUiState("idle");
      const described = describeCameraError(err);
      showError(described.title, described.message);
    } finally {
      if (currentSession === scanSessionId) {
        isTransitioning = false;
        if (isScanning) {
          // isTransitioning 解除後にオーバーレイ・シャッター・トーチ・ズーム状態を最終同期
          syncOverlayLayout();
          syncTorchCapability();
          syncZoomCapability();
          updateShutterUi();
        } else if (cameraUiState !== "idle") {
          updateCameraUiState("idle");
        }
      }
    }
  }

  function stopReaderVideoTracksBestEffort() {
    try {
      const video = elements.reader ? elements.reader.querySelector("video") : null;
      if (
        video &&
        video.srcObject &&
        typeof video.srcObject.getTracks === "function"
      ) {
        video.srcObject.getTracks().forEach(function (track) {
          try {
            track.stop();
          } catch (_stopErr) {
            // 無視
          }
        });
        video.srcObject = null;
      }
    } catch (_err) {
      // 無視
    }
  }

  async function stopScanner() {
    if (!isScanning || isTransitioning) {
      return;
    }

    isTransitioning = true;
    scanSessionId += 1;
    const stopSession = scanSessionId;
    activeTargetDetection = null;
    secondaryDetections = [];
    stopDetectionPolling();
    turnOffTorchBestEffort();
    resetTorchState();
    resetZoomState();
    clearOverlayCanvas();
    updateShutterUi();
    elements.btnStop.disabled = true;
    if (elements.cameraSelect) {
      elements.cameraSelect.disabled = true;
    }

    const prevBackend = activeBackend;
    activeBackend = null;

    try {
      if (prevBackend === "native") {
        stopNativeStreamResources();
      } else if (html5Qrcode) {
        disconnectVideoResizeObserver();
        try {
          await html5Qrcode.stop();
        } catch (_err) {
          // 停止失敗時もカメラトラックが残らないよう防御的に停止
          stopReaderVideoTracksBestEffort();
        }
        try {
          html5Qrcode.clear();
        } catch (_clearErr) {
          // クリアエラーは無視
        }
      }
    } finally {
      if (stopSession === scanSessionId) {
        isScanning = false;
        isTransitioning = false;
        activeTargetDetection = null;
        secondaryDetections = [];
        resetTorchState();
        resetZoomState();
        updateCameraUiState("idle");
      }
    }
  }

  // ---------------------------------------------------------------------------
  // イベント登録・初期化
  // ---------------------------------------------------------------------------

  function findSelectableCellUnderPointer(event, tableEl) {
    if (!tableEl) {
      return null;
    }
    if (event.target && typeof event.target.closest === "function") {
      const direct = event.target.closest("tbody td.cell-selectable[data-row][data-col]");
      if (direct && typeof tableEl.contains === "function" && tableEl.contains(direct)) {
        return direct;
      }
    }
    if (
      typeof document.elementFromPoint === "function" &&
      Number.isFinite(event.clientX) &&
      Number.isFinite(event.clientY)
    ) {
      const hitEl = document.elementFromPoint(event.clientX, event.clientY);
      const cell =
        hitEl && typeof hitEl.closest === "function"
          ? hitEl.closest("tbody td.cell-selectable[data-row][data-col]")
          : null;
      if (cell && typeof tableEl.contains === "function" && tableEl.contains(cell)) {
        return cell;
      }
    }
    return null;
  }

  function handleGlobalMouseCellDragMove(event) {
    if (!activeMouseCellDrag || event.pointerId !== activeMouseCellDrag.pointerId) {
      return;
    }
    if (typeof event.buttons === "number" && (event.buttons & 1) === 0) {
      cancelActiveMouseCellDrag();
      return;
    }
    const ctx = getTableUiContext(activeMouseCellDrag.tableKey);
    if (!ctx || !ctx.tableEl || ctx.state.rows.length === 0) {
      cancelActiveMouseCellDrag();
      return;
    }
    const cell = findSelectableCellUnderPointer(event, ctx.tableEl);
    if (!cell) {
      return;
    }
    const hr = Number(cell.dataset.row);
    const hc = Number(cell.dataset.col);
    if (!Number.isInteger(hr) || !Number.isInteger(hc)) {
      return;
    }

    if (!activeMouseCellDrag.active) {
      // 同一セル内の微小移動では開始せず、別セルへ入った時点で範囲ドラッグへ移行
      if (
        hr === activeMouseCellDrag.startRow &&
        hc === activeMouseCellDrag.startCol
      ) {
        return;
      }
      activeMouseCellDrag.active = true;
      if (ctx.tableEl.classList) {
        ctx.tableEl.classList.add("is-dragging-cells");
      }
      clearNativeTextSelection();
    }

    if (
      hr === activeMouseCellDrag.lastRow &&
      hc === activeMouseCellDrag.lastCol &&
      ctx.state.cellSelection
    ) {
      return;
    }

    activeMouseCellDrag.lastRow = hr;
    activeMouseCellDrag.lastCol = hc;
    ctx.state.cellSelection = {
      mode: "cell",
      anchorRow: activeMouseCellDrag.anchorRow,
      anchorCol: activeMouseCellDrag.anchorCol,
      endRow: hr,
      endCol: hc,
      stage: "extended",
      includeHeader: false,
    };
    syncTableSelectionUi(activeMouseCellDrag.tableKey, {
      resetCopyButtonTimer: true,
    });
  }

  function handleGlobalMouseCellDragEnd(event) {
    if (!activeMouseCellDrag || event.pointerId !== activeMouseCellDrag.pointerId) {
      return;
    }
    const drag = activeMouseCellDrag;
    cancelActiveMouseCellDrag();
    if (drag.active) {
      suppressTableClick = {
        tableKey: drag.tableKey,
        untilMs: Date.now() + 250,
      };
    }
  }

  function bindTableSelectionEvents(tableKey) {
    const ctx = getTableUiContext(tableKey);
    if (!ctx) {
      return;
    }

    if (ctx.selectAllEl) {
      ctx.selectAllEl.addEventListener("change", function () {
        setAllRowsSelected(tableKey, Boolean(ctx.selectAllEl.checked));
      });
    }

    if (!ctx.tableEl) {
      return;
    }

    ctx.tableEl.addEventListener("change", function (event) {
      const cb =
        event.target && typeof event.target.closest === "function"
          ? event.target.closest("input[data-row-select-key]")
          : null;
      if (!cb) {
        return;
      }
      const key = cb.dataset.rowSelectKey;
      if (!key) {
        return;
      }
      if (cb.checked) {
        ctx.state.selectedKeys.add(key);
      } else {
        ctx.state.selectedKeys.delete(key);
      }
      syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
    });

    // マウスのみドラッグ選択を補助対応（タッチ・ペンはネイティブスクロール＆タップ-タップを優先）
    ctx.tableEl.addEventListener("pointerdown", function (event) {
      if (event.pointerType !== "mouse" || event.button !== 0) {
        return;
      }
      if (!event.target || typeof event.target.closest !== "function") {
        return;
      }
      if (
        event.target.closest(
          "button, input, a, label, .cell-select, .cell-action, .col-select, .col-action"
        )
      ) {
        return;
      }

      const th = event.target.closest("thead th.col-selectable[data-col]");
      if (th) {
        if (event.shiftKey) {
          event.preventDefault();
        }
        return;
      }

      const td = event.target.closest("tbody td.cell-selectable[data-row][data-col]");
      if (!td || ctx.state.rows.length === 0) {
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
      }

      const row = Number(td.dataset.row);
      const col = Number(td.dataset.col);
      if (!Number.isInteger(row) || !Number.isInteger(col)) {
        return;
      }

      let anchorRow = row;
      let anchorCol = col;
      if (event.shiftKey && ctx.state.cellSelection) {
        anchorRow =
          ctx.state.cellSelection.mode === "column"
            ? 0
            : Math.max(
                0,
                Math.min(
                  ctx.state.rows.length - 1,
                  Math.trunc(Number(ctx.state.cellSelection.anchorRow) || 0)
                )
              );
        anchorCol = Math.max(
          0,
          Math.min(
            ctx.headers.length - 1,
            Math.trunc(Number(ctx.state.cellSelection.anchorCol) || 0)
          )
        );
      }

      activeMouseCellDrag = {
        tableKey: tableKey,
        pointerId: event.pointerId,
        startRow: row,
        startCol: col,
        anchorRow: anchorRow,
        anchorCol: anchorCol,
        lastRow: row,
        lastCol: col,
        active: false,
      };
    });

    ctx.tableEl.addEventListener("click", function (event) {
      if (!event.target || typeof event.target.closest !== "function") {
        return;
      }

      if (tableKey === "records") {
        const delBtn = event.target.closest("[data-delete-id]");
        if (delBtn) {
          deleteRecordById(delBtn.dataset.deleteId);
          return;
        }
      } else if (tableKey === "mac") {
        const delBtn = event.target.closest("[data-delete-mac]");
        if (delBtn) {
          deleteRecordsByMac(delBtn.dataset.deleteMac);
          return;
        }
      }

      if (event.target.closest(".cell-action, .col-action")) {
        return;
      }

      const thSelect = event.target.closest("th.col-select");
      if (thSelect) {
        if (
          ctx.selectAllEl &&
          !ctx.selectAllEl.disabled &&
          event.target !== ctx.selectAllEl
        ) {
          const allChecked =
            ctx.state.rowKeys.length > 0 &&
            ctx.state.selectedKeys.size >= ctx.state.rowKeys.length;
          setAllRowsSelected(tableKey, !allChecked);
        }
        return;
      }

      const tdSelect = event.target.closest("td.cell-select");
      if (tdSelect) {
        const rowCb = tdSelect.querySelector("input[data-row-select-key]");
        if (rowCb && event.target !== rowCb) {
          const nextChecked = !rowCb.checked;
          rowCb.checked = nextChecked;
          const key = rowCb.dataset.rowSelectKey;
          if (key) {
            if (nextChecked) {
              ctx.state.selectedKeys.add(key);
            } else {
              ctx.state.selectedKeys.delete(key);
            }
            syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
          }
        }
        return;
      }

      if (
        suppressTableClick &&
        suppressTableClick.tableKey === tableKey &&
        Date.now() <= suppressTableClick.untilMs
      ) {
        suppressTableClick = null;
        return;
      }

      const th = event.target.closest("thead th.col-selectable[data-col]");
      if (th) {
        const col = Number(th.dataset.col);
        if (event.shiftKey) {
          clearNativeTextSelection();
        }
        ctx.state.cellSelection = applyHeaderTapSelection(
          ctx.state.cellSelection,
          col,
          ctx.state.rows.length,
          ctx.headers.length,
          { shiftKey: Boolean(event.shiftKey) }
        );
        syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
        return;
      }

      const td = event.target.closest("tbody td.cell-selectable[data-row][data-col]");
      if (td) {
        if (!event.shiftKey && hasNonEmptyTextSelectionInsideCell(td)) {
          return;
        }
        if (event.shiftKey) {
          clearNativeTextSelection();
        }
        const row = Number(td.dataset.row);
        const col = Number(td.dataset.col);
        ctx.state.cellSelection = applyCellTapSelection(
          ctx.state.cellSelection,
          row,
          col,
          ctx.state.rows.length,
          ctx.headers.length,
          { shiftKey: Boolean(event.shiftKey) }
        );
        syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
      }
    });

    ctx.tableEl.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      const th =
        event.target && typeof event.target.closest === "function"
          ? event.target.closest("thead th.col-selectable[data-col]")
          : null;
      if (!th) {
        return;
      }
      event.preventDefault();
      const col = Number(th.dataset.col);
      ctx.state.cellSelection = applyHeaderTapSelection(
        ctx.state.cellSelection,
        col,
        ctx.state.rows.length,
        ctx.headers.length,
        { shiftKey: Boolean(event.shiftKey) }
      );
      syncTableSelectionUi(tableKey, { resetCopyButtonTimer: true });
    });
  }

  function bindEvents() {
    const tabButtons = [
      { key: TABS.SCAN, el: elements.tabScan },
      { key: TABS.TABLE, el: elements.tabTable },
      { key: TABS.MAC, el: elements.tabMac },
    ];
    for (let i = 0; i < tabButtons.length; i++) {
      const item = tabButtons[i];
      if (!item.el) {
        continue;
      }
      item.el.addEventListener("click", function () {
        setActiveTab(item.key);
      });
      item.el.addEventListener("keydown", function (event) {
        let nextIndex = -1;
        if (event.key === "ArrowRight") {
          nextIndex = (i + 1) % tabButtons.length;
        } else if (event.key === "ArrowLeft") {
          nextIndex = (i - 1 + tabButtons.length) % tabButtons.length;
        } else if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = tabButtons.length - 1;
        }
        if (nextIndex !== -1) {
          event.preventDefault();
          setActiveTab(tabButtons[nextIndex].key, { focus: true });
        }
      });
    }

    elements.btnDismissError.addEventListener("click", clearError);

    elements.btnModeAuto.addEventListener("click", function () {
      setScanMode(SCAN_MODES.AUTO);
    });

    elements.btnModeShutter.addEventListener("click", function () {
      setScanMode(SCAN_MODES.SHUTTER);
    });

    elements.btnShutter.addEventListener("click", handleShutterCapture);

    if (elements.btnTorch) {
      elements.btnTorch.addEventListener("click", function () {
        toggleTorch();
      });
    }

    if (elements.zoomSlider) {
      elements.zoomSlider.addEventListener("input", function () {
        requestZoomValue(elements.zoomSlider.value);
      });
      elements.zoomSlider.addEventListener("change", function () {
        requestZoomValue(elements.zoomSlider.value);
      });
    }

    if (elements.btnZoomOut) {
      elements.btnZoomOut.addEventListener("click", function () {
        stepZoom(-1);
      });
    }

    if (elements.btnZoomIn) {
      elements.btnZoomIn.addEventListener("click", function () {
        stepZoom(1);
      });
    }

    elements.btnStart.addEventListener("click", function () {
      startScanner();
    });

    elements.btnStop.addEventListener("click", function () {
      stopScanner();
    });

    elements.cameraSelect.addEventListener("change", async function () {
      selectedCameraId = elements.cameraSelect.value;
      if (isScanning && !isTransitioning) {
        const expectedSessionAfterStop = scanSessionId + 1;
        await stopScanner();
        if (
          scanSessionId === expectedSessionAfterStop &&
          !isScanning &&
          !isTransitioning
        ) {
          await startScanner();
        }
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
      const target =
        event.target && typeof event.target.closest === "function"
          ? event.target.closest("[data-delete-id]")
          : null;
      if (!target) {
        return;
      }
      deleteRecordById(target.dataset.deleteId);
    });

    bindTableSelectionEvents("records");
    bindTableSelectionEvents("mac");

    // デスクトップのマウスドラッグによるセル範囲選択（タッチ操作には介入しない）
    window.addEventListener("pointermove", handleGlobalMouseCellDragMove);
    window.addEventListener("pointerup", handleGlobalMouseCellDragEnd);
    window.addEventListener("pointercancel", handleGlobalMouseCellDragEnd);
    window.addEventListener("blur", cancelActiveMouseCellDrag);

    if (typeof document.addEventListener === "function") {
      document.addEventListener("keydown", function (event) {
        if (event.key !== "Escape") {
          return;
        }
        const activeEl = document.activeElement;
        const tagName = activeEl && activeEl.tagName ? activeEl.tagName.toUpperCase() : "";
        if (
          tagName === "TEXTAREA" ||
          tagName === "SELECT" ||
          (tagName === "INPUT" &&
            (!activeEl.classList || !activeEl.classList.contains("table-checkbox")))
        ) {
          return;
        }
        if (activeTab === TABS.TABLE && tableSelectionState.records.cellSelection) {
          tableSelectionState.records.cellSelection = null;
          syncTableSelectionUi("records", { resetCopyButtonTimer: true });
        } else if (activeTab === TABS.MAC && tableSelectionState.mac.cellSelection) {
          tableSelectionState.mac.cellSelection = null;
          syncTableSelectionUi("mac", { resetCopyButtonTimer: true });
        }
      });
    }

    if (elements.btnCopyRecordsTable) {
      elements.btnCopyRecordsTable.addEventListener("click", function () {
        handleCopyRecordsTable();
      });
    }

    if (elements.btnClearRecordsSelection) {
      elements.btnClearRecordsSelection.addEventListener("click", function () {
        clearTableSelection("records");
      });
    }

    if (elements.btnCopyMacTable) {
      elements.btnCopyMacTable.addEventListener("click", function () {
        handleCopyMacTable();
      });
    }

    if (elements.btnClearMacSelection) {
      elements.btnClearMacSelection.addEventListener("click", function () {
        clearTableSelection("mac");
      });
    }

    if (elements.btnExportMacCsv) {
      elements.btnExportMacCsv.addEventListener("click", exportMacCsv);
    }

    elements.btnExportCsv.addEventListener("click", exportCsv);
    elements.btnClearAll.addEventListener("click", clearAllRecords);

    // 画面リサイズ・端末回転に追従して canvas サイズと座標変換を更新
    window.addEventListener("resize", scheduleOverlaySync);
    window.addEventListener("orientationchange", function () {
      scheduleOverlaySync();
      setTimeout(syncOverlayLayout, 250);
    });

    if (typeof window.ResizeObserver === "function" && elements.scannerViewport) {
      viewportResizeObserver = new window.ResizeObserver(function (entries) {
        if (!isScanning || !isScanPanelVisible()) {
          return;
        }
        const entry = entries && entries[0];
        if (
          entry &&
          entry.contentRect &&
          (entry.contentRect.width <= 0 || entry.contentRect.height <= 0)
        ) {
          return;
        }
        syncOverlayLayout();
      });
      viewportResizeObserver.observe(elements.scannerViewport);
    }

    window.addEventListener("pagehide", function () {
      scanSessionId += 1;
      const pagehideSession = scanSessionId;
      stopDetectionPolling();
      turnOffTorchBestEffort();
      resetTorchState();
      resetZoomState();

      const prevBackend = activeBackend;
      const wasScanning = isScanning;
      isScanning = false;
      isTransitioning = false;
      activeBackend = null;
      activeTargetDetection = null;
      secondaryDetections = [];

      if (prevBackend === "native" || nativeStream || nativeVideoElement) {
        stopNativeStreamResources();
      }
      if ((wasScanning || prevBackend === "html5-qrcode") && html5Qrcode) {
        disconnectVideoResizeObserver();
        const scannerRef = html5Qrcode;
        try {
          const stopPromise = scannerRef.stop();
          if (stopPromise && typeof stopPromise.then === "function") {
            stopPromise
              .then(function () {
                if (pagehideSession !== scanSessionId) {
                  return;
                }
                try {
                  scannerRef.clear();
                } catch (_clearErr) {
                  // 無視
                }
              })
              .catch(function () {
                if (pagehideSession !== scanSessionId) {
                  return;
                }
                stopReaderVideoTracksBestEffort();
                try {
                  scannerRef.clear();
                } catch (_clearErr) {
                  // 無視
                }
              });
          }
        } catch (_err) {
          stopReaderVideoTracksBestEffort();
          try {
            scannerRef.clear();
          } catch (_clearErr) {
            // 無視
          }
        }
      }
      terminateZxingWorker();
      clearOverlayCanvas();
      updateCameraUiState("idle");
    });
  }

  // 内部検証・自動テスト用フック（純粋関数のみ公開・画面UIには非表示）
  window.__barcodeScannerTestHooks = {
    extractMacAddress: extractMacAddress,
    collectMacEntries: collectMacEntries,
    sanitizeStoredRecords: sanitizeStoredRecords,
    getFormatLabel: getFormatLabel,
    mapBarcodeDetectorFormat: mapBarcodeDetectorFormat,
    buildRecordsTsv: buildRecordsTsv,
    buildMacTsv: buildMacTsv,
    buildMacCsv: buildMacCsv,
    RECORDS_TABLE_HEADERS: RECORDS_TABLE_HEADERS.slice(),
    MAC_TABLE_HEADERS: MAC_TABLE_HEADERS.slice(),
    getRecordsTableRows: getRecordsTableRows,
    getMacTableRows: getMacTableRows,
    normalizeCellRange: normalizeCellRange,
    buildCellRangeTsv: buildCellRangeTsv,
    buildCheckedRowsTsv: buildCheckedRowsTsv,
    buildRecordsRangeTsv: buildRecordsRangeTsv,
    buildMacRangeTsv: buildMacRangeTsv,
    buildRecordsCheckedTsv: buildRecordsCheckedTsv,
    buildMacCheckedTsv: buildMacCheckedTsv,
    pruneSelectedKeys: pruneSelectedKeys,
    reconcileCellSelection: reconcileCellSelection,
    applyCellTapSelection: applyCellTapSelection,
    applyHeaderTapSelection: applyHeaderTapSelection,
    computeSelectAllCheckboxState: computeSelectAllCheckboxState,
    resolveTableCopyPlan: resolveTableCopyPlan,
    updateSelectionAfterRecordDeletion: updateSelectionAfterRecordDeletion,
  };

  function init() {
    records = loadRecords();
    setActiveTab(TABS.SCAN);
    renderRecords();
    resetScanStats("idle");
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
