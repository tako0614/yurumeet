import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { A, useNavigate, useParams } from "@solidjs/router";
import {
  type Actor,
  blockUser,
  fetchActor,
  fetchActorPosts,
  fetchDMContact,
  fetchFollowers,
  fetchFollowing,
  follow,
  muteUser,
  type Post,
  reportContent,
  unblockUser,
  unfollow,
  unmuteUser,
} from "@takosjp/yurucommu-api";
import { PageLayout, PageHeader } from "../components/PageLayout.tsx";
import { QRCodeModal } from "../components/QRCodeModal.tsx";
import { PostCard } from "../components/timeline/PostCard.tsx";
import { ProfileEditModal } from "../components/profile/ProfileEditModal.tsx";
import { useApp } from "../lib/app-context.tsx";
import { useChat } from "../lib/chat-context.tsx";
import { DialogA11y, MenuA11y } from "../lib/dialog.tsx";
import { isPrimarySubmitShortcut } from "../lib/keyboard-shortcut.ts";
import {
  attachmentSrc,
  CloseIcon,
  decodeApIdParam,
  formatJoined,
  fullHandle,
  PostCardSkeleton,
  postPath,
  profilePath,
  RowSkeleton,
  titleFor,
  UserAvatar,
} from "../lib/ui.tsx";

