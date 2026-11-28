import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
// Type-only: the ~300KB html5-qrcode runtime is dynamically imported inside
// startScanner() so it loads only when the user opens the scanner tab.
import type { Html5Qrcode } from "html5-qrcode";
import { useNavigate } from "@solidjs/router";
import {
  type Actor,
  fetchActor,
  fetchDMContact,
  follow,
  searchRemote,
} from "@takosjp/yurucommu-api";
import { useApp } from "../lib/app-context.tsx";
import { useChat } from "../lib/chat-context.tsx";
import { DialogA11y } from "../lib/dialog.tsx";
import { handleTabListKeyDown } from "../lib/keyboard-shortcut.ts";
import { parseScannedContact } from "../lib/qr-contact.ts";
import {
  CloseIcon,
  fullHandle,
  SpinnerIcon,
  titleFor,
  UserAvatar,
} from "../lib/ui.tsx";
import { QrSvg } from "./QrSvg.tsx";

/**
 * True when the resolved actor really is the account the scanned handle
 * names: `searchRemote` is a free-text search, so its first hit can be an
 * unrelated look-alike. Compare username + AP-id host against the handle.
 */
function actorMatchesHandle(actor: Actor, handle: string): boolean {
  const match = /^@?([^@\s]+)@([^@\s/]+)$/.exec(handle);
  if (!match) return false;
  const [, user, host] = match;
  let apHost: string;
  try {
    apHost = new URL(actor.ap_id).host;
  } catch {
    return false;
  }
  const username = (actor.preferred_username || actor.username || "")
    .replace(/^@/, "")
    .split("@")[0];
  return (
    apHost.toLowerCase() === host.toLowerCase() &&
    username.toLowerCase() === user.toLowerCase()
  );
}

