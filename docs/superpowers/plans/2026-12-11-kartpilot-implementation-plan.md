# KartPilot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build KartPilot — a personal native iOS (3rd-party sideload `.ipa`) credit card screenshot reader & payment planner powered 100% by the user's self-hosted Raspberry Pi 4 server with zero-click SHA-256 delta live hot-updates (plus a companion Web/PWA shell, zero Android/APK).

**Architecture:** A monorepo containing (1) a self-hosted ARM64-friendly Python 3.12 FastAPI + SQLite WAL server (`server/`) serving RFC 7233 HTTP Range patch packages, `no-store` manifests, WebSocket/SSE `UPDATE_AVAILABLE` events, OpenCV + RapidOCR dual-engine 4-bank screenshot reading, and kuruş-exact financial planning; (2) an iOS-only React Native (Expo CNG) native app (`app/`) with Swift `SelfHostedPatcherModule` (`ApplicationSupport` + `isExcludedFromBackup = true` + HTTP Range + CryptoKit SHA-256 + 5s Boot Watchdog rollback + SwiftUI `.ultraThinMaterial` Patcher overlay holding `"✨ Güncelleme Tamamlandı!"` for 2000ms) and Swift `AppleVisionOCRModule` plus shared hot-updatable TS 4-bank parser & offline sync queue; (3) a companion Web/PWA shell (`web-shell/`) using OPFS + IndexedDB fallback + Service Worker; and (4) a Windows-native one-command `scripts/publish.mjs` publisher plus `.github/workflows/build-ios-ipa.yml` unsigned `.ipa` builder.

**Tech Stack:** Python 3.12, FastAPI, Uvicorn, SQLite (WAL), OpenCV (`opencv-python-headless`), RapidOCR (`rapidocr-onnxruntime`), Pillow, Pytest; TypeScript 5, React Native 0.76 + Expo SDK 52 (iOS-only), Swift 5.9 (SwiftUI, CryptoKit, Vision, URLSession), Vite 6, React Native Web, Vitest; Node.js 24.

**Spec:** `docs/superpowers/specs/2026-12-11-kartpilot-design.md`

## Global Constraints
- Zero Android / `.apk` code, folders, manifest platforms, or build targets anywhere in the repo (`platforms` strictly `ios` and `web`).
- Zero third-party cloud services (no OpenAI/Google Vision API, no Firebase, no Expo EAS cloud services, no external push servers).
- Raspberry Pi 4 ARM64 compatibility: use `rapidocr-onnxruntime` + `opencv-python-headless` + SQLite WAL mode; never persist raw uploaded screenshots to disk by default.
- Calibrated first-class parsers and card themes for the 4 exact banks: `denizbank` (MobilDeniz), `ziraat` (Ziraat Mobil / Bankkart), `isbank` (İşCep / Maximum Mobil), `garanti` (Garanti BBVA Mobil / BonusFlaş).
- All monetary values stored and computed in integer kuruş (`int` / `Decimal`, `14.250,75 TL` == `1425075`); `statements.currency TEXT NOT NULL DEFAULT 'TRY'`.
- All 6 Self-Hosted Live Patcher rules strictly enforced: tiny Base Shell, persistent local storage (`ApplicationSupport/LiveBundle/` with `isExcludedFromBackup = true` on iOS; `OPFS` with `IndexedDB` fallback on Web), 3-way detection (WebSocket + 5000ms `Cache-Control: no-store` polling + foreground/focus resume), SHA-256 delta + HTTP `Range: bytes=` resume, Glassmorphism Patcher UI showing `MB/MB`, `MB/s`, `%`, current filename and `"✨ Güncelleme Tamamlandı!"` with exact **2000ms** hold before fade-out hot-swap, and 5-second Boot Watchdog automatic rollback after 2 failed boots.
- Critical safety rule: NEVER read, edit, disable, or touch any existing Windows or Raspberry Pi OS startup files, Registry keys, Windows Services, or existing Pi projects; keep all generated scripts strictly inside `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot`.

## Review Focus
1. **Ziraat Bankkart Combo checking-balance trap:** A Ziraat screenshot containing `Vadesiz Hesap Bakiyesi 48.200,00 TL` alongside `Dönem Borcu 12.450,75 TL` must never assign `4820000` to card debt or limit — pinned by `test_ziraat_bankkart_ignores_vadesiz_and_bankkart_lira` (Task 3 & Task 5).
2. **Ambiguous Turkish number format & partial-payment re-scan double-counting:** Malformed/ambiguous strings (`14.250` with no decimal vs US `14,250.75`) must be flagged `needs_review` instead of silently coerced, and re-scanning a `Kalan Ekstre Borcu` screen when `paid_amount_kurus > 0` must reconcile without double-counting payments — pinned by `test_ambiguous_currency_flagged_for_review` (Task 3) and `test_rescan_remaining_debt_does_not_double_count_payments` (Task 4).
3. **Mid-stream HTTP Range resume & 1-byte SHA-256 tamper rejection:** Resuming an interrupted package download via `Range: bytes=<offset>-` yields `206 Partial Content` and exact assembled bytes; tampering with 1 byte fails SHA-256 verification and leaves the active bundle untouched — pinned by `test_range_resume_and_416` (Task 2) and `test_tampered_download_rejected_and_active_preserved` (Task 8).
4. **Broken live bundle crash-loop rollback (Boot Watchdog):** Two consecutive boots of a new bundle that fail to call `markBundleHealthy()` within 5 seconds automatically revert `active.json` to `previousVersion` (or embedded shell) — pinned by `test_ios_patcher_watchdog_and_backup_exclusion_contracts` (Task 6).
5. **Web/PWA non-Secure-Context LAN HTTP fallback:** When served over plain `http://192.168.x.x:8420` from Raspberry Pi 4 (`isSecureContext === false`), `web-shell` skips OPFS/ServiceWorker cleanly without throwing, persists bundles in `IndexedDB`, and completes delta patch + 2000ms completion hold + hot-swap — pinned by `test_non_secure_context_falls_back_to_indexeddb` (Task 8).

---

## File Structure Map