export default function ProfilePage() {
  const params = useParams();
  const app = useApp();
  const navigate = useNavigate();

  const targetActorId = () => {
    if (params.actorId) return decodeApIdParam(params.actorId);
    if (params.username) return `${app.origin()}/ap/users/${params.username}`;
    return app.actor().ap_id;
  };
  const isOwn = () => targetActorId() === app.actor().ap_id;

  const [profile, setProfile] = createSignal<Actor | null>(null);
  const [posts, setPosts] = createSignal<Post[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal(false);
  const [isFollowing, setIsFollowing] = createSignal(false);
  const [followPending, setFollowPending] = createSignal(false);
  const [followBusy, setFollowBusy] = createSignal(false);
  const [editOpen, setEditOpen] = createSignal<{
    actor: Actor;
    isCurrent: () => boolean;
  } | null>(null);
  const [followList, setFollowList] = createSignal<
    "followers" | "following" | null
  >(null);
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [ownMenuOpen, setOwnMenuOpen] = createSignal(false);
  const [qrOpen, setQrOpen] = createSignal(false);
  type ReportWindow = { actor: Actor; isCurrent: () => boolean };
  const [reportOpen, setReportOpen] = createSignal<ReportWindow | null>(null);
  const [muted, setMuted] = createSignal(false);
  const [blocked, setBlocked] = createSignal(false);
  const [cursor, setCursor] = createSignal<string | null>(null);
  const [hasMore, setHasMore] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const chat = useChat();
  let ownMenuBtnRef: HTMLButtonElement | undefined;
  let ownMenuListRef: HTMLDivElement | undefined;
  let otherMenuBtnRef: HTMLButtonElement | undefined;
  let otherMenuListRef: HTMLDivElement | undefined;

  const canSeePosts = () => {
    const p = profile();
    return !p?.is_private || isFollowing() || isOwn();
  };

  let gen = 0;
  // A remote profile may canonicalize the requested route to another Actor ID.
  let loadedProfileRouteId: string | null = null;
  // ID equality alone cannot reject outcomes from an earlier A→B→A visit.
  let routeEpoch = 0;
  const captureRoute = () => {
    const epoch = routeEpoch;
    const id = targetActorId();
    return () => epoch === routeEpoch && id === targetActorId();
  };
  const captureProfile = (target: Actor) => {
    const myGen = gen;
    const routeIsCurrent = captureRoute();
    return () =>
      myGen === gen &&
      routeIsCurrent() &&
      loadedProfileRouteId === targetActorId() &&
      profile()?.ap_id === target.ap_id;
  };
  let actionScope = new AbortController();
  onCleanup(() => {
    ++routeEpoch;
    ++gen;
    actionScope.abort();
  });
  const load = () => {
    actionScope.abort();
    actionScope = new AbortController();
    const id = targetActorId();
    const myGen = ++gen;
    loadedProfileRouteId = null;
    const isCurrent = captureRoute();
    setLoading(true);
    setError(false);
    setProfile(null);
    setPosts([]);
    setFollowPending(false);
    // Reload/navigation retires the old mutation window, including its busy
    // state. Its eventual response belongs to that earlier visit only.
    setFollowBusy(false);
    setMenuOpen(false);
    setReportOpen(null);
    setMuted(false);
    setBlocked(false);
    setCursor(null);
    setHasMore(false);
    void (async () => {
      try {
        const actor = await fetchActor(id);
        if (myGen !== gen || !isCurrent()) return;
        loadedProfileRouteId = id;
        setProfile(actor);
        setIsFollowing(!!actor.is_following);
        const page = await fetchActorPosts(id, { limit: 20 });
        if (myGen !== gen || !isCurrent()) return;
        setPosts(page.posts);
        setCursor(page.nextCursor);
        setHasMore(page.hasMore);
      } catch {
        if (myGen === gen && isCurrent()) setError(true);
      } finally {
        if (myGen === gen && isCurrent()) setLoading(false);
      }
    })();
  };
  createEffect(
    on(targetActorId, () => {
      ++routeEpoch;
      setEditOpen(null);
      setFollowList(null);
      setOwnMenuOpen(false);
      setQrOpen(false);
      setReportOpen(null);
      setLoadingMore(false);
      load();
    }),
  );

  const openEdit = () => {
    const actor = profile();
    if (!actor || !isOwn()) return;
    setEditOpen({ actor, isCurrent: captureRoute() });
  };

  const loadMorePosts = () => {
    const p = profile();
    if (!p || loadingMore() || !hasMore() || !cursor()) return;
    setLoadingMore(true);
    const myGen = gen;
    const isCurrent = captureRoute();
    void (async () => {
      try {
        const page = await fetchActorPosts(p.ap_id, {
          limit: 20,
          before: cursor() ?? undefined,
        });
        if (myGen !== gen || !isCurrent()) return;
        const seen = new Set(posts().map((x) => x.ap_id));
        setPosts((prev) => [
          ...prev,
          ...page.posts.filter((x) => !seen.has(x.ap_id)),
        ]);
        setCursor(page.nextCursor);
        setHasMore(page.hasMore);
      } catch {
        /* keep what we have */
      } finally {
        if (myGen === gen && isCurrent()) setLoadingMore(false);
      }
    })();
  };

  const openMessage = async () => {
    const p = profile();
    if (!p) return;
    const isCurrent = captureProfile(p);
    if (!isCurrent()) return;
    try {
      const contact = await fetchDMContact(p.ap_id);
      if (!isCurrent()) return;
      if (contact) {
        // Navigate FIRST so the chat's history entry sits on top of the talk
        // tab (back then closes the chat instead of resurrecting this page).
        navigate("/?tab=talk");
        chat.selectContact(contact);
      } else {
        app.toast("相互フォローになるとトークできます");
      }
    } catch {
      if (isCurrent()) app.toast("トークを開けませんでした", "error");
    }
  };

  const toggleMute = async () => {
    const p = profile();
    if (!p) return;
    const isCurrent = captureProfile(p);
    if (!isCurrent()) return;
    const wasMuted = muted();
    setMenuOpen(false);
    try {
      if (wasMuted) {
        await unmuteUser(p.ap_id);
        if (!isCurrent()) return;
        setMuted(false);
        app.toast("ミュートを解除しました");
      } else {
        await muteUser(p.ap_id);
        if (!isCurrent()) return;
        setMuted(true);
        app.toast("ミュートしました");
      }
    } catch {
      if (isCurrent()) app.toast("操作に失敗しました", "error");
    }
  };

  const toggleBlock = async () => {
    const p = profile();
    if (!p) return;
    const isCurrent = captureProfile(p);
    if (!isCurrent()) return;
    const wasBlocked = blocked();
    const signal = actionScope.signal;
    setMenuOpen(false);
    try {
      if (wasBlocked) {
        await unblockUser(p.ap_id);
        if (!isCurrent()) return;
        setBlocked(false);
        app.toast("ブロックを解除しました");
      } else {
        const ok = await app.confirm({
          title: "ブロック",
          message: `${titleFor(p)} をブロックしますか?`,
          confirmLabel: "ブロック",
          danger: true,
          signal,
        });
        if (!ok || !isCurrent()) return;
        await blockUser(p.ap_id);
        if (!isCurrent()) return;
        setBlocked(true);
        setIsFollowing(false);
        setFollowPending(false);
        app.toast("ブロックしました");
      }
    } catch {
      if (isCurrent()) app.toast("操作に失敗しました", "error");
    }
  };

  const report = () => {
    const p = profile();
    if (!p) return;
    const isCurrent = captureProfile(p);
    if (!isCurrent()) return;
    setMenuOpen(false);
    setReportOpen({ actor: p, isCurrent });
  };

  const submitReport = async (opening: ReportWindow, reason: string) => {
    const isCurrent = () => reportOpen() === opening && opening.isCurrent();
    if (!isCurrent()) return;
    try {
      await reportContent({ targetActorApId: opening.actor.ap_id, reason });
      if (isCurrent()) app.toast("報告しました");
    } catch {
      if (isCurrent()) app.toast("報告に失敗しました", "error");
    } finally {
      if (isCurrent()) setReportOpen(null);
    }
  };

  const handleLogout = () => {
    setOwnMenuOpen(false);
    void app.logout();
  };

  const copyLink = () => {
    const p = profile();
    if (!p) return;
    const isCurrent = captureProfile(p);
    if (!isCurrent()) return;
    setMenuOpen(false);
    const url = `${app.origin()}${profilePath(p.ap_id)}`;
    void navigator.clipboard
      ?.writeText(url)
      .then(() => {
        if (isCurrent()) app.toast("リンクをコピーしました");
      })
      .catch(() => {
        if (isCurrent()) app.toast("コピーに失敗しました", "error");
      });
  };

  const handleFollow = async () => {
    const target = profile();
    if (!target || followBusy()) return;
    const myGen = gen;
    const routeIsCurrent = captureRoute();
    const isCurrent = () =>
      myGen === gen && routeIsCurrent() && profile()?.ap_id === target.ap_id;
    setFollowBusy(true);
    try {
      if (followPending()) {
        // A pending request is cancellable (Undo Follow), not a dead end.
        await unfollow(target.ap_id);
        if (!isCurrent()) return;
        setFollowPending(false);
        app.toast("リクエストを取り消しました");
      } else if (isFollowing()) {
        await unfollow(target.ap_id);
        if (!isCurrent()) return;
        setIsFollowing(false);
        setProfile((p) =>
          p ? { ...p, follower_count: Math.max(0, p.follower_count - 1) } : p,
        );
      } else {
        const { status } = await follow(target.ap_id);
        if (!isCurrent()) return;
        if (status === "pending") {
          setFollowPending(true);
          app.toast("フォローリクエストを送りました");
        } else {
          setIsFollowing(true);
          setProfile((p) =>
            p ? { ...p, follower_count: p.follower_count + 1 } : p,
          );
        }
      }
    } catch {
      if (!isCurrent()) return;
      app.toast("操作に失敗しました", "error");
    } finally {
      if (isCurrent()) setFollowBusy(false);
    }
  };

  const patchPost = (apId: string, patch: (p: Post) => Post) =>
    setPosts((prev) => prev.map((p) => (p.ap_id === apId ? patch(p) : p)));
  const removePost = (apId: string) =>
    setPosts((prev) => prev.filter((p) => p.ap_id !== apId));

  const bannerUrl = () => {
    const p = profile();
    return p?.header_url
      ? attachmentSrc({ url: p.header_url }, app.origin())
      : undefined;
  };

  return (
    <PageLayout active={isOwn() ? "profile" : undefined}>
      <PageHeader title={profile() ? titleFor(profile()!) : "プロフィール"} />
      <div class="p-profile">
        <Show when={!loading()} fallback={<ProfileLoading />}>
          <Show
            when={!error()}
            fallback={
              <div class="p-timeline-state" role="alert">
                <p>プロフィールを読み込めませんでした</p>
                <button type="button" onClick={load}>
                  再読み込み
                </button>
              </div>
            }
          >
            <Show when={profile()}>
              {(p) => (
                <>
                  <div class="p-profile-head">
                    <div
                      class="p-profile-banner"
                      classList={{ "has-image": !!bannerUrl() }}
                    >
                      <Show when={bannerUrl()}>
                        {(src) => <img src={src()} alt="" />}
                      </Show>
                    </div>
                    <div class="p-profile-id">
                      <div class="p-profile-avatar">
                        <UserAvatar value={p()} size={92} />
                      </div>
                      <div class="p-profile-actions">
                        <Show
                          when={!isOwn()}
                          fallback={
                            <>
                              <div class="p-profile-more">
                                <button
                                  ref={ownMenuBtnRef}
                                  type="button"
                                  class="p-profile-icon-btn"
                                  aria-label="メニュー"
                                  aria-haspopup="menu"
                                  aria-expanded={ownMenuOpen()}
                                  onClick={() => setOwnMenuOpen((v) => !v)}
                                >
                                  <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <circle cx="5" cy="12" r="1.6" />
                                    <circle cx="12" cy="12" r="1.6" />
                                    <circle cx="19" cy="12" r="1.6" />
                                  </svg>
                                </button>
                                <Show when={ownMenuOpen()}>
                                  <button
                                    type="button"
                                    class="c-post-menu-scrim"
                                    aria-label="閉じる"
                                    onClick={() => setOwnMenuOpen(false)}
                                  />
                                  <div
                                    ref={ownMenuListRef}
                                    class="c-post-menu-list"
                                    role="menu"
                                  >
                                    <MenuA11y
                                      menu={() => ownMenuListRef}
                                      trigger={() => ownMenuBtnRef}
                                      onClose={() => setOwnMenuOpen(false)}
                                    />
                                    <button
                                      type="button"
                                      role="menuitem"
                                      onClick={() => {
                                        setOwnMenuOpen(false);
                                        setQrOpen(true);
                                      }}
                                    >
                                      QRコード
                                    </button>
                                    <button
                                      type="button"
                                      role="menuitem"
                                      onClick={() => {
                                        setOwnMenuOpen(false);
                                        navigate("/bookmarks");
                                      }}
                                    >
                                      ブックマーク
                                    </button>
                                    <button
                                      type="button"
                                      role="menuitem"
                                      onClick={() => {
                                        setOwnMenuOpen(false);
                                        navigate("/settings");
                                      }}
                                    >
                                      設定
                                    </button>
                                    <button
                                      type="button"
                                      role="menuitem"
                                      class="is-danger"
                                      disabled={app.logoutBusy()}
                                      onClick={() => void handleLogout()}
                                    >
                                      ログアウト
                                    </button>
                                  </div>
                                </Show>
                              </div>
                              <button
                                type="button"
                                class="p-profile-edit"
                                onClick={openEdit}
                              >
                                プロフィールを編集
                              </button>
                            </>
                          }
                        >
                          <div class="p-profile-more">
                            <button
                              ref={otherMenuBtnRef}
                              type="button"
                              class="p-profile-icon-btn"
                              aria-label="その他"
                              aria-haspopup="menu"
                              aria-expanded={menuOpen()}
                              onClick={() => setMenuOpen((v) => !v)}
                            >
                              <svg viewBox="0 0 24 24" aria-hidden="true">
                                <circle cx="5" cy="12" r="1.6" />
                                <circle cx="12" cy="12" r="1.6" />
                                <circle cx="19" cy="12" r="1.6" />
                              </svg>
                            </button>
                            <Show when={menuOpen()}>
                              <button
                                type="button"
                                class="c-post-menu-scrim"
                                aria-label="閉じる"
                                onClick={() => setMenuOpen(false)}
                              />
                              <div
                                ref={otherMenuListRef}
                                class="c-post-menu-list"
                                role="menu"
                              >
                                <MenuA11y
                                  menu={() => otherMenuListRef}
                                  trigger={() => otherMenuBtnRef}
                                  onClose={() => setMenuOpen(false)}
                                />
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => void toggleMute()}
                                >
                                  {muted() ? "ミュート解除" : "ミュート"}
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="is-danger"
                                  onClick={() => void toggleBlock()}
                                >
                                  {blocked() ? "ブロック解除" : "ブロック"}
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => void report()}
                                >
                                  報告
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={copyLink}
                                >
                                  リンクをコピー
                                </button>
                              </div>
                            </Show>
                          </div>
                          <button
                            type="button"
                            class="p-profile-icon-btn"
                            aria-label="メッセージ"
                            onClick={() => void openMessage()}
                          >
                            <svg viewBox="0 0 24 24" aria-hidden="true">
                              <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            classList={{
                              "p-profile-follow": true,
                              "is-following": isFollowing(),
                              "is-pending": followPending(),
                            }}
                            disabled={followBusy()}
                            aria-label={
                              followPending()
                                ? "フォローリクエストを取り消す"
                                : undefined
                            }
                            onClick={() => void handleFollow()}
                          >
                            {followPending()
                              ? "リクエスト済み"
                              : isFollowing()
                                ? "フォロー中"
                                : p().is_followed_by
                                  ? "フォローバック"
                                  : "フォロー"}
                          </button>
                        </Show>
                      </div>
                    </div>
                    <div class="p-profile-meta">
                      <strong class="p-profile-name">
                        {titleFor(p())}
                        <Show when={p().is_private}>
                          <svg
                            class="p-profile-lock"
                            viewBox="0 0 24 24"
                            aria-label="非公開アカウント"
                          >
                            <rect x="4" y="11" width="16" height="10" rx="2" />
                            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                          </svg>
                        </Show>
                      </strong>
                      <span class="p-profile-handle">
                        {fullHandle(p())}
                        <Show when={p().is_followed_by && !isOwn()}>
                          <span class="p-profile-chip">
                            フォローされています
                          </span>
                        </Show>
                      </span>
                      <Show when={p().moved_to}>
                        {(moved) => (
                          <A
                            class="p-profile-moved"
                            href={profilePath(moved())}
                          >
                            このアカウントは引っ越しました →
                          </A>
                        )}
                      </Show>
                      <Show when={p().summary}>
                        <p class="p-profile-bio">{p().summary}</p>
                      </Show>
                      <Show when={(p().fields ?? []).length > 0}>
                        <dl class="p-profile-fields">
                          <For each={p().fields}>
                            {(field) => (
                              <Show when={field.name && field.value}>
                                <div class="p-profile-field">
                                  <dt>{field.name}</dt>
                                  <dd>
                                    <Show
                                      when={/^https?:\/\//.test(field.value)}
                                      fallback={field.value}
                                    >
                                      <a
                                        href={field.value}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                      >
                                        {field.value}
                                      </a>
                                    </Show>
                                  </dd>
                                </div>
                              </Show>
                            )}
                          </For>
                        </dl>
                      </Show>
                      <Show when={p().created_at}>
                        <p class="p-profile-joined">
                          {formatJoined(p().created_at)} に参加
                        </p>
                      </Show>
                      <div class="p-profile-stats">
                        <button
                          type="button"
                          onClick={() => setFollowList("following")}
                        >
                          <strong>{p().following_count}</strong> フォロー
                        </button>
                        <button
                          type="button"
                          onClick={() => setFollowList("followers")}
                        >
                          <strong>{p().follower_count}</strong> フォロワー
                        </button>
                        <span>
                          <strong>{p().post_count}</strong> 投稿
                        </span>
                      </div>
                    </div>
                  </div>

                  <div class="p-profile-posts">
                    <Show
                      when={canSeePosts()}
                      fallback={
                        <div class="p-timeline-state">
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <rect x="4" y="11" width="16" height="10" rx="2" />
                            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                          </svg>
                          <p>
                            このアカウントは非公開です。フォローが承認されると投稿が表示されます。
                          </p>
                        </div>
                      }
                    >
                      <For
                        each={posts()}
                        fallback={
                          <p class="p-detail-empty">まだ投稿はありません</p>
                        }
                      >
                        {(post) => (
                          <PostCard
                            post={post}
                            origin={app.origin()}
                            currentActorApId={app.actor().ap_id}
                            onPatch={patchPost}
                            onRemove={removePost}
                          />
                        )}
                      </For>
                      <Show when={hasMore()}>
                        <button
                          type="button"
                          class="p-load-more"
                          disabled={loadingMore()}
                          onClick={loadMorePosts}
                        >
                          {loadingMore() ? "読み込み中…" : "もっと見る"}
                        </button>
                      </Show>
                    </Show>
                  </div>
                </>
              )}
            </Show>
          </Show>
        </Show>
      </div>

      <Show when={editOpen()} keyed>
        {(opened) => (
          <ProfileEditModal
            actor={opened.actor}
            onClose={() => {
              if (editOpen() === opened) setEditOpen(null);
            }}
            onSaved={(updated) => {
              app.refetchActor();
              if (!opened.isCurrent() || editOpen() !== opened) return;
              if (updated.ap_id !== opened.actor.ap_id) return;
              setProfile(updated);
              setEditOpen(null);
              app.toast("プロフィールを更新しました");
            }}
          />
        )}
      </Show>

      <Show when={followList() && profile()}>
        <FollowListModal
          actorId={profile()!.ap_id}
          mode={followList()!}
          selfApId={app.actor().ap_id}
          onClose={() => setFollowList(null)}
          onOpenProfile={(apId) => {
            setFollowList(null);
            navigate(profilePath(apId));
          }}
        />
      </Show>

      <Show when={reportOpen()} keyed>
        {(opening) => (
          <ReportModal
            name={titleFor(opening.actor)}
            onClose={() => {
              if (reportOpen() === opening) setReportOpen(null);
            }}
            onSubmit={(reason) => submitReport(opening, reason)}
          />
        )}
      </Show>

      <Show when={qrOpen()}>
        <QRCodeModal onClose={() => setQrOpen(false)} />
      </Show>
    </PageLayout>
  );
}

