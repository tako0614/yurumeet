import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { A, useLocation, useNavigate, useSearchParams } from "@solidjs/router";
import {
  type Actor,
  type ActorNote,
  type ActorStories,
  type CommunityDetail,
  type DMContact,
  type DMRequest,
  type Post,
  type Story,
  archiveDMConversation,
  createCommunity,
  createNote,
  createStory,
  getYurucommuApiTransport,
  deleteMyNote,
  deleteStory,
  fetchArchivedDMConversations,
  fetchCommunities,
  fetchDMContact,
  fetchDMRequests,
  fetchNotes,
  fetchStories,
  fetchTimeline,
  joinCommunity,
  rejectDMRequest,
  unarchiveDMConversation,
  likeStory,
  markStoryViewed,
  shareStory,
  unlikeStory,
} from "@takosjp/yurucommu-api";
import { uploadProductMedia } from "./lib/media-upload.ts";
import { submitStoryDraft } from "./lib/story-submission.ts";
import {
  type StoryIntentOutcome,
  type StoryIntentSnapshot,
} from "./lib/story-intent.ts";
import {
  storyIntentSession,
  type StoryIntentSessionEntry,
} from "./lib/story-intent-session.ts";
import {
  resolveStoryDeepLink,
  syncStoryVideoPlayback,
} from "./lib/story-viewer.ts";
import { createTimelineFeed } from "./lib/timeline-feed.ts";
import { useApp } from "./lib/app-context.tsx";
import { useChat } from "./lib/chat-context.tsx";
import { DialogA11y } from "./lib/dialog.tsx";
import { isPrimarySubmitShortcut } from "./lib/keyboard-shortcut.ts";
import { formatYurumeetTitle } from "./lib/page-title.ts";
import {
  ComposeFab,
  PostComposer,
} from "./components/timeline/PostComposer.tsx";
import { PostCard } from "./components/timeline/PostCard.tsx";
import {
  actorHandle,
  attachmentSrc,
  communityPath,
  contactSubtitle,
  formatBadgeCount,
  formatListTime,
  formatNoteExpiry,
  formatPostTime,
  PostCardSkeleton,
  profilePath,
  titleFor,
  UserAvatar as Avatar,
} from "./lib/ui.tsx";
import { StoryBar } from "./components/story/StoryBar.tsx";
import { QRCodeModal } from "./components/QRCodeModal.tsx";

type AppTab = "home" | "talk" | "timeline";
const MAX_NOTE_LENGTH = 80;
/** Same media-size cap as the chat composer, mirrored client-side. */
const MAX_STORY_MEDIA_SIZE = 20 * 1024 * 1024;
/** Keep the リクエスト chip fresh on the same cadence as the contact rows. */
const REQUESTS_POLL_MS = 20000;

function normalizeTab(value: unknown): AppTab {
  if (value === "yurucommu") return "timeline";
  return value === "home" || value === "talk" || value === "timeline"
    ? value
    : "talk";
}

// The main-tab views unmount on tab switch, losing scroll position. Keep the
// last offset at module scope and restore it when the view remounts (the row
// data lives in signals that survive the switch, so the height is back by the
// next frame).
const tabScrollMemory = new Map<string, number>();
function preserveTabScroll(key: string) {
  return (el: HTMLElement) => {
    requestAnimationFrame(() => {
      const stored = tabScrollMemory.get(key);
      if (stored) el.scrollTop = stored;
    });
    onCleanup(() => tabScrollMemory.set(key, el.scrollTop));
  };
}

function parseStoryDuration(value: string | null | undefined): number {
  if (!value) return 5000;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value);
  if (!match) return 5000;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const ms = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  return Math.min(Math.max(ms || 5000, 2500), 15000);
}

function mediaSrc(story: Story, origin?: string | null): string | undefined {
  return attachmentSrc(story.attachment, origin);
}

function contactMatchesQuery(contact: DMContact, needle: string): boolean {
  if (!needle) return true;
  return `${titleFor(contact)} ${contact.username} ${contact.last_message?.content ?? ""}`
    .toLowerCase()
    .includes(needle);
}

function ContactRowSkeleton() {
  return (
    <li class="p-home-row-skeleton" aria-hidden="true">
      <span class="p-home-row-skeleton-avatar" />
      <span class="p-home-row-skeleton-lines">
        <span />
        <span />
      </span>
    </li>
  );
}

function GroupMembersMeta(props: { count: number }) {
  return (
    <span class="p-home-contact-meta" title={`${props.count} 人のメンバー`}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M16 19c0-2.2-1.8-4-4-4s-4 1.8-4 4" />
        <circle cx="12" cy="9" r="3" />
        <path d="M20 19c0-1.7-1-3.2-2.5-3.8M17 9.2a3 3 0 0 0 0-5.4" />
      </svg>
      {props.count}
    </span>
  );
}