export function QRCodeModal(props: { onClose: () => void }) {
  const app = useApp();
  const chat = useChat();
  const navigate = useNavigate();

  const [tab, setTab] = createSignal<"myqr" | "scan">("myqr");
  const [scanning, setScanning] = createSignal(false);
  const [lookingUp, setLookingUp] = createSignal(false);
  const [scanResult, setScanResult] = createSignal<Actor | null>(null);
  const [cameraError, setCameraError] = createSignal<string | null>(null);
  const [scanDecodeError, setScanDecodeError] = createSignal<string | null>(
    null,
  );
  const [manualError, setManualError] = createSignal<string | null>(null);
  const [manualQuery, setManualQuery] = createSignal("");
  const [lastSource, setLastSource] = createSignal<"scan" | "manual">("scan");
  const [followBusy, setFollowBusy] = createSignal(false);
  const [followDone, setFollowDone] = createSignal(false);
  // A follow of a private local account or any remote account lands as a
  // pending request (awaiting approval), not an established follow.
  const [followPending, setFollowPending] = createSignal(false);
  let scannerRef: Html5Qrcode | null = null;
  let scannerGen = 0;
  let lookupGen = 0;
  let dialogRoot: HTMLDivElement | undefined;
  let manualInputRef: HTMLInputElement | undefined;
  let mounted = true;

  const myOrigin = () => app.origin();
  const myHost = () => {
    try {
      return new URL(myOrigin()).host;
    } catch {
      return window.location.host;
    }
  };

  // Same payload shape as yurucommu's QR so both products (and any fediverse
  // server reachable over WebFinger) can resolve it: a canonical profile URL
  // carrying the AP id, plus the username fragment for remote scanners.
  const qrUrl = () =>
    `${myOrigin()}/profile/${encodeURIComponent(
      app.actor().ap_id,
    )}#${app.actor().preferred_username}`;

  const stopScannerInstance = async (scanner: Html5Qrcode) => {
    try {
      await scanner.stop();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.toLowerCase().includes("not running")) {
        console.warn("Failed to stop QR scanner:", err);
      }
    }
    try {
      scanner.clear();
    } catch {
      /* container already unmounted */
    }
  };

  const stopScannerSafely = async () => {
    scannerGen += 1;
    const scanner = scannerRef;
    // Null the ref FIRST so tab flips / re-entries can't double-stop, and a
    // fresh startScanner() always builds a new instance.
    scannerRef = null;
    if (mounted) setScanning(false);
    if (!scanner) return;
    await stopScannerInstance(scanner);
  };

  onCleanup(() => {
    mounted = false;
    lookupGen += 1;
    void stopScannerSafely();
  });

  // Start/stop scanner when the tab changes. Track ONLY `tab`: startScanner()
  // writes setScanning(true) synchronously, so a bare effect that also read
  // scanning()/scanResult() would re-trigger itself.
  createEffect(
    on(tab, (current) => {
      if (current === "scan" && !scanning() && !scanResult() && !lookingUp()) {
        void startScanner();
      } else if (current !== "scan") {
        lookupGen += 1;
        setLookingUp(false);
        void stopScannerSafely();
      }
    }),
  );

  const lookUp = async (
    decodedText: string,
    source: "scan" | "manual" = "scan",
    parsedTarget?: ReturnType<typeof parseScannedContact>,
  ) => {
    const gen = ++lookupGen;
    setLastSource(source);
    setScanDecodeError(null);
    setManualError(null);
    const reportError = (message: string) => {
      if (source === "manual") setManualError(message);
      else setScanDecodeError(message);
    };
    const target =
      parsedTarget !== undefined
        ? parsedTarget
        : parseScannedContact(decodedText, myHost(), myOrigin());
    if (!target) {
      reportError(
        source === "manual"
          ? "@user@example.com 形式のハンドルまたはプロフィールURLを入力してください"
          : "このコードは友だち追加用ではありません",
      );
      if (source === "manual") {
        queueMicrotask(() => manualInputRef?.focus());
      }
      return;
    }
    setLookingUp(true);
    let failed = false;
    try {
      if (target.kind === "local") {
        const actor = await fetchActor(target.apId);
        if (!mounted || gen !== lookupGen) return;
        setScanResult(actor);
      } else {
        const results = await searchRemote(target.handle);
        if (!mounted || gen !== lookupGen) return;
        const matched = results.find((actor) =>
          actorMatchesHandle(actor, target.handle),
        );
        if (matched) setScanResult(matched);
        else {
          failed = true;
          reportError("ユーザーが見つかりませんでした");
        }
      }
    } catch (err) {
      console.error("QR contact lookup failed:", err);
      if (mounted && gen === lookupGen) {
        failed = true;
        reportError("ユーザーを確認できませんでした");
      }
    } finally {
      if (mounted && gen === lookupGen) {
        setLookingUp(false);
        if (source === "manual" && failed) {
          queueMicrotask(() => manualInputRef?.focus());
        }
      }
    }
  };

  const startScanner = async () => {
    const gen = ++scannerGen;
    const prev = scannerRef;
    scannerRef = null;
    if (prev) await stopScannerInstance(prev);
    if (!mounted || gen !== scannerGen || tab() !== "scan") {
      if (mounted && gen === scannerGen) setScanning(false);
      return;
    }
    setCameraError(null);
    setScanDecodeError(null);
    setManualError(null);
    setScanning(true);
    try {
      const { Html5Qrcode } = await import("html5-qrcode");
      if (
        !mounted ||
        gen !== scannerGen ||
        tab() !== "scan" ||
        scanResult() ||
        lookingUp()
      ) {
        if (mounted && gen === scannerGen) setScanning(false);
        return;
      }
      if (!document.getElementById("yurumeet-qr-scanner")) {
        if (mounted && gen === scannerGen) setScanning(false);
        return;
      }
      const scanner = new Html5Qrcode("yurumeet-qr-scanner");
      scannerRef = scanner;
      // html5-qrcode can deliver further decode callbacks for frames already
      // in flight before stop() resolves — latch the first hit so one scan
      // triggers exactly one lookup.
      let handled = false;
      await scanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        async (decodedText) => {
          if (handled || !mounted || gen !== scannerGen) return;
          handled = true;
          await stopScannerSafely();
          if (!mounted) return;
          await lookUp(decodedText, "scan");
        },
        () => {}, // ignore per-frame decode misses
      );
      if (!mounted || gen !== scannerGen || tab() !== "scan") {
        if (scannerRef === scanner) scannerRef = null;
        await stopScannerInstance(scanner);
        if (mounted && gen === scannerGen) setScanning(false);
      }
    } catch (err) {
      if (!mounted || gen !== scannerGen) return;
      console.error("Failed to start QR scanner:", err);
      if (scannerRef) {
        const failed = scannerRef;
        scannerRef = null;
        await stopScannerInstance(failed);
      }
      if (mounted && gen === scannerGen) {
        setCameraError("カメラを起動できませんでした");
        setScanning(false);
      }
    }
  };

  const submitManual = async (event: Event) => {
    event.preventDefault();
    const raw = manualQuery().trim();
    if (!raw || lookingUp()) return;
    const target = parseScannedContact(raw, myHost(), myOrigin());
    if (!target) {
      await lookUp(raw, "manual", null);
      return;
    }
    await stopScannerSafely();
    if (!mounted) return;
    await lookUp(raw, "manual", target);
  };

  const isSelf = () => scanResult()?.ap_id === app.actor().ap_id;

  const handleFollow = async () => {
    const result = scanResult();
    if (!result || followBusy()) return;
    setFollowBusy(true);
    try {
      const { status } = await follow(result.ap_id);
      if (status === "pending") setFollowPending(true);
      else setFollowDone(true);
      chat.refetchContacts();
    } catch (err) {
      console.error("Failed to follow:", err);
      app.toast("フォローに失敗しました", "error");
    } finally {
      setFollowBusy(false);
    }
  };

  const openTalk = async () => {
    const result = scanResult();
    if (!result) return;
    try {
      const contact = await fetchDMContact(result.ap_id);
      if (contact) {
        props.onClose();
        navigate("/?tab=talk");
        chat.selectContact(contact);
      } else {
        app.toast("相互フォローになるとトークできます");
      }
    } catch {
      app.toast("トークを開けませんでした", "error");
    }
  };

  const handleShare = async () => {
    if (navigator.share) {
      try {
        await navigator.share({
          title: `${titleFor(app.actor())} を友だち追加`,
          url: qrUrl(),
        });
      } catch {
        // user cancelled sharing
      }
    } else {
      try {
        await navigator.clipboard.writeText(qrUrl());
        app.toast("リンクをコピーしました");
      } catch {
        app.toast("コピーに失敗しました", "error");
      }
    }
  };

  const resetScan = (restartCamera = true) => {
    lookupGen += 1;
    setScanResult(null);
    setScanDecodeError(null);
    setManualError(null);
    setFollowDone(false);
    setFollowPending(false);
    setLookingUp(false);
    if (restartCamera) {
      setCameraError(null);
      if (tab() === "scan") void startScanner();
    } else {
      queueMicrotask(() => focusManualInput());
    }
  };

  const focusManualInput = () => {
    manualInputRef?.focus();
    manualInputRef?.select();
  };

  return (
    <div
      class="p-sheet"
      role="dialog"
      aria-modal="true"
      aria-label="友だち追加"
      ref={(el) => (dialogRoot = el)}
    >
      <DialogA11y root={() => dialogRoot} onClose={props.onClose} />
      <button
        type="button"
        class="p-sheet-dismiss"
        aria-label="閉じる"
        onClick={props.onClose}
      />
      <div class="p-sheet-panel">
        <div class="p-sheet-head">
          <strong>友だち追加</strong>
          <button type="button" onClick={props.onClose} aria-label="閉じる">
            <CloseIcon />
          </button>
        </div>
        <div
          class="p-qr-tabs"
          role="tablist"
          aria-label="友だち追加の方法"
          onKeyDown={(event) =>
            handleTabListKeyDown(event, event.currentTarget)
          }
        >
          <button
            id="qr-tab-myqr"
            type="button"
            role="tab"
            aria-selected={tab() === "myqr"}
            aria-controls="qr-tabpanel"
            tabindex={tab() === "myqr" ? 0 : -1}
            classList={{ "is-active": tab() === "myqr" }}
            onClick={() => setTab("myqr")}
          >
            マイQRコード
          </button>
          <button
            id="qr-tab-scan"
            type="button"
            role="tab"
            aria-selected={tab() === "scan"}
            aria-controls="qr-tabpanel"
            tabindex={tab() === "scan" ? 0 : -1}
            classList={{ "is-active": tab() === "scan" }}
            onClick={() => setTab("scan")}
          >
            スキャン
          </button>
        </div>
        <div
          id="qr-tabpanel"
          role="tabpanel"
          aria-labelledby={tab() === "myqr" ? "qr-tab-myqr" : "qr-tab-scan"}
          class="p-sheet-body p-qr-body"
        >
          <Show
            when={tab() === "myqr"}
            fallback={
              <div class="p-qr-scan">
                <Show when={lookingUp()}>
                  <div class="p-qr-state">
                    <SpinnerIcon />
                    <p>確認中…</p>
                  </div>
                </Show>

                <Show when={!lookingUp() && scanResult()}>
                  {(result) => (
                    <div class="p-qr-result">
                      <UserAvatar value={result()} size={72} />
                      <strong>{titleFor(result())}</strong>
                      <small>{fullHandle(result())}</small>
                      <Show when={result().summary}>
                        <p class="p-qr-result-bio">{result().summary}</p>
                      </Show>
                      <Show
                        when={!isSelf()}
                        fallback={<p class="p-qr-self">これはあなたです</p>}
                      >
                        <div class="p-qr-result-actions">
                          <Show
                            when={
                              !followDone() &&
                              !followPending() &&
                              !result().is_following
                            }
                            fallback={
                              <span
                                classList={{
                                  "p-qr-followed": true,
                                  "is-pending": followPending(),
                                }}
                              >
                                {followPending()
                                  ? "リクエスト済み"
                                  : result().is_following && !followDone()
                                    ? "フォロー中"
                                    : "追加しました"}
                              </span>
                            }
                          >
                            <button
                              type="button"
                              class="p-qr-follow"
                              disabled={followBusy()}
                              onClick={() => void handleFollow()}
                            >
                              {followBusy() ? "追加中…" : "友だち追加"}
                            </button>
                          </Show>
                          <button
                            type="button"
                            class="p-qr-talk"
                            onClick={() => void openTalk()}
                          >
                            トーク
                          </button>
                        </div>
                        <Show when={followDone() && !result().is_followed_by}>
                          {/* 友だち追加 is a one-way follow; the 友だち list
                              shows mutuals only — say so instead of leaving
                              the new addition invisibly "missing". */}
                          <p class="p-qr-hint">
                            相手が追加すると友だちに表示されます
                          </p>
                        </Show>
                      </Show>
                      <button
                        type="button"
                        class="p-qr-again"
                        onClick={() =>
                          resetScan(
                            !(lastSource() === "manual" && cameraError()),
                          )
                        }
                      >
                        {lastSource() === "manual" && cameraError()
                          ? "別の友だちを探す"
                          : "もう一度スキャン"}
                      </button>
                    </div>
                  )}
                </Show>

                <Show
                  when={
                    !lookingUp() &&
                    !scanResult() &&
                    (cameraError() || scanDecodeError())
                  }
                >
                  <div class="p-qr-state" role="alert">
                    <p class="p-qr-error">
                      {cameraError() ?? scanDecodeError()}
                    </p>
                    <Show when={cameraError()}>
                      <p class="p-qr-hint">
                        カメラが使えない場合は、ハンドルまたはプロフィールURLを入力して友だちを探せます。
                      </p>
                    </Show>
                    <div class="p-qr-state-actions">
                      <button
                        type="button"
                        class="p-qr-again"
                        onClick={() => resetScan(true)}
                      >
                        {cameraError() ? "もう一度試す" : "もう一度スキャン"}
                      </button>
                      <button
                        type="button"
                        class="p-qr-again"
                        onClick={focusManualInput}
                      >
                        ハンドルを入力
                      </button>
                    </div>
                  </div>
                </Show>

                <Show
                  when={
                    !lookingUp() &&
                    !scanResult() &&
                    !cameraError() &&
                    !scanDecodeError()
                  }
                >
                  <Show
                    when={scanning()}
                    fallback={
                      <div class="p-qr-state">
                        <button
                          type="button"
                          class="p-qr-again"
                          onClick={() => void startScanner()}
                        >
                          カメラを再開
                        </button>
                      </div>
                    }
                  >
                    <div id="yurumeet-qr-scanner" class="p-qr-viewfinder" />
                    <p class="p-qr-hint">
                      友だちのQRコードを読み取ってください
                    </p>
                  </Show>
                </Show>

                <Show when={!scanResult()}>
                  <form
                    class="p-qr-manual"
                    aria-busy={lookingUp() || undefined}
                    onSubmit={(e) => void submitManual(e)}
                  >
                    <label for="qr-manual-handle" class="p-qr-manual-label">
                      ハンドル・プロフィールURLで探す
                    </label>
                    <div class="p-qr-manual-row">
                      <input
                        id="qr-manual-handle"
                        ref={manualInputRef}
                        type="text"
                        class="p-qr-manual-input"
                        value={manualQuery()}
                        readOnly={lookingUp()}
                        onInput={(event) => {
                          setManualQuery(event.currentTarget.value);
                          if (manualError()) setManualError(null);
                        }}
                        placeholder={`@user@${myHost()}`}
                        autocomplete="off"
                        autocapitalize="none"
                        spellcheck={false}
                        aria-invalid={manualError() ? true : undefined}
                        aria-describedby={
                          manualError() ? "qr-manual-error" : undefined
                        }
                      />
                      <button
                        type="submit"
                        class="p-qr-manual-submit"
                        disabled={!manualQuery().trim() || lookingUp()}
                      >
                        {lookingUp() ? "検索中…" : "探す"}
                      </button>
                    </div>
                    <Show when={manualError()}>
                      {(message) => (
                        <p id="qr-manual-error" class="p-qr-error" role="alert">
                          {message()}
                        </p>
                      )}
                    </Show>
                  </form>
                </Show>
              </div>
            }
          >
            <div class="p-qr-mine">
              <UserAvatar value={app.actor()} size={56} />
              <strong>{titleFor(app.actor())}</strong>
              <small>{fullHandle(app.actor())}</small>
              <div class="p-qr-code">
                <QrSvg
                  value={qrUrl()}
                  size={192}
                  label="友だち追加用のQRコード"
                />
              </div>
              <p class="p-qr-hint">
                このコードをスキャンすると友だち追加できます
              </p>
              <button
                type="button"
                class="p-qr-share"
                onClick={() => void handleShare()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="6" cy="12" r="2.4" />
                  <circle cx="17" cy="6" r="2.4" />
                  <circle cx="17" cy="18" r="2.4" />
                  <path d="m8.2 10.9 6.6-3.8M8.2 13.1l6.6 3.8" />
                </svg>
                リンクを共有
              </button>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
