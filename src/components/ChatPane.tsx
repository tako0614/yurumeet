import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import { A } from "@solidjs/router";
import { type DMContact, type MediaAttachment } from "@takosjp/yurucommu-api";
import { uploadProductMedia } from "../lib/media-upload.ts";
import { useApp } from "../lib/app-context.tsx";
import { type ChatMessage, useChat } from "../lib/chat-context.tsx";
import { createEscapeClose, DialogA11y, MenuA11y } from "../lib/dialog.tsx";
import { shouldHandleSearchShortcut } from "../lib/keyboard-shortcut.ts";
import { createDraftSession, type DraftState } from "../lib/draft-store.ts";
import { createScopedDraftIdentity } from "../lib/outgoing-journal.ts";
import { searchMessages } from "../lib/message-search.ts";
import { createOlderHistoryScroll } from "../lib/older-history-scroll.ts";
import { captureTalkMediaGuard, talkMediaExpired } from "../lib/talk-media.ts";
import {
  attachmentSrc,
  CloseIcon,
  communityPath,
  contactSubtitle,
  formatDateTime,
  formatDayLabel,
  formatTime,
  profilePath,
  renderRichText,
  sameDay,
  titleFor,
  UserAvatar as Avatar,
} from "../lib/ui.tsx";

/** Distance from the bottom (px) within which incoming messages auto-scroll. */
const NEAR_BOTTOM_PX = 96;
/** Distance from the top (px) that triggers loading the next older page. */
const NEAR_TOP_PX = 60;
/** LINE-style cap on attachments staged per message. */
const MAX_CHAT_ATTACHMENTS = 4;
const MAX_CHAT_MEDIA_SIZE = 20 * 1024 * 1024;

type StagedMedia = MediaAttachment & {
  preview: string;
  sourceFile: File;
  expires_at?: string;
  isScopeCurrent: () => boolean;
};

