/**
 * First-visit onboarding hint. Storage access is defensive: a private window or
 * a disabled localStorage must never block the map from starting.
 */

export const ONBOARDING_STORAGE_KEY = "sidera.onboarding";

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** True when the hint has already been dismissed (or storage is unreadable). */
export function readOnboardingDismissed(storage: Storage | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(ONBOARDING_STORAGE_KEY) === "dismissed";
  } catch {
    return false;
  }
}

export function storeOnboardingDismissed(storage: Storage | null = defaultStorage()): void {
  try {
    storage?.setItem(ONBOARDING_STORAGE_KEY, "dismissed");
  } catch {
    /* ignore: the hint just reappears next time */
  }
}

export class Onboarding {
  private card: HTMLElement;
  private dismissed = false;
  private listening = false;

  constructor(card: HTMLElement, close: HTMLButtonElement) {
    this.card = card;
    close.addEventListener("click", () => this.dismiss());
  }

  /** Show once, only if the visitor has not dismissed an earlier hint. */
  show(): void {
    if (this.dismissed || readOnboardingDismissed()) {
      return;
    }
    this.card.hidden = false;
    this.listen();
  }

  /** Auto-hide on the first real interaction with the canvas or keyboard. */
  private listen(): void {
    if (this.listening) {
      return;
    }
    this.listening = true;
    const once = () => this.dismiss();
    window.addEventListener("pointerdown", once, { once: true, passive: true });
    window.addEventListener("wheel", once, { once: true, passive: true });
    window.addEventListener("keydown", once, { once: true });
  }

  dismiss(): void {
    if (this.dismissed) {
      return;
    }
    this.dismissed = true;
    this.card.hidden = true;
    storeOnboardingDismissed();
  }
}