| Area | Files | Responsibility |
|---|---|---|
| Root & CI | `package.json`, `.gitignore`, `scripts/publish.mjs`, `scripts/verify-e2e.mjs`, `.github/workflows/build-ios-ipa.yml` | Monorepo scripts, 1-command auto-publisher (iOS + Web only), E2E harness, one-time macOS unsigned `.ipa` CI |
| Server Core | `server/requirements.txt`, `server/Dockerfile`, `server/start-pi.sh`, `server/docs/kartpilot.service.example`, `server/app/config.py`, `server/app/database.py`, `server/app/auth.py`, `server/app/main.py` | Pi 4 ARM64 runtime config, SQLite WAL schema & idempotent sync table, PIN/Bearer/Publish token auth, FastAPI app wiring |
| Server Updates | `server/app/updates/range_stream.py`, `server/app/updates/hub.py`, `server/app/updates/router.py` | RFC 7233 HTTP Range `206` streaming, WebSocket + SSE `UPDATE_AVAILABLE` broadcast hub, `no-store` manifest & authenticated `/admin/publish` |
| Server OCR | `server/app/ocr/preprocessor.py`, `server/app/ocr/bank_profiles.py`, `server/app/ocr/bank_parser.py`, `server/app/ocr/validator.py`, `server/app/ocr/cropper.py`, `server/app/ocr/engine.py`, `server/app/ocr/router.py` | OpenCV dark/light preprocessing, 4-bank calibrated profiles, spatial Turkish parser, dual-engine + BDDK invariant validator, proof cropper, multi-screenshot fusion endpoint |
| Server Finance | `server/app/finance/calculator.py`, `server/app/finance/planner.py`, `server/app/finance/router.py` | Integer-kuruş BDDK minimum, interest+KKDF+BSMV simulator, best-card-today optimizer, budget allocator, cards/statements/payments/settings/sync API |
| iOS Native Shell | `app/app.config.ts`, `app/plugins/withSelfHostedPatcher.js`, `app/modules/self-hosted-patcher/ios/{PatcherModels,SelfHostedPatcherModule,PatcherOverlayView}.swift`, `app/modules/apple-vision-ocr/ios/AppleVisionOCRModule.swift` | Expo CNG iOS-only config, `AppDelegate` dynamic `bundleURL()` + Watchdog rollback, Swift `URLSession` Range + `CryptoKit` SHA-256 + `isExcludedFromBackup = true` + SwiftUI `.ultraThinMaterial` 2000ms Patcher overlay, native Apple Vision OCR |
| RN App Domain & UI | `app/src/domain/{types,bankProfiles,ocrParser,validator,financeEngine}.ts`, `app/src/services/{apiClient,offlineStore,notifications}.ts`, `app/src/shell/{UpdateWatcher,PatcherBridge}.ts`, `app/src/theme/tokens.ts`, `app/src/components/{BankCardView,CropProofCard,PatcherModal}.tsx`, `app/src/screens/{Dashboard,Cards,Scan,Plan,Settings}Screen.tsx`, `app/src/App.tsx` | Hot-updatable TS 4-bank parser & finance mirror, offline mutation queue, 3-way live update detector, native iOS dark/light UI with 4 bank themes & Crop-Proof Gate |
| Web/PWA Shell | `web-shell/index.html`, `web-shell/public/{sw.js,manifest.webmanifest}`, `web-shell/src/{storage,downloader,patcher,patcher-ui,main}.ts`, `web-shell/src/patcher.css` | OPFS + IndexedDB LAN-safe persistent storage, resumable Range + Web Crypto SHA-256 delta loader, 3-way detector, zero-F5 hot-swap, 2000ms glassmorphism Patcher UI |

---

### Task 1: Project Skeleton, Git Init, Auth & SQLite WAL Database Core (`server/`)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\.gitignore`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\package.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\requirements.txt`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\__init__.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\config.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\database.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\auth.py`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\tests\test_database_and_auth.py`

**Interfaces:**
- Consumes: Python 3.12 stdlib (`sqlite3`, `secrets`, `pathlib`, `json`, `hashlib`), `fastapi`, `pydantic`.
- Produces:
  - `Settings` dataclass & `load_settings(data_dir: Path | None = None) -> Settings` in `server/app/config.py` (fields: `host`, `port=8420`, `data_dir`, `db_path`, `updates_dir`, `app_token`, `publish_secret`, `pin_hash`).
  - `Database(db_path: Path)` in `server/app/database.py` with `init_schema() -> None`, `connect() -> sqlite3.Connection` (WAL + `foreign_keys=ON` + `busy_timeout=5000`), `get_setting(key: str, default: Any) -> Any`, `set_setting(key: str, value: Any) -> None`.
  - Schema tables: `cards`, `statements` (including `currency TEXT NOT NULL DEFAULT 'TRY'`, `statement_debt_kurus`, `remaining_statement_debt_kurus`, `min_payment_kurus`, `remaining_min_payment_kurus`, `unbilled_spending_kurus`, `paid_amount_kurus`), `payments`, `settings`, `sync_mutations` (`client_mutation_id TEXT PRIMARY KEY`).
  - `require_app_auth`, `require_publish_auth`, `verify_ws_token(token: str | None, settings: Settings) -> bool` in `server/app/auth.py`.

- [ ] **Step 1: Initialize git repo, `.gitignore`, root `package.json`, and `server/requirements.txt`**

Create `.gitignore` (ignoring `node_modules/`, `.venv/`, `__pycache__/`, `server/data/`, `dist/`, `.expo/`, `*.ipa`, `.env`), root `package.json` with scripts (`dev:server`, `publish`, `test:all`, `test:e2e`), and `server/requirements.txt` (`fastapi>=0.115`, `uvicorn[standard]>=0.32`, `python-multipart>=0.0.12`, `pydantic>=2.9`, `opencv-python-headless>=4.10`, `rapidocr-onnxruntime>=1.3`, `Pillow>=10.4`, `pytest>=8.3`, `httpx>=0.27`). Install Python deps into `server/.venv` (keeping host Python clean).

- [ ] **Step 2: Write the failing tests in `server/tests/test_database_and_auth.py`**

