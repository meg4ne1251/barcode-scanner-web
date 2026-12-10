(function () {
  "use strict";

  // Web Worker 内で同梱の vendor/zxing.min.js を読み込み、
  // 回転補正 [0, +10, -10, +20, -20]° + TRY_HARDER デコードをメインスレッド外で実行する。

  if (typeof globalThis === "undefined") {
    self.globalThis = self;
  }

  const DEFAULT_ROTATION_ANGLES = [0, 10, -10, 20, -20];
  // 回転余白の中間グレー輝度（#808080 と同値。二値化時の境界エッジノイズを抑制）
  const ROTATE_BG_LUMA = 128;
  // 直近ヒット角度の優先維持時間（同じ傾きを保っている間の再検出を高速化）
  const LAST_ANGLE_HINT_TTL_MS = 2000;

  let zxingReady = false;
  let zxingInitError = null;
  let Z = null;
  let reader = null;
  let hints = null;

  // 輝度バッファを再利用して GC 負荷を抑える
  let baseGrayBuffer = null;
  let rotatedGrayBuffer = null;

  // 直近に成功した回転角ヒント（セッション切替・期限切れでリセット）
  let lastHintSessionId = -1;
  let lastMatchedAngle = null;
  let lastMatchedAtMs = 0;

  function getNowPerfMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function initZxing() {
    try {
      // worker ファイル（vendor/zxing-worker.js）からの相対パスで同梱 UMD を読み込む
      importScripts("zxing.min.js");

      Z =
        self.ZXing ||
        (typeof globalThis !== "undefined" ? globalThis.ZXing : null);

      if (
        !Z ||
        typeof Z.MultiFormatReader !== "function" ||
        !Z.DecodeHintType ||
        !Z.BarcodeFormat ||
        typeof Z.PlanarYUVLuminanceSource !== "function" ||
        typeof Z.HybridBinarizer !== "function" ||
        typeof Z.BinaryBitmap !== "function"
      ) {
        zxingInitError = "ZXing API incomplete in worker";
        zxingReady = false;
        return false;
      }

      const F = Z.BarcodeFormat;
      const H = Z.DecodeHintType;
      const possibleFormats = [
        F.QR_CODE,
        F.EAN_13,
        F.EAN_8,
        F.CODE_128,
        F.CODE_39,
        F.UPC_A,
        F.UPC_E,
      ].filter(function (fmt) {
        return fmt !== undefined && fmt !== null;
      });

      hints = new Map();
      hints.set(H.TRY_HARDER, true);
      hints.set(H.POSSIBLE_FORMATS, possibleFormats);

      reader = new Z.MultiFormatReader();
      zxingReady = true;
      zxingInitError = null;
      return true;
    } catch (err) {
      zxingReady = false;
      reader = null;
      hints = null;
      zxingInitError =
        err && err.message
          ? String(err.message)
          : String(err || "Failed to initialize ZXing in worker");
      return false;
    }
  }

  function mapZxingFormatToBdFormat(zxingFormat) {
    const F = Z && Z.BarcodeFormat;
    if (F) {
      if (zxingFormat === F.QR_CODE) return "qr_code";
      if (zxingFormat === F.EAN_13) return "ean_13";
      if (zxingFormat === F.EAN_8) return "ean_8";
      if (zxingFormat === F.CODE_128) return "code_128";
      if (zxingFormat === F.CODE_39) return "code_39";
      if (zxingFormat === F.UPC_A) return "upc_a";
      if (zxingFormat === F.UPC_E) return "upc_e";
      const reverseName = F[zxingFormat];
      if (typeof reverseName === "string") {
        return reverseName.toLowerCase();
      }
    }
    return typeof zxingFormat === "string"
      ? zxingFormat.toLowerCase()
      : "unknown";
  }

  function extractResultPoints(result) {
    if (!result) {
      return [];
    }
    const rawPts =
      typeof result.getResultPoints === "function"
        ? result.getResultPoints()
        : result.resultPoints;
    if (!Array.isArray(rawPts) || rawPts.length === 0) {
      return [];
    }
    const pts = [];
    for (let i = 0; i < rawPts.length; i++) {
      const rp = rawPts[i];
      if (!rp) {
        continue;
      }
      const x = typeof rp.getX === "function" ? Number(rp.getX()) : Number(rp.x);
      const y = typeof rp.getY === "function" ? Number(rp.getY()) : Number(rp.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        pts.push({ x: x, y: y });
      }
    }
    return pts;
  }

  function rgbaToGray(rgba, width, height) {
    const pixelCount = width * height;
    if (!baseGrayBuffer || baseGrayBuffer.length < pixelCount) {
      baseGrayBuffer = new Uint8ClampedArray(pixelCount);
    }
    const gray =
      baseGrayBuffer.length === pixelCount
        ? baseGrayBuffer
        : baseGrayBuffer.subarray(0, pixelCount);

    for (let i = 0, p = 0; p < pixelCount; i += 4, p++) {
      // Rec.601 輝度近似: (306*R + 601*G + 117*B + 512) >> 10
      gray[p] = (306 * rgba[i] + 601 * rgba[i + 1] + 117 * rgba[i + 2] + 512) >> 10;
    }
    return gray;
  }

  // 中心回転（バイリニア補間・はみ出しを切らないキャンバス拡張・余白は中間グレー128）。
  // Canvas 2D の translate(rotW/2, rotH/2); rotate(rad); drawImage(src, -inW/2, -inH/2)
  // と幾何学的に同一の座標系になるため、メインスレッド側の inverseRotatePoint と完全整合する。
  function rotateGrayBilinear(srcGray, inW, inH, cosA, sinA) {
    const rotW = Math.max(1, Math.ceil(Math.abs(cosA) * inW + Math.abs(sinA) * inH));
    const rotH = Math.max(1, Math.ceil(Math.abs(sinA) * inW + Math.abs(cosA) * inH));
    const outCount = rotW * rotH;

    if (!rotatedGrayBuffer || rotatedGrayBuffer.length < outCount) {
      rotatedGrayBuffer = new Uint8ClampedArray(outCount);
    }
    const dst =
      rotatedGrayBuffer.length === outCount
        ? rotatedGrayBuffer
        : rotatedGrayBuffer.subarray(0, outCount);

    const halfInW = inW * 0.5;
    const halfInH = inH * 0.5;
    const halfRotW = rotW * 0.5;
    const halfRotH = rotH * 0.5;
    const maxX = inW - 1;
    const maxY = inH - 1;
    const startDx = 0.5 - halfRotW;
    let outIdx = 0;

    for (let ry = 0; ry < rotH; ry++) {
      const dy = ry + 0.5 - halfRotH;
      let xIn = halfInW + startDx * cosA + dy * sinA;
      let yIn = halfInH - startDx * sinA + dy * cosA;

      for (let rx = 0; rx < rotW; rx++) {
        if (xIn < 0 || xIn >= inW || yIn < 0 || yIn >= inH) {
          dst[outIdx++] = ROTATE_BG_LUMA;
        } else {
          let fx = xIn - 0.5;
          let fy = yIn - 0.5;
          if (fx < 0) {
            fx = 0;
          } else if (fx > maxX) {
            fx = maxX;
          }
          if (fy < 0) {
            fy = 0;
          } else if (fy > maxY) {
            fy = maxY;
          }

          const x0 = fx | 0;
          const y0 = fy | 0;
          const x1 = x0 < maxX ? x0 + 1 : maxX;
          const y1 = y0 < maxY ? y0 + 1 : maxY;
          const tx = fx - x0;
          const ty = fy - y0;
          const invTx = 1 - tx;
          const invTy = 1 - ty;

          const row0 = y0 * inW;
          const row1 = y1 * inW;
          const top = srcGray[row0 + x0] * invTx + srcGray[row0 + x1] * tx;
          const bot = srcGray[row1 + x0] * invTx + srcGray[row1 + x1] * tx;
          dst[outIdx++] = (top * invTy + bot * ty + 0.5) | 0;
        }
        xIn += cosA;
        yIn -= sinA;
      }
    }

    return { gray: dst, width: rotW, height: rotH };
  }

  function decodeGrayWithZxing(gray, width, height) {
    // PlanarYUVLuminanceSource は isRotateSupported()===false のため、
    // 90度回転副作用なしで指定角度の輝度配列をそのままデコードできる
    const luminanceSource = new Z.PlanarYUVLuminanceSource(
      gray,
      width,
      height,
      0,
      0,
      width,
      height,
      false
    );
    const binarizer = new Z.HybridBinarizer(luminanceSource);
    const bitmap = new Z.BinaryBitmap(binarizer);
    try {
      // 重要: hints は decode の第2引数で必ず渡す（setHints だけでは decode 時に上書きされる）
      return reader.decode(bitmap, hints);
    } finally {
      if (typeof reader.reset === "function") {
        reader.reset();
      }
    }
  }

  function buildOrderedAngles(requestedAngles, sessionId, nowMs) {
    const base =
      Array.isArray(requestedAngles) && requestedAngles.length > 0
        ? requestedAngles
        : DEFAULT_ROTATION_ANGLES;

    if (
      sessionId === lastHintSessionId &&
      lastMatchedAngle !== null &&
      nowMs - lastMatchedAtMs <= LAST_ANGLE_HINT_TTL_MS &&
      base.indexOf(lastMatchedAngle) > 0
    ) {
      const ordered = [lastMatchedAngle];
      for (let i = 0; i < base.length; i++) {
        if (base[i] !== lastMatchedAngle) {
          ordered.push(base[i]);
        }
      }
      return ordered;
    }

    return base;
  }

  function handleDecodeRequest(msg) {
    const requestId = msg.requestId;
    const sessionId = msg.sessionId;
    const t0 = getNowPerfMs();

    if (!zxingReady || !reader || !hints) {
      self.postMessage({
        type: "result",
        requestId: requestId,
        sessionId: sessionId,
        ok: false,
        found: false,
        error: zxingInitError || "ZXing not ready",
        durationMs: getNowPerfMs() - t0,
      });
      return;
    }

    const width = Number(msg.width) | 0;
    const height = Number(msg.height) | 0;
    const rgbaBuffer = msg.rgbaBuffer;
    const expectedBytes = width * height * 4;

    if (
      width <= 0 ||
      height <= 0 ||
      !rgbaBuffer ||
      rgbaBuffer.byteLength < expectedBytes
    ) {
      self.postMessage({
        type: "result",
        requestId: requestId,
        sessionId: sessionId,
        ok: false,
        found: false,
        error: "Invalid frame buffer",
        durationMs: getNowPerfMs() - t0,
      });
      return;
    }

    const rgba = new Uint8ClampedArray(rgbaBuffer, 0, expectedBytes);
    const baseGray = rgbaToGray(rgba, width, height);
    const nowMs = Date.now();
    const angles = buildOrderedAngles(msg.angles, sessionId, nowMs);
    let anglesTried = 0;

    for (let i = 0; i < angles.length; i++) {
      const angleDeg = Number(angles[i]) || 0;
      anglesTried += 1;

      let targetGray = baseGray;
      let rotW = width;
      let rotH = height;
      let cosA = 1;
      let sinA = 0;

      if (angleDeg !== 0) {
        const rad = (angleDeg * Math.PI) / 180;
        cosA = Math.cos(rad);
        sinA = Math.sin(rad);
        const rotated = rotateGrayBilinear(baseGray, width, height, cosA, sinA);
        targetGray = rotated.gray;
        rotW = rotated.width;
        rotH = rotated.height;
      }

      try {
        const result = decodeGrayWithZxing(targetGray, rotW, rotH);
        if (result) {
          const rawValue =
            typeof result.getText === "function"
              ? String(result.getText() || "").trim()
              : "";
          if (rawValue) {
            const zxingFormat =
              typeof result.getBarcodeFormat === "function"
                ? result.getBarcodeFormat()
                : null;
            const bdFormat = mapZxingFormatToBdFormat(zxingFormat);
            const resultPoints = extractResultPoints(result);

            lastHintSessionId = sessionId;
            lastMatchedAngle = angleDeg;
            lastMatchedAtMs = Date.now();

            self.postMessage({
              type: "result",
              requestId: requestId,
              sessionId: sessionId,
              ok: true,
              found: true,
              rawValue: rawValue,
              format: bdFormat,
              resultPoints: resultPoints,
              matchedAngle: angleDeg,
              cosA: cosA,
              sinA: sinA,
              rotW: rotW,
              rotH: rotH,
              inW: width,
              inH: height,
              anglesTried: anglesTried,
              durationMs: getNowPerfMs() - t0,
            });
            return;
          }
        }
      } catch (_decodeErr) {
        // NotFoundException 等の未検出例外は次の回転角へ
      }
    }

    self.postMessage({
      type: "result",
      requestId: requestId,
      sessionId: sessionId,
      ok: true,
      found: false,
      matchedAngle: null,
      anglesTried: anglesTried,
      durationMs: getNowPerfMs() - t0,
    });
  }

  self.onmessage = function (event) {
    const msg = event && event.data;
    if (!msg || typeof msg !== "object") {
      return;
    }

    if (msg.type === "decode") {
      try {
        handleDecodeRequest(msg);
      } catch (err) {
        self.postMessage({
          type: "result",
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          ok: false,
          found: false,
          error:
            err && err.message
              ? String(err.message)
              : String(err || "Worker decode exception"),
          durationMs: 0,
        });
      }
    } else if (msg.type === "reset") {
      lastHintSessionId = -1;
      lastMatchedAngle = null;
      lastMatchedAtMs = 0;
    }
  };

  initZxing();
  self.postMessage({
    type: "ready",
    ok: zxingReady,
    error: zxingInitError,
  });
})();
