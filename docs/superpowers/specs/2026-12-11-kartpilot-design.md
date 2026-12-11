# KartPilot — Mimari Tasarım Dokümanı

> **Tarih:** 2026-12-11  
> **Durum:** Onaylandı  
> **Hedef Proje Klasörü:** `C:\Users\Asus\.gemini\antigravity\scratch\kartpilot`  
> **Hedef Sunucu:** Evdeki Raspberry Pi 4 (ARM64 Linux, %100 Self-Hosted, 0 Üçüncü Parti Servis)  
> **Hedef İstemciler:** Gerçek Native iOS Uygulaması (3. Parti Profil / Sideload `.ipa`) + Yardımcı Web/PWA Kabuğu *(Android / APK yok)*

---

## 1. Amaç ve Neden (Intent & Why)

Kullanıcının sadece kendisinin kullanacağı, **web sayfası gibi değil gerçek bir native iOS uygulaması** gibi çalışan, dışarıdan hiçbir üçüncü parti bulut servisi kullanmadan **%100 evdeki Raspberry Pi 4 sunucusu** üzerinden hizmet veren kişisel kredi kartı yönetim ve ekran görüntüsü okuma sistemini kurmak.

Kullanım akışı:
1. Kullanıcı **DenizBank, Ziraat Bankası, Türkiye İş Bankası ve Garanti BBVA** mobil uygulamalarından aldığı ekran görüntülerini doğrudan iOS uygulamasına verir.
2. Sistem görüntüleri **sıfır hata** hedefiyle otomatik okur, çapraz doğrular ve her alanın yanına orijinal ekran görüntüsünden kırpılmış kanıt şeridini koyar.
3. Çıkarılan verilerle **asgari ödeme hesaplama, hesap kesim & son ödeme takibi, "bugün en avantajlı kart" seçimi, faiz+vergi simülasyonu ve bütçeye göre akıllı ödeme planları** otomatik yönetilir.
4. Uygulama iPhone'a **3. parti profil/imza ile yalnızca 1 kez ince Kabuk `.ipa`** olarak kurulur; bundan sonraki tüm ekran, kod, banka ayrıştırıcı ve varlık güncellemeleri **Raspberry Pi 4 sunucusundan** sıfır tıklamayla, uygulamayı kapatıp açmadan veya yeniden `.ipa` imzalamadan canlı güncellenir.

---

## 2. Hedefler, Hedef Dışılar ve Anti-Hedefler