```python
def test_sqlite_wal_and_schema_initialized(tmp_path):
    db = Database(tmp_path / "kartpilot.db")
    db.init_schema()
    with db.connect() as conn:
        mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
        assert mode.lower() == "wal"
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"cards", "statements", "payments", "settings", "sync_mutations"}.issubset(tables)
        cols = {r[1] for r in conn.execute("PRAGMA table_info(statements)")}
        assert {"currency", "statement_debt_kurus", "remaining_statement_debt_kurus", "min_payment_kurus", "remaining_min_payment_kurus", "unbilled_spending_kurus", "paid_amount_kurus"}.issubset(cols)

def test_bootstrap_tokens_persisted_and_constant_time_verified(tmp_path):
    s1 = load_settings(data_dir=tmp_path)
    s2 = load_settings(data_dir=tmp_path)
    assert len(s1.app_token) >= 32
    assert len(s1.publish_secret) >= 32
    assert s1.app_token == s2.app_token
    assert verify_ws_token(s1.app_token, s1) is True
    assert verify_ws_token("wrong", s1) is False
```

- [ ] **Step 3: Run test to verify it fails**

Run: `server\.venv\Scripts\pytest server\tests\test_database_and_auth.py -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'app'`

- [ ] **Step 4: Implement `config.py`, `database.py`, and `auth.py`**

- `config.py`: `load_settings(data_dir: Path | None = None) -> Settings` reads env vars (`KARTPILOT_DATA_DIR`, `KARTPILOT_PORT`, `KARTPILOT_APP_TOKEN`, `KARTPILOT_PUBLISH_SECRET`) and auto-generates & persists missing secrets in `<data_dir>/secrets.json` (mode `0600` on POSIX) so Raspberry Pi 4 needs zero manual setup on first boot.
- `database.py`: `Database.init_schema()` enables `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;`, creates all 5 tables with indexes and seeds default `finance_rules` setting (`limit_threshold_kurus=5000000`, `low_tier_min_ratio=0.20`, `high_tier_min_ratio=0.40`, `contractual_monthly_rate=0.045`, `overdue_monthly_rate=0.048`, `kkdf_rate=0.15`, `bsmv_rate=0.15`).
- `auth.py`: Uses `secrets.compare_digest` for `X-Auth-Token` / `Authorization: Bearer` (`require_app_auth`), `X-Publish-Secret` (`require_publish_auth`), and `verify_ws_token(token, settings)`.

- [ ] **Step 5: Run tests to verify pass and commit**

Run: `server\.venv\Scripts\pytest server\tests\test_database_and_auth.py -v`
Expected: 2 PASSED.
Commit: `git add -A; git commit -m "feat(server): initialize kartpilot monorepo, sqlite wal schema, and auth"`

---

### Task 2: Self-Hosted Live Update & HTTP Range Streaming Server (`server/app/updates/`)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\updates\__init__.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\updates\range_stream.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\updates\hub.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\updates\router.py`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\tests\test_updates_server.py`

**Interfaces:**
- Consumes: `Settings` (`server/app/config.py`), `require_app_auth`, `require_publish_auth`, `verify_ws_token` (`server/app/auth.py`).
- Produces:
  - `parse_byte_range(range_header: str, file_size: int) -> tuple[int, int]` & `build_range_response(file_path: Path, range_header: str | None, media_type: str, sha256: str) -> Response` in `range_stream.py`.
  - `UpdateBroadcastHub` in `hub.py` with `connect_ws(ws)`, `disconnect_ws(ws)`, `subscribe_sse() -> AsyncIterator[str]`, `broadcast_update(version: str, build_number: int, release_hash: str) -> int`.
  - `create_updates_router(settings: Settings, hub: UpdateBroadcastHub) -> APIRouter` in `router.py` exposing:
    - `GET /updates/manifest.json` (`Cache-Control: no-store, no-cache, must-revalidate`, `Pragma: no-cache`)
    - `GET /updates/packages/sha256/{sha256}/{filename:path}` (HTTP Range `206 Partial Content`, `Accept-Ranges: bytes`, `X-Content-SHA256`)
    - `WS /updates/ws?token=<app_token>` (sends `CONNECTED` immediately, pushes `UPDATE_AVAILABLE` on publish)
    - `GET /updates/events?token=<app_token>` (SSE fallback stream)
    - `POST /admin/publish` (multipart/form-data: `manifest` JSON + optional changed binary `files[]`; verifies SHA-256 of every uploaded file; rejects any `android` platform key with HTTP 400; atomically writes `manifest.json` via temp file rename; broadcasts `UPDATE_AVAILABLE`).

- [ ] **Step 1: Write the failing tests in `server/tests/test_updates_server.py`**

Include tests:
- `test_manifest_returns_no_store_headers`: after publish, `GET /updates/manifest.json` returns `200`, `no-store` in `Cache-Control`, and `platforms` contains only `ios` / `web`.
- `test_publish_rejects_android_platform_and_sha256_mismatch`: payload containing `"android"` platform or mismatched file hash returns `400` and does NOT overwrite active manifest.
- `test_range_resume_and_416`: upload a 4096-byte package; fetch `Range: bytes=0-1023` (`206`, `Content-Range: bytes 0-1023/4096`), resume `Range: bytes=1024-` (`206`, `Content-Range: bytes 1024-4095/4096`), concatenate chunks and assert byte-exact equality + SHA-256 match; request `Range: bytes=99999-` and assert `416`.
- `test_websocket_receives_update_available_on_publish`: connect to `/updates/ws?token=<app_token>`, receive `CONNECTED`, call `POST /admin/publish`, assert WebSocket immediately receives `{"type": "UPDATE_AVAILABLE", "version": "1.0.1", ...}`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `server\.venv\Scripts\pytest server\tests\test_updates_server.py -v`
Expected: FAIL with `ModuleNotFoundError`

- [ ] **Step 3: Implement `range_stream.py`, `hub.py`, and `router.py`**

- `range_stream.py`: Streams in 64 KiB chunks (`StreamingResponse`) so 100 MB+ packages never blow Raspberry Pi 4 RAM; handles `bytes=start-end`, `bytes=start-`, and `bytes=-suffix`, returning `416` with `Content-Range: bytes */{file_size}` on invalid ranges.
- `hub.py`: Tracks connected WebSockets and SSE `asyncio.Queue` subscribers; prunes dead sockets cleanly during `broadcast_update`.
- `router.py`: Content-addressed blob directory `<updates_dir>/blobs/<sha256>`, checks `blob.exists()` for unchanged delta files listed in `manifest`, validates SHA-256 of uploaded files, rejects any `"android"` key in `platforms` or `.apk` path, atomically replaces `<updates_dir>/manifest.json`, and awaits `hub.broadcast_update(...)`.

- [ ] **Step 4: Run tests to verify pass and commit**

