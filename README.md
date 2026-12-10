# バーコード / QR スキャナー（Webアプリ）

スマートフォンのブラウザからカメラを使ってバーコード・QRコードを読み取り、一覧管理および CSV 出力ができるモバイルファーストのシングルページ Web アプリです。

外部 CDN や外部フォントに依存せず、`html5-qrcode` ライブラリをリポジトリ内（`vendor/`）に同梱しているため、ページ読み込み後はオフライン環境でも動作します。

## 主な機能

- **スマホカメラによるバーコード / QR スキャン**
  - ネイティブ `BarcodeDetector` API（対応ブラウザ）または `html5-qrcode` v2.3.8 を使用し、背面カメラ優先で読み取り（複数カメラがある端末では切り替え可能）
  - カメラの開始／停止ボタン
  - 読み取り成功時のバイブレーション（対応端末のみ）と WebAudio ビープ音（ON/OFF 切替可）
- **スキャンモード切替（シャッター／自動スキャン）**
  - **シャッター（デフォルト）**: 赤枠で認識・ロック中のコードをプレビュー表示し、シャッターボタンを押したタイミングで登録（対象コード未検出時はボタン無効）。プレビュー内容は常に赤枠のコードと一致します
  - **自動スキャン**: 中央ターゲット枠内で選択されたコードを即座に登録（枠外コードは登録しません）
  - 選択したモードは `localStorage`（`barcode_scanner_mode_v2`）に保存され、次回起動時も維持されます（旧デフォルトからの移行のため `v1` からキーを更新しています）
- **密集ラベル向けの中央狙い＆赤枠オーバーレイ表示**
  - AP の MAC アドレスシールなど複数バーコードが密集したラベルでも狙ったコードだけを読み取れるよう、スキャン対象領域を画面中央の小さめの枠に絞り、四隅ブラケット＋中央十字のレティクルを表示
  - カメラ映像上のオーバーレイ `<canvas>` に、現在スキャン対象として認識中のコードを**赤枠**（コード値ラベル付き）で表示。検出が途切れると約 600ms で自動消去されます
  - 中央ターゲット枠外や非選択のコードが映っている場合は**オレンジ破線**で区別表示します（`BarcodeDetector` 直接利用時）
- **重複スキャン防止**
  - 自動スキャン時の同一コード連続読み取りをデバウンス（2秒）
  - 既存リストに存在するコードを再度読み取った場合は警告を表示し、二重カウントしません（シャッターモードでも同様に重複警告を表示）
  - 重複検出された既存項目には一覧上で「重複」バッジを表示
- **手入力フォールバック**
  - カメラが使えない環境や印字がかすれたコードでも、手入力フォームからコードを追加可能
- **データ管理・永続化**
  - 読み取り結果はブラウザの `localStorage` に自動保存（リロードしても保持）
  - 個別削除、および確認ダイアログ付きの全件削除
- **CSV エクスポート**
  - Excel で文字化けしない BOM 付き UTF-8（CRLF）でダウンロード
- **分かりやすい日本語エラー表示**
  - HTTPS（セキュアコンテキスト）でない場合の案内、カメラ権限拒否、カメラ未検出などを日本語で説明

## 複数コード対策と赤枠表示の仕組み

本アプリではブラウザ環境に応じて以下の2方式を自動選択します（いずれもランタイムでの外部 CDN 通信は不要です）。

1. **ネイティブ `BarcodeDetector` API 直接利用（Android Chrome / macOS Chrome / Edge 等の対応ブラウザ）**
   - 必要な主要形式をサポートする環境では、`html5-qrcode` を介さずブラウザ標準の `BarcodeDetector.detect()` を映像ストリームへ直接適用し、**1フレーム内の複数コードを同時検出**します。
   - 検出された全コードの**実コーナーポイント（`cornerPoints`、欠落時は `boundingBox`）**を映像解像度座標（`videoWidth × videoHeight`）から表示サイズ座標へ正確に変換して描画します。
   - 中央ターゲット枠内（コード中心が枠内、または中央十字がコード領域内）のコードから**中央に最も近い1件**を赤枠で選択・対象化し、枠外および副次コードはオレンジ破線で区別表示します（枠外コードは自動モードでも登録しません）。
2. **`html5-qrcode` v2.3.8 フォールバック（iOS Safari / Firefox 等の非対応ブラウザ）**
   - `BarcodeDetector` API が利用できない、または必須形式を満たさない環境では、同梱の `vendor/html5-qrcode.min.js`（v2.3.8 / ZXing ベース）に自動フォールバックします。
   - `vendor/html5-qrcode.min.js`（v2.3.8）は1フレーム1結果のみを返し、内部の `BarcodeDetectorDelegate` / `ZXingHtml5QrcodeDecoder` いずれも座標情報（`cornerPoints` / `resultPoints` / `boundingBox`）を返却しない仕様のため、**中央寄りに絞った `qrbox` 切り抜き領域＋レティクル＋中央ターゲット枠の近似赤枠＋シャッター確認**の組み合わせで複数コード誤読を防ぎます。

