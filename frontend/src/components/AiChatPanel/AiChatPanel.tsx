import React, { useState, useRef, useEffect, useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import styles from './AiChatPanel.module.css';
import type { Document, ChatMessage, ChatSource, RagStatus } from '../../types';
import { ragApi, classifyRagError, type RagErrorInfo } from '../../api/ragApi';
import { useChatSessions } from '../../hooks/useChatSession';
import type { ChatRequestKind } from '../../context/ChatSessionContextDefinition';
import { isWholeDocumentRequest } from '../../utils/summaryIntent';
import {
  FaRobot,
  FaPaperPlane,
  FaRotateLeft,
  FaXmark,
  FaWandMagicSparkles,
  FaFileLines,
  FaBookOpen,
  FaArrowsRotate,
  FaStop,
  FaCircleExclamation,
  FaCircleInfo,
  FaHourglassHalf,
} from 'react-icons/fa6';

export interface AiChatPanelProps {
  document: Document;
  onJumpToPage: (pageNumber: number, source?: ChatSource) => void;
  activeCitationChunkId?: string | null;
  onClose?: () => void;
  /** Removes the citation highlight from the PDF (used when the chat is cleared). */
  onClearCitation?: () => void;
}

/** Must match the backend limit (400 `question_too_long`). */
const MAX_QUESTION_CHARS = 2000;

const REPHRASE_HINTS = [
  'Use the terms the paper itself uses (e.g. a method or dataset name).',
  'Ask about one specific section, table, or result.',
  'Split a compound question into smaller ones.',
];

const ACCURATE_MODE_KEY = 'aiChat.accurateMode';

function readAccurateMode(): boolean {
  try {
    return window.localStorage.getItem(ACCURATE_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Within this window after "Stop", the shared local model may still be busy (backend timeout). */
const MODEL_BUSY_AFTER_STOP_MS = 60_000;
/** When the user last stopped a request (the Ollama host is shared by all documents). */
let lastStoppedAt = 0;

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now()}-${idCounter}`;
}

function getFormattedTime(): string {
  try {
    return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

interface StatusDisplay {
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
}

function describeRagStatus(status: RagStatus | undefined, hasFile: boolean): StatusDisplay {
  if (!hasFile) return { label: 'No PDF attached', tone: 'neutral' };
  switch (status) {
    case 'INDEXED':
      return { label: 'Indexed', tone: 'success' };
    case 'INDEXING':
      return { label: 'Indexing…', tone: 'warning' };
    case 'PENDING':
      return { label: 'Queued for indexing', tone: 'warning' };
    case 'FAILED':
      return { label: 'Indexing failed', tone: 'danger' };
    default:
      return { label: 'Index status unknown', tone: 'neutral' };
  }
}

type BlockReason = 'no-file' | 'pending' | 'indexing' | 'failed';

/** Why asking is disabled right now (null = the assistant can be used). */
function getBlockReason(status: RagStatus | undefined, hasFile: boolean): BlockReason | null {
  if (!hasFile) return 'no-file';
  if (status === 'PENDING') return 'pending';
  if (status === 'INDEXING') return 'indexing';
  if (status === 'FAILED') return 'failed';
  return null; // INDEXED, or unknown (the server decides)
}

const BLOCK_PLACEHOLDER: Record<BlockReason, string> = {
  'no-file': 'Attach the PDF to ask questions about it',
  pending: 'Waiting for indexing to start…',
  indexing: 'Indexing in progress… asking unlocks automatically',
  failed: 'Indexing failed, so questions cannot be answered yet',
};

function describeRequestError(info: RagErrorInfo, kind: ChatRequestKind): string {
  const what = kind === 'summary' ? 'The summary' : kind === 'reindex' ? 'Re-indexing' : 'The answer';
  switch (info.kind) {
    case 'forbidden':
      return kind === 'reindex'
        ? 'Only the owner of this document can re-index it.'
        : 'You do not have permission to use the AI assistant on this document.';
    case 'indexing':
      return 'This document has not finished indexing yet (it is queued or being indexed). Asking unlocks automatically once it is ready.';
    case 'question_too_long':
      return `Your question is too long. Please keep it under ${MAX_QUESTION_CHARS.toLocaleString()} characters.`;
    case 'timeout':
      return `${what} took too long (no reply from the server within 2 minutes). The local model may be overloaded; try again in a moment or ask a shorter question.`;
    case 'network':
      return 'Cannot reach the server. Check that the backend is running and your connection is up.';
    case 'not_found':
      return 'This document was deleted or is no longer shared with you.';
    case 'server':
      return `${what} failed on the server${info.status ? ` (HTTP ${info.status})` : ''}${
        info.detail ? `: ${info.detail}` : '.'
      }`;
    default:
      return `${what} failed${info.status ? ` (HTTP ${info.status})` : ''}${info.detail ? `: ${info.detail}` : '.'}`;
  }
}

/** `[Page 3]`, `(Page 3)`, `[p. 3]` in answer text. */
const INLINE_CITATION = /\[(?:page|p\.)\s*(\d{1,4})\]|\((?:page|p\.)\s*(\d{1,4})\)/gi;
const CITE_HREF_PREFIX = '#cite-page-';

/** Turns inline page citations into markdown links that the renderer maps to "jump" buttons. */
function linkInlineCitations(text: string): string {
  return text.replace(INLINE_CITATION, (_m, a?: string, b?: string) => `[Page ${a ?? b}](${CITE_HREF_PREFIX}${a ?? b})`);
}

/**
 * Answers come from an LLM over PDF text: render Markdown, but never raw HTML, never load
 * images (an image URL in model output could leak data to another host), and open links safely.
 * Inline `[Page N]` citations become buttons that jump to the page (FR-13).
 */
function MarkdownContent({ text, onCitePage }: { text: string; onCitePage?: (page: number) => void }) {
  const components = useMemo<Components>(
    () => ({
      a: ({ children, href }) => {
        if (href?.startsWith(CITE_HREF_PREFIX)) {
          const page = Number(href.slice(CITE_HREF_PREFIX.length));
          if (!onCitePage || !Number.isFinite(page)) return <>{children}</>;
          return (
            <button
              type="button"
              className={styles.inlineCitation}
              onClick={() => onCitePage(page)}
              title={`Show page ${page} in the PDF`}
            >
              {children}
            </button>
          );
        }
        return (
          <a href={href} target="_blank" rel="noopener noreferrer nofollow">
            {children}
          </a>
        );
      },
      img: ({ alt }) => (alt ? <span className={styles.imagePlaceholder}>[image: {alt}]</span> : null),
    }),
    [onCitePage],
  );
  return (
    <ReactMarkdown skipHtml components={components}>
      {onCitePage ? linkInlineCitations(text) : text}
    </ReactMarkdown>
  );
}

function ElapsedSeconds({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return <>{Math.max(0, Math.floor((now - since) / 1000))}s</>;
}

export const AiChatPanel: React.FC<AiChatPanelProps> = ({
  document: doc,
  onJumpToPage,
  activeCitationChunkId,
  onClose,
  onClearCitation,
}) => {
  const chat = useChatSessions();
  const { messages, pending } = chat.getSession(doc.id);
  const [inputQuery, setInputQueryState] = useState(() => chat.getDraft(doc.id));
  const setInputQuery = (text: string) => {
    setInputQueryState(text);
    chat.setDraft(doc.id, text);
  };
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const messagesAreaRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  /** Blocks a second submit before the "pending" state has re-rendered (double Enter/click). */
  const submittingRef = useRef(false);

  const isBusy = pending !== null;
  const isReindexing = pending?.kind === 'reindex';
  const isOwner = doc.userPermission === 'OWNER';
  const hasFile = Boolean(doc.file);
  const effectiveStatus = isReindexing ? 'INDEXING' : doc.ragStatus;
  const blockReason = getBlockReason(effectiveStatus, hasFile);
  const inputDisabled = blockReason !== null;
  const status = describeRagStatus(effectiveStatus, hasFile);
  const questionTooLong = inputQuery.length > MAX_QUESTION_CHARS;

  // Keep the newest message in view (scrolls only the message list, not the page around it).
  useEffect(() => {
    const el = messagesAreaRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages.length, isBusy]);

  // When a request finishes, put focus back in the question box if it was lost
  // (the clicked chip/summary button is disabled while busy).
  const wasBusyRef = useRef(isBusy);
  useEffect(() => {
    const was = wasBusyRef.current;
    wasBusyRef.current = isBusy;
    if (!was || isBusy || inputDisabled) return;
    const active = document.activeElement;
    if (!active || active === document.body || wrapperRef.current?.contains(active)) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [isBusy, inputDisabled]);

  const docId = doc.id;
  const [accurateMode, setAccurateMode] = useState<boolean>(readAccurateMode);
  const toggleAccurateMode = (on: boolean) => {
    setAccurateMode(on);
    try {
      window.localStorage.setItem(ACCURATE_MODE_KEY, on ? '1' : '0');
    } catch {
      /* the choice just isn't remembered */
    }
  };

  /** Citation click: the first source on that page carries the passage to highlight. */
  const sourceForPage = (sources: ChatSource[] | undefined, page: number) =>
    sources?.find((s) => s.page === page) ?? sources?.find((s) => s.locations?.some((l) => l.page === page));

  const runRequest = async (kind: 'chat' | 'summary', userText: string, question?: string) => {
    if (submittingRef.current || isBusy || inputDisabled) return;
    submittingRef.current = true;
    chat.appendMessages(docId, [
      { id: nextId('user'), role: 'user', content: userText, timestamp: getFormattedTime() },
    ]);
    const controller = chat.beginRequest(docId, kind);
    try {
      const res =
        kind === 'chat' && question !== undefined
          ? await ragApi.askQuestion(docId, question, { signal: controller.signal, accurate: accurateMode })
          : await ragApi.summarizeDocument(docId, { signal: controller.signal });
      chat.appendMessages(docId, [
        {
          id: nextId('assistant'),
          role: 'assistant',
          content: res.answer,
          sources: res.refused ? [] : res.sources,
          refused: res.refused,
          degraded: res.degraded,
          model: res.model,
          reranked: res.reranked,
          rerankMs: res.rerankMs,
          timestamp: getFormattedTime(),
        },
      ]);
    } catch (err) {
      const info = classifyRagError(err);
      if (info.kind === 'aborted') {
        chat.appendMessages(docId, [
          {
            id: nextId('notice'),
            role: 'assistant',
            content:
              'Stopped waiting for this answer. The local model may still be finishing it on the server for up to a minute, so the next answer may be delayed.',
            isNotice: true,
            timestamp: getFormattedTime(),
          },
        ]);
      } else {
        console.warn('AI assistant request failed:', err);
        chat.appendMessages(docId, [
          {
            id: nextId('err'),
            role: 'assistant',
            content: describeRequestError(info, kind),
            isError: true,
            timestamp: getFormattedTime(),
          },
        ]);
        if (info.kind === 'indexing') {
          // Lock the input now, then read the real status (PENDING or INDEXING); polling takes over.
          chat.setRagStatus(docId, info.code === 'pending' ? 'PENDING' : 'INDEXING');
          chat.refreshDocument(docId).catch(() => undefined);
        }
      }
    } finally {
      chat.endRequest(docId, controller);
      submittingRef.current = false;
    }
  };

  const handleSendMessage = (textToSend?: string) => {
    const query = (textToSend ?? inputQuery).trim();
    if (!query || query.length > MAX_QUESTION_CHARS) return;
    // Enter also works while an answer is on its way: keep the typed question.
    if (submittingRef.current || isBusy || inputDisabled) return;
    if (textToSend === undefined) setInputQuery('');
    // Whole-document requests ("summarize this paper", "what is this paper about") match no
    // single passage, so they go to the summary endpoint instead of passage retrieval.
    if (isWholeDocumentRequest(query)) {
      void runRequest('summary', query);
      return;
    }
    void runRequest('chat', query, query);
  };

  const handleSummarize = () => {
    void runRequest('summary', 'Summarize this document: key problem, methodology and findings.');
  };

  const handleReindex = async () => {
    if (submittingRef.current || isBusy || !isOwner) return;
    submittingRef.current = true;
    chat.appendMessages(docId, [
      {
        id: nextId('notice'),
        role: 'assistant',
        content: 'Re-indexing this document. This can take a minute on CPU…',
        isNotice: true,
        timestamp: getFormattedTime(),
      },
    ]);
    chat.setRagStatus(docId, 'INDEXING');
    const controller = chat.beginRequest(docId, 'reindex');
    try {
      const res = await ragApi.reindexDocument(docId, { signal: controller.signal });
      // The default re-index is queued (202 PENDING); status polling unlocks the assistant when it ends.
      const queued = res.status === 'PENDING' || res.status === 'INDEXING';
      const ok = res.status === 'INDEXED';
      chat.setRagStatus(docId, queued ? 'PENDING' : ok ? 'INDEXED' : 'FAILED');
      chat.appendMessages(docId, [
        queued
          ? {
              id: nextId('notice'),
              role: 'assistant',
              content: 'Re-indexing started. Asking unlocks automatically when it finishes.',
              isNotice: true,
              timestamp: getFormattedTime(),
            }
          : ok
          ? {
              id: nextId('notice'),
              role: 'assistant',
              content: 'Re-indexing finished. The assistant is ready.',
              isNotice: true,
              timestamp: getFormattedTime(),
            }
          : {
              id: nextId('err'),
              role: 'assistant',
              content: `Re-indexing failed${res.detail ? `: ${res.detail}` : '.'}`,
              isError: true,
              timestamp: getFormattedTime(),
            },
      ]);
    } catch (err) {
      const info = classifyRagError(err);
      chat.appendMessages(docId, [
        info.kind === 'aborted'
          ? {
              id: nextId('notice'),
              role: 'assistant',
              content: 'Stopped waiting for re-indexing. It may still finish on the server.',
              isNotice: true,
              timestamp: getFormattedTime(),
            }
          : {
              id: nextId('err'),
              role: 'assistant',
              content: describeRequestError(info, 'reindex'),
              isError: true,
              timestamp: getFormattedTime(),
            },
      ]);
    } finally {
      chat.endRequest(docId, controller);
      submittingRef.current = false;
      // Re-read the authoritative status from the server.
      chat.refreshDocument(docId).catch(() => undefined);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!e.repeat) handleSendMessage();
    }
  };

  const handleStop = () => {
    if (pending?.kind !== 'reindex') lastStoppedAt = Date.now();
    chat.abortRequest(docId);
  };

  const renderMessage = (msg: ChatMessage) => {
    if (msg.role === 'user') {
      return (
        <div key={msg.id} className={styles.userMessageCard}>
          <div className={styles.userMessageText}>{msg.content}</div>
          {msg.timestamp && <div className={styles.messageMeta}>{msg.timestamp}</div>}
        </div>
      );
    }

    if (msg.isNotice || msg.isError) {
      return (
        <div
          key={msg.id}
          className={`${styles.noticeCard} ${msg.isError ? styles.noticeCardError : ''}`}
          role={msg.isError ? 'alert' : undefined}
        >
          {msg.isError ? <FaCircleExclamation aria-hidden="true" /> : <FaCircleInfo aria-hidden="true" />}
          <span>{msg.content}</span>
        </div>
      );
    }

    if (msg.refused) {
      return (
        <div key={msg.id} className={`${styles.assistantMessageCard} ${styles.refusedCard}`}>
          <div className={styles.assistantHeader}>
            <FaCircleInfo aria-hidden="true" />
            <span>No answer found in this paper</span>
          </div>
          <p className={styles.refusedText}>
            The assistant only answers from this paper's text, and the passages it found do not contain enough
            evidence for this question, so it will not guess. Try rephrasing:
          </p>
          <ul className={styles.hintList}>
            {REPHRASE_HINTS.map((hint) => (
              <li key={hint}>{hint}</li>
            ))}
          </ul>
          {msg.timestamp && <div className={styles.messageMeta}>{msg.timestamp}</div>}
        </div>
      );
    }

    return (
      <div key={msg.id} className={styles.assistantMessageCard}>
        <div className={styles.assistantHeader}>
          <FaRobot aria-hidden="true" style={{ color: 'var(--accent-blue)' }} />
          <span>Grounded Answer</span>
        </div>

        {msg.degraded && (
          <div className={styles.degradedBanner} role="note">
            <span>
              The language model did not answer in time, so this is not a generated answer: below are the most
              relevant excerpts from the paper, with their sources.
            </span>
          </div>
        )}

        <div className={styles.messageContent}>
          <MarkdownContent text={msg.content} onCitePage={(page) => onJumpToPage(page, sourceForPage(msg.sources, page))} />
        </div>

        {msg.sources && msg.sources.length > 0 && (
          <div className={styles.sourcesSection}>
            <span className={styles.sourcesSectionLabel}>Retrieved passages · click to show in the PDF</span>
            <div className={styles.sourcesBadgeRow}>
              {msg.sources.map((src: ChatSource, sIdx: number) => {
                const isActive =
                  src.chunk_id != null && activeCitationChunkId != null && activeCitationChunkId === src.chunk_id;
                const hasSection = src.section && !src.section.toLowerCase().startsWith('page ');
                // Show the page where the passage (and its highlight) starts, not where its section starts.
                const shownPage = src.locations?.find((l) => Number.isInteger(l.page) && l.rects?.length)?.page ?? src.page;
                const label = `Page ${shownPage}${hasSection ? ` • ${src.section}` : ''}`;
                return (
                  <button
                    key={`${src.chunk_id ?? 'src'}-${sIdx}`}
                    type="button"
                    className={`${styles.pageCitationBadge} ${isActive ? styles.pageCitationBadgeActive : ''}`}
                    onClick={() => onJumpToPage(shownPage, src)}
                    aria-pressed={isActive}
                    aria-label={`Jump to source: ${label}`}
                    title={
                      src.snippet
                        ? `${src.section || `Page ${src.page}`}\n"${src.snippet}"\nClick to show and highlight this passage in the PDF`
                        : `Show page ${shownPage} in the PDF`
                    }
                  >
                    <FaBookOpen aria-hidden="true" style={{ fontSize: 10 }} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className={styles.messageMeta}>
          {msg.reranked === true && (
            <span title="Passages were reranked with a cross-encoder before answering">
              Accurate mode{msg.rerankMs !== undefined ? ` · retrieval ${(msg.rerankMs / 1000).toFixed(1)} s` : ''} ·{' '}
            </span>
          )}
          {msg.reranked === false && (
            <span title="The reranker could not run, so normal retrieval was used">Accurate mode unavailable · </span>
          )}
          <span>{msg.timestamp}</span>
        </div>
      </div>
    );
  };

  const pendingLabel =
    pending?.kind === 'reindex' ? 'Re-indexing' : pending?.kind === 'summary' ? 'Summarizing' : 'Thinking';
  const pendingHint =
    pending?.kind === 'reindex'
      ? 'Re-indexing can take a minute on CPU. You can keep reading meanwhile.'
      : `${pending?.kind === 'summary' ? 'Summaries' : 'Answers'} take a few seconds on a GPU and about 30 s on CPU${
          pending?.kind === 'chat' && accurateMode ? '; accurate mode adds about 35 s to rerank passages' : ''
        }. If the model does not answer in time, the most relevant excerpts are shown instead.`;
  const pendingAfterStop =
    pending !== null && pending.kind !== 'reindex' && pending.startedAt - lastStoppedAt < MODEL_BUSY_AFTER_STOP_MS;

  const blockBanner = (() => {
    switch (blockReason) {
      case 'no-file':
        return {
          tone: 'neutral' as const,
          text: 'This entry has no PDF attached, so there is nothing for the assistant to read. Attach the PDF to ask questions or get a summary.',
        };
      case 'pending':
        return {
          tone: 'warning' as const,
          text: 'This PDF is queued for indexing. Questions and summaries unlock automatically when it is ready; you can keep reading and annotating meanwhile.',
        };
      case 'indexing':
        return {
          tone: 'warning' as const,
          text: 'This PDF is being indexed (usually under a minute on CPU). Questions and summaries unlock automatically when it is ready; you can keep reading and annotating meanwhile.',
        };
      default:
        return null; // 'failed' has its own banner with a Retry button
    }
  })();

  return (
    <div className={styles.aiPanelWrapper} ref={wrapperRef}>
      {/* 1. Header */}
      <div className={styles.panelHeader}>
        <div className={styles.panelHeaderLeft}>
          <span className={styles.panelTitle}>
            <FaRobot className={styles.robotIcon} aria-hidden="true" />
            AI Assistant
          </span>
        </div>

        <div className={styles.headerActions}>
          {isOwner && hasFile && (
            <button
              type="button"
              className={styles.headerActionBtn}
              onClick={handleReindex}
              disabled={isBusy}
              title="Re-index document vectors in local vector database"
              aria-label="Re-index document"
            >
              <FaArrowsRotate className={isReindexing ? styles.spinIcon : ''} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={styles.headerActionBtn}
            onClick={() => {
              chat.clearMessages(docId);
              onClearCitation?.();
            }}
            disabled={isBusy || messages.length === 0}
            title="Clear chat history"
            aria-label="Clear chat history"
          >
            <FaRotateLeft aria-hidden="true" />
          </button>
          {onClose && (
            <button
              type="button"
              className={styles.headerActionBtn}
              onClick={onClose}
              title="Close AI panel"
              aria-label="Close AI panel"
            >
              <FaXmark aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* 2. Document Context Banner */}
      <div className={styles.docContextBanner}>
        <span className={styles.docContextTitle} title={doc.title}>
          <FaFileLines aria-hidden="true" style={{ marginRight: 5, verticalAlign: 'middle' }} />
          {doc.title || 'Active Document'}
        </span>
        <span className={`${styles.ragStatusIndicator} ${styles[`tone_${status.tone}`]}`} role="status">
          <span className={styles.ragStatusDot} aria-hidden="true" />
          {status.label}
        </span>
      </div>

      {blockBanner && (
        <div
          className={`${styles.stateBanner} ${blockBanner.tone === 'neutral' ? styles.stateBannerNeutral : ''}`}
          role="status"
        >
          {blockBanner.tone === 'neutral' ? <FaCircleInfo aria-hidden="true" /> : <FaHourglassHalf aria-hidden="true" />}
          <span>{blockBanner.text}</span>
        </div>
      )}

      {blockReason === 'failed' && (
        <div className={styles.failedBanner} role="alert">
          <span>Indexing this PDF failed, so the assistant cannot answer questions about it yet.</span>
          {isOwner ? (
            <button
              type="button"
              className={styles.retryBtn}
              onClick={handleReindex}
              disabled={isBusy}
              title="Index this PDF again"
            >
              <FaArrowsRotate aria-hidden="true" /> Retry
            </button>
          ) : (
            <span className={styles.failedHint}>Ask the owner to re-index it.</span>
          )}
        </div>
      )}

      {/* 3. Quick Action & Starter Chips */}
      <div className={styles.quickActionsContainer}>
        <button
          type="button"
          className={styles.summarizeHeroBtn}
          onClick={handleSummarize}
          disabled={isBusy || inputDisabled}
          title={
            inputDisabled
              ? 'Available once the PDF is indexed'
              : 'One-click summary: problem, method and findings, with page sources'
          }
        >
          <FaWandMagicSparkles aria-hidden="true" />
          <span>Summarize Document</span>
        </button>
      </div>

      {/* 4. Chat Messages Stream */}
      <div
        className={styles.chatMessagesArea}
        ref={messagesAreaRef}
        role="log"
        aria-live="polite"
        aria-label="AI assistant conversation"
      >
        {messages.length === 0 && !isBusy && !inputDisabled && (
          <div className={styles.emptyFeed}>
            <FaRobot className={styles.emptyFeedIcon} aria-hidden="true" />
            <span>
              Ask a question about “{doc.title || 'this paper'}”. Answers are grounded in the paper’s text and cite the
              pages they come from.
            </span>
          </div>
        )}

        {messages.map(renderMessage)}

        {pending && (
          <div className={`${styles.loadingBubble} ${styles.loadingBubbleWithHint}`} role="status">
            <FaRobot aria-hidden="true" style={{ color: 'var(--accent-blue)', fontSize: 13 }} />
            <span className={styles.typingDot} aria-hidden="true" />
            <span className={styles.typingDot} aria-hidden="true" />
            <span className={styles.typingDot} aria-hidden="true" />
            <span className={styles.loadingLabel}>
              {pendingLabel}… <ElapsedSeconds since={pending.startedAt} />
            </span>
            <button
              type="button"
              className={styles.stopBtn}
              onClick={handleStop}
              aria-label="Stop waiting for this request"
              title="Stop waiting (the server may still finish the request in the background)"
            >
              <FaStop aria-hidden="true" /> Stop
            </button>
            <span className={styles.loadingHint}>
              {pendingHint}
              {pendingAfterStop && ' The model may still be finishing the previous request, so this one can take longer.'}
            </span>
          </div>
        )}
      </div>

      {/* 5. Input Bar */}
      <div className={styles.inputContainer}>
        <label htmlFor={`ai-chat-input-${docId}`} className={styles.visuallyHidden}>
          Ask a question about this paper
        </label>
        <div className={styles.inputForm}>
          <textarea
            ref={textareaRef}
            id={`ai-chat-input-${docId}`}
            rows={1}
            className={styles.chatTextarea}
            placeholder={blockReason ? BLOCK_PLACEHOLDER[blockReason] : 'Ask anything about this paper...'}
            value={inputQuery}
            onChange={(e) => setInputQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={inputDisabled}
            aria-invalid={questionTooLong}
            aria-describedby={`ai-chat-hint-${docId}`}
          />
          <button
            type="button"
            className={styles.sendButton}
            onClick={() => handleSendMessage()}
            disabled={!inputQuery.trim() || isBusy || inputDisabled || questionTooLong}
            title={isBusy ? 'Wait for the current answer (or press Stop)' : 'Send question (Enter)'}
            aria-label="Send question"
          >
            <FaPaperPlane aria-hidden="true" style={{ fontSize: 11 }} />
          </button>
        </div>
        <div className={styles.inputFooter}>
          <label
            className={styles.accurateToggle}
            title="Reranks the retrieved passages with a cross-encoder (bge-reranker-v2-m3) before answering. Adds about 35 s per question on CPU (the first use also loads the model). In our evaluation it helped on reviewer-style questions and made no difference on others."
          >
            <input
              type="checkbox"
              checked={accurateMode}
              onChange={(e) => toggleAccurateMode(e.target.checked)}
              disabled={isBusy}
            />
            <span>Accurate mode (slower)</span>
          </label>
          <div id={`ai-chat-hint-${docId}`} className={`${styles.inputHint} ${questionTooLong ? styles.inputHintError : ''}`}>
          {questionTooLong ? (
            <>
              Question is too long ({inputQuery.length.toLocaleString()} / {MAX_QUESTION_CHARS.toLocaleString()}{' '}
              characters).
            </>
          ) : inputDisabled ? (
            <>Asking is unavailable until this PDF is indexed.</>
          ) : (
            <>
              Press <strong>Enter</strong> to send, <strong>Shift+Enter</strong> for newline. Answers use only this
              paper.
            </>
          )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default AiChatPanel;
