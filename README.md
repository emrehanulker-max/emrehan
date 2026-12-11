# KartPilot

Kişisel, kendi sunucunuzda barındırılan (**self-hosted Raspberry Pi 4**) kredi kartı ekran görüntüsü okuyucu, borç/ekstre mutabakatı ve ödeme planlayıcı kokpiti.

> **Platform Politikası:** Yalnızca **Native iOS (`.ipa`)** ve **Web/PWA (`web-shell`)** desteklenir. Android / `.apk` hedefi, derlemesi veya çıktısı kesinlikle bulunmaz.

---

## 1. Genel Mimari ve Öne Çıkanlar

- **Sunucu (`server/`):** Python 3.12 + FastAPI + SQLite (`WAL` modu) + `RapidOCR` (çift motor doğrulama: iOS cihaz içi `Apple Vision` + Pi 4 `RapidOCR`).
- **4 Banka Profili & Tuzak Koruması:**
  - **DenizBank** (`MobilDeniz` / `DenizBonus`)
  - **Ziraat Bankası** (`Ziraat Mobil` / `Bankkart`) — *Vadesiz Hesap Bakiyesi* ve *Bankkart Lira* tuzaklarını otomatik dışlar
  - **Türkiye İş Bankası** (`İşCep` / `Maximum Mobil`)
  - **Garanti BBVA** (`Garanti Mobil` / `BonusFlaş`) — koyu/OLED tema ters çevirme destekli
  - Tüm parasal değerler **tamsayı kuruş** (`int64`), yüksek çözünürlüklü alan kırpma kanıtları (`data:image/png;base64,...`) ve kısmi ödeme sonrası çift sayımı engelleyen `sync_remaining` mutabakatı ile işlenir.
- **Canlı Güncelleme Sistemi (6 Temel Kural):**
  1. `manifest.json` iOS (`ios/main.ios.jsbundle`) ve Web (`web/index.html`) için tek ve katı sözleşme kullanır (`.apk` / `android` kesin olarak reddedilir).
  2. Manifest yanıtları her zaman `Cache-Control: no-store, no-cache, must-revalidate` döner.
  3. Paket indirmeleri HTTP `Range` (`206 Partial Content`) ile 64 KiB parçalarda devam ettirilebilir ve SHA-256 ile doğrulanır.
  4. `scripts/publish.mjs` yalnızca değişen SHA-256 blob'larını yükler (**delta upload**).
  5. İstemciler `WS /updates/ws` (+ otomatik `GET /updates/events` SSE ve 5 sn yoklama yedeklemesi) üzerinden anlık `UPDATE_AVAILABLE` bildirimi alır.
  6. İndirilen sürüm geçici alandan atomik olarak değiştirilir (`os.replace` / `replaceItemAt` / OPFS-IndexedDB); açılışta çökme olursa **watchdog** otomatik olarak bir önceki sağlıklı sürüme geri döner.

---

## 2. Windows Yerel Geliştirme ve Test Komutları

Kök dizinden (`kartpilot/`) PowerShell üzerinden tüm test ve geliştirme komutlarını tek seferde çalıştırabilirsiniz:

```powershell
# Tüm monorepo test bataryasını çalıştır (Server pytest + App test/typecheck + Web-Shell test/typecheck/build + Canlı E2E)
npm run test:all

# Tekil paket doğrulamaları
npm run test:server
npm run test:app
npm run test:web-shell
npm run test:e2e

# Yerel geliştirme sunucuları
npm run dev:server      # FastAPI sunucusunu 0.0.0.0:8420 üzerinde --reload ile başlatır
npm run dev:web-shell   # Web/PWA shell'i Vite dev sunucusunda başlatır
```

> **Not:** Windows ortamında `server/.venv/Scripts/python.exe` ve Node.js `v24+` kullanılır.

---

## 3. Raspberry Pi 4 Sunucu Kurulumu (`server/`)

> **Kritik Güvenlik Notu:** Ne `server/start-pi.sh` ne de Docker imajı Raspberry Pi OS veya Windows üzerinde var olan başlangıç dosyalarına, `systemd` servislerine, Registry kayıtlarına veya diğer projelere **kesinlikle dokunmaz**. Her şey yalnızca proje klasörü veya konteyner veri birimi (`/data`) içinde izole çalışır.

### Seçenek A — Doğrudan Başlatma (`start-pi.sh`)

```bash
cd kartpilot
bash server/start-pi.sh
```