## 対応バーコード形式

以下の形式に対応しています（ネイティブ `BarcodeDetector` API 直接利用時・`html5-qrcode` フォールバック時ともに全形式をサポート）。

- QR コード（`QR_CODE`）
- JAN / EAN-13（`EAN_13`）
- EAN-8（`EAN_8`）
- Code 128（`CODE_128`）
- Code 39（`CODE_39`）
- UPC-A（`UPC_A`）
- UPC-E（`UPC_E`）

## Docker Compose でのデプロイ手順

本アプリは Caddy で平文 HTTP（コンテナ内ポート `80`）のみを配信し、ホストの `8080` ポートに公開します（自動 HTTPS・リダイレクトは無効化済み）。  
既存の Cloudflare Tunnel からリバースプロキシする前提のため、`compose.yaml` には `cloudflared` や `TUNNEL_TOKEN` 等の環境変数は含めていません。

### 1. コンテナのビルドと起動

```bash
docker compose up -d --build
```

### 2. 稼働確認・ログ確認・停止

```bash
# コンテナの状態確認
docker compose ps

# ログ確認
docker compose logs -f

# 停止・削除
docker compose down
```

ローカルから配信確認する場合：

```bash
curl -I http://127.0.0.1:8080/
```

## Cloudflare Tunnel の設定とスマホからのアクセス

スマホブラウザでカメラ（`getUserMedia`）を使用するには **HTTPS（セキュアコンテキスト）** が必須です。  
既存の Cloudflare Tunnel に公開ホスト名を追加して、このアプリへルーティングしてください。

### Cloudflare Tunnel 側の設定

Cloudflare Zero Trust ダッシュボードの **Networks > Tunnels** から既存の Tunnel を開き、**Public Hostname** に以下を追加します。

- **Public Hostname**: 任意の公開ドメイン（例: `scanner.example.com`）
- **Service Type**: `HTTP`
- **URL（オリジン）**: `http://<VMのIP>:8080`（例: `http://192.168.1.50:8080`）

### スマホで開く URL の例

```text
https://scanner.example.com/
```

- **Cloudflare Tunnel が本物の HTTPS（TLS）を終端する**ため、スマホブラウザからそのままカメラを起動してバーコード・QR コードを読み取れます。
- ルーターのポート開放は不要です。外部公開時は必要に応じて Cloudflare Access 等で認証保護をかけて運用してください。

### LAN 内から HTTP で直接アクセスする場合の注意

LAN 内から `http://<VMのIP>:8080/` へ平文 HTTP で直接アクセスした場合、ブラウザのセキュリティ仕様によりセキュアコンテキストとみなされず、**カメラ機能（`getUserMedia`）が利用できません**（画面上部に「HTTPS接続が必要です」と表示されます）。

- 動作確認目的で画面表示・手入力・一覧管理・CSV エクスポートを試すことは可能です。
- スマホカメラを使う場合は、必ず Cloudflare Tunnel 経由の `https://...` URL からアクセスしてください（PC ブラウザから `http://localhost:8080/` で開く場合はローカル扱いとなりカメラ利用可能です）。

## CSV 出力形式

「CSV出力」ボタンを押すと、以下の形式でファイル（`barcode-scans-YYYYMMDD-HHMMSS.csv`）がダウンロードされます。

- **文字コード**: UTF-8（BOM 付き）
- **改行コード**: CRLF（`\r\n`）
- **列**: `timestamp,format,code`

出力例：

```csv
timestamp,format,code
2026-12-10 20:15:32,EAN_13,4901234567894
2026-12-10 20:15:45,QR_CODE,https://example.com/item/001
2026-12-10 20:16:10,MANUAL,ABC-12345
```

## オフライン動作について

- `vendor/html5-qrcode.min.js`（`html5-qrcode` v2.3.8）をリポジトリ内に同梱しています。
- 外部 CDN・外部フォント・外部アイコンへのリクエストは一切行いません。

## ファイル構成

```text
.
├── Caddyfile                 # Caddy設定（平文HTTP :80 のみ、自動HTTPS無効）
├── Dockerfile                # caddy:2-alpine ベースの配信イメージ
├── LICENSE                   # MIT License
├── README.md                 # 本ドキュメント
├── app.js                    # スキャン・重複制御・永続化・CSV出力ロジック
├── compose.yaml              # Docker Compose定義（8080:80 公開）
├── index.html                # シングルページHTML
├── style.css                 # モバイルファーストCSS
└── vendor/
    └── html5-qrcode.min.js   # html5-qrcode v2.3.8（同梱）
```

## ライセンス

本プロジェクトは [MIT License](./LICENSE) のもとで公開されています。  
同梱している `vendor/html5-qrcode.min.js`（[html5-qrcode](https://github.com/mebjas/html5-qrcode)）は Apache License 2.0 に基づいてライセンスされています。