### Hedefler
- **Gerçek Native iOS Deneyimi:** WebView değil; React Native (UIKit) + Native Swift modülleri (`SelfHostedPatcherModule`, `AppleVisionOCRModule`) + Native SwiftUI `.ultraThinMaterial` cam efektli Patcher katmanı, native alt sekme çubuğu, dokunsal geri bildirim (haptics), native fotoğraf seçici ve cihaz içi iOS bildirimleri (`UNUserNotificationCenter`).
- **4 Bankaya Özel 0-Hata Ekran Görüntüsü Okuma:**
  - **DenizBank (MobilDeniz)**, **Ziraat Bankası (Ziraat Mobil / Bankkart)**, **Türkiye İş Bankası (İşCep / Maximum Mobil)** ve **Garanti BBVA (Garanti BBVA Mobil / BonusFlaş)** için özel etiket sözlükleri, koyu/açık tema kalibrasyonu ve uzamsal (spatial) alan eşleme.
  - Çoklu ekran görüntüsü birleştirme (tek kartın `Kart Özeti` ve `Ekstre Detayı` ayrı ekranlardaysa tek akışta birleştirme).
  - Çift motor çapraz doğrulama (evde Pi 4'e bağlıyken **iOS Apple Vision + Pi 4 OpenCV/RapidOCR**; dışarıda çevrimdışıyken **iOS Apple Vision** yerel okuma + eve dönünce otomatik senkronizasyon).
  - Katı Türkçe para/tarih ayrıştırıcısı, BDDK/matematiksel değişmezler ve **Kırpma Kanıt Ekranı (Crop-Proof Gate)**.
- **Kredi Kartı Finans & Ödeme Planı Motoru:** Tamsayı kuruş (`int` / `Decimal`) hassasiyetiyle BDDK asgari hesabı, dönem içi vs. kesilmiş/kalan borç ayrımı, hesap kesim & son ödeme takvimi, bütçeye göre akıllı ödeme dağıtımı ve akdi/gecikme faiz + KKDF + BSMV simülasyonu.
- **6 Zorunlu Self-Hosted Canlı Patcher Kuralı (Yalnızca iOS `.ipa` + Yardımcı Web/PWA — Android/APK YOK):**
  1. İnce Kabuk (Base Shell) `.ipa` + tüm kod/ekran/asset dosyalarının Raspberry Pi 4'ten (`/updates/...`) indirilmesi.
  2. Kalıcı yerel depolama: iOS `ApplicationSupport/LiveBundle/` (`isExcludedFromBackup = true`); Web/PWA `OPFS` (`localhost`/`https://`) + `IndexedDB` evrensel yedek (LAN `http://` dahil).
  3. 3'lü aktif güncelleme yakalama: WebSocket (`/updates/ws`) + 5 sn önbelleksiz `no-store` polling (`manifest.json?t=<ts>`) + ekrana dönüş (`AppState: active` / `didBecomeActiveNotification` / `visibilitychange` / `window.onfocus`) -> kapatıp açmadan canlı hot-swap.
  4. SHA-256 delta indirme, kesintide HTTP `Range: bytes=` devam, cam efektli (glassmorphism) Patcher UI (`MB/MB`, `MB/s`, `%`, dosya adı), %100 tamamlanınca `"✨ Güncelleme Tamamlandı!"` ile **tam 2000ms bekleme** + yumuşak fade-out + **5 sn Boot Watchdog otomatik rollback**.
  5. Raspberry Pi 4 self-hosted sunucu (`manifest.json` `no-store`, HTTP Range `206 Partial Content` paket dağıtımı, anlık WebSocket `UPDATE_AVAILABLE` yayını).
  6. Windows'tan tek komutla (`npm run publish`) iOS + Web derleme, SHA-256/delta paketleme, Pi 4'e yükleme ve bağlı cihazlara anında canlı indirme sinyali tetikleme.

### Hedef Dışılar (Non-Goals)
- **Android / `.apk` desteği yok:** Hiçbir Android projesi, APK çıktısı veya Android manifest girdisi oluşturulmayacak.
- **Harici bulut / 3. parti servis yok:** OpenAI/Google Vision API, Firebase, Expo EAS bulut servisi veya harici push servisi kullanılmayacak.
- **Banka uygulamalarına otomatik müdahale yok:** Otomatik giriş/ödeme yapılmaz; yalnızca kullanıcının verdiği ekran görüntüsü okunur, hesaplanır, planlanır ve hatırlatılır.

### Anti-Hedefler (Başarısızlık Kriterleri)
- Yanlış okunan tek bir rakamın (ör. Ziraat Bankkart'ta vadesiz hesap bakiyesinin kart borcu sanılması veya `14.250,75 TL` yerine `14.25 TL` okunması) sessizce kaydedilmesi.
- Kısmi ödeme yapılmış bir ekstreyi yeniden tarayınca ödenen tutarın çift sayılması.
- Hatalı bir canlı yama yüzünden sideload `.ipa`'nın açılışta kilitlenmesi (Watchdog rollback ile engellenir).
- Pi 4 sunucu IP/domaini değiştiğinde veya yeni ekran eklendiğinde `.ipa`'yı yeniden derleme zorunluluğu doğması.

---

## 3. Kısıtlar ve Çalışma Ortamı

- **Geliştirme Bilgisayarı:** Windows (Node.js v24.22.3, npm 11.19.1, Python 3.12.10, Git 2.56 kurulu).
- **Ev Sunucusu (Raspberry Pi 4 — ARM64 Linux):**
  - Ağır PyTorch/PaddlePaddle kurulumları yerine ARM64 uyumlu, hafif **ONNX tabanlı `rapidocr-onnxruntime` + `opencv-python-headless`** (< 250 MB RAM, ekran görüntüsü başına ~300–500 ms).
  - SD kart aşınmasını en aza indiren **SQLite WAL modu** ve bellek içi geçici görüntü işleme (ekran görüntüleri analiz sonrası diskte kalıcı tutulmaz).
  - Ev ağı (LAN `http://<pi-ip>:8420`) ve isteğe bağlı uzaktan HTTPS (Caddy / Nginx / Tailscale HTTPS) ile tam uyumlu.
  - **Güvenlik Sınırı:** Windows'un veya Pi 4'ün mevcut sistem başlangıç/servis dosyalarına dokunulmaz; yalnızca proje klasörü içinde kendi başlatma betikleri (`server/start-pi.sh` ve isteğe bağlı referans `systemd` şablonu) üretilir.
- **Tek Seferlik `.ipa` Derlemesi:** Gerçek native `.ipa` derlemesi macOS Xcode gerektirdiği için projeye hazır **GitHub Actions `macos-latest` unsigned `.ipa` derleyici** (`.github/workflows/build-ios-ipa.yml`) eklenir. Kullanıcı imzasız `KartPilot-Shell.ipa` dosyasını Windows'a indirip 3. parti aracıyla (Sideloadly, AltStore, ESign, Scarlet, Feather vb.) 1 kez imzalayıp iPhone'a kurar. Sonraki tüm güncellemeler **%100 Windows'tan** (`metro` + `npm run publish` -> Pi 4) canlı yayınlanır.

---

## 4. Değerlendirilen Yaklaşımlar ve Seçim

| Yaklaşım | Özet | Ödünleşim | Karar |
|---|---|---|---|
| **A. Native iOS (React Native + Expo CNG) + Native Swift Patcher & Apple Vision + Pi 4 Python FastAPI** | Gerçek UIKit/SwiftUI native iOS uygulaması + iPhone'da Apple Vision + Pi 4'te OpenCV/RapidOCR çift motor + ortak canlı güncellenebilir TS banka ayrıştırıcısı + yardımcı Web/PWA kabuğu. | En yüksek native his, çevrimdışı iOS desteği ve 0-hata doğruluğu; TypeScript + Python + küçük Swift kabuk içerir. | **SEÇİLDİ** |
| **B. Capacitor (WKWebView) Hibrit Kabuk + Python FastAPI** | Arayüz WKWebView içinde web olarak çalışır. | Kullanıcı *"web tabanlı değil, tıpkı bir iOS uygulaması gibi"* istedi. | Elendi |
| **C. Saf Node.js Sunucu + Tesseract.js** | Python olmadan tek dil sunucu. | Türkçe banka ekran görüntülerinde (koyu tema, ince/renkli fontlar) Tesseract.js doğruluğu RapidOCR+OpenCV'nin gerisinde kalır; 0-hata hedefini zayıflatır. | Elendi |

---

## 5. Sistem Mimarisi

```text
kartpilot/
├── server/                             # %100 Self-Hosted Raspberry Pi 4 (ARM64) + Windows uyumlu FastAPI
│   ├── app/
│   │   ├── main.py                     # FastAPI giriş, CORS, güvenlik başlıkları
│   │   ├── config.py                   # Veri dizini, port, token ve Pi 4 optimizasyon ayarları
│   │   ├── database.py                 # SQLite WAL şeması + idempotent sync desteği
│   │   ├── auth.py                     # Kişisel PIN/Bearer Token + Admin Publish Token
│   │   ├── updates/                    # Kural 5: Canlı Güncelleme & Dosya Sunucusu
│   │   │   ├── router.py               # /updates/manifest.json (no-store), /packages/* (Range 206), /ws, /events, /admin/publish
│   │   │   ├── range_stream.py         # RFC 7233 HTTP Range parça akışı
│   │   │   └── hub.py                  # WebSocket + SSE canlı UPDATE_AVAILABLE yayın merkezi
│   │   ├── ocr/                        # 4 Banka 0-Hata Ekran Görüntüsü Okuma Motoru
│   │   │   ├── preprocessor.py         # OpenCV koyu/açık tema normalize, 2x Lanczos, CLAHE
│   │   │   ├── engine.py               # RapidOCR (ONNX) + iOS Apple Vision blok birleştirici
│   │   │   ├── bank_profiles.py        # DenizBank, Ziraat, İş Bankası, Garanti BBVA profilleri
│   │   │   ├── bank_parser.py          # Uzamsal etiket-değer eşleyici + katı TL/tarih ayrıştırıcı
│   │   │   ├── validator.py            # Çift motor farkı + BDDK/tarih/limit matematiksel değişmezler
│   │   │   ├── cropper.py              # Kırpma kanıt şeritleri (base64 PNG)
│   │   │   └── router.py               # /api/v1/ocr/analyze (tekli ve çoklu ekran görüntüsü füzyonu)
│   │   └── finance/                    # Kart, Ekstre, Asgari, Ödeme Planı & Sync Motoru
│   │       ├── calculator.py           # Kuruş bazlı BDDK asgari, akdi/gecikme faiz + KKDF/BSMV, en avantajlı kart
│   │       ├── planner.py              # Bütçe dağıtımı (Önce asgariler -> Avalanche/Snowball/En Yakın)
│   │       └── router.py               # /api/v1/cards, /statements, /payments, /plans, /settings, /sync
│   ├── Dockerfile                      # Multi-arch (linux/arm64 Pi 4 + linux/amd64)
│   ├── start-pi.sh                     # Pi 4 kurulumsuz/sade başlatıcı
│   ├── requirements.txt
│   └── tests/                          # Pytest: 4 banka sentetik görüntü, kısmi ödeme, Range 206, publish testleri
├── app/                                # Gerçek Native iOS Uygulaması (React Native + Expo CNG, iOS ONLY)
├── web-shell/                          # Yardımcı Web/PWA Kabuk (OPFS + IndexedDB + Service Worker)
├── scripts/publish.mjs                 # Kural 6: Tek Komutluk Auto-Publisher
└── .github/workflows/build-ios-ipa.yml # Tek seferlik macOS unsigned KartPilot-Shell.ipa derleyici
```

---

## 6. Kritik Teknik Tasarım Ayrıntıları

### 6.1 4 Bankaya Özel 0-Hata Okuma ve Doğrulama Motoru
- **DenizBank (MobilDeniz)**: `Ekstre Borcu`, `Kalan Ekstre Borcu`, `Dönem Borcu`, `Asgari Ödeme Tutarı`, `Kalan Asgari Borç`, `Güncel Borç`, `Hesap Kesim Tarihi`, `Son Ödeme Tarihi`. Bonus/Mil puan dışlaması + koyu lacivert kontrast tersleme.
- **Ziraat Bankası (Ziraat Mobil / Bankkart)**: `Dönem Borcu`, `Kalan Dönem Borcu`, `Asgari Ödeme Tutarı`, `Kalan Asgari Tutar`, `Güncel Dönem İçi Harcamalar`, `Hesap Kesim Tarihi`, `Son Ödeme Tarihi`. Bankkart Combo kalkanı (`Vadesiz Hesap Bakiyesi`, `Hesap Bakiyesi`, `Bankkart Lira` kesin dışlanır).
- **Türkiye İş Bankası (İşCep / Maximum Mobil)**: `Dönem Borcu`, `Kalan Dönem Borcu`, `Asgari Ödeme Tutarı`, `Kalan Asgari Ödeme Tutarı`, `Güncel Borç`, `Hesap Kesim Tarihi`, `Son Ödeme Tarihi`. `MaxiPuan`, `Bekleyen Provizyon`, `Taksitli Borç Toplamı` ayrılır.
- **Garanti BBVA (Garanti BBVA Mobil / BonusFlaş)**: `Ekstre Borcu`, `Kalan Ekstre Borcu`, `Asgari Ödeme Tutarı`, `Kalan Asgari Ödeme`, `Dönem İçi Harcama`, `Güncel Borç`, `Hesap Kesim Tarihi`, `Son Ödeme Tarihi`. `Bonus Bakiye` ve `Kullanılabilir Limit` dışlanır; OLED koyu tema eşikleme.
- Çoklu ekran görüntüsü füzyonu, dönem içi + kesilmiş/kalan borç ayrımı, kısmi ödeme uzlaştırması, çift motor çapraz doğrulama, BDDK oran/tarih/limit değişmezleri ve zorunlu kırpma kanıt onayı (Crop-Proof UI).

### 6.2 Raspberry Pi 4 Çevrimdışı / Çevrimiçi Sözleşmesi
- Evde/Pi 4 erişilebilirken: Çift motor (`Apple Vision + Pi 4 RapidOCR`) + anında SQLite kaydı + canlı güncelleme.
- Dışarıdayken (Pi 4 erişilemezse): Önbellekten tam okuma/planlama + iPhone'da yerel Apple Vision & ortak TS 4-banka ayrıştırıcısı + `client_mutation_id` ile idempotent yerel kuyruk -> bağlantı dönünce otomatik senkron.

### 6.3 6 Canlı Güncelleme Kuralı (iOS `.ipa` + Web/PWA — Android YOK)
1. İnce native iOS `.ipa` kabuğu + tüm uygulama kodu/varlıkları Pi 4 `/updates/...` üzerinden iner.
2. iOS `ApplicationSupport/LiveBundle/` (`isExcludedFromBackup = true`); Web/PWA `OPFS` + `IndexedDB` evrensel yedek.
3. 3'lü aktif kontrol: WebSocket (`/updates/ws?token=...`) + 5 sn `Cache-Control: no-store` polling + `AppState: active` / `didBecomeActiveNotification` / `visibilitychange` / `window.onfocus` -> kapatıp açmadan canlı hot-swap.
4. SHA-256 delta indirme, HTTP `Range: bytes=` devam, cam efektli Patcher UI (`MB/MB`, `MB/s`, `%`, dosya adı), %100'de `"✨ Güncelleme Tamamlandı!"` ile **tam 2000ms bekleme** + fade-out + 5 sn Boot Watchdog rollback.
5. Pi 4 FastAPI güncelleme & dosya sunucusu (`no-store` manifest, `206 Partial Content`, WS/SSE yayın).
6. Windows'tan tek komut `npm run publish` -> iOS + Web derleme, SHA-256/delta, Pi 4 yükleme, anlık `UPDATE_AVAILABLE` sinyali.

### 6.4 Finans & Ödeme Planı Motoru
- Tamsayı kuruş (`int` / `Decimal`), `currency TEXT NOT NULL DEFAULT 'TRY'`.
- Ayarlanabilir BDDK oranları (`≤ 50.000 TL -> %20`, `> 50.000 TL -> %40`), akdi/gecikme faiz + `%15 KKDF` + `%15 BSMV`.
- "Bugün En Avantajlı Kart" hesap kesim optimizasyonu, bütçe dağıtımı (`avalanche` / `snowball` / `nearest_due`), cihaz içi `UNUserNotificationCenter` hatırlatıcıları.