Run: `server\.venv\Scripts\pytest server\tests\test_updates_server.py -v`
Expected: 4 PASSED.
Commit: `git add server/app/updates server/tests/test_updates_server.py; git commit -m "feat(updates): add self-hosted range server, manifest, and realtime broadcast hub"`

---

### Task 3: 4-Bank Zero-Error Screenshot OCR, Preprocessing, Spatial Parser, BDDK Validator & Cropper (`server/app/ocr/`)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\__init__.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\preprocessor.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\bank_profiles.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\bank_parser.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\validator.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\cropper.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\engine.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\ocr\router.py`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\tests\test_ocr_pipeline.py`

**Interfaces:**
- Consumes: `Database` (`server/app/database.py`), `require_app_auth` (`server/app/auth.py`).
- Produces:
  - `OcrTextBlock(text: str, bbox: tuple[float, float, float, float], confidence: float, source_image_index: int = 0)` (normalized `0..1` coordinates `x, y, w, h`).
  - `preprocess_screenshot(image_bytes: bytes) -> PreprocessedImage` (`rgb_bgr`, `ocr_ready`, `is_dark_theme: bool`, `width: int`, `height: int`).
  - `BANK_PROFILES: dict[str, BankProfile]` for exact keys `"denizbank"`, `"ziraat"`, `"isbank"`, `"garanti"` (with priority labels, forbidden neighbor tokens, brand signature keywords, theme colors).
  - `parse_try_kurus(raw: str) -> ParsedAmount` (`kurus: int | None`, `ambiguous: bool`, `reason: str | None`) and `parse_tr_date(raw: str, ref_year: int) -> str | None` (`YYYY-MM-DD`).
  - `parse_bank_blocks(blocks: list[OcrTextBlock], hint_bank: str | None = None) -> ParsedCardStatement`.
  - `validate_extraction(primary: ParsedCardStatement, secondary: ParsedCardStatement | None, card_limit_kurus: int | None, finance_rules: dict) -> ValidationReport` (per-field status `"verified" | "needs_review" | "missing"`, exact messages, overall `zero_error_ready: bool`).
  - `crop_field_proofs(images_bytes: list[bytes], field_bboxes: dict[str, tuple[int, tuple[float, float, float, float]]]) -> dict[str, str]` (base64 data-URI PNG strips).
  - `create_ocr_router(db: Database, settings: Settings) -> APIRouter` exposing `POST /api/v1/ocr/analyze` (accepts 1+ multipart `images[]`, optional `card_id`, optional `hint_bank`, optional `ios_vision_blocks_json` for dual-engine cross-verification; never saves raw images to disk).

- [ ] **Step 1: Write the failing tests in `server/tests/test_ocr_pipeline.py`**

Include tests (using Pillow-rendered synthetic screenshots for real E2E OCR AND direct block tests):
- `test_parse_try_kurus_strict_and_ambiguous`: `parse_try_kurus("14.250,75 TL").kurus == 1425075`; `parse_try_kurus("0,00 ₺").kurus == 0`; `test_ambiguous_currency_flagged_for_review`: `parse_try_kurus("14,250.75").ambiguous is True` and `parse_try_kurus("14.250").ambiguous is True`.
- `test_ziraat_bankkart_ignores_vadesiz_and_bankkart_lira`: blocks containing `Ziraat Mobil`, `Vadesiz Hesap Bakiyesi` -> `48.200,00 TL`, `Bankkart Lira` -> `320,50 TL`, `Dönem Borcu` -> `12.450,75 TL`, `Asgari Ödeme Tutarı` -> `4.980,30 TL`, `Hesap Kesim Tarihi` -> `05.12.2026`, `Son Ödeme Tarihi` -> `15.12.2026`, `Kart Limiti` -> `80.000,00 TL` extracts `bank_key == "ziraat"`, `statement_debt_kurus == 1245075`, `min_payment_kurus == 498030`, and NEVER `4820000` or `32050`.
- `test_all_four_banks_profiles_and_dark_theme_ocr`: generates synthetic light & dark OLED Pillow screenshots for **Garanti BBVA**, **İş Bankası**, **DenizBank**, **Ziraat**, runs `preprocess_screenshot` + `RapidOcrEngine.recognize` + `parse_bank_blocks` + `crop_field_proofs`, asserts bank detection, exact amounts, dark-theme inversion detected on OLED dark screenshot, and non-empty base64 PNG crop proofs.
- `test_dual_engine_one_kurus_diff_triggers_needs_review`: Engine 1 reads `asgari=498030`, Engine 2 reads `asgari=498031` -> `validator.fields["min_payment_kurus"].status == "needs_review"` and `zero_error_ready is False`.
- `test_multi_screenshot_fusion_merges_limit_and_statement`: Image 0 (`Kart Özeti`: `Toplam Limit 100.000,00 TL`, `Kullanılabilir Limit 62.500,00 TL`) + Image 1 (`Ekstre Detayı`: `Ekstre Borcu 25.000,00 TL`, `Asgari Ödeme Tutarı 10.000,00 TL`, `Hesap Kesim Tarihi 01.12.2026`, `Son Ödeme Tarihi 11.12.2026`) fuses cleanly with BDDK 40% (`1000000 / 2500000 == 0.40`) verified!

- [ ] **Step 2: Run tests to verify they fail**

Run: `server\.venv\Scripts\pytest server\tests\test_ocr_pipeline.py -v`
Expected: FAIL with `ModuleNotFoundError`

- [ ] **Step 3: Implement `preprocessor.py`, `bank_profiles.py`, `bank_parser.py`, `validator.py`, `cropper.py`, `engine.py`, and `router.py`**

- `preprocessor.py`: Detects dark theme via median luminance `< 110`, inverts dark screenshots cleanly, applies 2x `INTER_LANCZOS4` upscale when width `< 1400`, and CLAHE on L-channel in LAB space.
- `bank_profiles.py`: Encodes exact Turkish label synonyms and forbidden neighbor sets for `denizbank`, `ziraat`, `isbank`, `garanti`.
- `bank_parser.py`: Matches labels to nearest value block on same horizontal row (`|dy| < 0.035`, `x_val > x_lbl`) or directly below (`0 < dy < 0.065`, overlapping `x`), rejecting forbidden neighbors (`Vadesiz Hesap Bakiyesi`, `Bankkart Lira`, `MaxiPuan`, `Bonus Bakiye`, `Bekleyen Provizyon`, `Taksitli Borç Toplamı`) and separating `statement_debt_kurus`, `remaining_statement_debt_kurus`, `min_payment_kurus`, `remaining_min_payment_kurus`, and `unbilled_spending_kurus`.
- `validator.py`: Enforces dual-engine exact equality, `0 <= min <= debt`, BDDK ratio tolerance (±2% or ±100 kuruş rounding), `7 <= (due - statement).days <= 15`, `available <= total`.
- `engine.py`: Lazy-loads `RapidOCR()` singleton so startup is instant and RAM stays low on Raspberry Pi 4.