function HomeView(props: {
  actor: Actor;
  contacts: DMContact[];
  contactsLoading: boolean;
  contactsError: boolean;
  contactsRefreshing: boolean;
  onRetryContacts: () => void;
  notes: ActorNote[];
  notesLoading: boolean;
  onTalk: (contact: DMContact) => void;
  onSaveNote: (content: string) => Promise<void>;
  onDeleteNote: () => Promise<void>;
}) {
  const app = useApp();
  const chat = useChat();
  const navigate = useNavigate();
  const [query, setQuery] = createSignal("");
  const needle = () => query().trim().toLowerCase();
  const people = () =>
    props.contacts.filter(
      (contact) =>
        contact.type === "user" && contactMatchesQuery(contact, needle()),
    );
  const groups = () =>
    props.contacts.filter(
      (contact) =>
        contact.type === "community" && contactMatchesQuery(contact, needle()),
    );
  const searching = () => needle().length > 0;

  const [allCommunities, { refetch: refetchCommunities }] =
    createResource(fetchCommunities);
  const communitiesFailed = () => allCommunities.state === "errored";
  const [creating, setCreating] = createSignal(false);
  const [qrOpen, setQrOpen] = createSignal(false);
  const [joiningId, setJoiningId] = createSignal<string | null>(null);
  const joinedIds = () =>
    new Set(
      props.contacts.filter((c) => c.type === "community").map((c) => c.ap_id),
    );
  const discoverable = () => {
    if (communitiesFailed()) return [];
    const joined = joinedIds();
    return (allCommunities() ?? []).filter(
      (c) =>
        !c.is_member &&
        !joined.has(c.ap_id) &&
        contactMatchesQuery(
          { name: c.display_name, username: c.name } as DMContact,
          needle(),
        ),
    );
  };

  const joinCommunityById = async (community: CommunityDetail) => {
    if (joiningId()) return;
    setJoiningId(community.ap_id);
    try {
      const { status } = await joinCommunity(community.ap_id);
      if (status === "joined") {
        app.toast(`${community.display_name} に参加しました`);
        await Promise.all([refetchCommunities(), chat.refetchContacts()]);
      } else if (status === "pending") {
        app.toast("参加リクエストを送りました");
        await refetchCommunities();
      } else {
        app.toast("招待が必要です");
      }
    } catch {
      app.toast("参加に失敗しました", "error");
    } finally {
      setJoiningId(null);
    }
  };

  const onCreated = async (community: CommunityDetail) => {
    await Promise.all([refetchCommunities(), chat.refetchContacts()]);
    navigate(communityPath(community.ap_id));
  };

  let homeSearchInput: HTMLInputElement | undefined;
  return (
    <section class="p-home" ref={preserveTabScroll("home")}>
      <h1 class="yc-visually-hidden">ホーム</h1>
      <A class="p-home-account" href="/profile">
        <Avatar value={props.actor} />
        <div class="p-home-account-main">
          <strong>{titleFor(props.actor)}</strong>
          <span>{actorHandle(props.actor)}</span>
        </div>
        <svg
          class="p-home-account-chevron"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <polyline points="9 6 15 12 9 18" />
        </svg>
      </A>
      <div class="p-home-search" role="search">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m16 16 5 5" />
        </svg>
        <input
          ref={homeSearchInput}
          type="search"
          name="homeSearch"
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && query()) {
              event.preventDefault();
              setQuery("");
            }
          }}
          placeholder="友だち・グループを検索"
          aria-label="友だち・グループを検索"
        />
        <Show when={query().length > 0}>
          <button
            type="button"
            class="yc-search-clear"
            aria-label="検索をクリア"
            onClick={() => {
              setQuery("");
              homeSearchInput?.focus();
            }}
          >
            <CloseIcon />
          </button>
        </Show>
      </div>
      <HomeNoteBar
        actor={props.actor}
        notes={props.notes}
        loading={props.notesLoading}
        onSave={props.onSaveNote}
        onDelete={props.onDeleteNote}
      />
      <Show when={props.contactsError}>
        <div class="p-home-empty" role="alert">
          友だち・グループを読み込めませんでした。
          <button
            type="button"
            class="p-home-empty-cta"
            disabled={props.contactsRefreshing}
            onClick={props.onRetryContacts}
          >
            {props.contactsRefreshing ? "再読み込み中..." : "再試行"}
          </button>
        </div>
      </Show>
      <section class="p-home-section">
        <div class="p-home-section-head">
          <h2>友だち</h2>
          <span>{people().length}</span>
          <button
            type="button"
            class="p-home-section-add"
            aria-label="QRコードで友だち追加"
            onClick={() => setQrOpen(true)}
          >
            <QrIcon />
          </button>
        </div>
        <ul>
          <Show
            when={!props.contactsLoading}
            fallback={
              <>
                <ContactRowSkeleton />
                <ContactRowSkeleton />
              </>
            }
          >
            <For
              each={people()}
              fallback={
                props.contactsError ? null : (
                  <li class="p-home-empty">
                    <Show
                      when={!searching()}
                      fallback={
                        <>
                          一致する友だちはいません
                          <button
                            type="button"
                            class="p-home-empty-cta"
                            onClick={() => {
                              setQuery("");
                              homeSearchInput?.focus();
                            }}
                          >
                            検索をクリア
                          </button>
                        </>
                      }
                    >
                      まだ友だちはいません
                      <button
                        type="button"
                        class="p-home-empty-cta"
                        onClick={() => setQrOpen(true)}
                      >
                        QRコードで友だち追加
                      </button>
                      <A class="p-home-empty-cta" href="/?tab=timeline">
                        タイムラインで友だちを探す
                      </A>
                    </Show>
                  </li>
                )
              }
            >
              {(contact) => (
                <li>
                  <button
                    type="button"
                    aria-label={
                      (contact.unread_count ?? 0) > 0
                        ? `${titleFor(contact)}、未読 ${contact.unread_count}件`
                        : undefined
                    }
                    onClick={() => props.onTalk(contact)}
                  >
                    <Avatar value={contact} />
                    <span class="p-home-contact-main">
                      <strong>{titleFor(contact)}</strong>
                      <small>
                        {contact.last_message?.content ||
                          contactSubtitle(contact)}
                      </small>
                    </span>
                    <Show when={(contact.unread_count ?? 0) > 0}>
                      <em>{formatBadgeCount(contact.unread_count ?? 0)}</em>
                    </Show>
                  </button>
                </li>
              )}
            </For>
          </Show>
        </ul>
      </section>
      <section class="p-home-section">
        <div class="p-home-section-head">
          <h2>グループ</h2>
          <span>{groups().length}</span>
          <button
            type="button"
            class="p-home-section-add"
            aria-label="グループを作成"
            onClick={() => setCreating(true)}
          >
            <PlusIcon />
          </button>
        </div>
        <ul>
          <Show when={!props.contactsLoading} fallback={<ContactRowSkeleton />}>
            <For
              each={groups()}
              fallback={
                props.contactsError ? null : (
                  <li class="p-home-empty">
                    {searching()
                      ? "一致するグループはありません"
                      : "参加中のグループはありません"}
                  </li>
                )
              }
            >
              {(contact) => (
                <li>
                  <button
                    type="button"
                    aria-label={
                      (contact.unread_count ?? 0) > 0
                        ? `${titleFor(contact)}、未読 ${contact.unread_count}件`
                        : undefined
                    }
                    onClick={() => props.onTalk(contact)}
                  >
                    <Avatar value={contact} />
                    <span class="p-home-contact-main">
                      <strong>{titleFor(contact)}</strong>
                      <small>
                        {contact.last_message?.content ||
                          contactSubtitle(contact)}
                      </small>
                    </span>
                    <Show
                      when={(contact.unread_count ?? 0) > 0}
                      fallback={
                        <GroupMembersMeta count={contact.member_count ?? 0} />
                      }
                    >
                      <em>{formatBadgeCount(contact.unread_count ?? 0)}</em>
                    </Show>
                  </button>
                </li>
              )}
            </For>
          </Show>
        </ul>
        <Show when={communitiesFailed()}>
          <div class="p-home-empty" role="alert">
            グループを読み込めませんでした。
            <button
              type="button"
              class="p-home-empty-cta"
              onClick={() => void refetchCommunities()}
            >
              再試行
            </button>
          </div>
        </Show>
        <Show when={discoverable().length > 0}>
          <div class="p-home-subhead">見つける</div>
          <ul>
            <For each={discoverable()}>
              {(community) => (
                <li>
                  <A
                    href={communityPath(community.ap_id)}
                    class="p-home-discover-row"
                  >
                    <Avatar
                      value={{
                        name: community.display_name,
                        icon_url: community.icon_url,
                      }}
                    />
                    <span class="p-home-contact-main">
                      <strong>{community.display_name}</strong>
                      <small>
                        {community.summary ||
                          `${community.member_count} メンバー`}
                      </small>
                    </span>
                    <button
                      type="button"
                      classList={{
                        "p-home-join": true,
                        "is-invite":
                          community.join_policy === "invite" &&
                          community.join_status !== "pending",
                      }}
                      disabled={
                        joiningId() === community.ap_id ||
                        community.join_status === "pending"
                      }
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void joinCommunityById(community);
                      }}
                    >
                      {community.join_status === "pending"
                        ? "リクエスト済み"
                        : community.join_policy === "invite"
                          ? "招待制"
                          : "参加"}
                    </button>
                  </A>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
      <Show when={creating()}>
        <CommunityCreateModal
          onClose={() => setCreating(false)}
          onCreated={onCreated}
        />
      </Show>
      <Show when={qrOpen()}>
        <QRCodeModal onClose={() => setQrOpen(false)} />
      </Show>
    </section>
  );
}

