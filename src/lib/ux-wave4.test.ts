import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isPrimarySubmitShortcut } from "./keyboard-shortcut.ts";

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("Wave 4 keyboard submit shortcut", () => {
  test("triggers on IME-safe Ctrl+Enter and Cmd+Enter only", () => {
    const base = {
      key: "Enter",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 13,
    };

    expect(isPrimarySubmitShortcut({ ...base, ctrlKey: true })).toBe(true);
    expect(isPrimarySubmitShortcut({ ...base, metaKey: true })).toBe(true);

    // Plain Enter, Alt+Enter, other keys, and IME events must be ignored.
    expect(isPrimarySubmitShortcut(base)).toBe(false);
    expect(
      isPrimarySubmitShortcut({ ...base, ctrlKey: true, altKey: true }),
    ).toBe(false);
    expect(isPrimarySubmitShortcut({ ...base, ctrlKey: true, key: "a" })).toBe(
      false,
    );
    expect(
      isPrimarySubmitShortcut({ ...base, ctrlKey: true, isComposing: true }),
    ).toBe(false);
    expect(
      isPrimarySubmitShortcut({ ...base, metaKey: true, keyCode: 229 }),
    ).toBe(false);
  });
});

describe("Wave 4 QRCodeModal manual fallback, contrast fixes, skeletons, and modal ergonomics", () => {
  test("QRCodeModal provides manual handle/URL lookup alongside camera error recovery", () => {
    const qrSrc = readFileSync(
      new URL("../components/QRCodeModal.tsx", import.meta.url),
      "utf8",
    );
    expect(qrSrc).toContain('id="qr-manual-handle"');
    expect(qrSrc).toContain('class="p-qr-manual"');
    expect(qrSrc).toContain("ハンドルまたはプロフィールURLを入力して");
    expect(qrSrc).toContain("ハンドルを入力");
    expect(qrSrc).toContain('id="qr-manual-error"');
    expect(qrSrc).toContain('role="alert"');
    // Scanner lifecycle uses a monotonic generation guard and keeps the manual
    // form mounted during lookups so focus is never dropped to document.body.
    expect(qrSrc).toContain("let scannerGen = 0;");
    expect(qrSrc).toContain("gen !== scannerGen");
    expect(qrSrc).toContain("<Show when={!scanResult()}>");
    expect(qrSrc).toContain("queueMicrotask(() => manualInputRef?.focus())");
    expect(qrSrc).toContain("カメラを再開");
    // Keeps persistent tabpanel contract from Wave 3 intact.
    expect(qrSrc).toContain('id="qr-tabpanel"');
  });

  test("site/404.html primary button, code label, focus ring, and nav landmark meet WCAG AA", () => {
    const html = readFileSync(
      new URL("../../site/404.html", import.meta.url),
      "utf8",
    );
    const bg = html.match(/--bg:\s*(#[0-9a-fA-F]{6})/)?.[1] ?? "";
    const accentBtn =
      html.match(/--accent-btn:\s*(#[0-9a-fA-F]{6})/)?.[1] ?? "";
    const accentText =
      html.match(/--accent-text:\s*(#[0-9a-fA-F]{6})/)?.[1] ?? "";

    expect(contrastRatio("#ffffff", accentBtn)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(accentText, bg)).toBeGreaterThanOrEqual(4.5);
    expect(html).toContain("background: var(--accent-btn);");
    expect(html).toContain("a:focus-visible");
    expect(html).toContain('aria-label="エラーページメニュー"');
    expect(html).toContain("min-height: 44px;");
  });

  test("CSS fixes OIDC provider icon contrast, dark-mode empty CTA border, and mobile 44px form targets", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

    const providerIcon =
      css.match(/\.p-connect-provider-icon\s*\{[^}]*\}/)?.[0] ?? "";
    expect(providerIcon).toContain("background: rgba(0, 0, 0, 0.22);");
    expect(providerIcon).not.toContain("rgba(255, 255, 255, 0.2)");

    const emptyCta = css.match(/\.p-home-empty-cta\s*\{[^}]*\}/)?.[0] ?? "";
    expect(emptyCta).toContain("var(--ym-accent-border)");
    expect(emptyCta).not.toContain("#ffd2d2");

    // Lightbox uses constrained 1fr grid tracks and auto/min-0 image sizing so
    // global `img { width: 100%; height: 100% }` cannot overflow the viewport.
    const lightbox = css.match(/\.p-chat-lightbox\s*\{[^}]*\}/)?.[0] ?? "";
    expect(lightbox).toContain(
      "grid-template: minmax(0, 1fr) / minmax(0, 1fr);",
    );
    const lightboxImg =
      css.match(/\.p-chat-lightbox img\s*\{[^}]*\}/)?.[0] ?? "";
    expect(lightboxImg).toContain("width: auto;");
    expect(lightboxImg).toContain("height: auto;");
    expect(lightboxImg).toContain("min-width: 0;");
    expect(lightboxImg).toContain("min-height: 0;");

    const mobileBlock = css.slice(css.indexOf("@media (max-width: 768px)"));
    for (const selector of [
      ".p-composer-tool",
      ".p-qr-again",
      ".p-qr-manual-input",
      ".p-qr-manual-submit",
      ".p-composer-submit",
      ".p-composer-visibility",
      ".p-composer-cw",
      ".p-story-composer-actions button",
      ".p-edit-extra-head button",
      ".p-sheet-follow",
      ".p-sheet-row-open",
      ".yc-confirm-actions button",
      ".p-home-search input",
      ".p-talk-list-search input",
      ".p-talk-chat-search__field input",
      ".p-edit-field input",
      ".p-edit-extra-row input",
      ".p-settings-delete-input",
    ]) {
      expect(mobileBlock).toContain(selector);
    }

    // Reduced-motion media query pauses Wave 4 skeleton animations too.
    expect(css).toContain(".p-profile-skeleton-banner");
    expect(css).toContain(".p-community-skeleton-avatar");
    expect(css).toContain(".p-chat-skeleton-bubble");
  });

  test("layout-matched skeletons preserve loading semantics and release-browser text compatibility", () => {
    const chatSrc = readFileSync(
      new URL("../components/ChatPane.tsx", import.meta.url),
      "utf8",
    );
    const profileSrc = readFileSync(
      new URL("../pages/ProfilePage.tsx", import.meta.url),
      "utf8",
    );
    const communitySrc = readFileSync(
      new URL("../pages/CommunityPage.tsx", import.meta.url),
      "utf8",
    );
    const settingsSrc = readFileSync(
      new URL("../pages/SettingsPage.tsx", import.meta.url),
      "utf8",
    );

    // release-browser-history-read-order.mjs matches exact text "読み込み中...".
    expect(chatSrc).toContain(
      '<span class="yc-visually-hidden">読み込み中...</span>',
    );
    expect(chatSrc).toContain("p-chat-skeleton-list");
    expect(chatSrc).toContain('class="p-talk-chat-empty-row" role="alert"');
    expect(chatSrc).toContain("formatDateTime(item.expires_at)");
    expect(chatSrc).not.toContain(".toLocaleString()");

    expect(profileSrc).toContain("p-profile-skeleton");
    expect(profileSrc).toContain("p-sheet-skeleton");
    expect(profileSrc).toContain('"リクエスト済み"');
    // ReportModal keeps close enabled during in-flight submit so scoped dismissal works (release-browser-profile-action-scope).
    const reportModalSrc = profileSrc.slice(
      profileSrc.indexOf("function ReportModal("),
      profileSrc.indexOf("function ProfileLoading("),
    );
    expect(reportModalSrc).toContain(
      "<DialogA11y root={() => dialogRoot} onClose={props.onClose} />",
    );
    expect(reportModalSrc).not.toContain("disabled={submitting()}");
    expect(communitySrc).toContain("p-community-skeleton");
    expect(settingsSrc).toContain("listsLoading()");
    expect(settingsSrc).toContain("p-settings-skeleton");
  });

  test("ProfileEditModal uses a form with character counters, descriptive remove labels, and busy close guard", () => {
    const editSrc = readFileSync(
      new URL("../components/profile/ProfileEditModal.tsx", import.meta.url),
      "utf8",
    );
    expect(editSrc).toContain('<form\n        class="p-composer-panel"');
    expect(editSrc).toContain('type="submit" class="p-composer-submit"');
    expect(editSrc).toContain("{name().length} / {MAX_NAME}");
    expect(editSrc).toContain("{summary().length} / {MAX_BIO}");
    expect(editSrc).toContain("`追加情報 ${index + 1} を削除`");
    expect(editSrc).toContain("isPrimarySubmitShortcut");
    expect(editSrc).toContain("if (!busy()) props.onClose();");
  });

  test("PostMedia opens an accessible in-app lightbox and CommunityCreateModal explains invalid slugs", () => {
    const postCardSrc = readFileSync(
      new URL("../components/timeline/PostCard.tsx", import.meta.url),
      "utf8",
    );
    const appSrc = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const notifSrc = readFileSync(
      new URL("../pages/NotificationsPage.tsx", import.meta.url),
      "utf8",
    );
    const authSrc = readFileSync(
      new URL("../components/AuthScreens.tsx", import.meta.url),
      "utf8",
    );

    expect(postCardSrc).toContain('aria-label="画像プレビュー"');
    expect(postCardSrc).toContain("元の画像を開く");
    expect(postCardSrc).toContain(
      "if (event.altKey || event.ctrlKey || event.metaKey) return;",
    );
    expect(postCardSrc).toContain("(ほか${images().length - 4}枚)");
    expect(postCardSrc).toContain("isPrimarySubmitShortcut");

    expect(appSrc).toContain('id="community-slug-error"');
    expect(appSrc).toContain(
      "半角英数字とアンダースコア (_) を入力してください",
    );
    expect(appSrc).toContain("isPrimarySubmitShortcut");

    expect(notifSrc).toContain("すべて表示");
    expect(notifSrc).toContain("アーカイブした「");
    expect(notifSrc).toContain("disabled={archiveMutationPending()}");
    expect(authSrc).toContain('<div class="connect-logo" aria-hidden="true">');
  });
});