- [ ] **Step 4: Run tests to verify pass and commit**

Run: `server\.venv\Scripts\pytest server\tests\test_ocr_pipeline.py -v`
Expected: All tests PASSED (including live RapidOCR on synthetic 4-bank screenshots!).
Commit: `git add server/app/ocr server/tests/test_ocr_pipeline.py; git commit -m "feat(ocr): implement 4-bank preprocessing, spatial parser, bddk validator, and proof cropper"`

---

### Task 4: Personal Finance Engine, Payment Planner, Partial-Payment Reconciliation & Sync API (`server/app/finance/` & `server/app/main.py`)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\finance\__init__.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\finance\calculator.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\finance\planner.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\finance\router.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\app\main.py`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\Dockerfile`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\start-pi.sh`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\docs\kartpilot.service.example`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\server\tests\test_finance_and_sync.py`

**Interfaces:**
- Consumes: `Database` (`database.py`), `Settings` (`config.py`), `require_app_auth` (`auth.py`), `create_updates_router` (`updates/router.py`), `create_ocr_router` (`ocr/router.py`).
- Produces:
  - `calculate_bddk_minimum_kurus(debt_kurus: int, total_limit_kurus: int, rules: dict) -> tuple[int, float]`
  - `simulate_monthly_interest_kurus(unpaid_principal_kurus: int, unpaid_min_kurus: int, monthly_contractual_rate: float, monthly_overdue_rate: float, kkdf_rate: float = 0.15, bsmv_rate: float = 0.15) -> InterestSimulation`
  - `recommend_best_card_today(cards: list[dict], today: date) -> list[CardGraceRanking]`
  - `generate_payment_plan(statements: list[dict], budget_kurus: int, strategy: Literal["avalanche", "snowball", "nearest_due"], rules: dict) -> PaymentPlanResult`
  - FastAPI `create_app(data_dir: Path | None = None) -> FastAPI` in `server/app/main.py` mounting `/health`, `/updates/*`, `/admin/publish`, `/api/v1/ocr/analyze`, `/api/v1/cards`, `/api/v1/statements`, `/api/v1/payments`, `/api/v1/plans/generate`, `/api/v1/settings`, `/api/v1/sync`.

- [ ] **Step 1: Write the failing tests in `server/tests/test_finance_and_sync.py`**

Include tests:
- `test_bddk_minimum_and_interest_simulation`: limit `40_000 TL` -> `20%`; limit `80_000 TL` -> `40%`; interest on `10_000 TL` unpaid principal at `4.5%` + `15% KKDF` + `15% BSMV` equals exact `58_500` kuruş (`585,00 TL`).
- `test_payment_planner_covers_all_minimums_first_then_strategy`: 3 cards across DenizBank/Ziraat/Garanti with tight budget covers all unpaid minimums by earliest due date first, allocates surplus by `avalanche` vs `snowball`, and flags `shortfall_kurus > 0` when budget < total minimums.
- `test_rescan_remaining_debt_does_not_double_count_payments`: create statement (`debt=2000000`, `min=800000`), log payment `500000`, then re-submit statement with `remaining_statement_debt_kurus=1500000` and `reconcile_mode="sync_remaining"` -> asserts `statement_debt_kurus == 2000000`, `paid_amount_kurus == 500000`, `remaining_debt == 1500000` (zero double-counting!).
- `test_idempotent_offline_sync_replays_once`: `POST /api/v1/sync` with same `client_mutation_id` twice creates only 1 payment and returns `already_applied=True` on second call.
- `test_best_card_today_ranks_longest_grace_period_first`: card whose cut-off was yesterday gets ~40 grace days and ranks #1 over card cutting off tomorrow (~11 days).

- [ ] **Step 2: Run tests to verify they fail**

Run: `server\.venv\Scripts\pytest server\tests\test_finance_and_sync.py -v`
Expected: FAIL with `ModuleNotFoundError`

- [ ] **Step 3: Implement `calculator.py`, `planner.py`, `router.py`, `main.py`, and Pi 4 packaging files**

- All arithmetic uses `Decimal` with `ROUND_HALF_UP` converted to integer kuruş.
- `Dockerfile` uses `python:3.12-slim` (multi-arch `linux/arm64` for Pi 4 + `linux/amd64`), installs `libglib2.0-0` + `libgl1` minimal OpenCV libs; `start-pi.sh` runs Uvicorn on `0.0.0.0:8420` cleanly inside the project folder without touching any OS startup files.

- [ ] **Step 4: Run full server pytest suite and commit**

Run: `server\.venv\Scripts\pytest server\tests -v`
Expected: All server tests PASSED.
Commit: `git add server/; git commit -m "feat(finance): add kurus calculator, payment planner, reconciliation, sync api, and pi4 packaging"`

---

### Task 5: Shared Domain Engine & Offline Sync Store (`app/src/domain/` & `app/src/services/`)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\package.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\tsconfig.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\vitest.config.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\domain\types.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\domain\bankProfiles.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\domain\ocrParser.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\domain\validator.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\domain\financeEngine.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\services\apiClient.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\services\offlineStore.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\services\notifications.ts`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\domain\__tests__\domain.test.ts`

