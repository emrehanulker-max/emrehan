import { createRoot, type Root } from "react-dom/client";
import App from "./App";
import {
  PatcherBridge,
  type WebShellBridgeContext,
} from "./shell/PatcherBridge";

let activeRoot: Root | null = null;
let activeContainer: HTMLElement | null = null;

export function unmountKartPilot(): void {
  if (activeRoot) {
    try {
      activeRoot.unmount();
    } catch {
      // Ignore unmount errors during rapid hot-swap
    }
    activeRoot = null;
  }
  if (activeContainer) {
    activeContainer.innerHTML = "";
    activeContainer = null;
  }
}

export function mountKartPilot(
  container: HTMLElement,
  context?: WebShellBridgeContext,
): () => void {
  unmountKartPilot();
  PatcherBridge.registerWebShellContext(context ?? null);

  activeContainer = container;
  activeRoot = createRoot(container);
  activeRoot.render(<App webContext={context} />);

  return () => {
    unmountKartPilot();
  };
}

declare global {
  interface Window {
    __KARTPILOT_APP__?: {
      mountKartPilot: typeof mountKartPilot;
      unmountKartPilot: typeof unmountKartPilot;
    };
    __KARTPILOT_MOUNT__?: typeof mountKartPilot;
    __KARTPILOT_DISABLE_AUTO_MOUNT__?: boolean;
  }
}

if (typeof window !== "undefined") {
  window.__KARTPILOT_APP__ = {
    mountKartPilot,
    unmountKartPilot,
  };
  window.__KARTPILOT_MOUNT__ = mountKartPilot;

  const autoMountIfStandalone = () => {
    if (window.__KARTPILOT_DISABLE_AUTO_MOUNT__) {
      return;
    }
    const rootEl = document.getElementById("root");
    if (rootEl && !activeRoot) {
      mountKartPilot(rootEl);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoMountIfStandalone, {
      once: true,
    });
  } else {
    autoMountIfStandalone();
  }
}