- İlk çalıştırmada `server/.venv` sanal ortamını oluşturur ve `server/requirements.txt` bağımlılıklarını kurar.
- Veritabanını (`kartpilot.db`), canlı güncelleme paketlerini (`updates/`) ve otomatik üretilen gizli anahtarları (`secrets.json`) varsayılan olarak `server/data/` içine kaydeder.
- `0.0.0.0:8420` üzerinden dinler (`KARTPILOT_HOST`, `KARTPILOT_PORT`, `KARTPILOT_DATA_DIR` ortam değişkenleriyle özelleştirilebilir).

### Seçenek B — Docker / Multi-Arch (`linux/arm64`)

```bash
# Raspberry Pi 4 (ARM64) üzerinde doğrudan veya buildx ile derleme:
docker buildx build --platform linux/arm64 -t kartpilot-server:latest -f server/Dockerfile server --load

# Kalıcı veri birimi (/data) ile başlatma:
docker run -d --name kartpilot-server \
  -p 8420:8420 \
  -v kartpilot_data:/data \
  kartpilot-server:latest
```

### Erişim Anahtarlarını Okuma

Sunucu ilk kez açıldığında `data/secrets.json` dosyasını otomatik üretir:
- `app_token` → iOS uygulaması ve Web Shell ayarlarında kullanılan `X-Auth-Token`
- `publish_secret` → Sadece Windows'tan güncelleme yayınlarken kullanılan `X-Publish-Secret`

*(Bu anahtarları veya `.kartpilot-publish.json` dosyasını asla Git'e göndermeyin; `.gitignore` tarafından hariç tutulur.)*

---

## 4. Tek Seferlik İmzasız `.ipa` Derlemesi ve iPhone'a Sideload

Native iOS kabuğu (`Expo 52` + Swift `SelfHostedPatcherModule` + `AppleVisionOcrModule`) yalnızca bir kez `.ipa` olarak kurulur; sonraki tüm arayüz/özellik güncellemeleri canlı güncelleme sistemi üzerinden doğrudan Pi 4'ten iner.

1. GitHub Actions üzerinde [`.github/workflows/build-ios-ipa.yml`](.github/workflows/build-ios-ipa.yml) iş akışını manuel (`workflow_dispatch`) veya `v*` etiketiyle çalıştırın.
   - İsteğe bağlı `default_server_url` girişine Pi 4 adresinizi (ör. `http://raspberrypi.local:8420`) verebilirsiniz (uygulama içinden her zaman değiştirilebilir).
2. İş akışı tamamlandığında **`KartPilot-Shell-unsigned-ipa`** artifact'ını indirin (`KartPilot-Shell-unsigned.ipa`).
3. **Sideloadly**, **AltStore**, **ESign**, **Scarlet** veya **Feather** ile `.ipa` dosyasını iPhone'unuza yükleyin.
4. Uygulamayı açtığınızda Ayarlar / Patcher ekranından Raspberry Pi 4 URL'sini ve `app_token` değerini bir kez girin (Keychain / `UserDefaults` üzerinde kalıcı olarak saklanır).

---

## 5. Windows'tan Günlük Canlı Güncelleme Yayınlama (`npm run publish`)

Kod değişikliği yaptıktan sonra Xcode veya yeniden sideload gerekmeden hem iOS Metro paketini (`main.ios.jsbundle`) hem Web paketini tek komutla derleyip Pi 4'e yayınlayabilirsiniz:

```powershell
# Not: `npm publish` değil, mutlaka `npm run publish -- ...` kullanın!
npm run publish -- `
  --server http://<pi-ip>:8420 `
  --secret <publish_secret> `
  --app-token <app_token> `
  --notes "Yeni banka kuralı ve arayüz iyileştirmesi"
```

### İsteğe Bağlı Yerel Yapılandırma (`.kartpilot-publish.json`)

Her seferinde `--server`, `--secret` ve `--app-token` yazmamak için repo köküne `.gitignore` kapsamındaki `.kartpilot-publish.json` dosyasını oluşturabilirsiniz:

```json
{
  "serverUrl": "http://192.168.1.50:8420",
  "publishSecret": "<publish_secret>",
  "appToken": "<app_token>"
}
```

Ardından yalnızca şunu çalıştırmanız yeterlidir:

```powershell
npm run publish -- --bump patch --notes "Hızlı düzeltme"
```

### Sık Kullanılan Bayraklar

- `--bump patch|minor|major`: Sunucudaki mevcut sürüme göre otomatik semver artışı (varsayılan: `patch`)
- `--version 1.2.0`: Açık sürüm numarası belirleme
- `--min-shell 1.0.0`: Gerekli en düşük yerel `.ipa` sürümü
- `--skip-build`: `app/dist-ios` ve `app/dist-web` çıktıları hazırsa yeniden derlemeden paketle
- `--dry-run`: Sunucuya yükleme yapmadan manifest ve delta istatistiklerini hesapla
- `--json`: Özet çıktıyı JSON olarak yazdır