**Interfaces:**
- Consumes: Server REST contract (`/api/v1/*`, `/updates/manifest.json`) defined in Tasks 2–4.
- Produces:
  - Shared TS types matching server Pydantic/SQLite fields (`BankKey = 'denizbank' | 'ziraat' | 'isbank' | 'garanti'`, `Card`, `Statement`, `OcrAnalysisResponse`, `PaymentPlanResult`, `UpdateManifest`, `PatcherProgressSnapshot`).
  - `parseTryKurus(raw: string)`, `parseTrDate(raw: string, refYear?: number)`, `parseBankBlocks(blocks, hintBank?)`, `validateExtraction(primary, secondary, cardLimitKurus, rules)`.
  - `formatTryKurus(kurus: number): string`, `calculateBddkMinimumKurus(...)`, `simulateMonthlyInterestKurus(...)`, `recommendBestCardToday(...)`, `generatePaymentPlan(...)`.
  - `KartPilotApiClient` (with Pi 4 URL, `X-Auth-Token`, multi-image FormData upload + Apple Vision blocks attachment) and `OfflineSyncStore` (local snapshot cache + `enqueueMutation(mutation)` with UUID `client_mutation_id` + `flushQueue(client)`).
  - `scheduleDueDateReminders(statements, cards)` wrapping `expo-notifications` (graceful no-op on Web).

- [ ] **Step 1: Scaffold `app/package.json`, `tsconfig.json`, `vitest.config.ts`, and install dependencies**

Install React 18, React Native 0.76, Expo 52 (iOS-only packages: `expo-haptics`, `expo-image-picker`, `expo-notifications`, `expo-local-authentication`, `expo-secure-store`, `@react-native-async-storage/async-storage`, `react-native-safe-area-context`), plus `react-native-web`, `vite`, `@vitejs/plugin-react`, `vitest`, `typescript`. Verify zero Android packages are configured.

- [ ] **Step 2: Write the failing Vitest suite in `app/src/domain/__tests__/domain.test.ts`**

Test:
- `test_ziraat_bankkart_ignores_vadesiz_and_bankkart_lira` (exact parity with Task 3 Python parser!)
- `test_all_four_banks_offline_apple_vision_parsing` (DenizBank, Ziraat, İş Bankası, Garanti BBVA)
- `test_bddk_interest_and_budget_planner_parity` (exact integer-kuruş match with Task 4: `10_000 TL` at `4.5%` + `15% KKDF` + `15% BSMV` == `58500` kuruş)
- `test_offline_sync_queue_flushes_idempotently` (queues 2 mutations offline, flushes cleanly when mock API recovers, drops applied items while retaining failed ones).

- [ ] **Step 3: Run tests to verify failure**

Run: `npm --prefix app test`
Expected: FAIL with missing modules.

- [ ] **Step 4: Implement `domain/*` and `services/*`**

Keep 100% behavioral parity between TS `ocrParser.ts`/`validator.ts`/`financeEngine.ts` and Python `bank_parser.py`/`validator.py`/`calculator.py`/`planner.py`.

- [ ] **Step 5: Run Vitest + TypeScript check and commit**

Run: `npm --prefix app test; npm --prefix app run typecheck`
Expected: All tests PASSED, 0 TypeScript errors.
Commit: `git add app/; git commit -m "feat(domain): add hot-updatable 4-bank ts parser, kurus finance engine, and offline sync queue"`

---

### Task 6: Native iOS Base Shell Modules (Swift Patcher, SwiftUI Glassmorphism Overlay, Apple Vision OCR, Expo Config Plugin & GitHub Actions `.ipa` Builder)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\app.config.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\plugins\withSelfHostedPatcher.js`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\self-hosted-patcher\expo-module.config.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\self-hosted-patcher\SelfHostedPatcher.podspec`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\self-hosted-patcher\ios\PatcherModels.swift`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\self-hosted-patcher\ios\PatcherOverlayView.swift`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\self-hosted-patcher\ios\SelfHostedPatcherModule.swift`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\apple-vision-ocr\expo-module.config.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\apple-vision-ocr\AppleVisionOCR.podspec`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\modules\apple-vision-ocr\ios\AppleVisionOCRModule.swift`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\.github\workflows\build-ios-ipa.yml`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\shell\__tests__\nativeContracts.test.ts`

**Interfaces:**
- Consumes: `UpdateManifest` JSON format from Task 2 (`/updates/manifest.json`, `/updates/packages/sha256/...`).
- Produces:
  - Expo Native Module `SelfHostedPatcher`:
    - `getServerConfig() -> { serverUrl, authToken, currentVersion, buildNumber, rolledBackFrom }`
    - `setServerConfig(serverUrl: string, authToken: string)` (persists in `UserDefaults`)
    - `checkAndApplyUpdate(force?: boolean) -> Promise<{ updated: boolean, version: string }>`
    - `markBundleHealthy()` (cancels 5-second Boot Watchdog)
    - `rollbackToPrevious() -> Promise<boolean>`
    - Native Events: `onPatcherProgress` (`PatcherProgressSnapshot`)
  - Expo Native Module `AppleVisionOCR`:
    - `recognizeImage(localUri: string) -> Promise<{ blocks: OcrTextBlock[], width: number, height: number }>`
    - `cropRegion(localUri: string, bbox: { x, y, w, h }) -> Promise<string>` (base64 PNG)
  - `AppDelegate` Swift/ObjC patch via `withSelfHostedPatcher.js` resolving `bundleURL()` from `ApplicationSupport/LiveBundle/active.json` with 2-strike Boot Watchdog rollback.

- [ ] **Step 1: Write the failing contract test `app/src/shell/__tests__/nativeContracts.test.ts`**

Verify:
- `test_app_config_is_strictly_ios_only`: `app.config.ts` exports `ios` block (`bundleIdentifier`, `infoPlist.NSAllowsLocalNetworking === true`, `NSLocalNetworkUsageDescription`, `NSPhotoLibraryUsageDescription`, `NSFaceIDUsageDescription`), and has NO `android` key.
- `test_ios_patcher_watchdog_and_backup_exclusion_contracts`: validates `SelfHostedPatcherModule.swift` contains `isExcludedFromBackup = true`, `Range`, `bytes=`, `SHA256`, `markBundleHealthy`, 2-strike rollback to `previousVersion`, `RCTTriggerReloadCommandListeners`, `ApplicationSupport`; validates `PatcherOverlayView.swift` contains `.ultraThinMaterial`, `"✨ Güncelleme Tamamlandı!"`, and exact `2.0`s (`2_000_000_000` ns) hold delay; validates `AppleVisionOCRModule.swift` contains `VNRecognizeTextRequest`, `.accurate`, `"tr-TR"`; validates `.github/workflows/build-ios-ipa.yml` runs on `macos-latest`, executes `expo prebuild --platform ios`, builds unsigned `.ipa`, and contains zero Android steps.

- [ ] **Step 2: Run test to verify failure**