export function ChatPane(props: { isMobile?: boolean } = {}) {
  const app = useApp();
  const chat = useChat();
  const olderHistoryScroll = createOlderHistoryScroll();
  onCleanup(() => olderHistoryScroll.invalidate());
  const [draft, setDraft] = createSignal("");
  const draftSession = createDraftSession();
  const [draftStorageStatus, setDraftStorageStatus] =
    createSignal<DraftState["status"]>("saved");
  let draftInput: HTMLTextAreaElement | undefined;
  const [menuFor, setMenuFor] = createSignal<string | null>(null);
  const [newBelow, setNewBelow] = createSignal(0);
  // Announced to screen readers when a message from the OTHER side arrives, so
  // an incoming message is perceivable without watching the scroll region.
  const [incoming, setIncoming] = createSignal("");
  const [staged, setStaged] = createSignal<StagedMedia[]>([]);
  const [uploading, setUploading] = createSignal(false);
  const [mediaNow, setMediaNow] = createSignal(Date.now());
  const mediaClock = setInterval(() => {
    if (
      staged().length ||
      chat
        .messages()
        .some((message) => message.failed && message.mediaDeadlines)
    )
      setMediaNow(Date.now());
  }, 1000);
  onCleanup(() => clearInterval(mediaClock));
  let mounted = true;
  let draftRevision = 0;
  let stagedRevision = 0;
  onCleanup(() => {
    mounted = false;
    staged().forEach((item) => URL.revokeObjectURL(item.preview));
  });
  /** Src of the image opened in the in-app lightbox (null = closed). */
  const [lightbox, setLightbox] = createSignal<string | null>(null);
  let lightboxRoot: HTMLDivElement | undefined;
  let fileInput: HTMLInputElement | undefined;

  // In-conversation search over the messages already loaded in the open
  // thread (client-side; no network). `searchIndex` points into `searchHits`
  // (oldest → newest); the current hit gets scrolled into view and ringed.
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [searchIndex, setSearchIndex] = createSignal(0);
  let searchInput: HTMLInputElement | undefined;
  let searchToggleBtn: HTMLButtonElement | undefined;
  const searchHits = createMemo(() =>
    searchOpen() ? searchMessages(chat.messages(), searchQuery()) : [],
  );
  const searchHitSet = createMemo(() => new Set(searchHits()));
  const currentHitId = () => searchHits()[searchIndex()];
  // Live element handles for the rendered message rows, so a search hit can be
  // scrolled into view. Cleared on conversation switch (below).
  const messageEls = new Map<string, HTMLElement>();

  // On touch devices the software keyboard has no Shift, so Enter must insert
  // a newline (LINE-style); sending is the button's job. Keyboard-first
  // environments keep Enter-to-send / Shift+Enter-newline.
  const coarsePointer =
    typeof window !== "undefined" &&
    window.matchMedia("(pointer: coarse)").matches;

  // Draft text and staged attachments belong to the conversation they were
  // typed in: carrying them across a switch risks a wrong-recipient send
  // (and leaks the preview object URLs). The generation counter also voids
  // uploads still in flight for the previous thread. The TEXT draft, however,
  // is persisted per-talk and restored on return (staged media is not — object
  // URLs can't survive and mis-sending a stale upload would be worse).
  let stagedGeneration = 0;
  // Contact/profile objects may refresh without changing the draft's owner.
  // Only a different identity starts the save/enter and attachment cleanup.
  const draftIdentity = createMemo(() => {
    const contact = chat.selected();
    return contact
      ? createScopedDraftIdentity(
          { serverOrigin: app.origin(), principalApId: app.actor().ap_id },
          { type: contact.type, ap_id: contact.ap_id },
        )
      : "";
  });
  const applyDraft = (state: DraftState) => {
    if (draft() !== state.text) draftRevision++;
    setDraft(state.text);
    setDraftStorageStatus(state.status);
  };
  const saveCurrentDraft = () => {
    const identity = draftIdentity();
    if (identity) applyDraft(draftSession.save(identity));
  };
  const reloadStoredDraft = async () => {
    const identity = draftIdentity();
    const text = draft();
    if (!identity) return;
    if (
      text.length > 0 &&
      !(await app.confirm({
        title: "保存済みの下書きを読み込みますか？",
        message:
          "現在の入力を保存済みの内容に置き換えます。必要な内容は先にコピーしてください。",
        confirmLabel: "読み込む",
        cancelLabel: "キャンセル",
      }))
    )
      return;
    // A different conversation or new input during the confirmation must stay.
    if (identity !== draftIdentity() || text !== draft()) return;
    applyDraft(draftSession.reload(identity));
    queueMicrotask(() => draftInput?.focus());
  };
  createEffect(
    on(draftIdentity, (identity, previousIdentity) => {
      olderHistoryScroll.invalidate();
      if (previousIdentity) draftSession.save(previousIdentity);
      stagedGeneration++;
      stagedRevision++;
      setStaged((prev) => {
        prev.forEach((item) => URL.revokeObjectURL(item.preview));
        return [];
      });
      setUploading(false);
      setMenuFor(null);
      setLightbox(null);
      setSearchOpen(false);
      setSearchQuery("");
      messageEls.clear();
      applyDraft(
        identity ? draftSession.enter(identity) : { text: "", status: "saved" },
      );
    }),
  );

  createEffect(
    on(
      app.authEpoch,
      () => {
        // A failed same-user sign-out attempt still retires the old local lifetime.
        stagedGeneration++;
        stagedRevision++;
        staged().forEach((item) => URL.revokeObjectURL(item.preview));
        setStaged([]);
        setUploading(false);
      },
      { defer: true },
    ),
  );

  // Save the open talk's draft when the tab is backgrounded or closed, so a
  // reload/close without a conversation switch still restores it.
  if (typeof window !== "undefined") {
    const flushDraft = () => {
      saveCurrentDraft();
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden") flushDraft();
    };
    window.addEventListener("pagehide", flushDraft);
    document.addEventListener("visibilitychange", onHidden);
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      flushDraft();
      if (!draftSession.hasUnstoredChanges()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    onCleanup(() => {
      window.removeEventListener("pagehide", flushDraft);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("beforeunload", onBeforeUnload);
    });
  }

  const closeSearch = (restoreFocus = false) => {
    setSearchOpen(false);
    setSearchQuery("");
    if (restoreFocus) {
      queueMicrotask(() => {
        if (
          !searchOpen() &&
          (document.activeElement === document.body ||
            !document.activeElement?.isConnected) &&
          searchToggleBtn?.isConnected &&
          searchToggleBtn.getClientRects().length > 0
        ) {
          searchToggleBtn.focus();
        }
      });
    }
  };

  createEscapeClose(searchOpen, () => closeSearch(true));

  const focusSearchInput = (selectAll = false) => {
    const apply = () => {
      if (searchOpen() && searchInput?.isConnected) {
        searchInput.focus();
        if (selectAll) searchInput.select();
      }
    };
    if (searchInput?.isConnected) {
      apply();
    } else {
      queueMicrotask(apply);
    }
  };

  // Guarded `/` shortcut: focuses in-chat search when a thread is open (or
  // falls back to a visible Talk/Home search input when no thread is open).
  if (typeof document !== "undefined") {
    const onSlashKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleSearchShortcut(event, document)) return;
      if (chat.selected()) {
        event.preventDefault();
        if (!searchOpen()) {
          setSearchOpen(true);
        }
        focusSearchInput(true);
        return;
      }
      const panelSearch = document.querySelector<HTMLInputElement>(
        'input[name="talkSearch"], input[name="homeSearch"]',
      );
      if (
        panelSearch &&
        panelSearch.isConnected &&
        !panelSearch.closest("[inert]") &&
        panelSearch.getClientRects().length > 0
      ) {
        event.preventDefault();
        panelSearch.focus();
        panelSearch.select();
      }
    };
    document.addEventListener("keydown", onSlashKeyDown);
    onCleanup(() => document.removeEventListener("keydown", onSlashKeyDown));
  }

  const jumpToHit = (index: number) => {
    const id = searchHits()[index];
    if (!id) return;
    messageEls.get(id)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  const toggleSearch = () => {
    if (searchOpen()) {
      closeSearch(true);
      return;
    }
    setSearchOpen(true);
    focusSearchInput(false);
  };

  // Step through matches. Hits run oldest → newest, so "older" walks the index
  // down and "newer" walks it up; both scroll the landed match into view.
  const stepHit = (delta: number) => {
    const count = searchHits().length;
    if (count === 0) return;
    const next = Math.min(count - 1, Math.max(0, searchIndex() + delta));
    setSearchIndex(next);
    jumpToHit(next);
  };

  // When the result set changes (typing, or new/older messages arriving),
  // land on the newest match and reveal it.
  createEffect(
    on(searchHits, (hits) => {
      if (hits.length === 0) {
        setSearchIndex(0);
        return;
      }
      setSearchIndex(hits.length - 1);
      requestAnimationFrame(() => jumpToHit(hits.length - 1));
    }),
  );

  const copyMessage = async (content: string) => {
    setMenuFor(null);
    try {
      await navigator.clipboard.writeText(content);
      app.toast("コピーしました");
    } catch {
      app.toast("コピーできませんでした", "error");
    }
  };

  const removeMessage = async (id: string) => {
    setMenuFor(null);
    const ok = await app.confirm({
      title: "メッセージを削除",
      message: "このメッセージを削除しますか?",
      confirmLabel: "削除",
      danger: true,
    });
    if (ok) await chat.deleteMessage(id);
  };

  const canSend = () =>
    (draft().trim().length > 0 || staged().length > 0) &&
    !uploading() &&
    !app.logoutBusy();

  const mediaGuard = (isCurrent: () => boolean) =>
    captureTalkMediaGuard(
      () => {
        const contact = chat.selected();
        if (!contact) throw new Error("No selected talk");
        return {
          origin: app.origin(),
          principal: app.actor().ap_id,
          authEpoch: app.authEpoch(),
          target: contact,
        };
      },
      () => mounted && !app.logoutBusy() && isCurrent(),
    );

  const requireCurrent = (guard: () => boolean) => {
    if (!guard()) throw new Error("Talk media scope changed");
  };

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || uploading() || !chat.selected()) return;
    const generation = stagedGeneration;
    const mayUpload = mediaGuard(() => generation === stagedGeneration);
    if (!mayUpload()) return;
    let skippedType = 0;
    let skippedCap = 0;
    // Hold canSend off for the WHOLE batch (not per file) so a multi-image
    // send can't fire with only part of the selection uploaded.
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        if (!mayUpload()) return;
        if (
          !file.type.startsWith("image/") &&
          !file.type.startsWith("video/")
        ) {
          skippedType++;
          continue;
        }
        if (staged().length >= MAX_CHAT_ATTACHMENTS) {
          skippedCap++;
          continue;
        }
        if (file.size > MAX_CHAT_MEDIA_SIZE) {
          app.toast("ファイルは 20MB までです", "error");
          continue;
        }
        try {
          const uploaded = await uploadProductMedia(file, () =>
            requireCurrent(mayUpload),
          );
          // The conversation switched while uploading: this file belongs to
          // the previous thread — drop it instead of staging it here.
          if (!mayUpload()) return;
          stagedRevision++;
          setStaged((prev) => [
            ...prev,
            {
              url: uploaded.url,
              r2_key: uploaded.r2_key,
              content_type: uploaded.content_type,
              // The filename doubles as the fallback label for a staged
              // video whose first frame hasn't decoded.
              ...(file.type.startsWith("video/") ? { name: file.name } : {}),
              preview: URL.createObjectURL(file),
              sourceFile: file,
              expires_at: uploaded.expires_at,
              isScopeCurrent: mayUpload,
            },
          ]);
        } catch {
          if (mayUpload()) app.toast("アップロードに失敗しました", "error");
        }
      }
      if (skippedType > 0) {
        app.toast("画像・動画以外は添付できません", "error");
      }
      if (skippedCap > 0) {
        app.toast(`添付は ${MAX_CHAT_ATTACHMENTS} 件までです`, "error");
      }
    } finally {
      if (generation === stagedGeneration) setUploading(false);
      if (mounted && generation === stagedGeneration && fileInput)
        fileInput.value = "";
    }
  };

  const removeStaged = (index: number) => {
    stagedRevision++;
    setStaged((prev) => {
      const target = prev[index];
      if (target) URL.revokeObjectURL(target.preview);
      return prev.filter((_, i) => i !== index);
    });
  };

  const hasExpiredReferences = (message: ChatMessage) =>
    message.mediaDeadlines?.some((deadline) =>
      talkMediaExpired(deadline ?? undefined, mediaNow()),
    ) ?? false;
  const definiteMediaExpiry = (message: ChatMessage) =>
    message.mediaExpired === true ||
    (message.deliveryFailure === "rejected" && hasExpiredReferences(message));

  const renewStaged = async (item: StagedMedia) => {
    if (uploading() || !chat.selected()) return;
    const generation = stagedGeneration;
    const mayRenew = mediaGuard(
      () =>
        generation === stagedGeneration &&
        staged().includes(item) &&
        item.isScopeCurrent(),
    );
    if (!mayRenew()) return;
    setUploading(true);
    try {
      const uploaded = await uploadProductMedia(item.sourceFile, () =>
        requireCurrent(mayRenew),
      );
      if (!mayRenew()) return;
      stagedRevision++;
      setStaged((current) =>
        current.map((row) =>
          row === item
            ? {
                ...row,
                url: uploaded.url,
                r2_key: uploaded.r2_key,
                content_type: uploaded.content_type,
                expires_at: uploaded.expires_at,
              }
            : row,
        ),
      );
    } catch {
      if (mayRenew()) app.toast("添付の再アップロードに失敗しました", "error");
    } finally {
      if (mounted && generation === stagedGeneration) setUploading(false);
    }
  };

  const recoverExpiredMessage = async (messageId: string) => {
    if (uploading() || !chat.selected()) return;
    const snapshot = chat.expiredMessageDraft(messageId);
    if (!snapshot) return;
    const generation = stagedGeneration;
    const identity = draftIdentity();
    const revision = draftRevision;
    const attachmentsRevision = stagedRevision;
    const mayRecover = mediaGuard(
      () =>
        generation === stagedGeneration &&
        identity === draftIdentity() &&
        revision === draftRevision &&
        attachmentsRevision === stagedRevision &&
        snapshot.isCurrent(),
    );
    if (!mayRecover()) return;
    if (
      (draft().length > 0 || staged().length > 0) &&
      !(await app.confirm({
        title: "期限切れの送信内容を下書きに戻しますか？",
        message:
          "現在の入力を置き換えます。元の送信記録は残り、自動では送信しません。",
        confirmLabel: "下書きに戻す",
        cancelLabel: "キャンセル",
      }))
    )
      return;
    if (!mayRecover()) return;
    setUploading(true);
    const renewed: StagedMedia[] = [];
    // Row guards survive adoption without tying future edits to this recovery.
    const isScopeCurrent = mediaGuard(() => generation === stagedGeneration);
    try {
      const files = snapshot.sourceFiles;
      if (files) {
        for (const [index, file] of files.entries()) {
          requireCurrent(mayRecover);
          const uploaded = await uploadProductMedia(file, () =>
            requireCurrent(mayRecover),
          );
          requireCurrent(mayRecover);
          const previous = snapshot.record.attachments![index];
          renewed.push({
            ...previous,
            url: uploaded.url,
            r2_key: uploaded.r2_key,
            content_type: uploaded.content_type,
            expires_at: uploaded.expires_at,
            preview: URL.createObjectURL(file),
            sourceFile: file,
            isScopeCurrent,
          });
        }
      }
      requireCurrent(mayRecover);
      const previous = staged();
      // Restoring a draft is separate from deliberate submit/new outgoing intent.
      applyDraft(draftSession.edit(identity, snapshot.record.content));
      applyDraft(draftSession.save(identity));
      stagedRevision++;
      setStaged(renewed);
      previous.forEach((item) => URL.revokeObjectURL(item.preview));
      app.toast(
        files
          ? "添付を更新して下書きに戻しました。内容を確認して送信してください"
          : "本文を下書きに戻しました。元のファイルを選び直してください",
      );
      draftInput?.focus();
    } catch {
      renewed.forEach((item) => URL.revokeObjectURL(item.preview));
      if (mayRecover())
        app.toast(
          "添付を復旧できませんでした。元の送信記録は残っています",
          "error",
        );
    } finally {
      if (mounted && generation === stagedGeneration) setUploading(false);
    }
  };

  // "既読" for OWN messages, LINE-style. 1:1: shown when the partner's local
  // read position covers the message. Group: "既読 N" counting other members
  // whose read position covers it. Receipts are local-only — a remote partner
  // never reports one, so nothing renders (never a false "unread").
  const readLabel = (message: ChatMessage): string | null => {
    if (message.pending || message.failed) return null;
    if (chat.selected()?.type === "community") {
      const me = app.actor().ap_id;
      const count = chat
        .readStates()
        .filter(
          (state) =>
            state.actor_ap_id !== me &&
            state.last_read_at >= message.created_at,
        ).length;
      return count > 0 ? `既読 ${count}` : null;
    }
    const partnerReadAt = chat.partnerLastReadAt();
    if (!partnerReadAt) return null;
    return partnerReadAt >= message.created_at ? "既読" : null;
  };

  let scrollRef: HTMLDivElement | undefined;
  // Last user scroll position relative to the bottom, sampled in the scroll
  // handler so the check reflects where the user WAS before new content grew
  // the scroll height.
  let nearBottom = true;

  const scrollToBottom = (smooth: boolean) => {
    const el = scrollRef;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  };

  // Chat images have no reserved height: when one decodes it grows the
  // scroll height AFTER the auto scroll-to-bottom already ran. Re-pin while
  // the reader is at the bottom; when it grew fully above the viewport
  // (freshly prepended older history) shift scrollTop by the growth so the
  // visible messages don't jump.
  const onMediaLoad = (event: Event) => {
    const el = scrollRef;
    if (!el) return;
    if (nearBottom) {
      scrollToBottom(false);
      return;
    }
    const media = event.currentTarget as HTMLElement;
    const mediaBox = media.getBoundingClientRect();
    const hostBox = el.getBoundingClientRect();
    if (mediaBox.bottom <= hostBox.top) el.scrollTop += mediaBox.height;
  };

  const loadOlderPreservingScroll = async () => {
    const el = scrollRef;
    if (!el || chat.loadingOlder() || !chat.messagesHasMore()) return;
    await olderHistoryScroll.run(
      el,
      chat.loadOlderMessages,
      () => scrollRef === el,
    );
  };

  const onScroll = () => {
    const el = scrollRef;
    if (!el) return;
    nearBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (nearBottom && newBelow() > 0) setNewBelow(0);
    if (
      el.scrollTop < NEAR_TOP_PX &&
      chat.messagesHasMore() &&
      !chat.loadingOlder() &&
      !chat.messagesLoading()
    ) {
      void loadOlderPreservingScroll();
    }
  };

  const send = () => {
    const content = draft().trim();
    const attachments = staged();
    if (
      (!content && attachments.length === 0) ||
      uploading() ||
      !chat.selected()
    )
      return;
    if (attachments.some((item) => !item.isScopeCurrent())) {
      app.toast(
        "添付の接続状態が変わりました。削除してファイルを選び直してください",
        "error",
      );
      return;
    }
    if (attachments.some((item) => talkMediaExpired(item.expires_at))) {
      setMediaNow(Date.now());
      app.toast(
        "期限切れの添付を再アップロードするか、削除してください",
        "error",
      );
      return;
    }
    const identity = draftIdentity();
    const generation = stagedGeneration;
    void chat.send(
      content,
      attachments.map(({ url, r2_key, content_type, name }) => ({
        url,
        r2_key,
        content_type,
        ...(name ? { name } : {}),
      })),
      () => {
        if (generation !== stagedGeneration || identity !== draftIdentity())
          return;
        applyDraft(draftSession.clear(identity));
        setStaged([]);
        attachments.forEach((item) => URL.revokeObjectURL(item.preview));
      },
      attachments.length
        ? attachments.map((item) => item.sourceFile)
        : undefined,
      attachments.some((item) => item.expires_at)
        ? attachments.map((item) => item.expires_at ?? null)
        : undefined,
    );
  };

  // Keep the newest message in view without yanking a reader who scrolled up:
  // - conversation switch / initial load → jump to the bottom;
  // - a message appended while near the bottom (or one of our own) → smooth
  //   scroll down;
  // - a message appended while reading history → show the "new message" pill.
  // History prepends don't change the LAST message id, so they never scroll.
  let prevApId: string | undefined;
  let prevLastId: string | undefined;
  let prevCount = 0;
  createEffect(() => {
    const apId = chat.selected()?.ap_id;
    const msgs = chat.messages();
    const last = msgs[msgs.length - 1];
    const lastId = last?.id;
    const switched = prevApId !== apId;
    const hadMessages = prevLastId !== undefined;
    const appended = !switched && lastId !== undefined && lastId !== prevLastId;
    const appendedCount = Math.max(1, msgs.length - prevCount);
    prevApId = apId;
    prevLastId = lastId;
    prevCount = msgs.length;
    if (!apId) {
      setNewBelow(0);
      setIncoming("");
      nearBottom = true;
      return;
    }
    if (switched || (!hadMessages && lastId !== undefined)) {
      setNewBelow(0);
      setIncoming("");
      nearBottom = true;
      requestAnimationFrame(() => scrollToBottom(false));
      return;
    }
    if (!appended || !last) return;
    const mine = last.sender.ap_id === app.actor().ap_id;
    if (!mine) {
      // The content usually differs message-to-message so aria-live re-fires;
      // media-only messages still announce something meaningful.
      const preview =
        last.content?.trim() ||
        ((last.attachments?.length ?? 0) > 0 ? "画像を送信しました" : "");
      setIncoming(`${titleFor(last.sender)}: ${preview}`);
    }
    if (mine || nearBottom) {
      setNewBelow(0);
      requestAnimationFrame(() => scrollToBottom(true));
    } else {
      setNewBelow((n) => n + appendedCount);
    }
  });

  return (
    <div class="p-talk-chat">
      <div class="p-talk-chat-container">
        <Show
          when={chat.selected()}
          fallback={
            <div class="p-talk-chat-empty">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8.824 18.588 4 21l.653-4.573C3.006 15.001 2 13.095 2 11 2 6.582 6.477 3 12 3s10 3.582 10 8-4.477 8-10 8c-1.11 0-2.178-.145-3.176-.412Z" />
              </svg>
              <p>トークを選ぶと会話が表示されます</p>
            </div>
          }
        >
          {(contact) => (
            <>
              <div class="p-talk-chat-title">
                <button
                  class="p-talk-chat-prev"
                  type="button"
                  onClick={() => chat.selectContact(null)}
                  aria-label="戻る"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <polyline points="14 18 8 12 14 6 14 6" />
                  </svg>
                </button>
                <Show
                  when={contact().type === "user"}
                  fallback={
                    <A
                      href={communityPath(contact().ap_id)}
                      class="p-talk-chat-title-link"
                    >
                      <Avatar value={contact()} />
                      <div class="p-talk-chat-title-main">
                        <Dynamic
                          component={props.isMobile ? "h1" : "h2"}
                          class="p-talk-chat-title-name"
                        >
                          {titleFor(contact())}
                        </Dynamic>
                        <span>{contactSubtitle(contact())}</span>
                      </div>
                    </A>
                  }
                >
                  <A
                    href={profilePath(contact().ap_id)}
                    class="p-talk-chat-title-link"
                  >
                    <Avatar value={contact()} />
                    <div class="p-talk-chat-title-main">
                      <Dynamic
                        component={props.isMobile ? "h1" : "h2"}
                        class="p-talk-chat-title-name"
                      >
                        {titleFor(contact())}
                      </Dynamic>
                      <span classList={{ "is-typing": chat.isTyping() }}>
                        {chat.isTyping()
                          ? "入力中…"
                          : contactSubtitle(contact())}
                      </span>
                    </div>
                  </A>
                </Show>
                <button
                  ref={searchToggleBtn}
                  class="p-talk-chat-action"
                  classList={{ "is-active": searchOpen() }}
                  type="button"
                  aria-label="トーク内を検索"
                  aria-pressed={searchOpen()}
                  onClick={toggleSearch}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-3.5-3.5" />
                  </svg>
                </button>
              </div>
              <Show when={searchOpen()}>
                <div class="p-talk-chat-search" role="search">
                  <div class="p-talk-chat-search__field">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                    <input
                      ref={searchInput}
                      type="text"
                      inputmode="search"
                      placeholder="メッセージを検索"
                      aria-label="トーク内のメッセージを検索"
                      value={searchQuery()}
                      onInput={(event) =>
                        setSearchQuery(event.currentTarget.value)
                      }
                      onKeyDown={(event) => {
                        if (event.isComposing || event.keyCode === 229) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          // Enter walks backward through history (older), the
                          // way messenger search steps up the thread.
                          stepHit(event.shiftKey ? 1 : -1);
                        }
                      }}
                    />
                    <Show when={searchQuery().trim().length > 0}>
                      <span
                        class="p-talk-chat-search__count"
                        aria-live="polite"
                      >
                        {searchHits().length > 0
                          ? `${searchIndex() + 1}/${searchHits().length}`
                          : "一致なし"}
                      </span>
                    </Show>
                    <Show when={searchQuery().length > 0}>
                      <button
                        type="button"
                        class="yc-search-clear"
                        aria-label="検索語をクリア"
                        onClick={() => {
                          setSearchQuery("");
                          searchInput?.focus();
                        }}
                      >
                        <CloseIcon />
                      </button>
                    </Show>
                  </div>
                  <div class="p-talk-chat-search__nav">
                    <button
                      type="button"
                      aria-label="前の一致（古い方へ）"
                      disabled={searchHits().length === 0 || searchIndex() <= 0}
                      onClick={() => stepHit(-1)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="m6 15 6-6 6 6" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="次の一致（新しい方へ）"
                      disabled={
                        searchHits().length === 0 ||
                        searchIndex() >= searchHits().length - 1
                      }
                      onClick={() => stepHit(1)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="p-talk-chat-search__close"
                      aria-label="検索を閉じる"
                      onClick={() => closeSearch(true)}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                  <Show
                    when={
                      searchQuery().trim().length > 0 && chat.messagesHasMore()
                    }
                  >
                    <div class="p-talk-chat-search__more">
                      <button
                        type="button"
                        class="p-talk-chat-search__older"
                        disabled={chat.loadingOlder()}
                        onClick={() => void loadOlderPreservingScroll()}
                      >
                        {chat.loadingOlder()
                          ? "読み込み中…"
                          : "古いメッセージを読み込む"}
                      </button>
                    </div>
                  </Show>
                </div>
              </Show>
              <Show when={chat.connectionLost()}>
                <div class="p-conn-banner" role="status">
                  接続を確認しています…
                </div>
              </Show>
              <p
                class="yc-visually-hidden"
                aria-live="polite"
                aria-atomic="true"
              >
                {incoming()}
              </p>
              <div
                class="p-talk-chat-main"
                ref={(el) => (scrollRef = el)}
                onScroll={onScroll}
              >
                <ul class="p-talk-chat-main__ul">
                  <Show
                    when={!chat.messagesLoading()}
                    fallback={
                      <li class="p-chat-skeleton-list" role="status">
                        <span class="yc-visually-hidden">読み込み中...</span>
                        <div
                          class="p-chat-skeleton-row is-other"
                          aria-hidden="true"
                        >
                          <span class="p-chat-skeleton-avatar" />
                          <span class="p-chat-skeleton-bubble is-wide" />
                        </div>
                        <div
                          class="p-chat-skeleton-row is-self"
                          aria-hidden="true"
                        >
                          <span class="p-chat-skeleton-bubble is-short" />
                        </div>
                        <div
                          class="p-chat-skeleton-row is-other"
                          aria-hidden="true"
                        >
                          <span class="p-chat-skeleton-avatar" />
                          <span class="p-chat-skeleton-bubble is-mid" />
                        </div>
                      </li>
                    }
                  >
                    <Show
                      when={!chat.messagesError()}
                      fallback={
                        <li class="p-talk-chat-empty-row" role="alert">
                          メッセージを読み込めませんでした
                          <div class="p-talk-chat-older">
                            <button
                              type="button"
                              onClick={() => chat.reloadMessages()}
                            >
                              再試行
                            </button>
                          </div>
                        </li>
                      }
                    >
                      <Show when={chat.messagesHasMore()}>
                        <li class="p-talk-chat-older">
                          <button
                            type="button"
                            disabled={chat.loadingOlder()}
                            onClick={() => void loadOlderPreservingScroll()}
                          >
                            {chat.loadingOlder()
                              ? "読み込み中…"
                              : "以前のメッセージを読み込む"}
                          </button>
                        </li>
                      </Show>
                      <For
                        each={chat.messages()}
                        fallback={
                          <li class="p-talk-chat-empty-row">
                            まだメッセージがありません。あいさつを送ってみましょう。
                          </li>
                        }
                      >
                        {(message, index) => {
                          // Reactive lookups: history prepends shift `index()`,
                          // so day dividers / avatar grouping must recompute.
                          const prev = () => chat.messages()[index() - 1];
                          const showDay = () =>
                            index() === 0 ||
                            !sameDay(message.created_at, prev()!.created_at);
                          const mine =
                            message.sender.ap_id === app.actor().ap_id;
                          const primary = () =>
                            showDay() ||
                            prev()?.sender.ap_id !== message.sender.ap_id;
                          let msgMenuBtn: HTMLButtonElement | undefined;
                          let msgMenuEl: HTMLDivElement | undefined;
                          return (
                            <>
                              <Show when={showDay()}>
                                <li class="c-talk-date">
                                  <div class="c-talk-chat-date-box">
                                    <p>{formatDayLabel(message.created_at)}</p>
                                  </div>
                                </li>
                              </Show>
                              <li
                                ref={(el) => messageEls.set(message.id, el)}
                                classList={{
                                  "c-talk-chat": true,
                                  self: mine,
                                  other: !mine,
                                  primary: primary(),
                                  subsequent: !primary(),
                                  "is-pending": !!message.pending,
                                  "is-failed": !!message.failed,
                                  "is-search-hit":
                                    searchOpen() &&
                                    searchHitSet().has(message.id),
                                  "is-search-current":
                                    searchOpen() &&
                                    currentHitId() === message.id,
                                }}
                              >
                                <div class="c-talk-chat-box">
                                  <Show when={!mine && primary()}>
                                    <A
                                      class="c-talk-chat-icon"
                                      href={profilePath(message.sender.ap_id)}
                                      aria-label={`${titleFor(message.sender)} のプロフィール`}
                                    >
                                      <Avatar value={message.sender} />
                                    </A>
                                  </Show>
                                  <Show when={mine}>
                                    <div class="c-talk-chat-date">
                                      <Show when={readLabel(message)}>
                                        {(label) => (
                                          <span class="c-talk-chat-read">
                                            {label()}
                                          </span>
                                        )}
                                      </Show>
                                      <p>{formatTime(message.created_at)}</p>
                                    </div>
                                  </Show>
                                  <div class="c-talk-chat-right">
                                    <Show when={!mine && primary()}>
                                      <A
                                        class="c-talk-chat-name"
                                        href={profilePath(message.sender.ap_id)}
                                      >
                                        <p>{titleFor(message.sender)}</p>
                                      </A>
                                    </Show>
                                    <div
                                      classList={{
                                        "c-talk-chat-msg": true,
                                        "has-media":
                                          (message.attachments?.length ?? 0) >
                                          0,
                                      }}
                                    >
                                      <Show
                                        when={
                                          (message.attachments?.length ?? 0) > 0
                                        }
                                      >
                                        <div class="c-talk-chat-media">
                                          <For each={message.attachments}>
                                            {(attachment) => {
                                              const src = attachmentSrc(
                                                attachment,
                                                app.origin(),
                                              );
                                              if (!src) return null;
                                              return (
                                                <Show
                                                  when={(
                                                    attachment.content_type ??
                                                    ""
                                                  ).startsWith("video/")}
                                                  fallback={
                                                    <a
                                                      href={src}
                                                      target="_blank"
                                                      rel="noopener noreferrer"
                                                      aria-label={
                                                        attachment.name
                                                          ? `${attachment.name} を拡大表示`
                                                          : "画像を拡大表示"
                                                      }
                                                      onClick={(event) => {
                                                        // Plain tap opens the
                                                        // in-app lightbox; the
                                                        // real link stays for
                                                        // long-press / modified
                                                        // clicks.
                                                        if (
                                                          event.metaKey ||
                                                          event.ctrlKey ||
                                                          event.shiftKey
                                                        ) {
                                                          return;
                                                        }
                                                        event.preventDefault();
                                                        setLightbox(src);
                                                      }}
                                                    >
                                                      <img
                                                        src={src}
                                                        alt={
                                                          attachment.name ?? ""
                                                        }
                                                        loading="lazy"
                                                        onLoad={onMediaLoad}
                                                      />
                                                    </a>
                                                  }
                                                >
                                                  <video
                                                    src={src}
                                                    controls
                                                    preload="metadata"
                                                    playsinline
                                                  />
                                                </Show>
                                              );
                                            }}
                                          </For>
                                        </div>
                                      </Show>
                                      <Show when={message.content}>
                                        <p>
                                          {renderRichText(
                                            message.content,
                                            searchOpen()
                                              ? searchQuery()
                                              : undefined,
                                          )}
                                        </p>
                                      </Show>
                                      <Show
                                        when={
                                          message.content.trim().length > 0 ||
                                          (mine &&
                                            !message.pending &&
                                            !message.failed &&
                                            chat.selected()?.type ===
                                              "community")
                                        }
                                      >
                                        <button
                                          ref={msgMenuBtn}
                                          type="button"
                                          class="c-talk-msg-action"
                                          aria-label="メッセージ操作"
                                          aria-haspopup="menu"
                                          aria-expanded={
                                            menuFor() === message.id
                                          }
                                          onClick={() =>
                                            setMenuFor(
                                              menuFor() === message.id
                                                ? null
                                                : message.id,
                                            )
                                          }
                                        >
                                          <svg
                                            viewBox="0 0 24 24"
                                            aria-hidden="true"
                                          >
                                            <circle cx="5" cy="12" r="1.6" />
                                            <circle cx="12" cy="12" r="1.6" />
                                            <circle cx="19" cy="12" r="1.6" />
                                          </svg>
                                        </button>
                                        <Show when={menuFor() === message.id}>
                                          <button
                                            type="button"
                                            class="c-talk-msg-scrim"
                                            aria-label="閉じる"
                                            onClick={() => setMenuFor(null)}
                                          />
                                          <div
                                            ref={msgMenuEl}
                                            class="c-talk-msg-menu"
                                            role="menu"
                                          >
                                            <MenuA11y
                                              menu={() => msgMenuEl}
                                              trigger={() => msgMenuBtn}
                                              onClose={() => setMenuFor(null)}
                                            />
                                            <Show
                                              when={
                                                message.content.trim().length >
                                                0
                                              }
                                            >
                                              <button
                                                type="button"
                                                role="menuitem"
                                                onClick={() =>
                                                  void copyMessage(
                                                    message.content,
                                                  )
                                                }
                                              >
                                                コピー
                                              </button>
                                            </Show>
                                            <Show
                                              when={
                                                mine &&
                                                !message.pending &&
                                                !message.failed &&
                                                chat.selected()?.type ===
                                                  "community"
                                              }
                                            >
                                              <button
                                                type="button"
                                                role="menuitem"
                                                class="is-danger"
                                                onClick={() =>
                                                  void removeMessage(message.id)
                                                }
                                              >
                                                削除
                                              </button>
                                            </Show>
                                          </div>
                                        </Show>
                                      </Show>
                                    </div>
                                    <Show when={message.failed}>
                                      <div
                                        class="c-talk-chat-failed"
                                        role="alert"
                                      >
                                        <span>
                                          {message.deliveryFailure ===
                                          "rejected"
                                            ? definiteMediaExpiry(message)
                                              ? "添付の有効期限が切れています"
                                              : "送信を受け付けられませんでした"
                                            : "送信結果を確認できません"}
                                        </span>
                                        <Show
                                          when={
                                            message.deliveryFailure !==
                                            "rejected"
                                          }
                                        >
                                          <span>
                                            再送すると重複する可能性があります。履歴を確認してください。
                                          </span>
                                        </Show>
                                        <Show
                                          when={definiteMediaExpiry(message)}
                                          fallback={
                                            <Show
                                              when={
                                                !hasExpiredReferences(message)
                                              }
                                              fallback={
                                                <span>
                                                  添付の期限が切れたため再送できません。最初の送信結果は不明です。履歴を確認してください。
                                                </span>
                                              }
                                            >
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  void chat.resendMessage(
                                                    message.id,
                                                  )
                                                }
                                              >
                                                再送
                                              </button>
                                            </Show>
                                          }
                                        >
                                          <span>
                                            下書きへの復旧後、確認して新しく送信してください。再読込後はファイルを選び直します。
                                          </span>
                                          <button
                                            type="button"
                                            disabled={uploading()}
                                            onClick={() =>
                                              void recoverExpiredMessage(
                                                message.id,
                                              )
                                            }
                                          >
                                            添付を復旧して下書きに戻す
                                          </button>
                                        </Show>
                                        <button
                                          type="button"
                                          class="is-danger"
                                          onClick={() =>
                                            chat.discardMessage(message.id)
                                          }
                                        >
                                          {message.deliveryFailure !==
                                          "rejected"
                                            ? "表示を消す"
                                            : "削除"}
                                        </button>
                                      </div>
                                    </Show>
                                  </div>
                                  <Show when={!mine}>
                                    <div class="c-talk-chat-date">
                                      <p>{formatTime(message.created_at)}</p>
                                    </div>
                                  </Show>
                                </div>
                              </li>
                            </>
                          );
                        }}
                      </For>
                    </Show>
                  </Show>
                </ul>
              </div>
              <Show when={newBelow() > 0}>
                <button
                  type="button"
                  class="p-talk-chat-newpill"
                  onClick={() => {
                    setNewBelow(0);
                    scrollToBottom(true);
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 5v14M6 13l6 6 6-6" />
                  </svg>
                  新着メッセージ {newBelow()}件
                </button>
              </Show>
              <div class="p-talk-chat-send">
                <div class="p-talk-chat-send__staging">
                  <Show when={draftStorageStatus() !== "saved"}>
                    <div
                      id="talk-draft-storage-warning"
                      class="p-talk-draft-warning"
                      role="alert"
                      data-draft-storage-warning
                      data-draft-storage-status={draftStorageStatus()}
                    >
                      <p>
                        {draftStorageStatus() === "conflict"
                          ? "保存済みの下書きが変わっています。現在の入力と保存済みの内容を残しています。"
                          : draftStorageStatus() === "read-error"
                            ? "下書きを読み込めません。保存済みの内容は確認できず、現在の入力を残しています。"
                            : "下書きを保存できません。現在の入力はこの画面に残しています。"}
                        再読込や画面を閉じると未保存の入力を失うことがあります。必要な内容をコピーしてください。
                      </p>
                      <div class="p-talk-draft-warning-actions">
                        <button type="button" onClick={saveCurrentDraft}>
                          下書きを保存
                        </button>
                        <button
                          type="button"
                          onClick={() => void reloadStoredDraft()}
                        >
                          保存済みの下書きを読み込む
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            draftInput?.focus();
                            draftInput?.select();
                          }}
                        >
                          入力を選択
                        </button>
                      </div>
                    </div>
                  </Show>
                  <Show when={staged().length > 0 || uploading()}>
                    <div class="p-talk-chat-attach-strip">
                      <For each={staged()}>
                        {(item, index) => (
                          <div class="p-talk-chat-attach-recovery">
                            <span class="p-talk-chat-attach-item">
                              <Show
                                when={(item.content_type ?? "").startsWith(
                                  "video/",
                                )}
                                fallback={<img src={item.preview} alt="" />}
                              >
                                <video
                                  src={item.preview}
                                  muted
                                  playsinline
                                  preload="metadata"
                                />
                                <Show when={item.name}>
                                  <span class="p-talk-chat-attach-name">
                                    {item.name}
                                  </span>
                                </Show>
                              </Show>
                              <button
                                type="button"
                                aria-label="添付を削除"
                                onClick={() => removeStaged(index())}
                              >
                                <CloseIcon />
                              </button>
                            </span>
                            <Show when={item.expires_at}>
                              <small
                                classList={{
                                  "is-expired": talkMediaExpired(
                                    item.expires_at,
                                    mediaNow(),
                                  ),
                                }}
                              >
                                {talkMediaExpired(item.expires_at, mediaNow())
                                  ? "添付の期限切れ"
                                  : `有効期限 ${formatDateTime(item.expires_at)}`}
                              </small>
                            </Show>
                            <button
                              type="button"
                              disabled={uploading()}
                              onClick={() => void renewStaged(item)}
                            >
                              再アップロード
                            </button>
                          </div>
                        )}
                      </For>
                      <Show when={uploading()}>
                        <span
                          class="p-talk-chat-attach-item is-uploading"
                          aria-label="アップロード中"
                        />
                      </Show>
                    </div>
                  </Show>
                  <Show when={staged().length > 0}>
                    <p class="p-talk-chat-media-note">
                      添付ファイルはこの画面の間だけ保持します。再読込後は選び直してください。
                    </p>
                  </Show>
                </div>
                <form
                  class="p-talk-chat-send__form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    send();
                  }}
                >
                  <button
                    type="button"
                    class="p-talk-chat-send__attach"
                    aria-label="画像・動画を添付"
                    disabled={
                      uploading() || staged().length >= MAX_CHAT_ATTACHMENTS
                    }
                    onClick={() => fileInput?.click()}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="3" />
                      <circle cx="9" cy="9" r="2" />
                      <path d="m21 15-5-5L5 21" />
                    </svg>
                  </button>
                  <input
                    ref={fileInput}
                    type="file"
                    accept="image/*,video/*"
                    multiple
                    hidden
                    onChange={(event) =>
                      void handleFiles(event.currentTarget.files)
                    }
                  />
                  <div class="p-talk-chat-send__msg">
                    <div class="p-talk-chat-send__dummy" aria-hidden="true">
                      {draft() + "​"}
                    </div>
                    <label>
                      <textarea
                        ref={draftInput}
                        class="p-talk-chat-send__textarea"
                        name="message"
                        aria-label="メッセージを入力"
                        aria-describedby={
                          draftStorageStatus() !== "saved"
                            ? "talk-draft-storage-warning"
                            : undefined
                        }
                        placeholder="メッセージを入力"
                        value={draft()}
                        onInput={(event) => {
                          const text = event.currentTarget.value;
                          const identity = draftIdentity();
                          if (identity) {
                            draftSession.edit(identity, text);
                            applyDraft(draftSession.save(identity));
                          } else setDraft(text);
                          chat.notifyTyping();
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key === "Enter" &&
                            !event.shiftKey &&
                            // Safari fires the IME confirm-Enter with
                            // isComposing=false but the legacy keyCode 229.
                            !event.isComposing &&
                            event.keyCode !== 229 &&
                            !coarsePointer
                          ) {
                            event.preventDefault();
                            send();
                          }
                        }}
                      />
                    </label>
                  </div>
                  <button
                    class="p-talk-chat-send__send"
                    type="submit"
                    aria-label="送信"
                    disabled={!canSend()}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M3.4 20.4 20.85 12.92c.81-.35.81-1.49 0-1.84L3.4 3.6a.993.993 0 0 0-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .71.73 1.2 1.39.91Z" />
                    </svg>
                  </button>
                </form>
              </div>
              <Show when={lightbox()}>
                {(src) => (
                  <div
                    class="p-chat-lightbox"
                    role="dialog"
                    aria-modal="true"
                    aria-label="画像プレビュー"
                    ref={(el) => (lightboxRoot = el)}
                  >
                    <DialogA11y
                      root={() => lightboxRoot}
                      onClose={() => setLightbox(null)}
                    />
                    <button
                      type="button"
                      class="p-chat-lightbox-dismiss"
                      aria-label="閉じる"
                      onClick={() => setLightbox(null)}
                    />
                    <img src={src()} alt="" />
                    <button
                      type="button"
                      class="p-chat-lightbox-close"
                      aria-label="閉じる"
                      onClick={() => setLightbox(null)}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
