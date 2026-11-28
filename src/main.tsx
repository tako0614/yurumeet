import { render } from "solid-js/web";
import {
  createEffect,
  createMemo,
  createSignal,
  ErrorBoundary,
  For,
  lazy,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from "solid-js";
import { DialogA11y } from "./lib/dialog.tsx";
import { A, Route, Router } from "@solidjs/router";
import {
  fetchDMUnreadCount,
  fetchUnreadCount,
  getYurucommuApiTransport,
  refreshBrowserNotificationPush,
} from "@takosjp/yurucommu-api";
import App from "./App.tsx";
import { ServerConnect, SignedOut } from "./components/AuthScreens.tsx";
import { ChatPane } from "./components/ChatPane.tsx";
import { NavRail } from "./components/NavRail.tsx";
import {
  AppProvider,
  type ConfirmOptions,
  type ToastAction,
  type ToastTone,
  useApp,
} from "./lib/app-context.tsx";
import { ChatProvider, useChat } from "./lib/chat-context.tsx";
import {
  configureYurumeetServerOrigin,
  readYurumeetServerOrigin,
} from "./server-config.ts";
import {
  clearYurumeBrowserPushBeforeSignOut,
  createGuardedBrowserPushRuntime,
  resolveYurumeBrowserPushConfig,
} from "./lib/browser-push.ts";
import { suppressTakosumiOidcAutoStart } from "./lib/auth-config.ts";
import { createAuthSessionController } from "./lib/auth-session.ts";
import {
  postYurumeetLogout,
  readYurumeetCurrentActor,
} from "./lib/auth-request.ts";
import { installStaleAssetReload } from "./lib/chunk-reload.ts";
import { createUnreadBadgeRefresh } from "./lib/badge-refresh.ts";
import { acquireInert, restoreOverlayFocus } from "./lib/mobile-overlay.ts";
import { formatYurumeetTitle } from "./lib/page-title.ts";
import "./lib/theme.ts";
import "./styles.css";

const PostDetailPage = lazy(() => import("./pages/PostDetailPage.tsx"));
const ProfilePage = lazy(() => import("./pages/ProfilePage.tsx"));
const NotificationsPage = lazy(() => import("./pages/NotificationsPage.tsx"));
const BookmarksPage = lazy(() => import("./pages/BookmarksPage.tsx"));
const SettingsPage = lazy(() => import("./pages/SettingsPage.tsx"));
const CommunityPage = lazy(() => import("./pages/CommunityPage.tsx"));

const initialOrigin = readYurumeetServerOrigin();
if (initialOrigin) configureYurumeetServerOrigin(initialOrigin);

let toastSeq = 0;

type ConfirmState = {
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
  cleanup: () => void;
};

function AppRoot(props: { children?: JSX.Element }) {
  const [serverOrigin, setServerOrigin] = createSignal<string | null>(
    initialOrigin,
  );
  const authSession = createAuthSessionController(
    {
      readCurrentActor: readYurumeetCurrentActor,
      postLogout: postYurumeetLogout,
      clearPush: clearYurumeBrowserPushBeforeSignOut,
      suppressOidc: suppressTakosumiOidcAutoStart,
    },
    {
      origin: initialOrigin,
      actor: null,
      logoutErrorText:
        "ログアウトできませんでした。現在もログインしています。もう一度ログアウトしてください。",
      observationErrorText:
        "認証状態を確認できませんでした。サーバーへの接続を確認して再試行してください。",
    },
  );
  const [auth, setAuth] = createSignal(authSession.read());
  let authScopeEpoch = 0;
  let authScope = JSON.stringify([initialOrigin, null]);
  const unsubscribeAuth = authSession.subscribe((state) => {
    const scope = JSON.stringify([state.origin, state.actor?.ap_id ?? null]);
    if (scope !== authScope) {
      authScope = scope;
      authScopeEpoch += 1;
    }
    setAuth(state);
  });
  const actor = () => auth().actor;
  const refetchActor = () => authSession.refresh();
  onCleanup(() => {
    unsubscribeAuth();
    authSession.dispose();
  });
  if (initialOrigin) void refetchActor();
  const [toasts, setToasts] = createSignal<
    { id: number; message: string; tone: ToastTone; action?: ToastAction }[]
  >([]);
  const [unreadTalk, setUnreadTalk] = createSignal(0);
  const [unreadNotifications, setUnreadNotifications] = createSignal(0);
  const [confirmState, setConfirmState] = createSignal<ConfirmState | null>(
    null,
  );

  const settleConfirm = (value: boolean, expected = confirmState()) => {
    const state = confirmState();
    if (!state || state !== expected) return;
    setConfirmState(null);
    state.cleanup();
    state.resolve(value);
  };

  const confirm = (options: ConfirmOptions) =>
    new Promise<boolean>((resolve) => {
      // An already-retired caller must not replace another live dialog.
      if (options.signal?.aborted) {
        resolve(false);
        return;
      }
      settleConfirm(false);
      const abort = () => settleConfirm(false, state);
      const state: ConfirmState = {
        options,
        resolve,
        cleanup: () => options.signal?.removeEventListener("abort", abort),
      };
      setConfirmState(state);
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
    });

  let logoutConfirmPending = false;
  const requestLogout = async () => {
    const captured = authSession.read();
    const capturedEpoch = authScopeEpoch;
    if (
      logoutConfirmPending ||
      captured.logoutBusy ||
      !captured.actor ||
      !captured.origin
    )
      return;
    logoutConfirmPending = true;
    try {
      const accepted = await confirm({
        title: "ログアウト",
        message: "ログアウトしますか?",
        confirmLabel: "ログアウト",
      });
      const current = authSession.read();
      if (
        !accepted ||
        authScopeEpoch !== capturedEpoch ||
        current.origin !== captured.origin ||
        current.actor?.ap_id !== captured.actor.ap_id ||
        current.logoutBusy
      )
        return;
      // The confirmation has settled before auth state can unmount its host.
      await authSession.logout();
    } finally {
      logoutConfirmPending = false;
    }
  };

  createEffect(() => {
    if (auth().error || !actor()) settleConfirm(false);
  });
  onCleanup(() => settleConfirm(false));

  const badgeRefresh = createUnreadBadgeRefresh({
    readers: {
      talk: async () => (await fetchDMUnreadCount()).total ?? 0,
      notifications: async () => (await fetchUnreadCount()) ?? 0,
    },
    captureScope: () => {
      const state = auth();
      const currentActor = state.actor;
      const origin = state.origin;
      if (
        state.error ||
        state.loading ||
        state.logoutBusy ||
        !currentActor ||
        !origin
      )
        return null;
      const transport = getYurucommuApiTransport();
      return {
        origin,
        actorApId: currentActor.ap_id,
        authEpoch: authSession.epoch(),
        transport,
        talkUrl: transport.resolveUrl("/api/dm/unread/count"),
        notificationsUrl: transport.resolveUrl(
          "/api/notifications/unread/count",
        ),
      };
    },
    isScopeCurrent: (scope) => {
      const state = auth();
      const transport = getYurucommuApiTransport();
      return (
        !state.error &&
        !state.loading &&
        !state.logoutBusy &&
        state.origin === scope.origin &&
        state.actor?.ap_id === scope.actorApId &&
        authSession.epoch() === scope.authEpoch &&
        transport === scope.transport &&
        transport.resolveUrl("/api/dm/unread/count") === scope.talkUrl &&
        transport.resolveUrl("/api/notifications/unread/count") ===
          scope.notificationsUrl
      );
    },
    apply: (channel, count) => {
      if (channel === "talk") setUnreadTalk(count);
      else setUnreadNotifications(count);
    },
    clear: () => {
      setUnreadTalk(0);
      setUnreadNotifications(0);
    },
  });
  const refreshBadges = () => badgeRefresh.refresh();

  let lastBadgeScopeKey: string | null = null;
  createEffect(() => {
    const state = auth();
    const apId = state.actor?.ap_id;
    const origin = state.origin;
    const epoch = authSession.epoch();
    const busy = state.logoutBusy;
    const scopeKey = JSON.stringify([
      origin,
      apId ?? null,
      epoch,
      busy,
      !!state.error,
    ]);
    if (scopeKey !== lastBadgeScopeKey) {
      lastBadgeScopeKey = scopeKey;
      // Retire pending reads on every session generation transition,
      // including same-principal logout/re-auth. Counts belong to that session.
      badgeRefresh.retire();
    }
    if (!state.error && !state.loading && !busy && apId && origin)
      badgeRefresh.refresh();
  });

  onMount(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshBadges();
    }, 20000);
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshBadges();
    };
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    });
  });
  createEffect(() => {
    if (auth().error || auth().loading || !actor()) return;
    const origin = auth().origin;
    if (!origin) return;
    const epoch = authScopeEpoch;
    const cleanup = new AbortController();
    onCleanup(() => cleanup.abort());
    const runtime = createGuardedBrowserPushRuntime(cleanup.signal, origin);
    void resolveYurumeBrowserPushConfig()
      .then((config) => {
        if (
          cleanup.signal.aborted ||
          authScopeEpoch !== epoch ||
          auth().error ||
          auth().loading ||
          !actor() ||
          config?.serverOrigin !== origin
        )
          return;
        return refreshBrowserNotificationPush(config, runtime);
      })
      .catch(() => {});
  });

  const dismissToast = (id: number) => {
    setToasts((prev) => prev.filter((entry) => entry.id !== id));
  };

  const toast = (
    message: string,
    tone: ToastTone = "info",
    action?: ToastAction,
  ) => {
    const id = ++toastSeq;
    setToasts((prev) => [...prev, { id, message, tone, action }]);
    // Leave actionable toasts (undo) up longer than pure notices.
    window.setTimeout(() => dismissToast(id), action ? 6000 : 3600);
  };

  const connectServer = (origin: string) => {
    settleConfirm(false);
    authSession.configure(origin, null, true);
    setServerOrigin(origin);
    void refetchActor();
  };

  const ToastHost = () => (
    <div class="yc-toast-host" aria-live="polite" aria-atomic="false">
      <For each={toasts()}>
        {(entry) => (
          <div
            classList={{ "yc-toast": true, "is-error": entry.tone === "error" }}
            // Errors must interrupt the screen reader (assertive), not queue
            // behind whatever it is currently reading.
            role={entry.tone === "error" ? "alert" : undefined}
          >
            {entry.message}
            <Show when={entry.action}>
              {(action) => (
                <button
                  type="button"
                  class="yc-toast-action"
                  onClick={() => {
                    dismissToast(entry.id);
                    action().run();
                  }}
                >
                  {action().label}
                </button>
              )}
            </Show>
          </div>
        )}
      </For>
    </div>
  );

  return (
    <Show
      when={serverOrigin()}
      fallback={<ServerConnect onConnect={connectServer} />}
    >
      {(origin) => (
        <Show
          // A server/network failure is NOT "signed out": show a connection
          // error with retry instead of the sign-in screen. While a retry is
          // in flight the normal loading branch below takes over.
          when={!auth().error || auth().loading}
          fallback={
            <ConnectionError
              message={
                auth().logoutError
                  ? "ログアウトの完了を確認できませんでした。認証状態を再確認してください。"
                  : (auth().error ?? undefined)
              }
              onRetry={() => void refetchActor()}
            />
          }
        >
          <Show
            when={!auth().error && actor()?.ap_id}
            keyed
            fallback={
              <Show
                when={!auth().loading && auth().navigationAllowed}
                fallback={<div class="yc-boot" />}
              >
                <SignedOut origin={origin()} />
              </Show>
            }
          >
            {(_principal) => (
              <AppProvider
                value={{
                  // Key the provider lifetime by AP identity, preserving the
                  // current same-principal profile through ordinary refresh.
                  actor: () => actor()!,
                  origin,
                  authEpoch: () => {
                    auth();
                    return authSession.epoch();
                  },
                  refetchActor: () => void refetchActor(),
                  logout: requestLogout,
                  logoutBusy: () => auth().logoutBusy,
                  toast,
                  confirm,
                  unreadTalk,
                  unreadNotifications,
                  refreshBadges,
                }}
              >
                <Show when={auth().logoutBusy || auth().logoutError}>
                  <div
                    class="yc-logout-status"
                    role={auth().logoutError ? "alert" : "status"}
                  >
                    <span>
                      {auth().logoutBusy
                        ? "ログアウトの結果を確認しています…"
                        : auth().logoutError}
                    </span>
                    <Show when={auth().logoutError && !auth().logoutBusy}>
                      <button
                        type="button"
                        onClick={() => void requestLogout()}
                      >
                        もう一度ログアウト
                      </button>
                    </Show>
                  </div>
                </Show>
                <ChatProvider>
                  <Shell>{props.children}</Shell>
                </ChatProvider>
                <ToastHost />
                <ConfirmHost state={confirmState()} onSettle={settleConfirm} />
              </AppProvider>
            )}
          </Show>
        </Show>
      )}
    </Show>
  );
}