function CommunityCreateModal(props: {
  onClose: () => void;
  onCreated: (community: CommunityDetail) => void | Promise<void>;
}) {
  const app = useApp();
  const [name, setName] = createSignal("");
  const [displayName, setDisplayName] = createSignal("");
  const [summary, setSummary] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const slug = () =>
    name()
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "");
  const invalidSlug = () => name().trim().length > 0 && slug().length === 0;
  const canSave = () => slug().length > 0 && !saving();
  const requestClose = () => {
    if (!saving()) props.onClose();
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (!canSave()) return;
    setSaving(true);
    try {
      const community = await createCommunity({
        name: slug(),
        display_name: displayName().trim() || undefined,
        summary: summary().trim() || undefined,
      });
      app.toast("グループを作成しました");
      props.onClose();
      await props.onCreated(community);
    } catch {
      app.toast("グループの作成に失敗しました", "error");
    } finally {
      setSaving(false);
    }
  };

  let dialogRoot: HTMLDivElement | undefined;
  return (
    <div
      class="p-composer"
      role="dialog"
      aria-modal="true"
      aria-label="グループを作成"
      ref={(el) => (dialogRoot = el)}
    >
      <DialogA11y root={() => dialogRoot} onClose={requestClose} />
      <button
        type="button"
        class="p-composer-dismiss"
        aria-label="閉じる"
        disabled={saving()}
        onClick={requestClose}
      />
      <form class="p-composer-panel" onSubmit={submit}>
        <div class="p-composer-head">
          <button
            type="button"
            class="p-composer-close"
            disabled={saving()}
            onClick={requestClose}
            aria-label="閉じる"
          >
            <CloseIcon />
          </button>
          <strong>グループを作成</strong>
          <button type="submit" class="p-composer-submit" disabled={!canSave()}>
            {saving() ? "作成中" : "作成"}
          </button>
        </div>
        <div class="p-edit-body">
          <div class="p-edit-fields">
            <label class="p-edit-field">
              <span>ID (英数字)</span>
              <input
                type="text"
                value={name()}
                onInput={(e) => setName(e.currentTarget.value)}
                placeholder="my_group"
                aria-invalid={invalidSlug() ? true : undefined}
                aria-describedby={
                  invalidSlug() ? "community-slug-error" : undefined
                }
                autofocus
              />
              <Show when={name().trim() && slug()}>
                <small class="p-edit-field-hint">@{slug()}</small>
              </Show>
              <Show when={invalidSlug()}>
                <small
                  id="community-slug-error"
                  class="p-edit-field-error"
                  role="alert"
                >
                  半角英数字とアンダースコア (_) を入力してください
                </small>
              </Show>
            </label>
            <label class="p-edit-field">
              <span>表示名</span>
              <input
                type="text"
                value={displayName()}
                onInput={(e) => setDisplayName(e.currentTarget.value)}
                placeholder="マイグループ"
              />
            </label>
            <label class="p-edit-field">
              <span>説明</span>
              <textarea
                value={summary()}
                onInput={(e) => setSummary(e.currentTarget.value)}
                onKeyDown={(event) => {
                  if (isPrimarySubmitShortcut(event) && canSave()) {
                    event.preventDefault();
                    void submit(event);
                  }
                }}
                rows={3}
                placeholder="どんなグループ?"
              />
            </label>
          </div>
        </div>
      </form>
    </div>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function QrIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <path d="M14 14h3v3h-3zM20 14v2M14 20h2M18 18h2v2h-2z" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

function HomeNoteTile(props: {
  actor: {
    name?: string | null;
    preferred_username?: string;
    username?: string;
    icon_url?: string | null;
  };
  content: string;
  add?: boolean;
  onClick?: () => void;
}) {
  return (
    <button type="button" class="p-home-note-tile" onClick={props.onClick}>
      <span class="p-home-note-bubble-slot">
        <span
          classList={{
            "p-home-note-bubble": true,
            "is-add": !!props.add,
          }}
        >
          <p>{props.content}</p>
          <span class="p-home-note-tail" aria-hidden="true" />
        </span>
      </span>
      <span class="p-home-note-avatar">
        <Avatar value={props.actor} />
        <Show when={props.add}>
          <span class="p-home-note-plus">
            <PlusIcon />
          </span>
        </Show>
      </span>
      <span class="p-home-note-name">{titleFor(props.actor)}</span>
    </button>
  );
}

function HomeNoteBar(props: {
  actor: Actor;
  notes: ActorNote[];
  loading: boolean;
  onSave: (content: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let noteDialogRoot: HTMLDivElement | undefined;
  const myNote = () =>
    props.notes.find(
      (note) => note.is_mine || note.actor.ap_id === props.actor.ap_id,
    );
  const otherNotes = () =>
    props.notes.filter((note) => note.actor.ap_id !== props.actor.ap_id);
  const canSave = () =>
    draft().trim().length > 0 &&
    draft().trim().length <= MAX_NOTE_LENGTH &&
    !saving();

  const openEditor = () => {
    setDraft(myNote()?.content ?? "");
    setError(null);
    setEditorOpen(true);
  };

  const save = async () => {
    const content = draft().trim();
    if (!canSave()) return;
    setSaving(true);
    setError(null);
    try {
      await props.onSave(content);
      setEditorOpen(false);
    } catch (err) {
      console.error("Failed to save note:", err);
      setError("ノートの保存に失敗しました");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!myNote() || saving()) return;
    setSaving(true);
    setError(null);
    try {
      await props.onDelete();
      setEditorOpen(false);
    } catch (err) {
      console.error("Failed to delete note:", err);
      setError("ノートの削除に失敗しました");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section class="p-home-note-bar" aria-label="ノート">
      <Show
        when={!props.loading}
        fallback={
          <div class="p-home-note-scroll" aria-hidden="true">
            <span class="p-home-note-skeleton" />
            <span class="p-home-note-skeleton" />
            <span class="p-home-note-skeleton" />
          </div>
        }
      >
        <div class="p-home-note-scroll">
          <HomeNoteTile
            actor={props.actor}
            content={myNote()?.content ?? "ノートを書く"}
            add={!myNote()}
            onClick={openEditor}
          />
          <For each={otherNotes()}>
            {(note) => (
              <HomeNoteTile
                actor={note.actor}
                content={note.content}
                onClick={() => navigate(profilePath(note.actor.ap_id))}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={editorOpen()}>
        <div
          class="p-note-editor"
          role="dialog"
          aria-modal="true"
          aria-label="ノート"
          ref={(el) => (noteDialogRoot = el)}
        >
          <DialogA11y
            root={() => noteDialogRoot}
            onClose={() => {
              if (!saving()) setEditorOpen(false);
            }}
          />
          <button
            type="button"
            class="p-note-editor-dismiss"
            aria-label="閉じる"
            disabled={saving()}
            onClick={() => {
              if (!saving()) setEditorOpen(false);
            }}
          />
          <form
            class="p-note-editor-panel"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div class="p-note-editor-head">
              <h2>ノート</h2>
              <button
                type="button"
                disabled={saving()}
                onClick={() => setEditorOpen(false)}
                aria-label="閉じる"
              >
                <CloseIcon />
              </button>
            </div>
            <textarea
              value={draft()}
              maxLength={MAX_NOTE_LENGTH}
              onInput={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (isPrimarySubmitShortcut(event) && canSave()) {
                  event.preventDefault();
                  void save();
                }
              }}
              placeholder="いまの一言"
              aria-label="ノートの内容"
              autofocus
            />
            <Show when={myNote()?.expires_at}>
              {(expiry) => (
                <p class="p-note-editor-expiry">{formatNoteExpiry(expiry())}</p>
              )}
            </Show>
            <Show when={error()}>
              {(message) => (
                <p class="p-note-editor-error" role="alert">
                  {message()}
                </p>
              )}
            </Show>
            <div class="p-note-editor-actions">
              <span
                classList={{
                  "is-limit": draft().trim().length >= MAX_NOTE_LENGTH,
                }}
              >
                {draft().trim().length} / {MAX_NOTE_LENGTH}
              </span>
              <div>
                <Show when={myNote()}>
                  <button type="button" disabled={saving()} onClick={remove}>
                    削除
                  </button>
                </Show>
                <button type="submit" disabled={!canSave()}>
                  {saving() ? "保存中" : "保存"}
                </button>
              </div>
            </div>
          </form>
        </div>
      </Show>
    </section>
  );
}

type TalkListView = "list" | "requests" | "archived";

function TalkListPane(props: {
  contacts: DMContact[];
  contactsLoading: boolean;
  contactsError: boolean;
  contactsRefreshing: boolean;
  onRetryContacts: () => void;
  selected: DMContact | null;
  onSelect: (contact: DMContact) => void;
  onViewChange?: (view: TalkListView) => void;
}) {
  const app = useApp();
  const chat = useChat();
  const location = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = createSignal(chat.readTalkListFilter());
  let talkSearchInput: HTMLInputElement | undefined;
  const clearTalkQuery = () => {
    setQuery("");
    chat.writeTalkListFilter("");
  };
  const restoreEntryFilter = () => setQuery(chat.readTalkListFilter());
  window.addEventListener("popstate", restoreEntryFilter);
  onCleanup(() => window.removeEventListener("popstate", restoreEntryFilter));
  createEffect(
    on(
      () => [location.pathname, location.search, location.hash, location.state],
      (_, previous) => {
        if (!previous) return;
        // Router updates location before its history write completes. Read
        // after the transition so same-mounted talk entries use the new state.
        const timer = window.setTimeout(restoreEntryFilter, 0);
        onCleanup(() => window.clearTimeout(timer));
      },
    ),
  );
  createEffect(
    on(
      () => [app.origin(), app.actor().ap_id, app.authEpoch()],
      (_, previous) => {
        if (previous) restoreEntryFilter();
      },
    ),
  );
  const [view, setView] = createSignal<TalkListView>("list");
  createEffect(() => props.onViewChange?.(view()));
  onCleanup(() => props.onViewChange?.("list"));
  const searching = () => query().trim().length > 0;
  const contacts = createMemo(() => {
    const needle = query().trim().toLowerCase();
    if (!needle) return props.contacts;
    return props.contacts.filter((contact) =>
      contactMatchesQuery(contact, needle),
    );
  });

  const [requests, { refetch: refetchRequests }] =
    createResource(fetchDMRequests);
  // The リクエスト chip otherwise only reflects mount time; keep it fresh on
  // the same cadence as the contact rows.
  const requestsTimer = window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    void refetchRequests();
  }, REQUESTS_POLL_MS);
  onCleanup(() => window.clearInterval(requestsTimer));
  const [archived, { refetch: refetchArchived }] = createResource(
    () => (view() === "archived" ? "load" : false),
    () => fetchArchivedDMConversations(),
  );
  const [busyId, setBusyId] = createSignal<string | null>(null);

  const openRequest = async (request: DMRequest) => {
    try {
      const contact = await fetchDMContact(request.sender.ap_id);
      if (contact) {
        chat.selectContact(contact);
        chat.refetchContacts();
        void refetchRequests();
        setView("list");
      } else {
        app.toast("相互フォローになるとトークできます");
      }
    } catch {
      app.toast("トークを開けませんでした", "error");
    }
  };

  const rejectRequest = async (request: DMRequest) => {
    if (busyId()) return;
    setBusyId(request.sender.ap_id);
    try {
      await rejectDMRequest(request.sender.ap_id);
      void refetchRequests();
      app.toast("リクエストを拒否しました");
    } catch {
      app.toast("操作に失敗しました", "error");
    } finally {
      setBusyId(null);
    }
  };

  const archive = async (contact: DMContact) => {
    if (busyId()) return;
    setBusyId(contact.ap_id);
    try {
      await archiveDMConversation(contact.ap_id);
      if (props.selected?.ap_id === contact.ap_id) chat.selectContact(null);
      chat.refetchContacts();
      app.refreshBadges();
      app.toast("アーカイブしました", "info", {
        label: "元に戻す",
        run: () => {
          void (async () => {
            try {
              await unarchiveDMConversation(contact.ap_id);
              chat.refetchContacts();
              app.refreshBadges();
            } catch {
              app.toast("操作に失敗しました", "error");
            }
          })();
        },
      });
    } catch {
      app.toast("操作に失敗しました", "error");
    } finally {
      setBusyId(null);
    }
  };

  const unarchive = async (contact: DMContact) => {
    if (busyId()) return;
    setBusyId(contact.ap_id);
    try {
      await unarchiveDMConversation(contact.ap_id);
      void refetchArchived();
      chat.refetchContacts();
      app.refreshBadges();
      app.toast("アーカイブから戻しました");
    } catch {
      app.toast("操作に失敗しました", "error");
    } finally {
      setBusyId(null);
    }
  };

  // LINE behavior: opening a conversation from the archived view returns it
  // to the talk list; the toast's 元に戻す re-archives it. The conversation
  // opens either way — a failed unarchive must not block reading it.
  const openArchived = async (contact: DMContact) => {
    if (busyId()) return;
    setBusyId(contact.ap_id);
    try {
      await unarchiveDMConversation(contact.ap_id);
      void refetchArchived();
      chat.refetchContacts();
      app.refreshBadges();
      app.toast("アーカイブから戻しました", "info", {
        label: "元に戻す",
        run: () => {
          void (async () => {
            try {
              await archiveDMConversation(contact.ap_id);
              if (chat.selected()?.ap_id === contact.ap_id) {
                chat.selectContact(null);
              }
              void refetchArchived();
              chat.refetchContacts();
              app.refreshBadges();
            } catch {
              app.toast("操作に失敗しました", "error");
            }
          })();
        },
      });
    } catch {
      app.toast("アーカイブから戻せませんでした", "error");
    } finally {
      setBusyId(null);
    }
    chat.selectContact(contact);
    setView("list");
  };

  return (
    <section class="p-talk-rooms-pane">
      <Show
        when={view() === "list"}
        fallback={
          <div class="p-talk-subhead">
            <button
              type="button"
              class="p-talk-subhead-back"
              aria-label="トーク一覧に戻る"
              onClick={() => setView("list")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <polyline points="14 18 8 12 14 6" />
              </svg>
            </button>
            <h1 class="p-talk-subhead-title">
              {view() === "requests"
                ? "メッセージリクエスト"
                : "アーカイブ済み"}
            </h1>
          </div>
        }
      >
        <div class="p-talk-list-head">
          <h1 class="p-talk-list-title">トーク</h1>
          {/* Starting a talk happens from the Home friend list — surface
              that from the talk tab instead of requiring users to know. */}
          <button
            type="button"
            class="p-talk-list-new"
            aria-label="新しいトークを始める"
            title="新しいトークを始める"
            onClick={() => navigate("/?tab=home")}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 20l1.2-4.2L16.6 4.4a2 2 0 0 1 2.9 0l.1.1a2 2 0 0 1 0 2.9L8.2 18.8 4 20Z" />
            </svg>
          </button>
        </div>
      </Show>

      <Show when={chat.connectionLost()}>
        <div class="p-conn-banner" role="status">
          接続を確認しています…
        </div>
      </Show>

      <Show when={view() === "list" && props.contactsError}>
        <div class="p-home-empty" role="alert">
          トークを読み込めませんでした。
          <button
            type="button"
            class="p-home-empty-cta"
            disabled={props.contactsRefreshing}
            onClick={props.onRetryContacts}
          >
            {props.contactsRefreshing ? "再読み込み中..." : "再試行"}
          </button>
        </div>
      </Show>

      <Show when={view() === "list"}>
        <div class="p-talk-list-search">
          <div class="p-talk-list-search__field" role="search">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="m16 16 5 5" />
            </svg>
            <input
              ref={talkSearchInput}
              name="talkSearch"
              type="search"
              placeholder="トークを検索"
              aria-label="トークを検索"
              value={query()}
              onInput={(event) => {
                const value = event.currentTarget.value;
                setQuery(value);
                chat.writeTalkListFilter(value);
              }}
              onKeyDown={(event) => {
                if (event.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape" && query()) {
                  event.preventDefault();
                  clearTalkQuery();
                }
              }}
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="yc-search-clear"
                aria-label="検索をクリア"
                onClick={() => {
                  clearTalkQuery();
                  talkSearchInput?.focus();
                }}
              >
                <CloseIcon />
              </button>
            </Show>
          </div>
        </div>
        <div class="p-talk-chips">
          <button
            type="button"
            class="p-talk-chip"
            onClick={() => setView("requests")}
          >
            リクエスト
            <Show when={!requests.error && (requests()?.length ?? 0) > 0}>
              <em>{requests()?.length}</em>
            </Show>
          </button>
          <button
            type="button"
            class="p-talk-chip"
            onClick={() => setView("archived")}
          >
            アーカイブ
          </button>
        </div>
      </Show>

      <div class="p-talk-list-rooms" ref={preserveTabScroll("talk")}>
        <Show when={view() === "list"}>
          <Show
            when={!props.contactsLoading}
            fallback={
              <ul class="p-talk-list-rooms__ul" aria-hidden="true">
                <For each={[0, 1, 2, 3, 4]}>{() => <ContactRowSkeleton />}</For>
              </ul>
            }
          >
            <ul class="p-talk-list-rooms__ul">
              <For
                each={contacts()}
                fallback={
                  props.contactsError ? null : (
                    <li class="p-home-empty">
                      <Show
                        when={searching()}
                        fallback={<>まだトークはありません</>}
                      >
                        一致するトークはありません
                        <button
                          type="button"
                          class="p-home-empty-cta"
                          onClick={() => {
                            clearTalkQuery();
                            talkSearchInput?.focus();
                          }}
                        >
                          検索をクリア
                        </button>
                      </Show>
                    </li>
                  )
                }
              >
                {(contact) => (
                  <li
                    classList={{
                      "c-talk-rooms": true,
                      "is-active": props.selected?.ap_id === contact.ap_id,
                    }}
                  >
                    <button
                      type="button"
                      data-contact-ap-id={contact.ap_id}
                      aria-label={
                        (contact.unread_count ?? 0) > 0
                          ? `${titleFor(contact)}、未読 ${contact.unread_count}件`
                          : undefined
                      }
                      onClick={() => props.onSelect(contact)}
                    >
                      <span class="c-talk-rooms-icon">
                        <Avatar value={contact} />
                      </span>
                      <span class="c-talk-rooms-box">
                        <span class="c-talk-rooms-name">
                          <span>{titleFor(contact)}</span>
                          <Show when={contact.last_message_at}>
                            <time class="c-talk-rooms-time">
                              {formatListTime(contact.last_message_at)}
                            </time>
                          </Show>
                        </span>
                        <span class="c-talk-rooms-msg">
                          <span>
                            <Show when={contact.last_message?.is_mine}>
                              あなた:{" "}
                            </Show>
                            {contact.last_message?.content ||
                              contactSubtitle(contact)}
                          </span>
                        </span>
                      </span>
                      <Show when={(contact.unread_count ?? 0) > 0}>
                        <span class="c-talk-rooms-badge">
                          {formatBadgeCount(contact.unread_count ?? 0)}
                        </span>
                      </Show>
                    </button>
                    <Show when={contact.type === "user"}>
                      <button
                        type="button"
                        class="c-talk-rooms-archive"
                        aria-label="アーカイブ"
                        disabled={busyId() === contact.ap_id}
                        onClick={() => void archive(contact)}
                      >
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <rect x="3" y="4" width="18" height="4" rx="1" />
                          <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
                        </svg>
                      </button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>

        <Show when={view() === "requests"}>
          <ul class="p-talk-list-rooms__ul">
            <Show
              when={!requests.error}
              fallback={
                <li class="p-home-empty" role="alert">
                  メッセージリクエストを読み込めませんでした。
                  <button
                    type="button"
                    class="p-home-empty-cta"
                    onClick={() => void refetchRequests()}
                  >
                    再試行
                  </button>
                </li>
              }
            >
              <For
                each={requests() ?? []}
                fallback={
                  <li class="p-home-empty">メッセージリクエストはありません</li>
                }
              >
                {(request) => (
                  <li class="c-talk-request">
                    <A
                      href={profilePath(request.sender.ap_id)}
                      class="c-talk-request-who"
                    >
                      <Avatar value={request.sender} />
                      <span>
                        <strong>{titleFor(request.sender)}</strong>
                        <small>{request.content}</small>
                      </span>
                    </A>
                    <div class="c-talk-request-actions">
                      <button
                        type="button"
                        class="is-primary"
                        onClick={() => void openRequest(request)}
                      >
                        開く
                      </button>
                      <button
                        type="button"
                        disabled={busyId() === request.sender.ap_id}
                        onClick={() => void rejectRequest(request)}
                      >
                        拒否
                      </button>
                    </div>
                  </li>
                )}
              </For>
            </Show>
          </ul>
        </Show>

        <Show when={view() === "archived"}>
          <ul class="p-talk-list-rooms__ul">
            <Show
              when={!archived.loading}
              fallback={
                <>
                  <li class="yc-visually-hidden" role="status">
                    読み込み中…
                  </li>
                  <ContactRowSkeleton />
                  <ContactRowSkeleton />
                  <ContactRowSkeleton />
                </>
              }
            >
              <Show
                when={!archived.error}
                fallback={
                  <li class="p-home-empty" role="alert">
                    アーカイブを読み込めませんでした。
                    <button
                      type="button"
                      class="p-home-empty-cta"
                      onClick={() => void refetchArchived()}
                    >
                      再試行
                    </button>
                  </li>
                }
              >
                <For
                  each={archived() ?? []}
                  fallback={
                    <li class="p-home-empty">アーカイブはありません</li>
                  }
                >
                  {(contact) => (
                    <li class="c-talk-rooms">
                      <button
                        type="button"
                        disabled={busyId() === contact.ap_id}
                        onClick={() => void openArchived(contact)}
                      >
                        <span class="c-talk-rooms-icon">
                          <Avatar value={contact} />
                        </span>
                        <span class="c-talk-rooms-box">
                          <span class="c-talk-rooms-name">
                            <span>{titleFor(contact)}</span>
                          </span>
                          <span class="c-talk-rooms-msg">
                            <span>{contactSubtitle(contact)}</span>
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        class="c-talk-rooms-archive"
                        aria-label="アーカイブから戻す"
                        disabled={busyId() === contact.ap_id}
                        onClick={() => void unarchive(contact)}
                      >
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M3 7v12a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V7" />
                          <path d="M1 5h22v2H1zM12 11v6M9 14l3-3 3 3" />
                        </svg>
                      </button>
                    </li>
                  )}
                </For>
              </Show>
            </Show>
          </ul>
        </Show>
      </div>
    </section>
  );
}

function TimelineView(props: {
  actor: Actor;
  posts: Post[];
  postsLoading: boolean;
  postsError: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  origin?: string | null;
  stories: ActorStories[];
  onStory: (actorStories: ActorStories, index: number) => void;
  onAddStory: () => void;
  onRetry: () => void;
  onPatchPost: (apId: string, patch: (post: Post) => Post) => void;
  onRemovePost: (apId: string) => void;
}) {
  let sentinel: HTMLDivElement | undefined;
  createEffect(() => {
    const el = sentinel;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) props.onLoadMore();
    });
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });
  return (
    <section class="p-timeline" ref={preserveTabScroll("timeline")}>
      <h1 class="yc-visually-hidden">タイムライン</h1>
      <StoryBar
        actor={props.actor}
        actorStories={props.stories}
        labels={{ yourStory: "あなた", addStory: "ストーリー" }}
        renderAvatar={(actor) => <Avatar value={actor} />}
        onStoryClick={props.onStory}
        onAddStory={props.onAddStory}
      />
      <div class="p-timeline-toolbar">
        <button
          type="button"
          class="p-timeline-refresh"
          disabled={props.postsLoading}
          onClick={() => props.onRetry()}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />
          </svg>
          {props.postsLoading && props.posts.length > 0
            ? "更新中…"
            : "最新に更新"}
        </button>
      </div>
      <div class="p-timeline-feed">
        <Show
          when={!props.postsLoading || props.posts.length > 0}
          fallback={
            <>
              <PostCardSkeleton />
              <PostCardSkeleton />
              <PostCardSkeleton />
            </>
          }
        >
          <Show
            when={!(props.postsError && props.posts.length === 0)}
            fallback={
              <div class="p-timeline-state" role="alert">
                <p>タイムラインを読み込めませんでした</p>
                <button type="button" onClick={() => props.onRetry()}>
                  再読み込み
                </button>
              </div>
            }
          >
            <For
              each={props.posts}
              fallback={
                <div class="p-timeline-state">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4 5h16M4 12h16M4 19h10" />
                  </svg>
                  <p>まだ投稿はありません</p>
                </div>
              }
            >
              {(post) => (
                <PostCard
                  post={post}
                  origin={props.origin}
                  currentActorApId={props.actor.ap_id}
                  onPatch={props.onPatchPost}
                  onRemove={props.onRemovePost}
                />
              )}
            </For>
            <Show when={props.hasMore}>
              <div class="p-timeline-more" ref={(el) => (sentinel = el)}>
                <button
                  type="button"
                  disabled={props.postsLoading || props.loadingMore}
                  onClick={() => props.onLoadMore()}
                >
                  {props.loadingMore ? "読み込み中…" : "もっと見る"}
                </button>
              </div>
            </Show>
          </Show>
        </Show>
      </div>
    </section>
  );
}

function StoryViewerModal(props: {
  actor: Actor;
  actorStories: ActorStories[];
  initialActorIndex: number | null;
  initialStoryIndex?: number;
  origin?: string | null;
  onClose: () => void;
  onLike?: (story: Story) => Promise<void>;
  onShare?: (story: Story) => Promise<void>;
  onMarkViewed?: (story: Story) => Promise<void>;
  onDelete?: (story: Story) => Promise<void>;
  onReply?: (story: Story) => void;
}) {
  const app = useApp();
  const [actorIndex, setActorIndex] = createSignal(0);
  const [storyIndex, setStoryIndex] = createSignal(0);
  const [mediaError, setMediaError] = createSignal(false);
  const [userPaused, setUserPaused] = createSignal(false);
  const [pointerHeld, setPointerHeld] = createSignal(false);
  const [confirmPaused, setConfirmPaused] = createSignal(false);
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | undefined>();
  const paused = () => userPaused() || pointerHeld() || confirmPaused();

  // Adopt the open target ONLY when the viewer is (re)opened at a given
  // group — keyed on the index prop, NOT on actorStories content, so a
  // refetch while the viewer is open (view/like/share) can't yank the
  // reader back to the initial position.
  createEffect(
    on(
      () => props.initialActorIndex,
      (next) => {
        if (next === null || props.actorStories.length === 0) return;
        const nextActorIndex = Math.min(
          Math.max(next, 0),
          props.actorStories.length - 1,
        );
        const storyCount =
          props.actorStories[nextActorIndex]?.stories.length ?? 0;
        setActorIndex(nextActorIndex);
        setStoryIndex(
          Math.min(
            Math.max(props.initialStoryIndex ?? 0, 0),
            Math.max(storyCount - 1, 0),
          ),
        );
        setMediaError(false);
        setUserPaused(false);
        setPointerHeld(false);
        setConfirmPaused(false);
      },
    ),
  );

  // A refetch while the viewer is open may also REORDER the story groups;
  // re-anchor the open group by actor identity so the viewer never switches
  // to a different actor mid-view.
  createEffect(
    on(
      () => props.actorStories,
      (groups, prevGroups) => {
        if (props.initialActorIndex === null || !prevGroups) return;
        const openApId = prevGroups[actorIndex()]?.actor.ap_id;
        if (!openApId) return;
        const nextIndex = groups.findIndex(
          (group) => group.actor.ap_id === openApId,
        );
        if (nextIndex >= 0 && nextIndex !== actorIndex()) {
          setActorIndex(nextIndex);
        }
        const storyCount =
          groups[nextIndex >= 0 ? nextIndex : actorIndex()]?.stories.length ??
          0;
        if (storyCount > 0 && storyIndex() >= storyCount) {
          setStoryIndex(storyCount - 1);
        }
      },
    ),
  );

  const currentActorStories = createMemo(
    () => props.actorStories[actorIndex()] ?? null,
  );
  const currentStory = createMemo(
    () => currentActorStories()?.stories[storyIndex()] ?? null,
  );
  const storyCount = createMemo(
    () => currentActorStories()?.stories.length ?? 0,
  );
  const isOwnStory = createMemo(
    () => currentActorStories()?.actor.ap_id === props.actor.ap_id,
  );

  const goNext = () => {
    const group = currentActorStories();
    if (!group) return props.onClose();
    if (storyIndex() < group.stories.length - 1) {
      setStoryIndex(storyIndex() + 1);
      setMediaError(false);
      return;
    }
    if (actorIndex() < props.actorStories.length - 1) {
      setActorIndex(actorIndex() + 1);
      setStoryIndex(0);
      setMediaError(false);
      return;
    }
    props.onClose();
  };

  const goPrev = () => {
    if (storyIndex() > 0) {
      setStoryIndex(storyIndex() - 1);
      setMediaError(false);
      return;
    }
    if (actorIndex() > 0) {
      const previousIndex = actorIndex() - 1;
      const previousStories = props.actorStories[previousIndex]?.stories ?? [];
      setActorIndex(previousIndex);
      setStoryIndex(Math.max(previousStories.length - 1, 0));
      setMediaError(false);
      return;
    }
    setStoryIndex(0);
    setMediaError(false);
  };

  const handleDelete = async () => {
    const story = currentStory();
    if (!story || !props.onDelete) return;
    setConfirmPaused(true);
    const ok = await app.confirm({
      title: "ストーリーを削除",
      message: "このストーリーを削除しますか?",
      confirmLabel: "削除",
      danger: true,
    });
    if (!ok) {
      setConfirmPaused(false);
      return;
    }
    try {
      await props.onDelete(story);
    } finally {
      setConfirmPaused(false);
    }
  };

  // Auto-advance timer that supports hold-to-pause: each story change starts a
  // fresh countdown, and toggling `paused` halts/resumes it from the time that
  // was actually remaining (so the progress bar and timer stay in sync).
  createEffect(
    on([storyIndex, actorIndex, () => props.initialActorIndex], () => {
      if (props.initialActorIndex === null) return;
      const story = currentStory();
      setMediaError(false);
      if (!story) return;
      if (!story.viewed) {
        void props.onMarkViewed?.(story).catch(() => undefined);
      }
      let remaining = parseStoryDuration(story.displayDuration);
      let startedAt = performance.now();
      let timer = 0;
      const run = () => {
        startedAt = performance.now();
        timer = window.setTimeout(goNext, remaining);
      };
      const halt = () => {
        window.clearTimeout(timer);
        remaining = Math.max(0, remaining - (performance.now() - startedAt));
      };
      createEffect(() => (paused() ? halt() : run()));
      onCleanup(() => window.clearTimeout(timer));
    }),
  );

  // Keep video stories paused/resumed in sync with the timer and progress bar.
  createEffect(() => {
    currentStory()?.ap_id;
    syncStoryVideoPlayback(videoEl(), paused());
  });

  // Escape close + focus trap live in DialogA11y; this handles arrows and
  // keyboard pause/resume (WCAG 2.2.2).
  createEffect(() => {
    if (props.initialActorIndex === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (confirmPaused()) return;
      if (event.key === "ArrowLeft") goPrev();
      else if (event.key === "ArrowRight") goNext();
      else if (event.key === " ") {
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          target.closest("button, a, input, textarea, select")
        ) {
          return;
        }
        event.preventDefault();
        setUserPaused((value) => !value);
      }
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  let viewerRoot: HTMLDivElement | undefined;
  return (
    <Show when={props.initialActorIndex !== null && currentStory()}>
      {(story) => (
        <div
          class="p-story-viewer"
          role="dialog"
          aria-modal="true"
          aria-label="ストーリービューア"
          ref={(el) => (viewerRoot = el)}
        >
          <DialogA11y root={() => viewerRoot} onClose={props.onClose} />
          <section class="p-story-viewer-panel">
            <button
              class="p-story-close"
              type="button"
              onClick={props.onClose}
              aria-label="閉じる"
            >
              <CloseIcon />
            </button>
            <div class="p-story-progress" aria-hidden="true">
              <For each={currentActorStories()?.stories ?? []}>
                {(_, index) => (
                  <span
                    classList={{
                      "is-done": index() < storyIndex(),
                      "is-active": index() === storyIndex(),
                    }}
                  >
                    <Show when={index() === storyIndex()}>
                      <i
                        class="p-story-progress-fill"
                        style={{
                          "animation-duration": `${parseStoryDuration(
                            story().displayDuration,
                          )}ms`,
                          "animation-play-state": paused()
                            ? "paused"
                            : "running",
                        }}
                      />
                    </Show>
                  </span>
                )}
              </For>
            </div>
            {/* The progress bars stay decorative; announce the position for
                screen readers as the story advances. */}
            <p class="yc-visually-hidden" aria-live="polite">
              {storyCount()}件中{storyIndex() + 1}件目
            </p>
            <header class="p-story-viewer-head">
              <A
                class="p-story-viewer-author"
                href={profilePath(currentActorStories()!.actor.ap_id)}
                onClick={() => props.onClose()}
              >
                <Avatar value={currentActorStories()!.actor} />
                <div>
                  <strong>{titleFor(currentActorStories()!.actor)}</strong>
                  <span>{formatPostTime(story().published)}</span>
                </div>
              </A>
              <Show
                when={isOwnStory()}
                fallback={<em>{formatPostTime(story().published)}</em>}
              >
                <em>あなた</em>
                <button
                  class="p-story-delete"
                  type="button"
                  aria-label="ストーリーを削除"
                  onClick={() => void handleDelete()}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
                  </svg>
                </button>
              </Show>
              <button
                class="p-story-pause"
                type="button"
                autofocus
                aria-pressed={userPaused()}
                aria-label="一時停止"
                onClick={() => setUserPaused((value) => !value)}
              >
                <Show
                  when={userPaused()}
                  fallback={
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <rect x="6" y="5" width="4" height="14" rx="1" />
                      <rect x="14" y="5" width="4" height="14" rx="1" />
                    </svg>
                  }
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <polygon points="7,5 19,12 7,19" />
                  </svg>
                </Show>
              </button>
            </header>
            <div
              class="p-story-card"
              onPointerDown={() => setPointerHeld(true)}
              onPointerUp={() => setPointerHeld(false)}
              onPointerLeave={() => setPointerHeld(false)}
              onPointerCancel={() => setPointerHeld(false)}
            >
              <button
                class="p-story-zone is-prev"
                type="button"
                onClick={goPrev}
                aria-label="前のストーリー"
              />
              <button
                class="p-story-zone is-next"
                type="button"
                onClick={goNext}
                aria-label="次のストーリー"
              />
              <Show
                when={mediaSrc(story(), props.origin)}
                fallback={<strong>{story().caption || "ストーリー"}</strong>}
              >
                {(src) => (
                  <Show
                    when={
                      !mediaError() &&
                      story().attachment.mediaType.startsWith("video/")
                    }
                    fallback={
                      <Show
                        when={!mediaError()}
                        fallback={
                          <strong>メディアを読み込めませんでした</strong>
                        }
                      >
                        <img
                          src={src()}
                          alt=""
                          onError={() => setMediaError(true)}
                        />
                      </Show>
                    }
                  >
                    <video
                      ref={(el) => {
                        setVideoEl(el);
                        onCleanup(() => {
                          if (videoEl() === el) setVideoEl(undefined);
                        });
                      }}
                      src={src()}
                      autoplay={!paused()}
                      muted
                      playsinline
                      onPlay={(event) => {
                        if (paused()) event.currentTarget.pause();
                      }}
                      onError={() => setMediaError(true)}
                    />
                  </Show>
                )}
              </Show>
              <Show when={storyCount() > 1}>
                <span class="p-story-count">
                  {storyIndex() + 1} / {storyCount()}
                </span>
              </Show>
            </div>
            <p>{story().caption}</p>
            <div class="p-story-actions">
              <button
                type="button"
                classList={{ "is-active": !!story().liked }}
                aria-pressed={!!story().liked}
                onClick={() => void props.onLike?.(story())}
              >
                いいね {story().like_count || ""}
              </button>
              <button
                type="button"
                onClick={() => void props.onShare?.(story())}
              >
                シェア {story().share_count || ""}
              </button>
              <Show when={!isOwnStory() && props.onReply}>
                <button
                  type="button"
                  class="p-story-reply"
                  onClick={() => {
                    props.onReply?.(story());
                    props.onClose();
                  }}
                >
                  メッセージ
                </button>
              </Show>
            </div>
          </section>
        </div>
      )}
    </Show>
  );
}

function StoryComposerModal(props: {
  open: boolean;
  onClose: () => void;
  onSuccess: () => Promise<void> | void;
}) {
  const app = useApp();
  const [file, setFile] = createSignal<File | null>(null);
  const [caption, setCaption] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [intent, setIntent] = createSignal<StoryIntentSnapshot>({
    record: null,
    failed: false,
  });
  type Coordinator = StoryIntentSessionEntry;
  let coordinator: Coordinator | undefined;
  let submissionStatus: HTMLParagraphElement | undefined;
  const [confirmation, setConfirmation] = createSignal<{
    title: string;
    message: string;
    confirmLabel: string;
    resolve: (accepted: boolean) => void;
  } | null>(null);
  const settleConfirmation = (accepted: boolean) => {
    const pending = confirmation();
    setConfirmation(null);
    pending?.resolve(accepted);
  };
  const confirm = (options: {
    title: string;
    message: string;
    confirmLabel: string;
  }) =>
    new Promise<boolean>((resolve) => {
      settleConfirmation(false);
      setConfirmation({ ...options, resolve });
    });
  let confirmationRoot: HTMLDivElement | undefined;
  let mounted = true;
  onCleanup(() => {
    mounted = false;
    settleConfirmation(false);
  });

  const resetEditor = () => {
    setFile(null);
    setCaption("");
    setError(null);
    setSaving(false);
  };
  // Keep live operations and conclusive ACKs across same-tab auth re-entry.
  // Subscribe only this view; other principals retain their own scoped state.
  createEffect(
    on([app.origin, () => app.actor().ap_id], ([origin, principal]) => {
      settleConfirmation(false);
      resetEditor();
      try {
        const endpoint = new URL(
          getYurucommuApiTransport().resolveUrl("/api/stories"),
          origin,
        ).href;
        coordinator = storyIntentSession.get({
          origin,
          principal,
          endpoint,
        });
        const snapshot = coordinator.read();
        setIntent(snapshot);
        setSaving(snapshot.busy);
        setCaption(snapshot.record?.payload.caption ?? "");
        const captured = coordinator;
        const unsubscribe = captured.subscribe((next) => {
          if (!current(captured)) return;
          if (intent().record && !next.record && !next.busy) resetEditor();
          setIntent(next);
          setSaving(next.busy);
        });
        onCleanup(unsubscribe);
      } catch {
        coordinator = undefined;
        setIntent({ record: null, failed: true });
      }
    }),
  );
  const close = () => {
    if (saving()) return;
    // Closing an unresolved outcome keeps the uploaded references and journal.
    if (!intent().record && !intent().failed) resetEditor();
    props.onClose();
  };
  const current = (captured: NonNullable<typeof coordinator>) => {
    if (!mounted || coordinator !== captured) return false;
    const scope = captured.scope;
    try {
      return (
        app.origin() === scope.origin &&
        app.actor().ap_id === scope.principal &&
        new URL(
          getYurucommuApiTransport().resolveUrl("/api/stories"),
          app.origin(),
        ).href === scope.endpoint
      );
    } catch {
      return false;
    }
  };
  createEffect(
    on(
      () => props.open,
      (open) => {
        if (!open) settleConfirmation(false);
        const captured = coordinator;
        if (!open || !captured || !current(captured)) return;
        const snapshot = captured.read();
        setIntent(snapshot);
        setSaving(snapshot.busy);
        if (snapshot.record) setCaption(snapshot.record.payload.caption ?? "");
      },
    ),
  );
  const focusBusy = (captured: Coordinator) =>
    queueMicrotask(() => {
      if (
        current(captured) &&
        props.open &&
        saving() &&
        submissionStatus?.isConnected
      )
        submissionStatus.focus();
    });
  const finish = (captured: Coordinator, outcome: StoryIntentOutcome) => {
    if (!current(captured)) return;
    setIntent(captured.read());
    setSaving(false);
    if (outcome.kind !== "confirmed") return;
    if (outcome.failed || captured.read().record) {
      setIntent({ record: outcome.record, failed: outcome.failed });
      return; // ACK is conclusive; cleanup failure must never expose retry.
    }
    resetEditor();
    props.onClose();
    void Promise.resolve()
      .then(() => {
        if (current(captured)) return props.onSuccess();
      })
      .catch(() => undefined);
  };
  const submit = async () => {
    const selected = file();
    const captured = coordinator;
    if (
      !selected ||
      saving() ||
      !captured ||
      !current(captured) ||
      captured.read().busy ||
      intent().record ||
      intent().failed
    )
      return;
    const { origin, principal, endpoint } = captured.scope;
    const guard = () => {
      if (
        !mounted ||
        coordinator !== captured ||
        app.origin() !== origin ||
        app.actor().ap_id !== principal ||
        new URL(getYurucommuApiTransport().resolveUrl("/api/stories"), origin)
          .href !== endpoint ||
        new URL(
          getYurucommuApiTransport().resolveUrl("/api/media/upload"),
          origin,
        ).href !== new URL("/api/media/upload", origin).href
      ) {
        throw new Error("Story submission scope changed");
      }
    };
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setError(null);
    try {
      const outcome = await captured.run((intentCoordinator) => {
        focusBusy(captured);
        return submitStoryDraft(
          { file: selected, caption: caption() },
          {
            upload: (selectedFile) => uploadProductMedia(selectedFile, guard),
            create: async (payload) => {
              // Store old-scope uploaded references even if its view was detached.
              const staged = intentCoordinator.stage(payload);
              if (
                !current(captured) ||
                staged.failed ||
                staged.record?.status !== "ready"
              )
                return { ...staged, kind: "blocked" } as StoryIntentOutcome;
              return intentCoordinator.submit((sent) => {
                guard(); // SDK resolves its mutable transport in this same turn.
                return createStory(sent);
              });
            },
          },
        );
      });
      if (outcome) finish(captured, outcome);
    } catch (err) {
      if (!current(captured)) return;
      console.error("Failed to upload story:", err);
      setError("ストーリーの作成に失敗しました");
      setSaving(false);
      queueMicrotask(() => {
        if (
          current(captured) &&
          props.open &&
          previousFocus?.isConnected &&
          !previousFocus.matches(":disabled")
        )
          previousFocus.focus();
      });
    }
  };
  const retry = async () => {
    const captured = coordinator;
    const snapshot = intent();
    if (
      !captured ||
      !current(captured) ||
      captured.read().busy ||
      saving() ||
      snapshot.failed ||
      !snapshot.record ||
      snapshot.record.status === "confirmed"
    )
      return;
    const needsRisk = snapshot.record.status !== "ready";
    const outcome = await captured.run(async (intentCoordinator) => {
      const accepted =
        !needsRisk ||
        (await confirm({
          title: "ストーリーを再投稿しますか？",
          message:
            "前の投稿が保存されている可能性があります。再投稿すると同じストーリーが重複することがあります。",
          confirmLabel: "再投稿する",
        }));
      if (!accepted || !current(captured)) return;
      focusBusy(captured);
      const create = (payload: Parameters<typeof createStory>[0]) => {
        if (!current(captured))
          throw new Error("Story submission scope changed");
        return createStory(payload);
      };
      return needsRisk
        ? intentCoordinator.retry(create)
        : intentCoordinator.submit(create);
    });
    if (outcome) finish(captured, outcome);
  };
  const retryStorage = () => {
    const captured = coordinator;
    const record = intent().record;
    if (
      !captured ||
      !current(captured) ||
      saving() ||
      record?.status !== "ready"
    )
      return;
    setIntent(captured.coordinator.stage(record.payload));
  };
  const dismiss = async () => {
    const captured = coordinator;
    if (!captured || !current(captured) || saving() || !intent().record) return;
    await captured.run(async (intentCoordinator) => {
      const accepted = await confirm({
        title: "このタブの復旧メモを取り除きますか？",
        message:
          "公開済みのストーリーやアップロード済みの画像・動画は削除されません。投稿結果が未確認の場合、あとで新しく投稿すると重複する可能性があります。",
        confirmLabel: "メモを取り除く",
      });
      if (!accepted || !current(captured)) return;
      const next =
        intent().record?.status === "confirmed"
          ? intentCoordinator.clearConfirmed()
          : intentCoordinator.dismiss();
      setIntent(next);
      if (!next.failed && !next.record) resetEditor();
    });
  };

  let dialogRoot: HTMLDivElement | undefined;
  return (
    <Show when={props.open}>
      <>
        <div
          class="p-story-composer"
          role="dialog"
          aria-modal="true"
          aria-label="ストーリー作成"
          ref={(el) => (dialogRoot = el)}
        >
          <DialogA11y root={() => dialogRoot} onClose={close} />
          <button
            type="button"
            class="p-story-composer-dismiss"
            aria-label="閉じる"
            disabled={saving()}
            onClick={close}
          />
          <form
            class="p-story-composer-panel"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div class="p-story-composer-head">
              <h2>ストーリー作成</h2>
              <button
                type="button"
                onClick={close}
                aria-label="閉じる"
                disabled={saving()}
              >
                <CloseIcon />
              </button>
            </div>
            <Show when={saving()}>
              <p
                role="status"
                tabIndex={0}
                ref={(element) => (submissionStatus = element)}
              >
                ストーリーを投稿しています
              </p>
            </Show>
            <Show when={intent().record || intent().failed}>
              <section
                class="p-story-composer-error"
                aria-label="ストーリー投稿の復旧"
                aria-live="polite"
              >
                <Show
                  when={intent().record?.status === "confirmed"}
                  fallback={
                    <Show
                      when={intent().record?.status === "ready"}
                      fallback={
                        <>
                          <p>投稿結果を確認できません</p>
                          <p>
                            保存されている可能性があります。このタブに投稿内容を残しています。再投稿すると重複することがあります。
                          </p>
                        </>
                      }
                    >
                      <p>アップロードした投稿内容をこのタブに保持しています</p>
                    </Show>
                  }
                >
                  <p>ストーリーは保存されました</p>
                  <p>復旧メモの片付けを確認できません。再投稿はできません。</p>
                </Show>
                <Show when={intent().failed}>
                  <p>
                    このタブの保存を確認できません。新しい投稿は止めています。内容をコピーして保持してください。
                  </p>
                </Show>
                <textarea
                  aria-label="保持しているキャプション"
                  readOnly
                  value={intent().record?.payload.caption ?? caption()}
                />
                <Show
                  when={
                    intent().record &&
                    !intent().failed &&
                    intent().record?.status !== "confirmed"
                  }
                >
                  <button
                    type="button"
                    disabled={saving()}
                    onClick={() => void retry()}
                  >
                    {intent().record?.status === "ready"
                      ? "保持した内容を投稿"
                      : "重複の可能性を理解して再投稿"}
                  </button>
                </Show>
                <Show
                  when={intent().failed && intent().record?.status === "ready"}
                >
                  <button
                    type="button"
                    disabled={saving()}
                    onClick={retryStorage}
                  >
                    このタブの保存を再確認
                  </button>
                </Show>
                <Show when={intent().record && !intent().failed}>
                  <button
                    type="button"
                    disabled={saving()}
                    onClick={() => void dismiss()}
                  >
                    このタブの復旧メモを取り除く
                  </button>
                </Show>
              </section>
            </Show>
            <div aria-busy={saving()}>
              <label class="p-story-file">
                <span>{file()?.name ?? "写真・動画を選択"}</span>
                <input
                  class="yc-visually-hidden"
                  type="file"
                  accept="image/jpeg,image/png,image/gif,image/webp,video/mp4,video/webm"
                  aria-label="写真・動画を選択"
                  disabled={saving() || !!intent().record || intent().failed}
                  onInput={(event) => {
                    if (saving()) return;
                    const selected = event.currentTarget.files?.[0] ?? null;
                    // Mirror the server-side media cap up front instead of
                    // surfacing a generic upload failure later.
                    if (selected && selected.size > MAX_STORY_MEDIA_SIZE) {
                      event.currentTarget.value = "";
                      setFile(null);
                      setError("ファイルは 20MB までです");
                      return;
                    }
                    setFile(selected);
                    setError(null);
                  }}
                />
              </label>
              <textarea
                value={caption()}
                maxLength={120}
                placeholder="キャプション"
                aria-label="キャプション"
                disabled={saving() || !!intent().record || intent().failed}
                onInput={(event) => {
                  if (!saving()) setCaption(event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (
                    isPrimarySubmitShortcut(event) &&
                    file() &&
                    !saving() &&
                    !intent().record &&
                    !intent().failed
                  ) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
              <Show when={error()}>
                {(message) => (
                  <p class="p-story-composer-error" role="alert">
                    {message()}
                  </p>
                )}
              </Show>
              <div class="p-story-composer-actions">
                <span>{caption().trim().length} / 120</span>
                <button
                  type="submit"
                  disabled={
                    !file() || saving() || !!intent().record || intent().failed
                  }
                >
                  {saving() ? "投稿中" : "投稿"}
                </button>
              </div>
            </div>
          </form>
        </div>
        <Show when={confirmation()}>
          {(pending) => (
            <div
              class="yc-confirm-scrim"
              role="presentation"
              onClick={(event) => {
                if (event.target === event.currentTarget)
                  settleConfirmation(false);
              }}
            >
              <div
                class="yc-confirm"
                role="alertdialog"
                aria-modal="true"
                aria-label={pending().title}
                ref={(element) => (confirmationRoot = element)}
              >
                <DialogA11y
                  root={() => confirmationRoot}
                  onClose={() => settleConfirmation(false)}
                />
                <strong>{pending().title}</strong>
                <p>{pending().message}</p>
                <div class="yc-confirm-actions">
                  <button
                    type="button"
                    class="yc-confirm-cancel"
                    autofocus
                    onClick={() => settleConfirmation(false)}
                  >
                    戻る
                  </button>
                  <button
                    type="button"
                    class="yc-confirm-ok is-danger"
                    onClick={() => settleConfirmation(true)}
                  >
                    {pending().confirmLabel}
                  </button>
                </div>
              </div>
            </div>
          )}
        </Show>
      </>
    </Show>
  );
}

export default function App() {
  const app = useApp();
  const chat = useChat();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = (): AppTab => normalizeTab(searchParams.tab);
  const [talkView, setTalkView] = createSignal<TalkListView>("list");

  createEffect(() => {
    const selected = chat.selected();
    if (tab() === "talk" && selected) {
      document.title = formatYurumeetTitle(titleFor(selected));
      return;
    }
    const label =
      tab() === "home"
        ? "ホーム"
        : tab() === "timeline"
          ? "タイムライン"
          : talkView() === "requests"
            ? "メッセージリクエスト"
            : talkView() === "archived"
              ? "アーカイブ済み"
              : "トーク";
    document.title = formatYurumeetTitle(label);
  });

  const feed = createTimelineFeed({
    fetchPage: fetchTimeline,
    onError: (kind) =>
      app.toast(
        kind === "refresh" ? "更新できませんでした" : "読み込みに失敗しました",
        "error",
      ),
  });
  const {
    posts: feedPosts,
    setPosts: setFeedPosts,
    loading: feedLoading,
    error: feedError,
    hasMore: feedHasMore,
    loadingMore,
    refresh: loadFeed,
    loadMore: loadMoreFeed,
  } = feed;
  onCleanup(feed.dispose);

  // The feed otherwise only loads once per session: refresh it when the user
  // returns to the timeline tab after it has gone stale.
  const FEED_STALE_MS = 60_000;
  createEffect(() => {
    if (tab() !== "timeline" || feedLoading()) return;
    if (Date.now() - feed.loadedAt() > FEED_STALE_MS) void loadFeed();
  });

  createEffect(on(app.origin, () => void loadFeed()));

  const [stories, { refetch: refetchStories }] = createResource(
    app.origin,
    () => fetchStories(),
  );
  const [notes, { refetch: refetchNotes }] = createResource(app.origin, () =>
    fetchNotes(),
  );
  const [storyViewerActorIndex, setStoryViewerActorIndex] = createSignal<
    number | null
  >(null);
  const [storyViewerStoryIndex, setStoryViewerStoryIndex] = createSignal(0);
  const [storyComposerOpen, setStoryComposerOpen] = createSignal(false);
  const [postComposerOpen, setPostComposerOpen] = createSignal(false);

  const openStoryGroup = (group: ActorStories) => {
    if (stories.error) return;
    const actualIndex = (stories() ?? []).findIndex(
      (item) => item.actor.ap_id === group.actor.ap_id,
    );
    if (actualIndex >= 0) {
      setStoryViewerStoryIndex(0);
      setStoryViewerActorIndex(actualIndex);
    }
  };

  // Notification targets use `/?story=<AP id>`. Resolve the exact active story
  // from the already-loaded story bar data; expired/deleted stories safely
  // degrade to the normal home view.
  createEffect(() => {
    const raw = searchParams.story;
    const storyApId = Array.isArray(raw) ? raw[0] : raw;
    const resolution = resolveStoryDeepLink(storyApId, {
      loading: stories.loading,
      error: stories.error,
      read: () => stories(),
    });
    if (resolution.kind === "wait") return;
    if (resolution.kind === "open") {
      setStoryViewerStoryIndex(resolution.storyIndex);
      setStoryViewerActorIndex(resolution.actorIndex);
    }
    // Consume the param immediately: a later stories() refetch must not
    // re-run this effect and yank the open viewer back to the target.
    setSearchParams({ story: undefined }, { replace: true });
  });

  const closeStoryViewer = () => {
    setStoryViewerActorIndex(null);
    setStoryViewerStoryIndex(0);
    if (searchParams.story) {
      setSearchParams({ story: undefined }, { replace: true });
    }
    void refetchStories();
  };

  const patchTimelinePost = (apId: string, patch: (post: Post) => Post) => {
    setFeedPosts((prev) =>
      prev.map((post) => (post.ap_id === apId ? patch(post) : post)),
    );
  };

  const removeTimelinePost = (apId: string) => {
    setFeedPosts((prev) => prev.filter((post) => post.ap_id !== apId));
  };

  return (
    <>
      <Show when={tab() === "home"}>
        <HomeView
          actor={app.actor()}
          contacts={chat.contacts()}
          contactsLoading={chat.contactsLoading()}
          contactsError={chat.contactsError()}
          contactsRefreshing={chat.contactsRefreshing()}
          onRetryContacts={() => void chat.refetchContacts()}
          notes={notes.error ? [] : (notes() ?? [])}
          notesLoading={notes.loading}
          onTalk={chat.selectContact}
          onSaveNote={async (content) => {
            await createNote({ content });
            await refetchNotes();
          }}
          onDeleteNote={async () => {
            await deleteMyNote();
            await refetchNotes();
          }}
        />
      </Show>
      <Show when={tab() === "talk"}>
        <TalkListPane
          contacts={chat.contacts()}
          contactsLoading={chat.contactsLoading()}
          contactsError={chat.contactsError()}
          contactsRefreshing={chat.contactsRefreshing()}
          onRetryContacts={() => void chat.refetchContacts()}
          selected={chat.selected()}
          onSelect={chat.selectContact}
          onViewChange={setTalkView}
        />
      </Show>
      <Show when={tab() === "timeline"}>
        <TimelineView
          actor={app.actor()}
          posts={feedPosts()}
          postsLoading={feedLoading()}
          postsError={feedError()}
          hasMore={feedHasMore()}
          loadingMore={loadingMore()}
          onLoadMore={() => void loadMoreFeed()}
          origin={app.origin()}
          stories={stories.error ? [] : (stories() ?? [])}
          onStory={openStoryGroup}
          onAddStory={() => setStoryComposerOpen(true)}
          onRetry={() => void loadFeed()}
          onPatchPost={patchTimelinePost}
          onRemovePost={removeTimelinePost}
        />
      </Show>
      <StoryViewerModal
        actor={app.actor()}
        actorStories={stories.error ? [] : (stories() ?? [])}
        initialActorIndex={storyViewerActorIndex()}
        initialStoryIndex={storyViewerStoryIndex()}
        origin={app.origin()}
        onClose={closeStoryViewer}
        onMarkViewed={async (target) => {
          await markStoryViewed(target.ap_id);
          await refetchStories();
        }}
        onLike={async (target) => {
          if (target.liked) await unlikeStory(target.ap_id);
          else await likeStory(target.ap_id);
          await refetchStories();
        }}
        onShare={async (target) => {
          await shareStory(target.ap_id);
          await refetchStories();
        }}
        onDelete={async (target) => {
          try {
            await deleteStory(target.ap_id);
            closeStoryViewer();
            app.toast("ストーリーを削除しました");
          } catch {
            app.toast("削除に失敗しました", "error");
          }
        }}
        onReply={(target) => {
          void (async () => {
            try {
              const contact = await fetchDMContact(target.author.ap_id);
              if (contact) {
                navigate("/?tab=talk");
                chat.selectContact(contact);
              } else {
                app.toast("相互フォローになるとトークできます");
              }
            } catch {
              app.toast("トークを開けませんでした", "error");
            }
          })();
        }}
      />
      <StoryComposerModal
        open={storyComposerOpen()}
        onClose={() => setStoryComposerOpen(false)}
        onSuccess={async () => {
          await refetchStories();
        }}
      />
      <Show when={tab() === "timeline"}>
        <ComposeFab onClick={() => setPostComposerOpen(true)} />
      </Show>
      <PostComposer
        open={postComposerOpen()}
        onClose={() => setPostComposerOpen(false)}
        onPosted={feed.acknowledgeCreated}
      />
    </>
  );
}
