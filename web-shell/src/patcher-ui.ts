import type { ShellConfig, StorageBackend } from "./storage";

export type PatcherUiPhase =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "completed"
  | "applying"
  | "error"
  | "setup";

export type TransportMode = "ws" | "sse" | "poll";

export interface PatcherUiSnapshot {
  phase: PatcherUiPhase;
  version: string | null;
  buildNumber: number | null;
  currentFile: string | null;
  filesCompleted: number;
  totalFiles: number;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  statusText: string;
  errorMessage?: string | null;
  storageBackend?: StorageBackend;
  transportMode?: TransportMode;
}

export interface PatcherOverlayCallbacks {
  onRetry?: () => void;
  onDismiss?: () => void;
  onGetConfig?: () => ShellConfig;
  onSaveConfig?: (serverUrl: string, authToken: string) => Promise<void> | void;
  onTestConnection?: (
    serverUrl: string,
    authToken: string,
  ) => Promise<{ ok: boolean; message: string }>;
}

function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / 1_048_576;
  return `${mb.toFixed(2)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  const mbPerSec = Math.max(0, bytesPerSec) / 1_048_576;
  return `${mbPerSec.toFixed(2)} MB/s`;
}

function formatStorageLabel(backend?: StorageBackend): string {
  if (backend === "opfs") {
    return "Depolama: OPFS + SW";
  }
  return "Depolama: IndexedDB (LAN HTTP)";
}

function formatTransportLabel(mode?: TransportMode): string {
  if (mode === "ws") {
    return "Canlı Hat: WebSocket";
  }
  if (mode === "sse") {
    return "Canlı Hat: SSE Yedek";
  }
  return "Canlı Hat: 5sn Yoklama";
}

export class PatcherOverlayController {
  private readonly root: HTMLElement;
  private callbacks: PatcherOverlayCallbacks;

  private readonly backdrop: HTMLDivElement;
  private readonly card: HTMLDivElement;
  private readonly orb: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly versionPill: HTMLSpanElement;
  private readonly statusEl: HTMLParagraphElement;
  private readonly completedBanner: HTMLDivElement;
  private readonly progressBlock: HTMLDivElement;
  private readonly progressFill: HTMLDivElement;
  private readonly percentEl: HTMLSpanElement;
  private readonly telemetryEl: HTMLSpanElement;
  private readonly fileRow: HTMLDivElement;
  private readonly fileNameEl: HTMLSpanElement;
  private readonly fileCountEl: HTMLSpanElement;
  private readonly storageChip: HTMLSpanElement;
  private readonly transportChip: HTMLSpanElement;
  private readonly errorBox: HTMLDivElement;
  private readonly errorTextEl: HTMLParagraphElement;
  private readonly retryBtn: HTMLButtonElement;
  private readonly openSettingsBtn: HTMLButtonElement;
  private readonly dismissBtn: HTMLButtonElement;

  private readonly setupSection: HTMLDivElement;
  private readonly urlInput: HTMLInputElement;
  private readonly tokenInput: HTMLInputElement;
  private readonly tokenToggleBtn: HTMLButtonElement;
  private readonly setupFeedbackEl: HTMLParagraphElement;
  private readonly testConnBtn: HTMLButtonElement;
  private readonly saveConfigBtn: HTMLButtonElement;
  private readonly closeSetupBtn: HTMLButtonElement;

  private visible = false;
  private setupOpen = false;
  private renderEpoch = 0;
  private lastSnapshot: PatcherUiSnapshot | null = null;

  constructor(root: HTMLElement, callbacks: PatcherOverlayCallbacks = {}) {
    this.root = root;
    this.callbacks = callbacks;

    this.backdrop = document.createElement("div");
    this.backdrop.className = "kp-overlay-backdrop kp-is-hidden";
    this.backdrop.setAttribute("role", "dialog");
    this.backdrop.setAttribute("aria-modal", "true");
    this.backdrop.setAttribute("aria-label", "KartPilot Canlı Yama");

    this.card = document.createElement("div");
    this.card.className = "kp-glass-card";

    // Header
    const header = document.createElement("div");
    header.className = "kp-card-header";

    this.orb = document.createElement("div");
    this.orb.className = "kp-orb";
    this.orb.textContent = "✦";

    const headerMeta = document.createElement("div");
    headerMeta.className = "kp-header-meta";

    const titleRow = document.createElement("div");
    titleRow.className = "kp-title-row";

    this.titleEl = document.createElement("h2");
    this.titleEl.className = "kp-title";
    this.titleEl.textContent = "KartPilot Canlı Yama";

    this.versionPill = document.createElement("span");
    this.versionPill.className = "kp-version-pill";

    titleRow.append(this.titleEl, this.versionPill);

    this.statusEl = document.createElement("p");
    this.statusEl.className = "kp-status-text";
    this.statusEl.textContent = "Pi 4 sunucusuna bağlanılıyor...";

    headerMeta.append(titleRow, this.statusEl);
    header.append(this.orb, headerMeta);

    // Completion banner (text populated only when completed so DOM text queries stay accurate)
    this.completedBanner = document.createElement("div");
    this.completedBanner.className = "kp-completed-banner";
    this.completedBanner.hidden = true;
    this.completedBanner.textContent = "";

    // Progress block
    this.progressBlock = document.createElement("div");
    this.progressBlock.className = "kp-progress-block";

    const track = document.createElement("div");
    track.className = "kp-progress-track";
    this.progressFill = document.createElement("div");
    this.progressFill.className = "kp-progress-fill";
    track.appendChild(this.progressFill);

    const statsRow = document.createElement("div");
    statsRow.className = "kp-stats-row";

    this.percentEl = document.createElement("span");
    this.percentEl.className = "kp-percent";
    this.percentEl.textContent = "0%";

    this.telemetryEl = document.createElement("span");
    this.telemetryEl.className = "kp-telemetry";
    this.telemetryEl.textContent = "0.00 MB / 0.00 MB • 0.00 MB/s";

    statsRow.append(this.percentEl, this.telemetryEl);

    this.fileRow = document.createElement("div");
    this.fileRow.className = "kp-file-row";
    this.fileNameEl = document.createElement("span");
    this.fileNameEl.className = "kp-file-name";
    this.fileNameEl.textContent = "Hazırlanıyor...";
    this.fileCountEl = document.createElement("span");
    this.fileCountEl.className = "kp-file-count";
    this.fileRow.append(this.fileNameEl, this.fileCountEl);

    this.progressBlock.append(track, statsRow, this.fileRow);

    // Storage & transport badges
    const badgesRow = document.createElement("div");
    badgesRow.className = "kp-badges-row";
    this.storageChip = document.createElement("span");
    this.storageChip.className = "kp-chip";
    this.storageChip.textContent = formatStorageLabel("indexeddb");
    this.transportChip = document.createElement("span");
    this.transportChip.className = "kp-chip";
    this.transportChip.textContent = formatTransportLabel("poll");
    badgesRow.append(this.storageChip, this.transportChip);

    // Error box
    this.errorBox = document.createElement("div");
    this.errorBox.className = "kp-error-box";
    this.errorTextEl = document.createElement("p");
    this.errorTextEl.className = "kp-error-text";

    const errorActions = document.createElement("div");
    errorActions.className = "kp-actions-row";

    this.retryBtn = document.createElement("button");
    this.retryBtn.type = "button";
    this.retryBtn.className = "kp-btn kp-btn-primary";
    this.retryBtn.textContent = "Tekrar Dene";
    this.retryBtn.addEventListener("click", () => {
      this.callbacks.onRetry?.();
    });

    this.openSettingsBtn = document.createElement("button");
    this.openSettingsBtn.type = "button";
    this.openSettingsBtn.className = "kp-btn";
    this.openSettingsBtn.textContent = "Pi 4 Ayarları";

    this.dismissBtn = document.createElement("button");
    this.dismissBtn.type = "button";
    this.dismissBtn.className = "kp-btn";
    this.dismissBtn.textContent = "Kapat";
    this.dismissBtn.addEventListener("click", () => {
      this.hide();
      this.callbacks.onDismiss?.();
    });

    errorActions.append(this.retryBtn, this.openSettingsBtn, this.dismissBtn);
    this.errorBox.append(this.errorTextEl, errorActions);

    // Pi 4 Server URL & Auth Token settings modal section
    this.setupSection = document.createElement("div");
    this.setupSection.className = "kp-setup-section";

    const urlField = document.createElement("label");
    urlField.className = "kp-field";
    const urlLabel = document.createElement("span");
    urlLabel.className = "kp-field-label";
    urlLabel.textContent = "Raspberry Pi 4 Sunucu Adresi";
    this.urlInput = document.createElement("input");
    this.urlInput.type = "url";
    this.urlInput.className = "kp-input";
    this.urlInput.placeholder = "http://192.168.1.44:8420";
    this.urlInput.autocomplete = "off";
    this.urlInput.spellcheck = false;
    urlField.append(urlLabel, this.urlInput);

    const tokenField = document.createElement("label");
    tokenField.className = "kp-field";
    const tokenLabel = document.createElement("span");
    tokenLabel.className = "kp-field-label";
    tokenLabel.textContent = "Erişim Anahtarı (App Auth Token)";
    const tokenWrap = document.createElement("div");
    tokenWrap.className = "kp-input-wrap";
    this.tokenInput = document.createElement("input");
    this.tokenInput.type = "password";
    this.tokenInput.className = "kp-input";
    this.tokenInput.placeholder = "Pi 4 data/secrets.json içindeki app_token";
    this.tokenInput.autocomplete = "off";
    this.tokenInput.spellcheck = false;

    this.tokenToggleBtn = document.createElement("button");
    this.tokenToggleBtn.type = "button";
    this.tokenToggleBtn.className = "kp-icon-toggle";
    this.tokenToggleBtn.textContent = "Göster";
    this.tokenToggleBtn.addEventListener("click", () => {
      const hidden = this.tokenInput.type === "password";
      this.tokenInput.type = hidden ? "text" : "password";
      this.tokenToggleBtn.textContent = hidden ? "Gizle" : "Göster";
    });
    tokenWrap.append(this.tokenInput, this.tokenToggleBtn);
    tokenField.append(tokenLabel, tokenWrap);

    this.setupFeedbackEl = document.createElement("p");
    this.setupFeedbackEl.className = "kp-setup-feedback";

    const setupActions = document.createElement("div");
    setupActions.className = "kp-actions-row";

    this.testConnBtn = document.createElement("button");
    this.testConnBtn.type = "button";
    this.testConnBtn.className = "kp-btn";
    this.testConnBtn.textContent = "Bağlantıyı Test Et";
    this.testConnBtn.addEventListener("click", () => {
      void this.handleTestConnection();
    });

    this.saveConfigBtn = document.createElement("button");
    this.saveConfigBtn.type = "button";
    this.saveConfigBtn.className = "kp-btn kp-btn-primary";
    this.saveConfigBtn.textContent = "Kaydet ve Bağlan";
    this.saveConfigBtn.addEventListener("click", () => {
      void this.handleSaveConfig();
    });

    this.closeSetupBtn = document.createElement("button");
    this.closeSetupBtn.type = "button";
    this.closeSetupBtn.className = "kp-btn";
    this.closeSetupBtn.textContent = "Vazgeç";
    this.closeSetupBtn.addEventListener("click", () => {
      this.hideSetupModal();
      this.callbacks.onDismiss?.();
    });

    setupActions.append(this.testConnBtn, this.saveConfigBtn, this.closeSetupBtn);
    this.setupSection.append(
      urlField,
      tokenField,
      this.setupFeedbackEl,
      setupActions,
    );

    this.openSettingsBtn.addEventListener("click", () => {
      const currentConfig = this.callbacks.onGetConfig?.() ?? {
        serverUrl: this.urlInput.value || "http://localhost:8420",
        authToken: this.tokenInput.value || "",
      };
      this.showSetupModal(currentConfig);
    });

    this.card.append(
      header,
      this.completedBanner,
      this.progressBlock,
      badgesRow,
      this.errorBox,
      this.setupSection,
    );
    this.backdrop.appendChild(this.card);
    this.root.appendChild(this.backdrop);
  }

  setCallbacks(callbacks: PatcherOverlayCallbacks): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  isVisible(): boolean {
    return this.visible;
  }

  isSetupOpen(): boolean {
    return this.setupOpen;
  }

  render(snapshot: PatcherUiSnapshot): void {
    this.renderEpoch += 1;
    this.lastSnapshot = snapshot;
    this.setupOpen = snapshot.phase === "setup";

    this.backdrop.classList.remove("kp-is-hidden", "kp-is-fading-out");
    this.visible = true;

    const isCompleted = snapshot.phase === "completed";
    const isError = snapshot.phase === "error";
    const isSetup = snapshot.phase === "setup";

    this.card.classList.toggle("kp-phase-completed", isCompleted);
    this.card.classList.toggle("kp-phase-error", isError);
    this.completedBanner.hidden = !isCompleted;
    this.completedBanner.textContent = isCompleted
      ? "✨ Güncelleme Tamamlandı!"
      : "";

    this.orb.textContent = isCompleted ? "✓" : isError ? "!" : isSetup ? "⚙" : "✦";
    this.titleEl.textContent = isSetup
      ? "Pi 4 Sunucu Bağlantısı"
      : "KartPilot Canlı Yama";

    this.versionPill.textContent = snapshot.version
      ? `v${snapshot.version}`
      : "";
    this.statusEl.textContent = snapshot.statusText;

    const clampedPercent = Math.min(100, Math.max(0, snapshot.percent));
    const displayPercent = isCompleted ? 100 : Math.round(clampedPercent);
    this.progressFill.style.width = `${displayPercent}%`;
    this.percentEl.textContent = `${displayPercent}%`;

    const speedPart = isCompleted
      ? "Doğrulandı"
      : formatSpeed(snapshot.speedBytesPerSec);
    this.telemetryEl.textContent = `${formatMegabytes(snapshot.downloadedBytes)} / ${formatMegabytes(snapshot.totalBytes)} • ${speedPart}`;

    this.fileNameEl.textContent =
      snapshot.currentFile ?? "Pi 4 ile senkronize ediliyor...";
    this.fileCountEl.textContent =
      snapshot.totalFiles > 0
        ? `${snapshot.filesCompleted}/${snapshot.totalFiles}`
        : "";

    this.storageChip.textContent = formatStorageLabel(snapshot.storageBackend);
    this.transportChip.textContent = formatTransportLabel(
      snapshot.transportMode,
    );

    this.progressBlock.style.display = isSetup ? "none" : "flex";
    this.errorBox.classList.toggle(
      "kp-is-visible",
      Boolean(isError && snapshot.errorMessage),
    );
    this.errorTextEl.textContent = snapshot.errorMessage ?? "";
    this.setupSection.classList.toggle("kp-is-visible", isSetup);
  }

  showSetupModal(config: ShellConfig, reason?: string, isError = false): void {
    this.setupOpen = true;
    this.urlInput.value = config.serverUrl;
    this.tokenInput.value = config.authToken;
    this.setupFeedbackEl.className = isError
      ? "kp-setup-feedback kp-err"
      : "kp-setup-feedback";
    this.setupFeedbackEl.textContent =
      reason ??
      "Kendi Raspberry Pi 4 sunucunuzun adresini ve App Token değerini girin.";

    this.render({
      phase: "setup",
      version: this.lastSnapshot?.version ?? null,
      buildNumber: this.lastSnapshot?.buildNumber ?? null,
      currentFile: null,
      filesCompleted: 0,
      totalFiles: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: 0,
      statusText: "Sunucu ve doğrulama ayarları",
      errorMessage: null,
      storageBackend: this.lastSnapshot?.storageBackend ?? "indexeddb",
      transportMode: this.lastSnapshot?.transportMode ?? "poll",
    });
  }

  hideSetupModal(): void {
    if (!this.setupOpen) {
      return;
    }
    this.setupOpen = false;
    this.setupSection.classList.remove("kp-is-visible");
    this.hide();
  }

  beginFadeOut(): void {
    if (!this.visible) {
      return;
    }
    this.backdrop.classList.add("kp-is-fading-out");
  }

  hide(): void {
    this.renderEpoch += 1;
    this.visible = false;
    this.setupOpen = false;
    this.setupSection.classList.remove("kp-is-visible");
    this.backdrop.classList.remove("kp-is-fading-out");
    this.backdrop.classList.add("kp-is-hidden");
  }

  private async handleTestConnection(): Promise<void> {
    const serverUrl = this.urlInput.value.trim();
    const authToken = this.tokenInput.value.trim();
    if (!this.callbacks.onTestConnection) {
      return;
    }
    this.setupFeedbackEl.className = "kp-setup-feedback";
    this.setupFeedbackEl.textContent = "Pi 4 bağlantısı test ediliyor...";
    try {
      const result = await this.callbacks.onTestConnection(serverUrl, authToken);
      this.setupFeedbackEl.className = `kp-setup-feedback ${result.ok ? "kp-ok" : "kp-err"}`;
      this.setupFeedbackEl.textContent = result.message;
    } catch (err) {
      this.setupFeedbackEl.className = "kp-setup-feedback kp-err";
      this.setupFeedbackEl.textContent =
        err instanceof Error ? err.message : "Bağlantı testi başarısız oldu.";
    }
  }

  private async handleSaveConfig(): Promise<void> {
    const serverUrl = this.urlInput.value.trim();
    const authToken = this.tokenInput.value.trim();
    if (!/^https?:\/\/.+/i.test(serverUrl)) {
      this.setupFeedbackEl.className = "kp-setup-feedback kp-err";
      this.setupFeedbackEl.textContent =
        "Sunucu adresi http:// veya https:// ile başlamalıdır.";
      return;
    }
    const epochBefore = this.renderEpoch;
    this.saveConfigBtn.disabled = true;
    try {
      await this.callbacks.onSaveConfig?.(serverUrl, authToken);
      if (this.renderEpoch === epochBefore || this.lastSnapshot?.phase !== "setup") {
        this.setupSection.classList.remove("kp-is-visible");
        this.setupOpen = false;
      }
    } catch (err) {
      this.setupFeedbackEl.className = "kp-setup-feedback kp-err";
      this.setupFeedbackEl.textContent =
        err instanceof Error ? err.message : "Ayarlar kaydedilemedi.";
    } finally {
      this.saveConfigBtn.disabled = false;
    }
  }
}