function NotFoundPage() {
  createEffect(() => {
    document.title = formatYurumeetTitle("ページが見つかりません");
  });
  return (
    <main class="p-notfound">
      <section>
        <h1>ページが見つかりません</h1>
        <p>お探しのページは存在しないか、移動した可能性があります。</p>
        <A href="/">ホームに戻る</A>
      </section>
    </main>
  );
}

function ConnectionError(props: { onRetry: () => void; message?: string }) {
  createEffect(() => {
    document.title = formatYurumeetTitle("接続エラー");
  });
  return (
    <main class="p-connect">
      <section>
        <div class="connect-logo" aria-hidden="true">
          <span>yurumeet</span>
        </div>
        <h1>接続エラー</h1>
        <p role="alert">
          {props.message ?? "サーバーに接続できませんでした。"}
        </p>
        <button type="button" onClick={props.onRetry}>
          再試行
        </button>
      </section>
    </main>
  );
}

function Shell(props: { children?: JSX.Element }) {
  const app = useApp();
  const chat = useChat();
  const mobileMedia =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 768px)")
      : null;
  const [isMobile, setIsMobile] = createSignal(mobileMedia?.matches ?? false);
  const chatOpen = createMemo(() => !!chat.selected());
  const [headerEl, setHeaderEl] = createSignal<HTMLElement | undefined>();
  const [panelEl, setPanelEl] = createSignal<HTMLDivElement | undefined>();
  const [chatEl, setChatEl] = createSignal<HTMLDivElement | undefined>();

  onMount(() => {
    if (!mobileMedia) return;
    const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
    mobileMedia.addEventListener("change", onChange);
    onCleanup(() => mobileMedia.removeEventListener("change", onChange));
  });

  // On mobile, `.app-chat` slides over `.app-panel` and `.l-header` as a
  // full-viewport overlay. Ref-counted `inert` keeps keyboard focus and screen
  // readers inside whichever pane is actually visible, and restores focus to
  // the triggering room button when navigating back.
  createEffect(() => {
    const mobile = isMobile();
    const open = chatOpen();
    const header = headerEl();
    const panel = panelEl();
    const chatPane = chatEl();

    if (!mobile) return;

    if (!open) {
      const releaseChat = acquireInert(chatPane);
      onCleanup(releaseChat);
      return;
    }

    const active = document.activeElement;
    const opener =
      active instanceof HTMLElement &&
      (panel?.contains(active) || header?.contains(active))
        ? active
        : null;
    const openerContactId =
      opener?.getAttribute("data-contact-ap-id") ??
      untrack(() => chat.selected()?.ap_id ?? null);

    const releasePanel = acquireInert(panel);
    const releaseHeader = acquireInert(header);

    queueMicrotask(() => {
      if (!isMobile() || !chatOpen() || !chatPane?.isConnected) return;
      if (
        document.activeElement instanceof HTMLElement &&
        chatPane.contains(document.activeElement)
      ) {
        return;
      }
      const backButton =
        chatPane.querySelector<HTMLElement>(".p-talk-chat-prev");
      (backButton ?? chatPane).focus();
    });

    onCleanup(() => {
      releasePanel();
      releaseHeader();
      if (isMobile() && !chatOpen()) {
        const replacement =
          !opener?.isConnected && openerContactId && panel
            ? (Array.from(
                panel.querySelectorAll<HTMLElement>("[data-contact-ap-id]"),
              ).find(
                (el) =>
                  el.getAttribute("data-contact-ap-id") === openerContactId,
              ) ?? null)
            : null;
        restoreOverlayFocus(replacement ?? opener, document);
      }
    });
  });

  return (
    <>
      <a href="#main" class="yc-skip-link">
        本文へスキップ
      </a>
      <NavRail
        ref={(el) => setHeaderEl(el)}
        actor={app.actor()}
        hideOnMobile={!!chat.selected()}
        unreadTalk={app.unreadTalk()}
        unreadNotifications={app.unreadNotifications()}
      />
      <main
        id="main"
        tabIndex={-1}
        class="app-main"
        classList={{ "is-chat-open": !!chat.selected() }}
      >
        <div class="app-panel" ref={(el) => setPanelEl(el)}>
          {props.children}
        </div>
        <div class="app-chat" tabIndex={-1} ref={(el) => setChatEl(el)}>
          <ChatPane isMobile={isMobile()} />
        </div>
      </main>
    </>
  );
}

