import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Annotation, ChatSource, Document, Rect } from '../../types';
import {
  citationRectToViewport,
  cssRectToPageRect,
  pageRectToCss,
  type PageRect,
} from '../../utils/citationGeometry';
import { documentsApi } from '../../api/documentsApi';
import { describeApiError } from '../../hooks/useDocuments';
import { useDocumentAccess } from '../../hooks/useDocumentAccess';
import { useAnnotationAccess } from '../../hooks/useAnnotationAccess';
import { resolveFileUrl } from './pdfAssets';
import { usePdfDocument, type PdfSource } from './usePdfDocument';
import { useZoom, type ZoomMode } from './useZoom';
import type { AnnotationId, AnnotationsState } from './useAnnotations';
import { useFind } from './useFind';
import { PdfPages } from './PdfPages';
import { ViewerToolbar } from './ViewerToolbar';
import { FindBar } from './FindBar';
import { ViewerContextMenu, type ContextMenuState, type PagePoint } from './ViewerContextMenu';
import { ViewerLinkService, type LinkTarget } from './linkService';
import { caretFromPoint, rangeText } from './textLayerSelection';
import {
  getPageTextIndex,
  itemRangesToPageRects,
  locatePassage,
  selectionRangeToPageRects,
  type PageMatch,
  type TextLayerInfo,
} from './textIndex';
import {
  DEFAULT_HIGHLIGHT_COLOR,
  DEFAULT_NOTE_COLOR,
  HIGHLIGHT_COLORS,
  PIN_SIZE,
  safeCssColor,
  type Tool,
} from './viewerConstants';
import styles from './PdfViewer.module.css';
import 'pdfjs-dist/web/pdf_viewer.css';

import {
  FaNoteSticky,
  FaCopy,
  FaFolderOpen,
  FaRobot,
  FaTriangleExclamation,
  FaRotateRight,
  FaXmark,
} from 'react-icons/fa6';

export interface PdfViewerProps {
  document: Document;
  /** Annotations of this document, shared with the side panel. */
  annotationsState: AnnotationsState;
  /** Called after a PDF was uploaded for a metadata-only entry. */
  onFileAttached?: (docId: string) => void | Promise<void>;
  /** Open the Chunk Inspector modal for this document. */
  onInspectChunks?: (doc: Document) => void;
  /** External jump-to-page/citation request (e.g. from the right sidebar AI tab). */
  jumpRequest?: { page: number; source?: ChatSource; seq: number } | null;
}

export const PdfViewer: React.FC<PdfViewerProps> = ({ document: doc, annotationsState, onFileAttached, onInspectChunks, jumpRequest }) => {
  return <PdfViewerInner key={doc.id} doc={doc} annotationsState={annotationsState} onFileAttached={onFileAttached} onInspectChunks={onInspectChunks} jumpRequest={jumpRequest} />;
};

// ─── Per-document view memory (page + zoom survive tab switches) ────────────

interface SavedView {
  pageIndex: number;
  zoom: number;
  mode: ZoomMode;
}

const MAX_SAVED_VIEWS = 50;
/** Session memory only (module level, so it survives the viewer unmounting on tab switches). */
const savedViews = new Map<string, SavedView>();

function saveView(docId: string, view: SavedView) {
  savedViews.delete(docId);
  savedViews.set(docId, view);
  if (savedViews.size > MAX_SAVED_VIEWS) {
    const oldest = savedViews.keys().next().value;
    if (oldest !== undefined) savedViews.delete(oldest);
  }
}

/** A short, dismissible message in the bar above the pages. */
interface ViewerNotice {
  id: number;
  text: string;
}

// ─── Inner viewer ────────────────────────────────────────────────────────────

/** The part of a text selection that lies on one page. */
interface SelectionPart {
  pageIndex: number;
  rects: PageRect[];
  text: string;
}

/** Popup anchored at the first part; `parts` holds every page the selection covers. */
interface SelectionPopupState extends SelectionPart {
  parts: SelectionPart[];
}

type NoteEditorState =
  | { mode: 'create'; point: PagePoint; text: string }
  | { mode: 'edit'; id: AnnotationId; point: PagePoint; text: string };

interface CitationLocationPage {
  pageIndex: number;
  rects: [number, number, number, number][];
  width: number;
  height: number;
}

interface CitationState {
  id: number;
  chunkId?: string;
  section?: string;
  /** 0-based page the citation was requested for (used by the "not found" notice). */
  pageIndex: number;
  status: 'searching' | 'found' | 'not-found';
  locations?: CitationLocationPage[];
  matches?: PageMatch[];
}

interface InnerProps {
  doc: Document;
  annotationsState: AnnotationsState;
  onFileAttached?: (docId: string) => void | Promise<void>;
  onInspectChunks?: (doc: Document) => void;
  jumpRequest?: { page: number; source?: ChatSource; seq: number } | null;
}

const NO_ANNOTATIONS: Annotation[] = [];

const toStoredRect = (r: PageRect): Rect => ({ x1: r.x0, y1: r.y0, x2: r.x1, y2: r.y1, space: 'pdf' });

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') || el.isContentEditable;
}

