(function () {
  "use strict";

  const STORAGE_KEY = "barcode_scanner_records_v1";
  // v1 で保存されていた旧デフォルト（自動スキャン）を初回のみリセットし、シャッターを新デフォルトとする
  const MODE_STORAGE_KEY = "barcode_scanner_mode_v2";
  const DEBOUNCE_MS = 2000;
  // 赤枠表示とシャッタープレビューの保持時間を統一し、両者が常に一致するようにする
  const DETECTION_HOLD_MS = 600;
  // 枠外・副次コード（オレンジ破線）の表示保持時間
  const SECONDARY_HOLD_MS = 350;
  // 検出有効期限の監視・オーバーレイ再描画のポーリング間隔
  const DETECTION_POLL_INTERVAL_MS = 80;
  // ネイティブ BarcodeDetector の1サイクル間隔（全フレーム＋中央強化クロップの2パスで合計最大10fps）
  const NATIVE_DETECT_CYCLE_MS = 200;
  // 処理時間が長い端末でもメインスレッドを塞がないための最小待機時間
  const NATIVE_DETECT_MIN_DELAY_MS = 25;
  // カメラ取得時の段階的解像度プロファイル（2560x1440 → 1920x1080 → 1280x720 → 解像度制約なし）
  const CAMERA_RESOLUTION_PROFILES = [
    { width: 2560, height: 1440 },
    { width: 1920, height: 1080 },
    { width: 1280, height: 720 },
    null,
  ];
  // 扁平コード向け強化検出パス（中央クロップ＋アップスケール）のパラメータ
  const ENHANCED_CROP_MIN_WIDTH_RATIO = 0.8;
  const ENHANCED_CROP_MAX_WIDTH_RATIO = 0.9;
  const ENHANCED_CROP_MIN_HEIGHT_RATIO = 0.3;
  const ENHANCED_CROP_MAX_HEIGHT_RATIO = 0.5;
  const ENHANCED_MAX_CANVAS_EDGE = 4096;

  const SCAN_MODES = {
    AUTO: "auto",
    SHUTTER: "shutter",
  };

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
  let activeBackend = null; // "native" | "html5-qrcode" | null
  let isScanning = false;
  let isTransitioning = false;
  let cameraUiState = "idle";
  let selectedCameraId = "";
  let scanMode = SCAN_MODES.SHUTTER;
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
  let nativeDetectTimer = null;
  let nativeDetectInFlight = false;
  let nativeConsecutiveErrors = 0;
  let nativeHasSucceeded = false;

  // トーチ（フラッシュライト）制御状態
  let torchSupported = false;
  let torchEnabled = false;
  let torchBusy = false;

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

  function mapBarcodeDetectorFormat(rawFormat) {
    if (!rawFormat) {
      return "UNKNOWN";
    }
    const key = String(rawFormat).toLowerCase();
    return BARCODE_DETECTOR_FORMAT_MAP[key] || String(rawFormat).toUpperCase();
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

  function syncOverlayLayout() {
    const canvas = elements.scannerOverlay;
    if (!canvas || cameraUiState !== "active") {
      overlayMetrics = null;
      clearOverlayCanvas();
      return null;
    }

    const canvasRect = canvas.getBoundingClientRect();
    const cssWidth = canvasRect.width;
    const cssHeight = canvasRect.height;
    if (cssWidth <= 0 || cssHeight <= 0) {
      return null;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const backingW = Math.max(1, Math.round(cssWidth * dpr));
    const backingH = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const video = getActiveVideoElement();
    const videoMetrics = getVideoContentMetrics(video, canvasRect);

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
      videoResizeObserver = new window.ResizeObserver(function () {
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

  function drawTargetOverlay(ctx, detection, metrics) {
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

    ctx.save();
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
      drawTargetOverlay(ctx, activeTarget, metrics);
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

      if (
        activeTargetDetection &&
        nowMs - activeTargetDetection.detectedAt > DETECTION_HOLD_MS
      ) {
        activeTargetDetection = null;
        changed = true;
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

    syncDetectionPolling();
    if (state === "active") {
      scheduleOverlaySync();
    } else {
      overlayMetrics = null;
      clearOverlayCanvas();
    }
    updateShutterUi();
    updateTorchUi();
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
    ensureAudioContext();

    // 赤枠で現在ハイライトされているコード（単一ソース）をそのまま登録する
    const active = getActiveTargetDetection();
    if (!active) {
      clearDetections();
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
      constraints.width = { ideal: resolutionProfile.width };
      constraints.height = { ideal: resolutionProfile.height };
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
      if (selectedCameraId) {
        selectedCameraId = "";
      }
      return stream;
    } catch (unconstrainedErr) {
      throw lastErr || unconstrainedErr;
    }
  }

  function applyBestEffortAutofocus(stream) {
    try {
      const tracks = stream ? stream.getVideoTracks() : [];
      const track = tracks[0];
      if (
        !track ||
        typeof track.getCapabilities !== "function" ||
        typeof track.applyConstraints !== "function"
      ) {
        return;
      }
      const caps = track.getCapabilities();
      if (caps && Array.isArray(caps.focusMode) && caps.focusMode.indexOf("continuous") !== -1) {
        track
          .applyConstraints({ advanced: [{ focusMode: "continuous" }] })
          .catch(function () {});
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

    const nextState = !torchEnabled;
    torchBusy = true;
    updateTorchUi();

    try {
      await track.applyConstraints({ advanced: [{ torch: nextState }] });
      torchEnabled = nextState;
    } catch (_err) {
      showScanFeedback(
        "info",
        "ライトを切り替えられませんでした",
        "この端末またはカメラではライト制御が制限されている可能性があります。"
      );
    } finally {
      torchBusy = false;
      updateTorchUi();
    }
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

  function stopNativeStreamResources() {
    if (nativeDetectTimer !== null) {
      clearTimeout(nativeDetectTimer);
      nativeDetectTimer = null;
    }
    const wasInFlight = nativeDetectInFlight;
    nativeDetectInFlight = false;
    nativeConsecutiveErrors = 0;
    nativeHasSucceeded = false;
    nativeUseCanvasSource = false;
    turnOffTorchBestEffort();
    resetTorchState();
    disconnectVideoResizeObserver();

    if (!wasInFlight) {
      if (nativeEnhancedCanvas) {
        nativeEnhancedCanvas.width = 0;
        nativeEnhancedCanvas.height = 0;
      }
      if (nativeOffscreenCanvas) {
        nativeOffscreenCanvas.width = 0;
        nativeOffscreenCanvas.height = 0;
      }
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

  function processNativeFrameDetections(barcodes, sourceWidth, sourceHeight) {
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
      return;
    }

    const nowMs = Date.now();
    const targetBox = metrics.targetBox;
    const targetCenterX = targetBox.x + targetBox.width / 2;
    const targetCenterY = targetBox.y + targetBox.height / 2;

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

        const candidate = {
          code: code,
          format: mapBarcodeDetectorFormat(raw.format),
          sourcePoints: extracted.points,
          isRealCorners: extracted.isRealCorners,
          sourceWidth: sourceWidth,
          sourceHeight: sourceHeight,
          crosshairHit: crosshairHit,
          distance: distance,
        };

        if (inTargetZone) {
          inZoneCandidates.push(candidate);
        } else {
          outOfZoneCandidates.push(candidate);
        }
      }
    }

    // 中央ターゲットゾーン内に複数コードがある場合は、
    // 中央の十字に直撃しているコード → 中央からの距離が最小のコード の優先順で1件を選択
    inZoneCandidates.sort(function (a, b) {
      if (a.crosshairHit !== b.crosshairHit) {
        return a.crosshairHit ? -1 : 1;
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

    secondaryDetections = nextSecondaries;

    if (winner) {
      activeTargetDetection = {
        code: winner.code,
        format: winner.format,
        detectedAt: nowMs,
        coordSpace: "video",
        sourcePoints: winner.sourcePoints,
        sourceWidth: sourceWidth,
        sourceHeight: sourceHeight,
        isRealCorners: winner.isRealCorners,
      };
      renderOverlay();
      updateShutterUi();

      if (scanMode === SCAN_MODES.AUTO) {
        registerCode(winner.code, winner.format, "camera");
      }
      return;
    }

    // 直前まで赤枠対象だったコードが枠外へ移動したことが確認できた場合は即座に解除する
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
  }

  function computeEnhancedCropRect(sourceW, sourceH, metrics) {
    if (sourceW <= 0 || sourceH <= 0) {
      return null;
    }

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

    // 低解像度時は強め（3倍）、中解像度は2.5倍、高解像度時は2倍へ拡大（GPUテクスチャ上限4096px内）
    let targetScale = 2.5;
    if (sw <= 640) {
      targetScale = 3.0;
    } else if (sw > 1000) {
      targetScale = 2.0;
    }
    const maxAllowedScale = Math.min(
      ENHANCED_MAX_CANVAS_EDGE / sw,
      ENHANCED_MAX_CANVAS_EDGE / sh
    );
    const scale = Math.max(1, Math.min(targetScale, maxAllowedScale));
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

  function drawEnhancedCropToCanvas(sourceElement, sourceW, sourceH, metrics) {
    const cropInfo = computeEnhancedCropRect(sourceW, sourceH, metrics);
    if (!cropInfo) {
      return null;
    }

    if (!nativeEnhancedCanvas) {
      nativeEnhancedCanvas = document.createElement("canvas");
      nativeEnhancedCtx = nativeEnhancedCanvas.getContext("2d");
    }
    if (!nativeEnhancedCtx) {
      return null;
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
      nativeEnhancedCtx.imageSmoothingQuality = "high";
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

    return cropInfo;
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

  function mergeNativePassDetections(fullBarcodes, enhancedBarcodes) {
    const merged = [];
    const fullSeenKeys = new Set();

    // 1. 全フレーム側を優先採用（同一ラベル上に同値コードが複数ある場合も保持）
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

    // 2. 全フレームで見つからなかったコード（扁平 Code 39 等）のみ強化パスから補完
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

    return merged;
  }

  function scheduleNextNativeDetect(sessionId, delayMs) {
    if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
      return;
    }
    const waitMs =
      typeof delayMs === "number" && Number.isFinite(delayMs)
        ? Math.max(NATIVE_DETECT_MIN_DELAY_MS, Math.round(delayMs))
        : NATIVE_DETECT_CYCLE_MS;
    nativeDetectTimer = setTimeout(function () {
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

    if (nativeDetectInFlight) {
      scheduleNextNativeDetect(sessionId);
      return;
    }

    const video = nativeVideoElement;
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      scheduleNextNativeDetect(sessionId);
      return;
    }

    nativeDetectInFlight = true;
    const stepStartMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    const sourceW = video.videoWidth;
    const sourceH = video.videoHeight;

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

      let detectInput = video;
      if (nativeUseCanvasSource) {
        if (!nativeOffscreenCanvas) {
          nativeOffscreenCanvas = document.createElement("canvas");
          nativeOffscreenCtx = nativeOffscreenCanvas.getContext("2d", {
            willReadFrequently: true,
          });
        }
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

      // 全フレームと同一タイミングのフレームから中央ターゲット領域を切り出し・拡大
      let enhancedCropInfo = null;
      try {
        enhancedCropInfo = drawEnhancedCropToCanvas(
          nativeUseCanvasSource ? nativeOffscreenCanvas : video,
          sourceW,
          sourceH,
          metrics
        );
      } catch (_cropErr) {
        enhancedCropInfo = null;
      }

      // パス1: 全フレーム検出
      const fullBarcodes = await nativeDetector.detect(detectInput);
      if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
        return;
      }

      // パス2: 扁平コード向け中央クロップ＋アップスケール強化検出
      let enhancedBarcodes = [];
      if (enhancedCropInfo && nativeEnhancedCanvas) {
        try {
          const rawEnhanced = await nativeDetector.detect(nativeEnhancedCanvas);
          if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
            return;
          }
          if (Array.isArray(rawEnhanced) && rawEnhanced.length > 0) {
            enhancedBarcodes = rawEnhanced
              .map(function (item) {
                return inverseTransformBarcodeFromCrop(item, enhancedCropInfo);
              })
              .filter(Boolean);
          }
        } catch (_enhancedErr) {
          // 強化パス固有の失敗時は全フレーム検出結果をそのまま生かす
          enhancedBarcodes = [];
        }
      }

      nativeConsecutiveErrors = 0;
      nativeHasSucceeded = true;
      const mergedBarcodes = mergeNativePassDetections(fullBarcodes, enhancedBarcodes);
      processNativeFrameDetections(mergedBarcodes, sourceW, sourceH);
    } catch (err) {
      if (sessionId !== scanSessionId || !isScanning || activeBackend !== "native") {
        return;
      }

      const errName = err && err.name ? String(err.name) : "";
      if (
        !nativeUseCanvasSource &&
        (errName === "NotSupportedError" || errName === "TypeError")
      ) {
        // video 直接入力に非対応な実装ではオフスクリーン canvas 経由に自動切替
        nativeUseCanvasSource = true;
      } else {
        nativeConsecutiveErrors += 1;
        if (!nativeHasSucceeded && nativeConsecutiveErrors >= 5) {
          // 実行時に BarcodeDetector が継続失敗する場合は html5-qrcode へ安全にフォールバック
          nativeDetectInFlight = false;
          fallbackFromNativeToHtml5Qrcode(sessionId);
          return;
        }
      }
    } finally {
      nativeDetectInFlight = false;
    }

    const stepEndMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    const elapsedMs = Math.max(0, stepEndMs - stepStartMs);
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

    try {
      await startHtml5QrcodeScanner(nextSession);
    } catch (err) {
      isScanning = false;
      activeBackend = null;
      updateCameraUiState("idle");
      const described = describeCameraError(err);
      showError(described.title, described.message);
    } finally {
      isTransitioning = false;
      if (isScanning) {
        syncOverlayLayout();
        syncTorchCapability();
        updateShutterUi();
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
    attachVideoResizeObserver(video);
    updateCameraUiState("active");
    syncOverlayLayout();
    syncTorchCapability();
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
      html5Qrcode = new window.Html5Qrcode("reader", {
        formatsToSupport: getSupportedFormats(),
        useBarCodeDetectorIfSupported: true,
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

  async function startHtml5QrcodeScanner(sessionId) {
    const scanner = getScannerInstance();
    const cameraTarget = selectedCameraId
      ? selectedCameraId
      : { facingMode: "environment" };
    const baseConstraint = selectedCameraId
      ? { deviceId: { exact: selectedCameraId } }
      : { facingMode: { ideal: "environment" } };

    // 段階的解像度フォールバック:
    // ideal 2560x1440 → 1920x1080 → 1280x720 → videoConstraintsなし（facingMode / deviceId のみ）
    const attempts = [
      {
        target: cameraTarget,
        config: getScanConfig(
          buildVideoConstraints(baseConstraint, CAMERA_RESOLUTION_PROFILES[0])
        ),
      },
      {
        target: cameraTarget,
        config: getScanConfig(
          buildVideoConstraints(baseConstraint, CAMERA_RESOLUTION_PROFILES[1])
        ),
      },
      {
        target: cameraTarget,
        config: getScanConfig(
          buildVideoConstraints(baseConstraint, CAMERA_RESOLUTION_PROFILES[2])
        ),
      },
      {
        target: cameraTarget,
        config: getScanConfig(null),
      },
    ];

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
          selectedCameraId = fallbackCam.id;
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
        if (selectedCameraId) {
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
    if (videoEl && videoEl.srcObject) {
      applyBestEffortAutofocus(videoEl.srcObject);
    }
    activeBackend = "html5-qrcode";
    isScanning = true;
    activeTargetDetection = null;
    secondaryDetections = [];
    attachVideoResizeObserver(videoEl);
    updateCameraUiState("active");
    syncOverlayLayout();
    syncTorchCapability();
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
      stopNativeStreamResources();
      resetTorchState();
      isScanning = false;
      activeBackend = null;
      activeTargetDetection = null;
      secondaryDetections = [];
      updateCameraUiState("idle");
      const described = describeCameraError(err);
      showError(described.title, described.message);
    } finally {
      isTransitioning = false;
      if (isScanning) {
        // isTransitioning 解除後にオーバーレイ・シャッター・トーチ状態を最終同期
        syncOverlayLayout();
        syncTorchCapability();
        updateShutterUi();
      }
    }
  }

  async function stopScanner() {
    if (!isScanning || isTransitioning) {
      return;
    }

    isTransitioning = true;
    scanSessionId += 1;
    activeTargetDetection = null;
    secondaryDetections = [];
    stopDetectionPolling();
    turnOffTorchBestEffort();
    resetTorchState();
    clearOverlayCanvas();
    updateShutterUi();
    elements.btnStop.disabled = true;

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
          // 停止時の軽微なエラーは無視してUIをリセット
        }
        try {
          html5Qrcode.clear();
        } catch (_clearErr) {
          // クリアエラーは無視
        }
      }
    } finally {
      isScanning = false;
      isTransitioning = false;
      activeTargetDetection = null;
      secondaryDetections = [];
      resetTorchState();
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

    if (elements.btnTorch) {
      elements.btnTorch.addEventListener("click", function () {
        toggleTorch();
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

    // 画面リサイズ・端末回転に追従して canvas サイズと座標変換を更新
    window.addEventListener("resize", scheduleOverlaySync);
    window.addEventListener("orientationchange", function () {
      scheduleOverlaySync();
      setTimeout(syncOverlayLayout, 250);
    });

    if (typeof window.ResizeObserver === "function" && elements.scannerViewport) {
      viewportResizeObserver = new window.ResizeObserver(function () {
        if (isScanning) {
          syncOverlayLayout();
        }
      });
      viewportResizeObserver.observe(elements.scannerViewport);
    }

    window.addEventListener("pagehide", function () {
      scanSessionId += 1;
      stopDetectionPolling();
      turnOffTorchBestEffort();
      resetTorchState();
      if (activeBackend === "native") {
        stopNativeStreamResources();
      } else if (isScanning && html5Qrcode) {
        disconnectVideoResizeObserver();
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