function ConfirmHost(props: {
  state: ConfirmState | null;
  onSettle: (value: boolean, state: ConfirmState) => void;
}) {
  let dialogRoot: HTMLDivElement | undefined;
  return (
    <Show when={props.state} keyed>
      {(state) => (
        <div
          class="yc-confirm-scrim"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget)
              props.onSettle(false, state);
          }}
        >
          <div
            class="yc-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label={state.options.title}
            ref={(el) => (dialogRoot = el)}
          >
            <DialogA11y
              root={() => dialogRoot}
              onClose={() => props.onSettle(false, state)}
            />
            <strong>{state.options.title}</strong>
            <Show when={state.options.message}>
              <p>{state.options.message}</p>
            </Show>
            <div class="yc-confirm-actions">
              {/* Destructive confirms start focused on the SAFE choice so a
                  reflexive Enter can't execute the dangerous action. */}
              <button
                type="button"
                class="yc-confirm-cancel"
                autofocus={!!state.options.danger}
                onClick={() => props.onSettle(false, state)}
              >
                {state.options.cancelLabel ?? "キャンセル"}
              </button>
              <button
                type="button"
                autofocus={!state.options.danger}
                classList={{
                  "yc-confirm-ok": true,
                  "is-danger": !!state.options.danger,
                }}
                onClick={() => props.onSettle(true, state)}
              >
                {state.options.confirmLabel ?? "OK"}
              </button>
            </div>
          </div>
        </div>
      )}
    </Show>
  );
}