const PdfViewerInner: React.FC<InnerProps> = ({ doc, annotationsState, onFileAttached, onInspectChunks, jumpRequest }) => {
  // ─── Source & loading ──────────────────────────────────────────────────────
  /** A PDF opened from disk is a read-only preview: notes and AI stay with the library document. */
  const [localFileOverride, setLocalFileOverride] = useState<string | null>(null);
  const [localFileName, setLocalFileName] = useState('');
  const isLocalPreview = !!localFileOverride;
  const readOnlyReason = isLocalPreview
    ? 'This is a preview of a local file. Import it to your library to annotate it.'
    : doc.userPermission === 'VIEW'
      ? 'You have view-only access to this document, so you cannot add highlights or notes.'
      : null;
  const [retryToken, setRetryToken] = useState(0);
  const effectiveFile = localFileOverride || doc.file || null;
  const fileUrl = effectiveFile ? resolveFileUrl(effectiveFile) : null;
  const source: PdfSource | null = fileUrl ? { kind: 'url', url: fileUrl } : null;
  const load = usePdfDocument(`${doc.id}|${fileUrl ?? 'none'}`, source, retryToken);
  const ready = load.status === 'ready' ? load : null;
  const numPages = ready?.pages.length ?? 0;

  // Revoke blob URLs created for locally opened files when replaced or on unmount.
  useEffect(() => {
    if (!localFileOverride?.startsWith('blob:')) return;
    return () => URL.revokeObjectURL(localFileOverride);
  }, [localFileOverride]);

  // ─── Refs & page element registry ──────────────────────────────────────────
  const viewerWrapperRef = useRef<HTMLDivElement | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pageElsRef = useRef(new Map<number, HTMLDivElement>());
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const registerPageEl = useCallback((pageIndex: number, el: HTMLDivElement | null) => {
    if (el) pageElsRef.current.set(pageIndex, el);
    else pageElsRef.current.delete(pageIndex);
  }, []);
  const getPageEl = useCallback((pageIndex: number) => pageElsRef.current.get(pageIndex), []);

  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const currentPageRef = useRef(0);
  useEffect(() => {
    currentPageRef.current = currentPageIndex;
  }, [currentPageIndex]);

  // Restore the page/zoom this document was left at (e.g. when switching back to its tab).
  const [initialView] = useState<SavedView | null>(() => savedViews.get(doc.id) ?? null);
  const zoom = useZoom({
    scrollAreaRef,
    getPageEl,
    sizes: ready?.sizes ?? null,
    currentPageIndex,
    initial: initialView ? { zoom: initialView.zoom, mode: initialView.mode } : undefined,
  });
  const { scale } = zoom;

  const viewRef = useRef<SavedView | null>(null);
  useEffect(() => {
    if (ready && !isLocalPreview) viewRef.current = { pageIndex: currentPageIndex, zoom: zoom.zoom, mode: zoom.mode };
  });
  const docIdForView = doc.id;
  useEffect(() => () => {
    if (viewRef.current) saveView(docIdForView, viewRef.current);
  }, [docIdForView]);

  // Short notices (e.g. a citation that points outside this PDF).
  const [notice, setNotice] = useState<ViewerNotice | null>(null);
  const noticeSeq = useRef(0);
  const showNotice = useCallback((text: string) => {
    noticeSeq.current += 1;
    setNotice({ id: noticeSeq.current, text });
  }, []);

  // Rendered text layers (spans) per page, used to measure find/citation highlights.
  const [textLayers, setTextLayers] = useState<Map<number, TextLayerInfo>>(() => new Map());
  const onTextLayer = useCallback((pageIndex: number, info: TextLayerInfo | null) => {
    setTextLayers((prev) => {
      if (!info && !prev.has(pageIndex)) return prev;
      const next = new Map(prev);
      if (info) next.set(pageIndex, info);
      else next.delete(pageIndex);
      return next;
    });
  }, []);

  // ─── Scrolling helpers ─────────────────────────────────────────────────────
  /** Scrolls so that page `pageIndex` (optionally the point yPt/xPt on it) is in view. */
  const scrollToPage = useCallback(
    (pageIndex: number, yPt?: number, xPt?: number, behavior: ScrollBehavior = 'auto') => {
      const area = scrollAreaRef.current;
      const el = pageElsRef.current.get(pageIndex);
      if (!area || !el || !ready) return;
      const size = ready.sizes[pageIndex];
      const areaBox = area.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const k = size ? r.width / size.width : 1;
      const top = area.scrollTop + (r.top - areaBox.top) + (yPt !== undefined ? yPt * k - area.clientHeight * 0.25 : -12);
      const opts: ScrollToOptions = { top: Math.max(0, top), behavior };
      if (xPt !== undefined) {
        const x = area.scrollLeft + (r.left - areaBox.left) + xPt * k;
        if (x < area.scrollLeft || x > area.scrollLeft + area.clientWidth - 40) opts.left = Math.max(0, x - 40);
      }
      area.scrollTo(opts);
    },
    [ready],
  );

  /** Scrolls a page-space rect into view only if it is not already visible. */
  const revealRect = useCallback(
    (pageIndex: number, rect: PageRect | undefined) => {
      const area = scrollAreaRef.current;
      const el = pageElsRef.current.get(pageIndex);
      if (!area || !el || !ready) return;
      if (!rect) {
        const r = el.getBoundingClientRect();
        const box = area.getBoundingClientRect();
        if (r.bottom < box.top || r.top > box.bottom) scrollToPage(pageIndex);
        return;
      }
      const size = ready.sizes[pageIndex];
      const r = el.getBoundingClientRect();
      const box = area.getBoundingClientRect();
      const k = r.width / size.width;
      const top = r.top + rect.y0 * k;
      const bottom = r.top + rect.y1 * k;
      const left = r.left + rect.x0 * k;
      const right = r.left + rect.x1 * k;
      const visible = top >= box.top + 8 && bottom <= box.bottom - 8 && left >= box.left && right <= box.right;
      if (!visible) scrollToPage(pageIndex, rect.y0, rect.x0, 'smooth');
    },
    [ready, scrollToPage],
  );

  // Once pages are laid out, go back to the page this document was left at (once).
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!ready || restoredRef.current) return;
    restoredRef.current = true;
    const target = initialView?.pageIndex ?? 0;
    if (target <= 0 || target >= ready.pages.length) return;
    const frame = requestAnimationFrame(() => {
      setCurrentPageIndex(target);
      scrollToPage(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [ready, initialView, scrollToPage]);

  // Focus the document when it opens, so Ctrl+F and the zoom keys reach the viewer, not the browser.
  useEffect(() => {
    if (!ready) return;
    const active = window.document.activeElement;
    if (active && active !== window.document.body && isEditableTarget(active)) return;
    scrollAreaRef.current?.focus({ preventScroll: true });
  }, [ready]);

  // Internal PDF links (references, figures, sections) and named actions.
  // Places to go back to are page points, not scroll offsets, so they stay right after zooming.
  const [linkBackStack, setLinkBackStack] = useState<PagePoint[]>([]);
  const focusViewer = useCallback(() => scrollAreaRef.current?.focus({ preventScroll: true }), []);

  /** The point at the top-left corner of the view, on the page nearest to it. */
  const viewCorner = useCallback((): PagePoint | null => {
    const area = scrollAreaRef.current;
    if (!area || !ready) return null;
    const box = area.getBoundingClientRect();
    let nearest: PagePoint | null = null;
    let nearestGap = Infinity;
    pageElsRef.current.forEach((el, pageIndex) => {
      const size = ready.sizes[pageIndex];
      const r = el.getBoundingClientRect();
      const gap = Math.max(r.top - box.top, box.top - r.bottom, 0);
      if (!size || r.width <= 0 || gap >= nearestGap) return;
      const k = r.width / size.width;
      nearestGap = gap;
      nearest = { pageIndex, x: (box.left - r.left) / k, y: (box.top - r.top) / k };
    });
    return nearest;
  }, [ready]);

  const goBackFromLink = useCallback(() => {
    const area = scrollAreaRef.current;
    const last = linkBackStack[linkBackStack.length - 1];
    const el = last && pageElsRef.current.get(last.pageIndex);
    const size = last && ready?.sizes[last.pageIndex];
    if (area && el && size) {
      const r = el.getBoundingClientRect();
      const box = area.getBoundingClientRect();
      const k = r.width / size.width;
      area.scrollTo({
        top: area.scrollTop + r.top - box.top + last.y * k,
        left: area.scrollLeft + r.left - box.left + last.x * k,
      });
    }
    setLinkBackStack((stack) => stack.slice(0, -1));
    focusViewer(); // the Back button disappears after the last step
  }, [linkBackStack, ready, focusViewer]);
  const [linkService] = useState(() => new ViewerLinkService());
  useEffect(() => {
    linkService.connect({
      doc: ready?.doc ?? null,
      navigate: (t: LinkTarget) => {
        const from = viewCorner();
        if (from) setLinkBackStack((stack) => [...stack.slice(-19), from]);
        setCurrentPageIndex(t.pageIndex);
        scrollToPage(t.pageIndex, t.y, t.x);
        focusViewer(); // the link is removed when its page scrolls far enough away
      },
      numPages: () => ready?.pages.length ?? 0,
      currentPage: () => currentPageRef.current + 1,
    });
  }, [linkService, ready, scrollToPage, viewCorner, focusViewer]);

  const goToPage = useCallback(
    (pageNumber: number) => {
      if (!numPages || !Number.isFinite(pageNumber)) return;
      const idx = Math.min(numPages - 1, Math.max(0, pageNumber - 1));
      setCurrentPageIndex(idx);
      scrollToPage(idx);
    },
    [numPages, scrollToPage],
  );

  // ─── Tools, annotations, popups ────────────────────────────────────────────
  const [tool, setTool] = useState<Tool>('select');
  const [selectedColor, setSelectedColor] = useState<string>(DEFAULT_HIGHLIGHT_COLOR);
  const {
    annotations: storedAnnotations,
    create,
    update,
    remove,
    removeMany,
    error: annotationError,
    dismissError: dismissAnnotationError,
  } = annotationsState;

  const annotations = isLocalPreview ? NO_ANNOTATIONS : storedAnnotations;

  // Sync errors stay visible for a while, then clear themselves.
  useEffect(() => {
    if (!annotationError) return;
    const t = window.setTimeout(dismissAnnotationError, 10_000);
    return () => window.clearTimeout(t);
  }, [annotationError, dismissAnnotationError]);
  const [activeAnnotationId, setActiveAnnotationId] = useState<AnnotationId | null>(null);
  const [clipboardNote, setClipboardNote] = useState<Pick<Annotation, 'type' | 'color' | 'comment' | 'selected_text'> | null>(null);
  const [selectionPopup, setSelectionPopup] = useState<SelectionPopupState | null>(null);
  const [noteEditor, setNoteEditor] = useState<NoteEditorState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [draggingNoteId, setDraggingNoteId] = useState<AnnotationId | null>(null);
  const hasHighlights = annotations.some((a) => a.type === 'highlight');

  const closeMenus = useCallback(() => {
    setContextMenu(null);
  }, []);

  // Context menu closes on outside mousedown, scroll, resize and window blur.
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('mousedown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [contextMenu]);

  // Remove any in-flight drag listeners on unmount.
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const createHighlight = useCallback(
    (pageIndex: number, rects: PageRect[], text: string, color: string) => {
      if (rects.length === 0 || !text) return;
      if (readOnlyReason) {
        showNotice(readOnlyReason);
        return;
      }
      const id = create({
        page_number: pageIndex + 1,
        type: 'highlight',
        color,
        rects: rects.map(toStoredRect),
        selected_text: text,
      });
      setActiveAnnotationId(id);
      setSelectionPopup(null);
      window.getSelection()?.removeAllRanges();
    },
    [create, readOnlyReason, showNotice],
  );

  const createNote = useCallback(
    (point: PagePoint, comment: string, color: string = DEFAULT_NOTE_COLOR) => {
      if (readOnlyReason) {
        showNotice(readOnlyReason);
        return;
      }
      const id = create({
        page_number: point.pageIndex + 1,
        type: 'note',
        color,
        rects: [{ x1: point.x, y1: point.y, x2: point.x + PIN_SIZE, y2: point.y + PIN_SIZE, space: 'pdf' }],
        comment,
      });
      setActiveAnnotationId(id);
    },
    [create, readOnlyReason, showNotice],
  );

  const copyAnnotation = useCallback((anno: Annotation) => {
    setClipboardNote({ type: anno.type, color: anno.color, comment: anno.comment, selected_text: anno.selected_text });
    const text = anno.comment || anno.selected_text || '';
    if (text && navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
  }, []);

  // Only the author may change a highlight or note; its author or the document owner may delete it.
  const { canChange, canRemove } = useAnnotationAccess(doc);
  const deleteAnnotation = useCallback(
    (id: AnnotationId) => {
      const anno = annotations.find((a) => a.id === id);
      if (anno && !canRemove(anno)) {
        showNotice('Only its author or the document owner can delete this.');
        return;
      }
      remove(id);
      setActiveAnnotationId((prev) => (prev === id ? null : prev));
    },
    [annotations, canRemove, remove, showNotice],
  );

  const cutAnnotation = useCallback(
    (anno: Annotation) => {
      copyAnnotation(anno);
      if (anno.id !== undefined && canRemove(anno)) deleteAnnotation(anno.id);
    },
    [copyAnnotation, canRemove, deleteAnnotation],
  );

  const pasteNoteAt = useCallback(
    (point: PagePoint) => {
      if (!clipboardNote) return;
      createNote(point, clipboardNote.comment || clipboardNote.selected_text || 'Pasted note', safeCssColor(clipboardNote.color, DEFAULT_NOTE_COLOR));
    },
    [clipboardNote, createNote],
  );

  const clearAllHighlights = useCallback(() => {
    const highlights = annotations.filter((a) => a.type === 'highlight' && a.id !== undefined);
    const ids = highlights.filter(canRemove).map((a) => a.id as AnnotationId);
    if (ids.length === 0) {
      if (highlights.length > 0) showNotice('These highlights were made by others; only their authors or the owner can delete them.');
      return;
    }
    const which = ids.length < highlights.length ? 'your' : 'all';
    if (!window.confirm(`Are you sure you want to clear ${which} ${ids.length} highlight${ids.length > 1 ? 's' : ''} from this document?`)) return;
    removeMany(ids);
  }, [annotations, canRemove, removeMany, showNotice]);

  /** A point in the visible part of the current page (used for keyboard paste). */
  const visiblePointOnCurrentPage = (): PagePoint | null => {
    const area = scrollAreaRef.current;
    const idx = currentPageRef.current;
    const el = pageElsRef.current.get(idx);
    if (!area || !el || !ready) return null;
    const size = ready.sizes[idx];
    const r = el.getBoundingClientRect();
    const box = area.getBoundingClientRect();
    const k = r.width / size.width;
    const top = Math.max(r.top, box.top);
    const bottom = Math.min(r.bottom, box.bottom);
    return { pageIndex: idx, x: size.width / 2, y: Math.min(size.height - 10, Math.max(PIN_SIZE, ((top + bottom) / 2 - r.top) / k)) };
  };

  /** Page under a client point, with the point converted to page space. */
  const pagePointFromEvent = (clientX: number, clientY: number, target: EventTarget | null): PagePoint | null => {
    const pageEl = (target as HTMLElement | null)?.closest?.('[data-page-index]') as HTMLElement | null;
    if (!pageEl || !ready) return null;
    const pageIndex = Number(pageEl.dataset.pageIndex);
    const size = ready.sizes[pageIndex];
    if (!size) return null;
    const r = pageEl.getBoundingClientRect();
    const k = r.width / size.width;
    return {
      pageIndex,
      x: Math.min(size.width, Math.max(0, (clientX - r.left) / k)),
      y: Math.min(size.height, Math.max(0, (clientY - r.top) / k)),
    };
  };

  // ─── Pointer handlers on the page column (event delegation) ───────────────
  const isInsidePopup = (target: EventTarget | null) =>
    !!(target as HTMLElement | null)?.closest?.('[data-viewer-popup]');

  /**
   * The current DOM selection split per page (text + page-space rects), read live so a
   * selection extended with Shift+arrows or Shift+click is captured in full, across pages.
   */
  const captureSelection = useCallback((): SelectionPart[] => {
    const sel = window.getSelection();
    const area = scrollAreaRef.current;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !ready || !area) return [];
    const range = sel.getRangeAt(0);
    if (!area.contains(range.commonAncestorContainer)) return [];
    const parts: SelectionPart[] = [];
    const indices = Array.from(pageElsRef.current.keys()).sort((a, b) => a - b);
    for (const pageIndex of indices) {
      const pageEl = pageElsRef.current.get(pageIndex);
      const textLayer = pageEl?.querySelector('.textLayer');
      const size = ready.sizes[pageIndex];
      if (!pageEl || !textLayer || !size || !range.intersectsNode(textLayer)) continue;
      // Clip the range to this page's text layer.
      const clip = range.cloneRange();
      if (!textLayer.contains(range.startContainer)) clip.setStart(textLayer, 0);
      if (!textLayer.contains(range.endContainer)) clip.setEnd(textLayer, textLayer.childNodes.length);
      const text = rangeText(clip);
      const rects = text ? selectionRangeToPageRects(clip, pageEl, size.width, size.height) : [];
      clip.detach();
      if (rects.length > 0) parts.push({ pageIndex, rects, text });
    }
    return parts;
  }, [ready]);

  const highlightParts = useCallback(
    (parts: SelectionPart[], color: string) => {
      for (const p of parts) createHighlight(p.pageIndex, p.rects, p.text, color);
    },
    [createHighlight],
  );

  // A mouse drag is in progress on the pages: overlays and links stop taking the pointer
  // (otherwise crossing a highlight or link makes the browser jump the selection).
  const pointerSelectingRef = useRef(false);
  const pagesHostRef = useRef<HTMLDivElement | null>(null);

  /** End of a mouse selection: highlight it (highlight tool) or offer the popup. */
  const finishPointerSelection = () => {
    const parts = captureSelection();
    if (parts.length === 0) {
      setSelectionPopup(null);
      return;
    }
    if (tool === 'highlight') {
      highlightParts(parts, selectedColor);
      return;
    }
    setSelectionPopup({ ...parts[0], parts });
  };
  const finishPointerSelectionRef = useRef(finishPointerSelection);
  useEffect(() => {
    finishPointerSelectionRef.current = finishPointerSelection;
  });

  /**
   * A drag that starts on a link selects text instead of dragging the link: the selection is
   * built from caret positions under the pointer. Without movement the click opens the link.
   */
  const startSelectionFromLink = (e: React.MouseEvent, host: HTMLElement) => {
    e.preventDefault(); // no native link drag (this also stops the click from focusing the viewer)
    focusViewer();
    const start = { x: e.clientX, y: e.clientY };
    let anchor: { node: Node; offset: number } | null = null;
    const onMove = (me: MouseEvent) => {
      if (!anchor) {
        if (Math.hypot(me.clientX - start.x, me.clientY - start.y) < 4) return;
        host.classList.add(styles.selectingText); // links let the pointer through from here on
        anchor = caretFromPoint(start.x, start.y);
        if (!anchor) return;
      }
      const focus = caretFromPoint(me.clientX, me.clientY);
      if (focus && host.contains(focus.node)) {
        window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      pointerSelectingRef.current = false;
      host.classList.remove(styles.selectingText);
      if (!anchor) return; // a plain click: the link handles it
      const swallowClick = (ce: MouseEvent) => {
        ce.preventDefault();
        ce.stopPropagation();
      };
      window.addEventListener('click', swallowClick, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallowClick, true), 0);
      finishPointerSelectionRef.current();
    };
    pointerSelectingRef.current = true;
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
  };

  const handlePagesMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || isInsidePopup(e.target)) return;
    const host = pagesHostRef.current;
    if (!host) return;
    const target = e.target as HTMLElement;
    if (tool !== 'note' && target.closest('.annotationLayer a, .annotationLayer section')) {
      startSelectionFromLink(e, host);
      return;
    }
    if (!target.closest('.textLayer')) {
      // Gaps between pages and the page column are not selectable, so the browser would keep
      // the old selection: a click there dismisses it like a click on blank page area.
      window.getSelection()?.removeAllRanges();
      setSelectionPopup(null);
    }
    pointerSelectingRef.current = true;
    host.classList.add(styles.selectingText);
    const onUp = (ue: MouseEvent) => {
      window.removeEventListener('mouseup', onUp, true);
      pointerSelectingRef.current = false;
      host.classList.remove(styles.selectingText);
      // Released outside the pages (toolbar, sidebar): the pages' mouseup never fires.
      if (!host.contains(ue.target as Node)) finishPointerSelectionRef.current();
    };
    window.addEventListener('mouseup', onUp, true);
  };

  const handlePagesMouseUp = (e: React.MouseEvent) => {
    if (draggingNoteId !== null || e.button !== 0 || isInsidePopup(e.target)) return;
    finishPointerSelection();
  };

  // Keep the popup in step with keyboard changes to the selection (Shift+arrows, Shift+End, ...),
  // and offer it for a selection made with the keyboard alone.
  useEffect(() => {
    if (!ready) return;
    let frame = 0;
    const onSelectionChange = () => {
      if (pointerSelectingRef.current) return; // mouseup handles mouse drags
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const parts = captureSelection();
        setSelectionPopup(parts.length === 0 ? null : { ...parts[0], parts });
      });
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [ready, captureSelection]);

  /** The top-most highlight under a page point (highlights do not take the pointer themselves). */
  const highlightAt = (point: PagePoint | null): Annotation | null => {
    if (!point) return null;
    const hits = annotations.filter((a) =>
      a.type === 'highlight' && a.page_number === point.pageIndex + 1 &&
      a.rects.some((r) =>
        point.x >= Math.min(r.x1, r.x2) && point.x <= Math.max(r.x1, r.x2) &&
        point.y >= Math.min(r.y1, r.y2) && point.y <= Math.max(r.y1, r.y2)));
    return hits.length > 0 ? hits[hits.length - 1] : null;
  };

  const handlePagesClick = (e: React.MouseEvent) => {
    if (isInsidePopup(e.target)) return;
    if (tool === 'note') {
      if (noteEditor?.text.trim()) return; // never discard a typed note because of a stray click
      if (readOnlyReason) {
        // The tool was chosen before the access was lowered to view-only.
        showNotice(readOnlyReason);
        return;
      }
      const point = pagePointFromEvent(e.clientX, e.clientY, e.target);
      if (!point) return;
      setNoteEditor({ mode: 'create', point, text: '' });
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      const hit = tool === 'highlight' ? null : highlightAt(pagePointFromEvent(e.clientX, e.clientY, e.target));
      setActiveAnnotationId(hit?.id ?? null);
    }
  };

  const handlePagesContextMenu = (e: React.MouseEvent) => {
    if (isInsidePopup(e.target)) return;
    e.preventDefault();
    const point = pagePointFromEvent(e.clientX, e.clientY, e.target);
    const sel = window.getSelection();
    const hit = !sel || sel.isCollapsed ? highlightAt(point) : null;
    if (hit) {
      openAnnotationMenu(hit, e);
      return;
    }
    const selectionText = window.getSelection()?.toString().trim() ?? '';
    setContextMenu({
      x: Math.min(window.innerWidth - 200, e.clientX),
      y: Math.min(window.innerHeight - 280, e.clientY),
      target: null,
      point,
      selectionText,
    });
  };

  const openAnnotationMenu = (anno: Annotation, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (anno.id !== undefined) setActiveAnnotationId(anno.id);
    setContextMenu({
      x: Math.min(window.innerWidth - 200, e.clientX),
      y: Math.min(window.innerHeight - 280, e.clientY),
      target: anno,
      point: null,
      selectionText: '',
    });
  };

  // ─── Sticky note drag: refs + direct DOM updates, one commit on mouseup ───
  const handlePinMouseDown = (anno: Annotation, e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || anno.id === undefined || !ready || !canChange(anno)) return;
    e.stopPropagation();
    e.preventDefault();
    const pinEl = e.currentTarget;
    const pageIndex = anno.page_number - 1;
    const pageEl = pageElsRef.current.get(pageIndex);
    const size = ready.sizes[pageIndex];
    if (!pageEl || !size) return;
    const id = anno.id;
    setActiveAnnotationId(id);
    // preventDefault above also stops the click from focusing the viewer (needed for Delete, Ctrl+C...).
    scrollAreaRef.current?.focus({ preventScroll: true });

    const k = pageEl.getBoundingClientRect().width / size.width;
    const start = { mx: e.clientX, my: e.clientY, x: anno.rects[0]?.x1 ?? 0, y: anno.rects[0]?.y1 ?? 0 };
    const pos = { x: start.x, y: start.y, moved: false };
    const pinPt = PIN_SIZE / k;

    const onMove = (me: MouseEvent) => {
      const dx = me.clientX - start.mx;
      const dy = me.clientY - start.my;
      if (!pos.moved && Math.hypot(dx, dy) < 3) return;
      if (!pos.moved) {
        pos.moved = true;
        setDraggingNoteId(id);
      }
      pos.x = Math.min(size.width - pinPt, Math.max(0, start.x + dx / k));
      pos.y = Math.min(size.height, Math.max(pinPt, start.y + dy / k));
      pinEl.style.left = `${pos.x * k}px`;
      pinEl.style.top = `${pos.y * k}px`;
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      setDraggingNoteId(null);
      if (pos.moved) {
        // Hand the position back to React: it renders the new position, and the old one again
        // if the server rejects the move (a direct DOM write would otherwise stick).
        pinEl.style.left = `${start.x * k}px`;
        pinEl.style.top = `${start.y * k}px`;
        update(id, { rects: [{ x1: pos.x, y1: pos.y, x2: pos.x + PIN_SIZE, y2: pos.y + PIN_SIZE, space: 'pdf' }] });
      }
    };
    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const submitNote = () => {
    if (!noteEditor) return;
    const text = noteEditor.text.trim();
    if (text) {
      if (noteEditor.mode === 'edit') update(noteEditor.id, { comment: text });
      else createNote(noteEditor.point, text);
    }
    setNoteEditor(null);
  };

  // ─── Find in document ──────────────────────────────────────────────────────
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusToken, setFindFocusToken] = useState(0);
  const getStartPage = useCallback(() => currentPageRef.current, []);
  const find = useFind(findOpen && ready ? ready.doc : null, ready?.pages ?? null, getStartPage);

  const openFind = () => {
    setFindOpen(true);
    setFindFocusToken((t) => t + 1);
  };
  const closeFind = () => {
    setFindOpen(false);
    find.setQuery('');
    scrollAreaRef.current?.focus({ preventScroll: true });
  };

  /** Find highlight rects per page (page space), measured from the rendered text layers. */
  const findRects = useMemo(() => {
    const out = new Map<number, Array<{ index: number; rects: PageRect[] }>>();
    if (!ready) return out;
    find.matches.forEach((m, index) => {
      const info = textLayers.get(m.pageIndex);
      if (!info) return;
      const size = ready.sizes[m.pageIndex];
      const rects = itemRangesToPageRects(info, m.ranges, size.width, size.height);
      const list = out.get(m.pageIndex) ?? [];
      list.push({ index, rects });
      out.set(m.pageIndex, list);
    });
    return out;
  }, [find.matches, textLayers, ready]);

  // Bring the current match into view (once per match, and once more when its rects appear).
  const lastFindRevealRef = useRef('');
  useEffect(() => {
    if (find.currentIndex < 0) return;
    const m = find.matches[find.currentIndex];
    if (!m) return;
    const rect = findRects.get(m.pageIndex)?.find((x) => x.index === find.currentIndex)?.rects[0];
    const key = `${find.query}|${find.stepCount}|${find.currentIndex}|${find.matches.length}|${rect ? 1 : 0}`;
    if (lastFindRevealRef.current === key) return;
    lastFindRevealRef.current = key;
    revealRect(m.pageIndex, rect);
  }, [find.query, find.stepCount, find.currentIndex, find.matches, findRects, revealRect]);

  // ─── AI citations ──────────────────────────────────────────────────────────
  const [citation, setCitation] = useState<CitationState | null>(null);
  const citationSeq = useRef(0);

  /** A citation clicked while the PDF was still loading; replayed once it is ready. */
  const pendingJumpRef = useRef<{ pageNum: number; src?: ChatSource } | null>(null);

  const jumpToPage = useCallback(
    (pageNum: number, src?: ChatSource) => {
      if (!ready) {
        pendingJumpRef.current = { pageNum, src };
        return;
      }
      const total = ready.pages.length;
      const clampIdx = (p: number) => Math.min(total - 1, Math.max(0, p - 1));
      const inRange = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= total;
      const hasLocation = (src?.locations ?? []).some((l) => inRange(l.page) && Array.isArray(l.rects) && l.rects.length > 0);
      const requested = src?.page ?? pageNum;
      if (!hasLocation && !inRange(requested)) {
        // Never jump to a page the citation did not name.
        setCitation(null);
        showNotice(
          Number.isFinite(requested)
            ? `The cited page ${requested} is not in this PDF (it has ${total} page${total === 1 ? '' : 's'}). The index may be out of date; re-indexing the document can fix this.`
            : 'This source has no valid page number.',
        );
        return;
      }
      setNotice(null);

      if (!src) {
        setCitation(null); // no passage for this page: don't leave the previous highlight showing
        goToPage(pageNum);
        return;
      }

      const id = ++citationSeq.current;
      const base = { id, chunkId: src.chunk_id, section: src.section };

      // 1) Exact geometry from the backend.
      const locations = (src.locations ?? [])
        .filter((l) => inRange(l.page) && Array.isArray(l.rects) && l.rects.length)
        .map((l) => ({ pageIndex: l.page - 1, rects: l.rects, width: l.width, height: l.height }));
      if (locations.length > 0) {
        const first = locations[0];
        setCitation({ ...base, pageIndex: first.pageIndex, status: 'found', locations });
        setCurrentPageIndex(first.pageIndex);
        const page = ready.pages[first.pageIndex];
        const r = citationRectToViewport(page.view, page.getViewport({ scale: 1 }), first.rects[0], first.width, first.height);
        scrollToPage(first.pageIndex, r.top, r.left, 'smooth');
        return;
      }

      // 2) Text matching in the rendered text (older indexes without locations).
      const primary = clampIdx(inRange(src.page) ? src.page : pageNum);
      setCitation({ ...base, pageIndex: primary, status: 'searching' });
      setCurrentPageIndex(primary);
      scrollToPage(primary);

      const passage = src.text || src.snippet || '';
      const rangeStart = inRange(src.page_start) ? clampIdx(src.page_start) : primary;
      const rangeEnd = inRange(src.page_end) ? clampIdx(src.page_end) : primary;
      const span: number[] = [];
      for (let i = Math.min(rangeStart, rangeEnd); i <= Math.max(rangeStart, rangeEnd) && span.length < 12; i++) span.push(i);
      const attempts = span.length === 1 && span[0] === primary ? [span] : [span, [primary]];

      (async () => {
        let matches: PageMatch[] | null = null;
        for (const pagesToTry of attempts) {
          const indexes = await Promise.all(
            pagesToTry.map(async (pageIndex) => ({
              pageIndex,
              index: await getPageTextIndex(ready.doc, ready.pages[pageIndex], pageIndex),
            })),
          );
          matches = passage ? locatePassage(indexes, passage) : null;
          if (matches && matches.length) break;
        }
        if (citationSeq.current !== id) return;
        setCitation((prev) =>
          prev && prev.id === id
            ? matches && matches.length
              ? { ...prev, status: 'found', matches, pageIndex: matches[0].pageIndex }
              : { ...prev, status: 'not-found' }
            : prev,
        );
      })().catch((err) => {
        console.warn('Citation lookup failed:', err);
        if (citationSeq.current === id) setCitation((prev) => (prev && prev.id === id ? { ...prev, status: 'not-found' } : prev));
      });
    },
    [ready, goToPage, scrollToPage, showNotice],
  );

  // Replay a citation click that arrived while the PDF was loading.
  useEffect(() => {
    if (!ready || !pendingJumpRef.current) return;
    const pending = pendingJumpRef.current;
    pendingJumpRef.current = null;
    const frame = requestAnimationFrame(() => jumpToPage(pending.pageNum, pending.src));
    return () => cancelAnimationFrame(frame);
  }, [ready, jumpToPage]);

  // Execute external citation jumps (e.g. from the right sidebar AI Assistant tab).
  const lastJumpSeqRef = useRef(0);
  useEffect(() => {
    if (!jumpRequest || jumpRequest.seq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpRequest.seq;
    jumpToPage(jumpRequest.page, jumpRequest.source);
  }, [jumpRequest, jumpToPage]);

  /** Citation rects per page (page space). */
  const citationRects = useMemo(() => {
    const out = new Map<number, PageRect[]>();
    if (!ready || !citation || citation.status !== 'found') return out;
    if (citation.locations) {
      for (const loc of citation.locations) {
        const page = ready.pages[loc.pageIndex];
        const vp = page.getViewport({ scale: 1 });
        const rects = loc.rects.map((r) => cssRectToPageRect(citationRectToViewport(page.view, vp, r, loc.width, loc.height)));
        out.set(loc.pageIndex, [...(out.get(loc.pageIndex) ?? []), ...rects]);
      }
    } else if (citation.matches) {
      for (const m of citation.matches) {
        const info = textLayers.get(m.pageIndex);
        if (!info) continue;
        const size = ready.sizes[m.pageIndex];
        out.set(m.pageIndex, itemRangesToPageRects(info, m.ranges, size.width, size.height));
      }
    }
    return out;
  }, [ready, citation, textLayers]);

  const citationFirst = useMemo(() => {
    // Rects are in reading order: in two-column pages the passage may not start at the topmost rect.
    const first = [...citationRects.entries()].filter(([, rects]) => rects.length > 0).sort((a, b) => a[0] - b[0])[0];
    return first ? { pageIndex: first[0], rect: first[1][0] } : null;
  }, [citationRects]);

  // Once the matched passage is measurable, bring it into view (once per citation).
  const lastCitationRevealRef = useRef(0);
  useEffect(() => {
    if (!citation || citation.status !== 'found' || !citationFirst) return;
    if (lastCitationRevealRef.current === citation.id) return;
    lastCitationRevealRef.current = citation.id;
    revealRect(citationFirst.pageIndex, citationFirst.rect);
  }, [citation, citationFirst, revealRect]);

  // ─── Keyboard (only while focus is inside the viewer) ──────────────────────
  // Closing a popup removes its focused button or text box: give focus back to the viewer.
  const isPopupOpen = Boolean(noteEditor || contextMenu || selectionPopup);
  const wasPopupOpenRef = useRef(false);
  useEffect(() => {
    const closed = wasPopupOpenRef.current && !isPopupOpen;
    wasPopupOpenRef.current = isPopupOpen;
    const active = document.activeElement;
    if (closed && (!active || active === document.body)) scrollAreaRef.current?.focus({ preventScroll: true });
  }, [isPopupOpen]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.key === 'Escape') {
      const hadSomething = !!(contextMenu || selectionPopup || noteEditor || findOpen || activeAnnotationId !== null || citation);
      setCitation(null);
      setContextMenu(null);
      setSelectionPopup(null);
      setNoteEditor(null);
      setActiveAnnotationId(null);
      if (findOpen && !isEditableTarget(e.target)) closeFind();
      if (hadSomething) e.stopPropagation();
      return;
    }
    if (isEditableTarget(e.target)) return;
    if (e.altKey && e.key === 'ArrowLeft' && linkBackStack.length > 0) {
      e.preventDefault();
      goBackFromLink();
      return;
    }

    if (mod && key === 'f') {
      e.preventDefault();
      e.stopPropagation();
      openFind();
      return;
    }
    if (mod && (key === '=' || key === '+')) {
      e.preventDefault();
      zoom.zoomIn();
      return;
    }
    if (mod && key === '-') {
      e.preventDefault();
      zoom.zoomOut();
      return;
    }
    if (mod && key === '0') {
      e.preventDefault();
      zoom.setFitMode('auto');
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      // Never let the app-wide "delete selected document" shortcut fire while reading.
      e.preventDefault();
      e.stopPropagation();
      // Backspace is too easy to hit while reading; only Delete removes the active annotation.
      if (e.key === 'Delete' && activeAnnotationId !== null) deleteAnnotation(activeAnnotationId);
      return;
    }
    const target = activeAnnotationId !== null ? annotations.find((a) => a.id === activeAnnotationId) : undefined;
    const hasTextSelection = !!window.getSelection()?.toString();
    if (mod && key === 'c') {
      if (hasTextSelection || !target) return; // native copy of selected text
      e.preventDefault();
      copyAnnotation(target);
      return;
    }
    if (mod && key === 'x') {
      if (hasTextSelection || !target) return;
      e.preventDefault();
      cutAnnotation(target);
      return;
    }
    if (mod && key === 'v' && clipboardNote) {
      const point = visiblePointOnCurrentPage();
      if (point) {
        e.preventDefault();
        pasteNoteAt(point);
      }
    }
  };

  // ─── Local file open ───────────────────────────────────────────────────────
  const handleOpenLocalPdfFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLocalFileOverride(URL.createObjectURL(file));
    setLocalFileName(file.name);
    setCurrentPageIndex(0);
    scrollAreaRef.current?.scrollTo({ top: 0, left: 0 });
    setTool('select');
    setActiveAnnotationId(null);
    setCitation(null);
    setSelectionPopup(null);
    setNoteEditor(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const closeLocalPreview = () => {
    setLocalFileOverride(null);
    setLocalFileName('');
    setCurrentPageIndex(0);
    scrollAreaRef.current?.scrollTo({ top: 0, left: 0 });
    setSelectionPopup(null);
  };

  // ─── Attach a PDF to a metadata-only entry (uploads it and starts indexing) ──
  const getAccess = useDocumentAccess();
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const [isAttaching, setIsAttaching] = useState(false);
  // Only the owner may change the file (the server refuses everyone else).
  const canAttach = getAccess(doc).isOwner;
  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setIsAttaching(true);
    try {
      await documentsApi.attachFile(doc.id, file);
      await onFileAttached?.(doc.id);
    } catch (err) {
      showNotice(describeApiError(err, 'Could not attach this PDF'));
    } finally {
      setIsAttaching(false);
    }
  };

  // ─── Per-page overlay ──────────────────────────────────────────────────────
  const renderOverlay = (pageIndex: number) => {
    const pageNumber = pageIndex + 1;
    const pageAnnotations = annotations.filter((a) => a.page_number === pageNumber);
    const pageFind = findRects.get(pageIndex);
    const pageCitation = citationRects.get(pageIndex);
    const showBanner = citationFirst?.pageIndex === pageIndex;
    const css = (r: PageRect) => {
      const c = pageRectToCss(r, scale);
      return { left: `${c.left}px`, top: `${c.top}px`, width: `${Math.max(2, c.width)}px`, height: `${Math.max(2, c.height)}px` };
    };

    return (
      <>
        {pageFind?.map((m) =>
          m.rects.map((r, i) => (
            <div
              key={`find-${m.index}-${i}`}
              className={`${styles.findRect} ${m.index === find.currentIndex ? styles.findRectCurrent : ''}`}
              style={css(r)}
            />
          )),
        )}

        {pageAnnotations.map((anno) => {
          const isActive = activeAnnotationId !== null && activeAnnotationId === anno.id;
          if (anno.type === 'note') {
            const r = anno.rects[0];
            if (!r) return null;
            return (
              <div
                key={anno.id}
                className={`${styles.stickyPin} ${draggingNoteId === anno.id ? styles.stickyPinDragging : ''} ${isActive ? styles.stickyPinActive : ''}`}
                style={{ left: `${r.x1 * scale}px`, top: `${r.y1 * scale}px`, backgroundColor: safeCssColor(anno.color, DEFAULT_NOTE_COLOR) }}
                title={anno.comment ? (canChange(anno) ? `${anno.comment} (drag to move, double-click to edit)` : anno.comment) : 'Sticky Note'}
                data-viewer-popup=""
                onMouseDown={(e) => handlePinMouseDown(anno, e)}
                onClick={(e) => {
                  e.stopPropagation();
                  if (anno.id !== undefined) setActiveAnnotationId(anno.id);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (anno.id === undefined || !canChange(anno)) return;
                  setNoteEditor({ mode: 'edit', id: anno.id, point: { pageIndex, x: r.x1, y: r.y1 }, text: anno.comment || '' });
                }}
                onContextMenu={(e) => openAnnotationMenu(anno, e)}
              >
                <FaNoteSticky />
                {anno.comment && (
                  <div className={styles.stickyPinPreview} role="tooltip">
                    {anno.comment}
                  </div>
                )}
              </div>
            );
          }
          const color = safeCssColor(anno.color, DEFAULT_HIGHLIGHT_COLOR);
          return (
            <React.Fragment key={anno.id}>
              {anno.rects.map((r, i) => (
                <div
                  key={`${anno.id}-${i}`}
                  className={`${styles.highlightRect} ${isActive ? styles.highlightRectActive : ''}`}
                  style={{ ...css({ x0: r.x1, y0: r.y1, x1: r.x2, y1: r.y2 }), backgroundColor: color }}
                />
              ))}
            </React.Fragment>
          );
        })}

        {pageCitation?.map((r, i) => (
          <div key={`cite-${i}`} className={styles.citationRect} style={css(r)} />
        ))}
        {showBanner && citationFirst && (
          <div
            className={styles.aiCitationBanner}
            style={{ left: `${citationFirst.rect.x0 * scale}px`, top: `${Math.max(4, citationFirst.rect.y0 * scale - 30)}px` }}
            data-viewer-popup=""
          >
            <FaRobot className={styles.aiBannerIcon} />
            <span className={styles.aiBannerTitle}>
              {citation?.section && !citation.section.toLowerCase().startsWith('page ') ? `Section: ${citation.section}` : 'AI Grounded Source'}
            </span>
            <button
              type="button"
              className={styles.aiBannerCloseBtn}
              onClick={(e) => {
                e.stopPropagation();
                setCitation(null);
              }}
              title="Dismiss citation highlight"
              aria-label="Dismiss citation highlight"
            >
              <FaXmark />
            </button>
          </div>
        )}

        {selectionPopup?.pageIndex === pageIndex && selectionPopup.rects[0] && (
          <div
            className={styles.selectionPopup}
            style={{
              left: `${Math.max(120, Math.min((ready?.sizes[pageIndex]?.width ?? 0) * scale - 120, ((selectionPopup.rects[0].x0 + selectionPopup.rects[0].x1) / 2) * scale))}px`,
              top: `${Math.max(10, selectionPopup.rects[0].y0 * scale - 8)}px`,
            }}
            data-viewer-popup=""
            onMouseDown={(e) => e.preventDefault()}
          >
            {!readOnlyReason && <div className={styles.selectionColorsGroup}>
              {HIGHLIGHT_COLORS.map((hc) => (
                <button
                  key={hc.color}
                  type="button"
                  className={styles.selectionColorBtn}
                  style={{ backgroundColor: hc.color }}
                  onClick={() => highlightParts(selectionPopup.parts, hc.color)}
                  title={`Highlight with ${hc.name}`}
                  aria-label={`Highlight with ${hc.name}`}
                />
              ))}
            </div>}
            {!readOnlyReason && <button
              type="button"
              className={styles.selectionActionBtn}
              onClick={() => {
                const r0 = selectionPopup.rects[0];
                setNoteEditor({ mode: 'create', point: { pageIndex, x: r0.x0, y: r0.y0 }, text: `"${selectionPopup.parts.map((p) => p.text).join('\n')}"\n\n` });
                setSelectionPopup(null);
              }}
              title="Add Note from Selection"
            >
              <FaNoteSticky style={{ color: '#3b82f6' }} />
              <span>Note</span>
            </button>}
            <button
              type="button"
              className={styles.selectionActionBtn}
              onClick={() => {
                navigator.clipboard?.writeText(selectionPopup.parts.map((p) => p.text).join('\n')).catch(() => {});
                setSelectionPopup(null);
              }}
              title="Copy Selected Text"
            >
              <FaCopy />
              <span>Copy</span>
            </button>
          </div>
        )}

        {noteEditor?.point.pageIndex === pageIndex && (
          <div
            className={styles.notePopoverModal}
            style={{
              left: `${Math.max(4, Math.min((ready?.sizes[pageIndex]?.width ?? 0) * scale - 300, noteEditor.point.x * scale + 10))}px`,
              top: `${Math.max(4, Math.min((ready?.sizes[pageIndex]?.height ?? 0) * scale - 230, noteEditor.point.y * scale))}px`,
            }}
            data-viewer-popup=""
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.notePopoverTitle}>
              <FaNoteSticky style={{ color: '#3b82f6' }} />
              <span>{noteEditor.mode === 'edit' ? 'Edit Sticky Note' : `Add Note on Page ${pageNumber}`}</span>
            </div>
            <textarea
              className={styles.noteTextarea}
              placeholder="Enter observation, finding, or research note..."
              value={noteEditor.text}
              onChange={(e) => setNoteEditor({ ...noteEditor, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submitNote();
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setNoteEditor(null);
                }
              }}
              autoFocus
            />
            <div className={styles.notePopoverActions}>
              <button type="button" className={styles.btnSecondary} onClick={() => setNoteEditor(null)}>
                Cancel
              </button>
              <button type="button" className={styles.btnPrimary} onClick={submitNote}>
                {noteEditor.mode === 'edit' ? 'Save Changes' : 'Save Note'}
              </button>
            </div>
          </div>
        )}
      </>
    );
  };

  // ─── Render ────────────────────────────────────────────────────────────────
  const viewerCursor = tool === 'note' ? 'crosshair' : undefined;

  return (
    <div className={styles.pdfViewerWrapper} ref={viewerWrapperRef} onKeyDown={handleKeyDown}>
      <input ref={fileInputRef} type="file" accept="application/pdf" style={{ display: 'none' }} onChange={handleOpenLocalPdfFile} />
      <input ref={attachInputRef} type="file" accept="application/pdf" style={{ display: 'none' }} onChange={(e) => void handleAttachFile(e)} />

      <ViewerToolbar
        tool={tool}
        onToolChange={(t) => {
          if (readOnlyReason && t !== 'select') {
            showNotice(readOnlyReason);
            return;
          }
          setTool(t);
          setSelectionPopup(null);
        }}
        selectedColor={selectedColor}
        onColorChange={setSelectedColor}
        hasHighlights={hasHighlights}
        onClearHighlights={clearAllHighlights}
        currentPage={numPages ? currentPageIndex + 1 : 0}
        numPages={numPages}
        onGoToPage={goToPage}
        onLeavePageInput={focusViewer}
        zoom={zoom.zoom}
        zoomMode={zoom.mode}
        onZoomIn={zoom.zoomIn}
        onZoomOut={zoom.zoomOut}
        onFitWidth={() => zoom.setFitMode('fit-width')}
        onFitPage={() => zoom.setFitMode('fit-page')}
        findOpen={findOpen}
        onToggleFind={() => (findOpen ? closeFind() : openFind())}
        onInspectChunks={onInspectChunks ? () => onInspectChunks(doc) : undefined}
      />

      <div className={styles.pdfBody}>
        <div className={styles.viewerMain}>
          {findOpen && (
            <FindBar
              query={find.query}
              onQueryChange={find.setQuery}
              matchCount={find.matches.length}
              currentIndex={find.currentIndex}
              searching={find.searching}
              onNext={find.next}
              onPrev={find.prev}
              onClose={closeFind}
              focusToken={findFocusToken}
            />
          )}

          {isLocalPreview && (
            <div className={styles.citationNotice} role="status">
              <FaFolderOpen className={styles.citationNoticeIcon} />
              <span>Previewing local file “{localFileName}”. Notes and the AI assistant stay with “{doc.title}”.</span>
              <button type="button" className={styles.btnSecondary} onClick={closeLocalPreview}>
                Back to document
              </button>
            </div>
          )}
          {linkBackStack.length > 0 && (
            <div className={styles.citationNotice} role="status">
              <span>Followed a link in the paper.</span>
              <button type="button" className={styles.btnSecondary} onClick={goBackFromLink} title="Back to where you were (Alt+Left)">
                Back
              </button>
              <button type="button" className={styles.citationNoticeClose} onClick={() => { setLinkBackStack([]); focusViewer(); }} aria-label="Dismiss" title="Dismiss">
                <FaXmark />
              </button>
            </div>
          )}
          {annotationError && (
            <div className={`${styles.citationNotice} ${styles.viewerNoticeError}`} role="alert" key={`anno-err-${annotationError.id}`}>
              <FaTriangleExclamation className={styles.viewerNoticeErrorIcon} />
              <span>{annotationError.message}</span>
              <button type="button" className={styles.citationNoticeClose} onClick={dismissAnnotationError} aria-label="Dismiss" title="Dismiss">
                <FaXmark />
              </button>
            </div>
          )}
          {notice && (
            <div className={styles.citationNotice} role="status" key={`notice-${notice.id}`}>
              <FaTriangleExclamation className={styles.citationNoticeIcon} />
              <span>{notice.text}</span>
              <button type="button" className={styles.citationNoticeClose} onClick={() => setNotice(null)} aria-label="Dismiss" title="Dismiss">
                <FaXmark />
              </button>
            </div>
          )}
          {citation?.status === 'not-found' && (
            <div className={styles.citationNotice} role="status">
              <FaTriangleExclamation className={styles.citationNoticeIcon} />
              <span>
                Showing page {citation.pageIndex + 1}, but the exact cited passage couldn't be highlighted on it.
              </span>
              <button type="button" className={styles.citationNoticeClose} onClick={() => setCitation(null)} aria-label="Dismiss" title="Dismiss">
                <FaXmark />
              </button>
            </div>
          )}
          {citation?.status === 'searching' && (
            <div className={styles.citationNotice} role="status">
              <span>Locating the cited passage on page {citation.pageIndex + 1}…</span>
            </div>
          )}

          <div
            ref={scrollAreaRef}
            className={styles.pdfCanvasScrollArea}
            tabIndex={0}
            aria-label="PDF document"
            style={{ cursor: viewerCursor }}
            onMouseDown={(e) => {
              // A click on the padding around the pages (not on the scrollbar) dismisses the selection.
              const el = e.currentTarget;
              if (e.button !== 0 || e.target !== el) return;
              if (e.nativeEvent.offsetX >= el.clientWidth || e.nativeEvent.offsetY >= el.clientHeight) return;
              window.getSelection()?.removeAllRanges();
              setSelectionPopup(null);
            }}
          >
            {load.status === 'empty' && (
              <div className={styles.viewerStatus} role="status">
                <div className={styles.viewerStatusTitle}>No PDF attached</div>
                <div className={styles.viewerStatusText}>
                  {canAttach
                    ? "This entry only has bibliographic metadata. Attach the paper's PDF to read it and use the AI assistant."
                    : 'This entry only has bibliographic metadata. Only its owner can attach the PDF.'}
                </div>
                {canAttach && (
                  <div className={styles.viewerStatusActions}>
                    <button type="button" className={styles.btnPrimary} disabled={isAttaching} onClick={() => attachInputRef.current?.click()} title="Upload the original PDF for this paper">
                      <FaFolderOpen /> {isAttaching ? 'Uploading…' : 'Attach PDF'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {load.status === 'loading' && (
              <div className={styles.viewerStatus} role="status">
                <span className={styles.spinner} aria-hidden="true" />
                <span>Loading PDF document…</span>
              </div>
            )}

            {load.status === 'error' && (
              <div className={`${styles.viewerStatus} ${styles.viewerStatusError}`} role="alert">
                <FaTriangleExclamation className={styles.viewerStatusIcon} />
                <div className={styles.viewerStatusTitle}>Couldn't open this PDF</div>
                <div className={styles.viewerStatusText}>{load.message}</div>
                <div className={styles.viewerStatusActions}>
                  <button type="button" className={styles.btnPrimary} onClick={() => setRetryToken((t) => t + 1)}>
                    <FaRotateRight /> Retry
                  </button>
                  <button type="button" className={styles.btnSecondary} onClick={() => fileInputRef.current?.click()}>
                    <FaFolderOpen /> Open a local PDF
                  </button>
                </div>
              </div>
            )}

            {ready && (
              <div
                ref={pagesHostRef}
                className={`${styles.pagesHost} ${tool === 'highlight' ? styles.pagesHighlightTool : ''}`}
                onMouseDown={handlePagesMouseDown}
                onMouseUp={handlePagesMouseUp}
                onClick={handlePagesClick}
                onContextMenu={handlePagesContextMenu}
              >
                <PdfPages
                  doc={ready.doc}
                  pages={ready.pages}
                  sizes={ready.sizes}
                  scale={scale}
                  renderScale={zoom.renderScale}
                  scrollAreaRef={scrollAreaRef}
                  linkService={linkService}
                  registerPageEl={registerPageEl}
                  getPageEl={getPageEl}
                  onTextLayer={onTextLayer}
                  onCurrentPageChange={setCurrentPageIndex}
                  renderOverlay={renderOverlay}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {contextMenu && (
        <ViewerContextMenu
          menu={contextMenu}
          hasClipboard={!!clipboardNote}
          hasHighlights={hasHighlights}
          canChangeTarget={!!contextMenu.target && canChange(contextMenu.target)}
          canRemoveTarget={!!contextMenu.target && canRemove(contextMenu.target)}
          onClose={closeMenus}
          onEditNote={(anno) => {
            const r = anno.rects[0];
            if (anno.id === undefined) return;
            setNoteEditor({
              mode: 'edit',
              id: anno.id,
              point: { pageIndex: anno.page_number - 1, x: r?.x1 ?? 40, y: r?.y1 ?? 40 },
              text: anno.comment || '',
            });
          }}
          onCopyAnnotation={copyAnnotation}
          onCutAnnotation={cutAnnotation}
          onRecolor={(anno, color) => anno.id !== undefined && update(anno.id, { color })}
          onDelete={(anno) => anno.id !== undefined && deleteAnnotation(anno.id)}
          onClearHighlights={clearAllHighlights}
          onPaste={pasteNoteAt}
          onAddNote={(point) => setNoteEditor({ mode: 'create', point, text: '' })}
          onCopySelection={(text) => navigator.clipboard?.writeText(text).catch(() => {})}
          onZoomIn={zoom.zoomIn}
          onZoomOut={zoom.zoomOut}
          onFitPage={() => zoom.setFitMode('fit-page')}
        />
      )}
    </div>
  );
};

export default PdfViewer;