Run: `npm --prefix app test -- nativeContracts`
Expected: FAIL with missing files.

- [ ] **Step 3: Implement native Swift modules, `app.config.ts`, `withSelfHostedPatcher.js`, and `.github/workflows/build-ios-ipa.yml`**

Ensure every Swift file uses strict Swift 5.9 concurrency/memory safety, streaming `URLSessionDownloadTask` / `URLSessionDataTask` with `Range: bytes=<existingSize>-`, incremental `CryptoKit.SHA256`, atomic file replace (`FileManager.replaceItemAt`), `UIWindow` top-level `UIHostingController(rootView: PatcherOverlayView(...))`, exact `2.0` second completion pause before smooth opacity fade-out + `RCTTriggerReloadCommandListeners("SelfHostedHotUpdate")`, and clean fallback if first launch has no active bundle yet.

- [ ] **Step 4: Run tests and commit**

Run: `npm --prefix app test`
Expected: All tests PASSED.
Commit: `git add app/ .github/; git commit -m "feat(ios): add native swift self-hosted patcher, apple vision ocr, watchdog rollback, and ipa ci"`

---

### Task 7: Native iOS React Native Application UI & 3-Way Live Update Detector (`app/src/`)

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\index.js`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\index.web.html`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\vite.web.config.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\metro.config.js`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\shell\UpdateWatcher.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\shell\PatcherBridge.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\theme\tokens.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\components\BankCardView.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\components\CropProofCard.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\components\PatcherModal.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\screens\DashboardScreen.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\screens\CardsScreen.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\screens\ScanScreen.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\screens\PlanScreen.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\screens\SettingsScreen.tsx`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\App.tsx`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\app\src\shell\__tests__\updateWatcher.test.ts`

**Interfaces:**
- Consumes: `domain/*`, `services/*` (Task 5), Native `SelfHostedPatcher` & `AppleVisionOCR` (Task 6).
- Produces:
  - `UpdateWatcher` class implementing all 3 live triggers (WebSocket with exponential backoff 1s→15s, 5000ms `Cache-Control: no-store` polling on `/updates/manifest.json?t=<ts>`, and `AppState` `active` / `visibilitychange` / `window.focus`) with single-flight mutex.
  - Complete native iOS 5-tab/modal application (`Özet`, `Kartlarım`, `Tara`, `Ödeme Planı`, `Ayarlar`) with iOS OLED Dark/Light themes, 4 distinct bank card palettes (DenizBank, Ziraat, İş Bankası, Garanti BBVA), haptics, Crop-Proof Verification Screen with partial-payment reconciliation, FaceID lock toggle, and local notification scheduling.
  - Build outputs: `npm --prefix app run build:ios-bundle` (`dist-ios/main.ios.jsbundle` + `dist-ios/assets/`) and `npm --prefix app run build:web` (`dist-web/`).

- [ ] **Step 1: Write failing tests in `app/src/shell/__tests__/updateWatcher.test.ts`**

Test:
- `test_polls_every_5000ms_with_no_store_and_timestamp`: fake timers verify `/updates/manifest.json?t=` is called every `5000ms` with `cache: 'no-store'` and `Cache-Control: no-store`.
- `test_ws_update_available_and_foreground_trigger_deduplicated_by_mutex`: simultaneous WebSocket `UPDATE_AVAILABLE` + foreground resume triggers only 1 single-flight update check; reconnects with exponential backoff when socket drops.

- [ ] **Step 2: Run test to verify failure**

Run: `npm --prefix app test -- updateWatcher`
Expected: FAIL with missing module.

- [ ] **Step 3: Implement `UpdateWatcher.ts`, `PatcherBridge.ts`, theme, components, and all 5 screens + `App.tsx`**

- On clean mount, `App.tsx` calls `PatcherBridge.markBundleHealthy()`, initializes offline cache + Pi 4 sync flush, starts `UpdateWatcher`, and schedules native iOS due-date notifications.
- `ScanScreen.tsx` supports picking 1 or multiple screenshots, optional card pre-selection, dual-engine online analysis (iOS Apple Vision + Pi 4 RapidOCR) or offline Apple Vision single-engine analysis, displays `CropProofCard` beside every extracted field with `✓ Doğrulandı` / `⚠ Kontrol Et`, and shows explicit reconciliation options if the selected card/period already has `paid_amount_kurus > 0`.

- [ ] **Step 4: Run tests, typecheck, iOS Metro bundle build, and Web bundle build, then commit**

Run: `npm --prefix app test; npm --prefix app run typecheck; npm --prefix app run build:web; npm --prefix app run build:ios-bundle`
Expected: All tests PASSED, 0 TS errors, `app/dist-web/index.html` and `app/dist-ios/main.ios.jsbundle` produced cleanly on Windows!
Commit: `git add app/; git commit -m "feat(app): build native ios ui, 4-bank screens, crop-proof scanner, and 3-way live watcher"`

---

### Task 8: Companion Web/PWA Base Shell (`web-shell/`) with OPFS/IndexedDB, Service Worker, Range Loader & 2000ms Glassmorphism Patcher UI

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\package.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\tsconfig.json`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\vite.config.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\index.html`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\public\manifest.webmanifest`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\public\sw.js`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\storage.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\downloader.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\patcher-ui.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\patcher.css`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\patcher.ts`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\main.ts`
- Test: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\web-shell\src\__tests__\webPatcher.test.ts`

**Interfaces:**
- Consumes: Server `/updates/manifest.json`, `/updates/packages/sha256/...`, `/updates/ws`, `/updates/events` (Task 2); built Web payload from `app/dist-web/` (Task 7).
- Produces:
  - `PersistentFileStore` (`storage.ts`): auto-selects `OPFS` when `window.isSecureContext && navigator.storage?.getDirectory`, otherwise falls back cleanly to `IndexedDB` (LAN `http://<pi-ip>` safe!).
  - `ResumableRangeDownloader` (`downloader.ts`): computes Web Crypto SHA-256, resumes partial `.part` blobs via `Range: bytes=<offset>-`, discards and throws on 1-byte SHA-256 mismatch.
  - `WebPatcherEngine` (`patcher.ts`): 3-way detector (WS + 5s `no-store` poll + `visibilitychange`/`window.focus`), delta diffing, exact `2000ms` completion hold displaying `"✨ Güncelleme Tamamlandı!"`, smooth fade-out, and zero-F5 live Hot-Swap mounting the updated payload from local OPFS/IndexedDB storage!