// Mirrors yurucommu's AppErrorFallback: a rendering failure anywhere below the
// Router (most often a route chunk that no longer exists after a redeploy) has
// to end in something the user can act on, not a blank page.
function AppErrorFallback() {
  createEffect(() => {
    document.title = formatYurumeetTitle("問題が発生しました");
  });
  return (
    <main class="p-connect">
      <section>
        <div class="connect-logo" aria-hidden="true">
          <span>yurumeet</span>
        </div>
        <h1>問題が発生しました</h1>
        <p>
          画面を表示できませんでした。再読み込みすると復帰する場合があります。
        </p>
        <button
          type="button"
          onClick={() => {
            if (window.navigator.onLine !== false) window.location.reload();
          }}
        >
          再読み込み
        </button>
      </section>
    </main>
  );
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("[yurume] root element not found");
}

// A redeploy replaces the hashed asset names the open tab still points at, so a
// lazy route resolves to a 404 and rejects. Recover by reloading (index.html is
// no-cache) before that reaches the boundary below.
installStaleAssetReload();

render(
  () => (
    <ErrorBoundary fallback={() => <AppErrorFallback />}>
      <Router root={AppRoot}>
        <Route path="/" component={App} />
        <Route path="/post/*postId" component={PostDetailPage} />
        <Route path="/profile" component={ProfilePage} />
        <Route path="/profile/*actorId" component={ProfilePage} />
        <Route path="/users/:username" component={ProfilePage} />
        <Route path="/notifications" component={NotificationsPage} />
        <Route path="/bookmarks" component={BookmarksPage} />
        <Route path="/settings" component={SettingsPage} />
        <Route path="/communities/*communityId" component={CommunityPage} />
        {/* Unknown paths get a real 404 view instead of silently rendering
          the talk app; every deep-link route is declared above. */}
        <Route path="*" component={NotFoundPage} />
      </Router>
    </ErrorBoundary>
  ),
  root,
);