const REPORT_REASONS = [
  "スパム・宣伝",
  "いやがらせ・攻撃的",
  "なりすまし",
  "不適切なコンテンツ",
];

function ReportModal(props: {
  name: string;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = createSignal<string | null>(null);
  const [detail, setDetail] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const canSubmit = () => !!reason() && !submitting();

  const submit = async (event: Event) => {
    event.preventDefault();
    if (!canSubmit()) return;
    setSubmitting(true);
    const text = detail().trim()
      ? `${reason()}: ${detail().trim()}`
      : reason()!;
    await props.onSubmit(text);
    setSubmitting(false);
  };

  const requestClose = () => {
    if (!submitting()) props.onClose();
  };

  let dialogRoot: HTMLDivElement | undefined;
  return (
    <div
      class="p-composer"
      role="dialog"
      aria-modal="true"
      aria-label="報告"
      ref={(el) => (dialogRoot = el)}
    >
      <DialogA11y root={() => dialogRoot} onClose={requestClose} />
      <button
        type="button"
        class="p-composer-dismiss"
        aria-label="閉じる"
        disabled={submitting()}
        onClick={requestClose}
      />
      <form class="p-composer-panel" onSubmit={submit}>
        <div class="p-composer-head">
          <button
            type="button"
            class="p-composer-close"
            disabled={submitting()}
            onClick={requestClose}
            aria-label="閉じる"
          >
            <CloseIcon />
          </button>
          <strong>{props.name} を報告</strong>
          <button
            type="submit"
            class="p-composer-submit"
            disabled={!canSubmit()}
          >
            {submitting() ? "送信中" : "報告"}
          </button>
        </div>
        <div class="p-edit-body">
          <div class="p-report-reasons" role="group" aria-label="報告の理由">
            <For each={REPORT_REASONS}>
              {(item) => (
                <button
                  type="button"
                  aria-pressed={reason() === item}
                  classList={{
                    "p-report-reason": true,
                    "is-active": reason() === item,
                  }}
                  onClick={() => setReason(item)}
                >
                  {item}
                </button>
              )}
            </For>
          </div>
          <div class="p-edit-fields">
            <label class="p-edit-field">
              <span>詳細 (任意)</span>
              <textarea
                value={detail()}
                onInput={(e) => setDetail(e.currentTarget.value)}
                onKeyDown={(event) => {
                  if (isPrimarySubmitShortcut(event) && canSubmit()) {
                    event.preventDefault();
                    void submit(event);
                  }
                }}
                rows={3}
                placeholder="状況を補足できます"
              />
            </label>
          </div>
        </div>
      </form>
    </div>
  );
}

function ProfileLoading() {
  return (
    <div class="p-profile-skeleton" role="status">
      <span class="yc-visually-hidden">読み込み中…</span>
      <div class="p-profile-skeleton-banner" aria-hidden="true" />
      <div class="p-profile-skeleton-head" aria-hidden="true">
        <span class="p-profile-skeleton-avatar" />
        <span class="p-profile-skeleton-btn" />
      </div>
      <div class="p-profile-skeleton-meta" aria-hidden="true">
        <span class="p-profile-skeleton-line is-title" />
        <span class="p-profile-skeleton-line is-handle" />
        <span class="p-profile-skeleton-line is-bio" />
        <span class="p-profile-skeleton-line is-bio-short" />
      </div>
      <div class="p-profile-posts">
        <PostCardSkeleton />
        <PostCardSkeleton />
      </div>
    </div>
  );
}

function FollowListModal(props: {
  actorId: string;
  mode: "followers" | "following";
  selfApId: string;
  onClose: () => void;
  onOpenProfile: (apId: string) => void;
}) {
  const app = useApp();
  const [actors, setActors] = createSignal<Actor[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal(false);
  const [hasMore, setHasMore] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [followState, setFollowState] = createSignal<
    Record<string, "none" | "following" | "pending">
  >({});
  const [busyId, setBusyId] = createSignal<string | null>(null);

  // The follow-list API is OFFSET-paged: the next offset must count the raw
  // rows fetched so far, NOT the rows kept after de-duplication — otherwise a
  // page of duplicates re-fetches the same window forever.
  let fetchedCount = 0;

  const fetchPage = (offset: number) =>
    props.mode === "followers"
      ? fetchFollowers(props.actorId, { limit: 50, offset })
      : fetchFollowing(props.actorId, { limit: 50, offset });

  const applyState = (list: Actor[]) => {
    setFollowState((prev) => {
      const next = { ...prev };
      for (const a of list)
        if (!(a.ap_id in next))
          next[a.ap_id] = a.is_following ? "following" : "none";
      return next;
    });
  };

  let mounted = true;
  onCleanup(() => {
    mounted = false;
  });

  const loadInitial = () => {
    setLoading(true);
    setError(false);
    fetchedCount = 0;
    void (async () => {
      try {
        const page = await fetchPage(0);
        if (!mounted) return;
        fetchedCount = page.actors.length;
        setActors(page.actors);
        applyState(page.actors);
        setHasMore(page.hasMore && page.actors.length > 0);
      } catch {
        if (!mounted) return;
        setActors([]);
        setError(true);
      } finally {
        if (mounted) setLoading(false);
      }
    })();
  };
  loadInitial();

  const loadMore = async () => {
    if (loadingMore() || !hasMore()) return;
    setLoadingMore(true);
    try {
      const page = await fetchPage(fetchedCount);
      fetchedCount += page.actors.length;
      const seen = new Set(actors().map((a) => a.ap_id));
      const fresh = page.actors.filter((a) => !seen.has(a.ap_id));
      setActors((prev) => [...prev, ...fresh]);
      applyState(fresh);
      // An empty page means the offset ran past the end regardless of what
      // `hasMore` claims — stop offering a button that can't make progress.
      setHasMore(page.hasMore && page.actors.length > 0);
    } catch {
      app.toast("読み込みに失敗しました", "error");
    } finally {
      setLoadingMore(false);
    }
  };

  const toggleFollow = async (actor: Actor) => {
    if (busyId()) return;
    setBusyId(actor.ap_id);
    const previous = followState()[actor.ap_id] ?? "none";
    try {
      if (previous === "pending") {
        await unfollow(actor.ap_id);
        setFollowState((prev) => ({ ...prev, [actor.ap_id]: "none" }));
        app.toast("リクエストを取り消しました");
      } else if (previous === "following") {
        await unfollow(actor.ap_id);
        setFollowState((prev) => ({ ...prev, [actor.ap_id]: "none" }));
      } else {
        const { status } = await follow(actor.ap_id);
        if (status === "pending") {
          setFollowState((prev) => ({ ...prev, [actor.ap_id]: "pending" }));
          app.toast("フォローリクエストを送りました");
        } else {
          setFollowState((prev) => ({ ...prev, [actor.ap_id]: "following" }));
        }
      }
    } catch {
      setFollowState((prev) => ({ ...prev, [actor.ap_id]: previous }));
      app.toast("操作に失敗しました", "error");
    } finally {
      setBusyId(null);
    }
  };

  let dialogRoot: HTMLDivElement | undefined;
  return (
    <div
      class="p-sheet"
      role="dialog"
      aria-modal="true"
      aria-label={props.mode === "followers" ? "フォロワー" : "フォロー中"}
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
          <strong>
            {props.mode === "followers" ? "フォロワー" : "フォロー中"}
          </strong>
          <button type="button" onClick={props.onClose} aria-label="閉じる">
            <CloseIcon />
          </button>
        </div>
        <div class="p-sheet-body">
          <Show
            when={!loading()}
            fallback={
              <div class="p-sheet-skeleton" role="status">
                <span class="yc-visually-hidden">読み込み中…</span>
                <RowSkeleton />
                <RowSkeleton />
                <RowSkeleton />
                <RowSkeleton />
              </div>
            }
          >
            <Show
              when={!error()}
              fallback={
                <div class="p-timeline-state" role="alert">
                  <p>
                    {props.mode === "followers"
                      ? "フォロワーを読み込めませんでした"
                      : "フォロー中を読み込めませんでした"}
                  </p>
                  <button type="button" onClick={loadInitial}>
                    再読み込み
                  </button>
                </div>
              }
            >
              <For
                each={actors()}
                fallback={<p class="p-detail-empty">まだいません</p>}
              >
                {(actor) => {
                  const state = () => followState()[actor.ap_id] ?? "none";
                  return (
                    <div class="p-sheet-row">
                      <button
                        type="button"
                        class="p-sheet-row-open"
                        onClick={() => props.onOpenProfile(actor.ap_id)}
                      >
                        <UserAvatar value={actor} size={40} />
                        <span class="p-sheet-row-main">
                          <strong>{titleFor(actor)}</strong>
                          <small>{fullHandle(actor)}</small>
                        </span>
                      </button>
                      <Show when={actor.ap_id !== props.selfApId}>
                        <button
                          type="button"
                          classList={{
                            "p-sheet-follow": true,
                            "is-following": state() === "following",
                            "is-pending": state() === "pending",
                          }}
                          disabled={busyId() === actor.ap_id}
                          aria-label={
                            state() === "pending"
                              ? "フォローリクエストを取り消す"
                              : undefined
                          }
                          onClick={() => void toggleFollow(actor)}
                        >
                          {state() === "pending"
                            ? "リクエスト済み"
                            : state() === "following"
                              ? "フォロー中"
                              : "フォロー"}
                        </button>
                      </Show>
                    </div>
                  );
                }}
              </For>
              <Show when={hasMore()}>
                <div class="p-timeline-more">
                  <button
                    type="button"
                    disabled={loadingMore()}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore() ? "読み込み中…" : "もっと見る"}
                  </button>
                </div>
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