- [ ] **Step 1: Scaffold `web-shell/package.json` and install dependencies**

Install `vite`, `typescript`, `vitest`, `fake-indexeddb`, `jsdom`.

- [ ] **Step 2: Write the failing tests in `web-shell/src/__tests__/webPatcher.test.ts`**

Test:
- `test_non_secure_context_falls_back_to_indexeddb`: simulates `isSecureContext = false` (Pi 4 LAN HTTP) with no `navigator.storage.getDirectory`; asserts `createPersistentStore()` selects `indexeddb`, persists and reads binary files cleanly without throwing.
- `test_tampered_download_rejected_and_active_preserved`: mock server serves 2-chunk HTTP Range download; corrupting 1 byte causes SHA-256 mismatch error, discards partial, and leaves previously committed `activeManifest` intact.
- `test_completion_overlay_holds_exact_2000ms_before_hotswap`: verifies `"✨ Güncelleme Tamamlandı!"` renders at 100%, remains visible at `t + 1900ms`, and fades out + triggers zero-F5 hot-swap right after `2000ms`.

- [ ] **Step 3: Run tests to verify failure**

Run: `npm --prefix web-shell test`
Expected: FAIL with missing modules.

- [ ] **Step 4: Implement `storage.ts`, `downloader.ts`, `patcher-ui.ts`, `patcher.css`, `patcher.ts`, `sw.js`, and `main.ts`**

Ensure `patcher.css` implements rich glassmorphism (`backdrop-filter: blur(24px)`), animated luminous gradient progress bar, live `MB / MB`, `MB/s`, `%`, active filename, Pi 4 URL/Token quick-config modal, and zero-F5 module/DOM hot-swap.

- [ ] **Step 5: Run tests, typecheck, production build, and commit**

Run: `npm --prefix web-shell test; npm --prefix web-shell run typecheck; npm --prefix web-shell run build`
Expected: All tests PASSED, 0 TS errors, `web-shell/dist/` built cleanly.
Commit: `git add web-shell/; git commit -m "feat(web-shell): add opfs/indexeddb shell, range delta loader, and 2000ms glassmorphism patcher"`

---

### Task 9: One-Command Auto-Publisher CLI (`scripts/publish.mjs`) & Full End-to-End Verification Suite

**Files:**
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\scripts\publish.mjs`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\scripts\verify-e2e.mjs`
- Create: `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot\README.md`

**Interfaces:**
- Consumes: `app` build scripts (`build:ios-bundle`, `build:web`), Server `/updates/manifest.json` & `POST /admin/publish` (Task 2), Server OCR & Finance APIs (Tasks 3–4).
- Produces:
  - `npm run publish -- [--server http://<pi-ip>:8420] [--secret <publish-secret>] [--bump patch|minor|major] [--notes "..."] [--skip-build]`:
    1. Builds `app` iOS bundle (`main.ios.jsbundle` + `assets/`) AND Web bundle (`dist-web/`) on Windows.
    2. Recursively hashes every file (`SHA-256`) and exact byte size; verifies zero `android`/`.apk` files exist.
    3. Fetches current server manifest (if any), bumps version + `buildNumber`, computes **delta-only** file list (files whose `sha256` is not already present on server).
    4. Uploads ONLY changed/new files + new `manifest.json` to `POST /admin/publish`, triggering immediate `UPDATE_AVAILABLE` broadcast to all connected iPhones & browsers!
  - `scripts/verify-e2e.mjs` (`npm run test:e2e`): comprehensive real-server integration test verifying all 6 live-patcher rules + 4-bank OCR + Ziraat trap + payment planning end-to-end!

- [ ] **Step 1: Implement `scripts/publish.mjs` and `scripts/verify-e2e.mjs`**

- `publish.mjs`: Supports reading default server URL & publish secret from `.kartpilot-publish.json` or env (`KARTPILOT_SERVER_URL`, `KARTPILOT_PUBLISH_SECRET`) or CLI flags; prints clear table of total files, delta uploaded files, saved bandwidth MB, new version, and broadcast client count.
- `verify-e2e.mjs`: Spawns real Python FastAPI server on an ephemeral local port with a temp data dir -> runs `publish.mjs` v1.0.0 -> verifies `manifest.json` (`Cache-Control: no-store`, `ios` + `web` platforms only, zero `android`) -> verifies HTTP Range `206` split-chunk download & SHA-256 reassembly -> opens real WebSocket to `/updates/ws?token=...` -> modifies 1 asset & runs `publish.mjs` v1.0.1 -> asserts delta upload skipped unchanged files AND live WebSocket received `UPDATE_AVAILABLE` for `1.0.1` within 2 seconds -> generates real Pillow screenshots for **Garanti BBVA (dark)** and **Ziraat Bankkart (with Vadesiz trap)**, calls `POST /api/v1/ocr/analyze` -> verifies exact kuruş extraction + proof crops -> saves cards/statements -> generates budget payment plan -> tears down temp server cleanly!

- [ ] **Step 2: Write concise operator `README.md`**

Document exact commands for:
1. Running on Windows for local dev/testing.
2. Deploying to Raspberry Pi 4 (`server/start-pi.sh` or `docker compose` / `Dockerfile` ARM64 — explicitly noting zero host startup files modified).
3. One-time unsigned `.ipa` build via GitHub Actions `build-ios-ipa.yml` + 3rd-party sideload (Sideloadly / AltStore / ESign / Scarlet / Feather).
4. Day-to-day live hot-updates from Windows via `npm run publish -- --server http://<pi-ip>:8420 --secret <secret>`.

- [ ] **Step 3: Run the ENTIRE verification battery (Python Pytest + App Vitest + Web-Shell Vitest + Typechecks + Live E2E)**

Run:
- `server\.venv\Scripts\pytest server\tests -v`
- `npm --prefix app test; npm --prefix app run typecheck`
- `npm --prefix web-shell test; npm --prefix web-shell run typecheck`
- `node scripts/verify-e2e.mjs`
Expected: 100% PASS across every unit, contract, build, and end-to-end live-patcher + OCR + finance check!

- [ ] **Step 4: Final commit**

Commit: `git add scripts/ README.md package.json; git commit -m "feat(publish): add one-command auto-publisher, e2e verification suite, and pi4 docs"`
