import { useState, useRef, useMemo, useCallback, useEffect, Fragment } from 'react';
import { useNavigate } from 'react-router-dom';
import styles from './HomePage.module.css';
import type { Document, AppTab, SortKey, SortState, Collection, ChatSource } from '../../types';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import { useAuth } from '../../hooks/useAuth';
import { useDocuments, describeApiError } from '../../hooks/useDocuments';
import { useDoiModal } from '../../hooks/useDoiModal';
import { useCollections } from '../../hooks/useCollections';
import { useDocumentAccess } from '../../hooks/useDocumentAccess';
import { useRagStatusPolling } from '../../hooks/useRagStatusPolling';
import { useDocumentSelection } from '../../hooks/useDocumentSelection';
import { sortDocuments, filterDocuments } from '../../utils/documentFilters';
import { canAddToCollection, collectionScope, collectionPath, findCollection, withDocumentCounts } from '../../utils/collections';
import { formatApaCitation, formatApaReferenceList, copyCitation } from '../../utils/citation';
import { getDocumentPaperUrl } from '../../utils/format';
import { documentsApi } from '../../api/documentsApi';
import { markDuplicates } from '../../utils/duplicates';
import { ChatSessionProvider } from '../../context/ChatSessionContext';

import { TabBar } from '../../components/TabBar/TabBar';
import { LeftSidebar } from '../../components/LeftSidebar/LeftSidebar';
import { MainToolbar } from '../../components/MainToolbar/MainToolbar';
import { DocumentTable, DOC_IDS_DRAG_TYPE } from '../../components/DocumentTable/DocumentTable';
import { PdfViewer } from '../../components/PdfViewer/PdfViewer';
import { MetadataPanel } from '../../components/MetadataPanel/MetadataPanel';
import { DoiModal } from '../../components/DoiModal/DoiModal';
import { UploadModal } from '../../components/UploadModal/UploadModal';
import { useAnnotations } from '../../components/PdfViewer/useAnnotations';
import { ChunkInspectorModal } from '../../components/ChunkInspectorModal/ChunkInspectorModal';
import { ShareModal, type ShareTarget } from '../../components/ShareModal/ShareModal';
import { UserMenu } from '../../components/UserMenu/UserMenu';
import { BulkActions, type BulkActionHandlers } from '../../components/BulkActions/BulkActions';
import { FaCheck, FaCircleExclamation, FaChevronRight, FaFolderTree } from 'react-icons/fa6';

const LIBRARY_TAB: AppTab = { id: 'tab-library', title: 'Library', type: 'library', closable: false };

const INCLUDE_SUBCOLLECTIONS_KEY = 'library.includeSubcollections';

/** FR-02: the server rejects PDFs larger than this. */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

function readIncludeSubcollections(): boolean {
  try {
    return window.localStorage.getItem(INCLUDE_SUBCOLLECTIONS_KEY) === '1';
  } catch {
    return false;
  }
}

export function HomePage() {
  const navigate = useNavigate();
  const { user, isAuthenticated, logout } = useAuth();

  // ─── Toast Notifications ──────────────────────────────────────────────────
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const toastTimeoutRef = useRef<number | null>(null);

  const showToast = useCallback((message: string, type: 'success' | 'error' = 'success') => {
    if (toastTimeoutRef.current) window.clearTimeout(toastTimeoutRef.current);
    setToast({ message, type });
    toastTimeoutRef.current = window.setTimeout(() => setToast(null), type === 'error' ? 6000 : 2500);
  }, []);

  useEffect(() => () => {
    if (toastTimeoutRef.current) window.clearTimeout(toastTimeoutRef.current);
  }, []);

  // ─── Extracted Custom Hooks ───────────────────────────────────────────────
  const {
    documents,
    setDocuments,
    isLiveApiConnected,
    apiReachable,
    ollamaConnected,
    isLoadingDocs,
    isCheckingModel,
    loadError,
    reloadDocuments,
    refreshDocument,
    setDocumentRagStatus,
    setDocumentRagStatuses,
    handleDeleteDocument,
    handleRestoreDocument,
    handleUpdateDocument,
    handleDuplicateDocument,
    handleSetDocumentCollection,
    handleAddTagToDocument,
    handleToggleReadStatus,
    handleMarkRead,
    handleTogglePublication,
    handleRetryIndexing,
    handleBulkAction,
    handleRenameTag,
    handleDeleteTag,
    handleFileUpload,
    uploadModalFile,
    isExtractingUpload,
    uploadExtractionFailed,
    isUploading,
    uploadPreviewMeta,
    handleUpdateUploadMeta,
    handleConfirmUpload,
    handleCancelUpload,
  } = useDocuments(showToast);

  const {
    showDoiModal,
    doiInput,
    isLookingUpDoi,
    isSavingDoi,
    doiPreview,
    doiError,
    openDoiModal,
    closeDoiModal,
    setDoiInput,
    handleLookupDoi,
    handleSaveDoiDocument,
  } = useDoiModal(showToast);

  const {
    collections,
    isLoading: isLoadingCollections,
    error: collectionsError,
    createCollection,
    updateCollection,
    deleteCollection,
    refetch: refetchCollections,
  } = useCollections();

  // ─── UI State ─────────────────────────────────────────────────────────────
  const [inspectingDoc, setInspectingDoc] = useState<Document | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [sharedDocIds, setSharedDocIds] = useState<Set<string>>(() => new Set());
  /** Id of the document whose metadata is being edited (null = not editing). */
  const [editingDocId, setEditingDocId] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 780 : false));
  const [rightSidebarCollapsed, setRightSidebarCollapsed] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 920 : false));
  const [activeNavId, setActiveNavId] = useState<string | null>('all');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  /** Zotero's "Show Items from Subcollections" (off by default: only direct members). */
  const [includeSubcollections, setIncludeSubcollections] = useState<boolean>(readIncludeSubcollections);

  useEffect(() => {
    try {
      window.localStorage.setItem(INCLUDE_SUBCOLLECTIONS_KEY, includeSubcollections ? '1' : '0');
    } catch {
      // storage unavailable (private mode): the setting just does not persist
    }
  }, [includeSubcollections]);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ─── Responsive Sidebar Auto-Collapse on Window Resize ────────────────────
  useEffect(() => {
    let prevWidth = window.innerWidth;
    const handleResize = () => {
      const width = window.innerWidth;
      if (width < 780 && prevWidth >= 780) {
        setSidebarCollapsed(true);
      } else if (width >= 780 && prevWidth < 780) {
        setSidebarCollapsed(false);
      }
      if (width < 920 && prevWidth >= 920) {
        setRightSidebarCollapsed(true);
      } else if (width >= 920 && prevWidth < 920) {
        setRightSidebarCollapsed(false);
      }
      prevWidth = width;
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // ─── User Menu ────────────────────────────────────────────────────────────
  const [showUserMenu, setShowUserMenu] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setShowUserMenu(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // ─── Sorting State ────────────────────────────────────────────────────────
  const [sortState, setSortState] = useState<SortState>({ key: 'lastRead', direction: 'desc' });

  // ─── Tab Management ───────────────────────────────────────────────────────
  const [tabs, setTabs] = useState<AppTab[]>([LIBRARY_TAB]);
  const [activeTabId, setActiveTabId] = useState<string>(LIBRARY_TAB.id);
  const [jumpRequest, setJumpRequest] = useState<{ docId: string; page: number; source?: ChatSource; seq: number } | null>(null);

  // ─── Derived State (Memos) ────────────────────────────────────────────────
  // Duplicate Items = same DOI or title (not only copies made with "Duplicate Item")
  const libraryDocuments = useMemo(() => markDuplicates(documents), [documents]);

  const navItemCounts = useMemo(() => {
    const nonTrash = libraryDocuments.filter((d) => !d.inTrash);
    return {
      all: nonTrash.length,
      shared: nonTrash.filter((d) => sharedDocIds.has(d.id)).length,
      recent: nonTrash.filter((d) => Boolean(d.lastRead)).length,
      publications: nonTrash.filter((d) => d.isPublication && !sharedDocIds.has(d.id)).length,
      duplicates: nonTrash.filter((d) => d.isDuplicate).length,
      unfiled: nonTrash.filter((d) => !d.collectionId).length,
      trash: libraryDocuments.filter((d) => d.inTrash).length,
    };
  }, [libraryDocuments, sharedDocIds]);

  useEffect(() => {
    if (!apiReachable) return;
    let cancelled = false;
    documentsApi
      .getSharedWithMe()
      .then((docs) => {
        if (!cancelled) setSharedDocIds(new Set(docs.map((d) => d.id)));
      })
      .catch(() => {
        // non-critical; shared count stays empty if offline
      });
    return () => {
      cancelled = true;
    };
  }, [apiReachable, documents.length, activeNavId]);

  // Collections with live document counts, matched by collection id, using the same
  // membership rule as the document list (direct only, or including subcollections).
  const collectionsWithCounts = useMemo(
    () => withDocumentCounts(collections, documents, includeSubcollections),
    [documents, collections, includeSubcollections]
  );

  const selectedCollectionPath = useMemo(
    () => (selectedCollectionId ? collectionPath(collections, selectedCollectionId) : []),
    [collections, selectedCollectionId]
  );

  const selectedCollection = selectedCollectionPath[selectedCollectionPath.length - 1] ?? null;
  const canAddToSelected = canAddToCollection(selectedCollection);

  const selectedCollectionScope = useMemo(
    () => collectionScope(collections, selectedCollectionId, includeSubcollections),
    [collections, selectedCollectionId, includeSubcollections]
  );

  const availableTags = useMemo(() => {
    const tagSet = new Set<string>();
    documents.forEach((d) => {
      d.metadata.tags?.forEach((t) => { if (t?.trim()) tagSet.add(t.trim()); });
    });
    return Array.from(tagSet);
  }, [documents]);

  const processedDocuments = useMemo(() => {
    const filtered = filterDocuments(libraryDocuments, searchQuery, activeNavId, selectedCollectionScope, selectedTag, sharedDocIds);
    return sortDocuments(filtered, sortState.key, sortState.direction);
  }, [libraryDocuments, searchQuery, activeNavId, selectedCollectionScope, selectedTag, sharedDocIds, sortState]);

  // ─── Selection (single + multi) ───────────────────────────────────────────
  // Only an explicit user selection counts; there is no "first row" fallback.
  const visibleIds = useMemo(() => processedDocuments.map((d) => d.id), [processedDocuments]);
  const {
    selectedIds,
    visibleSelectedIds,
    visibleSelectedSet,
    selectRow,
    selectOnly,
    toggleRow,
    selectAllVisible,
    clearSelection,
  } = useDocumentSelection(visibleIds);

  /** The single selected document (any visibility), used by the generic PDF tab. */
  const selectedDoc = useMemo(
    () => (selectedIds.length === 1 ? documents.find((d) => d.id === selectedIds[0]) ?? null : null),
    [documents, selectedIds]
  );
  /** The single selected document among the visible rows (drives the metadata panel). */
  const visibleSoleDoc = useMemo(
    () => (visibleSelectedIds.length === 1 ? documents.find((d) => d.id === visibleSelectedIds[0]) ?? null : null),
    [documents, visibleSelectedIds]
  );
  const visibleSelectedDocs = useMemo(
    () => processedDocuments.filter((d) => visibleSelectedSet.has(d.id)),
    [processedDocuments, visibleSelectedSet]
  );

  const activeTab = useMemo(() => tabs.find((t) => t.id === activeTabId) ?? tabs[0], [tabs, activeTabId]);
  const isLibraryView = activeTab?.type === 'library';

  const activePdfDoc = useMemo(() => {
    if (activeTab?.type === 'pdf' && activeTab.documentId) {
      return documents.find((d) => d.id === activeTab.documentId) ?? null;
    }
    // A generic viewer tab never mirrors a document that already has its own tab.
    if (selectedDoc && tabs.some((t) => t.documentId === selectedDoc.id)) return null;
    return selectedDoc;
  }, [activeTab, selectedDoc, documents, tabs]);

  /** Generic viewer tab whose selected document is open in its own tab (shown instead). */
  const selectedDocTab = useMemo(
    () => (selectedDoc ? tabs.find((t) => t.documentId === selectedDoc.id) ?? null : null),
    [selectedDoc, tabs]
  );

  /** Document shown in the metadata panel. */
  const panelDoc = isLibraryView ? visibleSoleDoc : activePdfDoc;
  // One list for both: whenever the viewer is shown, the panel shows the same document.
  // The viewer shows annotation errors itself; in the library they appear as a toast.
  const annotationsState = useAnnotations(panelDoc?.id ?? '', (message) => {
    if (!isLibraryView) return false;
    showToast(message, 'error');
    return true;
  }, (id) => void refreshDocument(id).catch(() => undefined));
  const isMultiSelection = isLibraryView && visibleSelectedIds.length > 1;
  const isTrashView = activeNavId === 'trash';

  // ─── Live rag_status polling for visible documents ────────────────────────
  const visibleDocuments = useMemo(() => {
    if (isLibraryView) return processedDocuments;
    return activePdfDoc ? [activePdfDoc] : [];
  }, [isLibraryView, processedDocuments, activePdfDoc]);
  useRagStatusPolling(visibleDocuments, refreshDocument, setDocumentRagStatuses);

  // Load full detail (user_permission, domains, extra, ...) for documents being viewed,
  // since the list endpoint omits those fields. One request per id at a time; after a
  // failure, or when a library reload drops the detail, it is requested again.
  const detailRequestedRef = useRef(new Set<string>());
  const panelDocId = panelDoc?.id ?? null;
  const activePdfDocId = activePdfDoc?.id ?? null;
  const panelDocHasDetail = Boolean(panelDoc?.userPermission);
  const activePdfDocHasDetail = Boolean(activePdfDoc?.userPermission);
  useEffect(() => {
    [panelDoc, activePdfDoc].forEach((doc) => {
      if (!doc || doc.userPermission || detailRequestedRef.current.has(doc.id)) return;
      const id = doc.id;
      detailRequestedRef.current.add(id);
      refreshDocument(id)
        .catch((err) => console.warn('Failed to load document detail:', err))
        .finally(() => detailRequestedRef.current.delete(id));
    });
    // Only re-run when a different document is shown or its detail is lost, not on every update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelDocId, activePdfDocId, panelDocHasDetail, activePdfDocHasDetail, refreshDocument]);

  /**
   * Opens the edit form once the full detail is there. The list leaves out some fields (domains,
   * abstract, ...): an early form would show them empty, and adding a domain would drop the saved ones.
   */
  const startEditing = useCallback(async (doc: Document) => {
    if (!doc.userPermission) {
      try {
        await refreshDocument(doc.id);
      } catch (err) {
        showToast(describeApiError(err, 'Could not load the details to edit'), 'error');
        return;
      }
    }
    setEditingDocId(doc.id);
  }, [refreshDocument, showToast]);

  // ─── Tab Handlers ─────────────────────────────────────────────────────────
  const activateTab = useCallback((tab: AppTab) => {
    setActiveTabId(tab.id);
    if (tab.type === 'pdf' && tab.documentId) {
      selectOnly(tab.documentId);
    }
  }, [selectOnly]);

  const handleSelectTab = useCallback((id: string) => {
    const targetTab = tabs.find((t) => t.id === id);
    if (targetTab) activateTab(targetTab);
  }, [tabs, activateTab]);

  const handleCloseTab = useCallback((idToClose: string) => {
    const closedIdx = tabs.findIndex((t) => t.id === idToClose);
    if (closedIdx === -1) return;
    const remaining = tabs.filter((t) => t.id !== idToClose);
    const nextTabs = remaining.length === 0 ? [LIBRARY_TAB] : remaining;
    setTabs(nextTabs);
    if (activeTabId === idToClose) {
      // Browser-like: the neighbour to the right takes over, else the one to the left.
      activateTab(nextTabs[Math.min(closedIdx, nextTabs.length - 1)]);
    }
  }, [tabs, activeTabId, activateTab]);

  const handleNewTab = useCallback(() => {
    const newId = `tab-${Date.now()}`;
    setTabs((prev) => [...prev, { id: newId, title: `Document ${prev.length + 1}`, type: 'pdf', closable: true }]);
    setActiveTabId(newId);
  }, []);

  const handleSwitchTabByIndex = useCallback((index: number) => {
    if (tabs.length === 0) return;
    const target = tabs[Math.min(index, tabs.length - 1)];
    if (target) activateTab(target);
  }, [tabs, activateTab]);

  // Tab titles follow renames made in the metadata panel.
  const displayTabs = useMemo(
    () =>
      tabs.map((t) => {
        const d = t.documentId ? documents.find((x) => x.id === t.documentId) : undefined;
        return d ? { ...t, title: d.metadata.shortTitle || d.title } : t;
      }),
    [tabs, documents],
  );

  const handleFocusSearch = useCallback(() => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, []);

  // ─── Document Handlers ────────────────────────────────────────────────────
  const handleOpenPdf = useCallback((doc: Document, opts?: { collapseSidebars?: boolean }) => {
    selectOnly(doc.id);
    void handleMarkRead(doc);
    if (!doc.file) {
      const paperUrl = getDocumentPaperUrl(doc);
      if (paperUrl) {
        window.open(paperUrl, '_blank', 'noopener,noreferrer');
        return;
      }
    }
    // Auto-collapse library and metadata panels when opening a document from the library.
    if (opts?.collapseSidebars !== false) {
      setSidebarCollapsed(true);
      setRightSidebarCollapsed(true);
    }
    // A document already open in a tab is focused there, never opened twice.
    const existing = tabs.find((t) => t.documentId === doc.id);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const tabId = `pdf-${doc.id}`;
    setTabs((prev) => {
      if (prev.some((t) => t.id === tabId || t.documentId === doc.id)) return prev;
      return [...prev, { id: tabId, title: doc.metadata.shortTitle || doc.title, type: 'pdf', documentId: doc.id, closable: true }];
    });
    setActiveTabId(tabId);
  }, [selectOnly, handleMarkRead, tabs]);

  const handleFindFullText = useCallback(async (doc: Document) => {
    showToast(`Searching for full-text PDF for "${doc.title}"...`);
    try {
      await documentsApi.findFullText(doc.id);
      await refreshDocument(doc.id);
      showToast('Full-text PDF downloaded and attached');
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
        // The server keeps searching after the browser stops waiting and attaches the PDF if it finds one.
        showToast('The search is taking long and continues on the server; the PDF will appear here if one is found.');
        [30_000, 90_000].forEach((wait) => {
          window.setTimeout(() => void refreshDocument(doc.id).catch(() => undefined), wait);
        });
        return;
      }
      showToast(describeApiError(err, 'Could not find an open-access PDF for this document.'), 'error');
    }
  }, [refreshDocument, showToast]);

  const handleCopyCitation = useCallback((doc: Document) => {
    copyCitation(formatApaCitation(doc)).then(
      () => showToast('APA citation copied'),
      () => showToast('Could not copy the citation: the browser blocked clipboard access', 'error')
    );
  }, [showToast]);

  /** Trash a document, or permanently delete it (after confirmation) if already in Trash. */
  const requestDeleteDocument = useCallback(async (doc: Document) => {
    if (doc.inTrash) {
      const ok = window.confirm(`Permanently delete "${doc.title}"? This removes the PDF and its AI index and cannot be undone.`);
      if (!ok) return;
    }
    if (selectedIds.includes(doc.id)) clearSelection();
    // Close any open viewer tab for a document that is leaving the library.
    const tabId = `pdf-${doc.id}`;
    if (tabs.some((t) => t.id === tabId)) handleCloseTab(tabId);
    await handleDeleteDocument(doc);
  }, [selectedIds, clearSelection, tabs, handleCloseTab, handleDeleteDocument]);

  /** Close viewer tabs of documents that are about to be deleted permanently. */
  const closeTabsForDocuments = useCallback((ids: string[]) => {
    const gone = new Set(ids);
    const remaining = tabs.filter((t) => !(t.documentId && gone.has(t.documentId)));
    if (remaining.length === tabs.length) return;
    const nextTabs = remaining.length === 0 ? [LIBRARY_TAB] : remaining;
    setTabs(nextTabs);
    if (!nextTabs.some((t) => t.id === activeTabId)) setActiveTabId(LIBRARY_TAB.id);
  }, [tabs, activeTabId]);

  // ─── Bulk actions on the visible multi-selection ──────────────────────────
  const getAccess = useDocumentAccess();
  const bulkActionHandlers = useMemo<BulkActionHandlers>(() => {
    const ids = visibleSelectedIds;
    const count = ids.length;
    // Trash and delete are owner-only: the server refuses other people's papers, so their tabs stay open.
    const ownedIds = visibleSelectedDocs.filter((d) => getAccess(d).isOwner).map((d) => d.id);
    return {
      onMove: (collectionId, collectionName) => {
        void handleBulkAction('move', ids, { collectionId, collectionName });
      },
      onRemoveFromCollection: () => {
        const filed = visibleSelectedDocs.filter((d) => d.collectionId).map((d) => d.id);
        if (filed.length === 0) {
          showToast('None of the selected documents is in a collection');
          return;
        }
        void handleBulkAction('remove_from_collection', filed);
      },
      onAddTag: () => {
        const tag = window.prompt(`Enter a tag to add to ${count} documents:`);
        if (tag && tag.trim()) void handleBulkAction('add_tag', ids, { tag: tag.trim() });
      },
      onTrash: () => {
        clearSelection();
        closeTabsForDocuments(ownedIds);
        void handleBulkAction('trash', ids);
      },
      onRestore: () => {
        clearSelection();
        void handleBulkAction('restore', ids);
      },
      onDeletePermanently: () => {
        const ok = window.confirm(
          `Permanently delete ${count} document${count === 1 ? '' : 's'}? This removes their PDFs and AI indexes and cannot be undone.`
        );
        if (!ok) return;
        closeTabsForDocuments(ownedIds);
        clearSelection();
        void handleBulkAction('delete', ids);
      },
      onCopyCitations: () => {
        copyCitation(formatApaReferenceList(visibleSelectedDocs)).then(
          () => showToast(`${count} APA citations copied (sorted as a reference list)`),
          () => showToast('Could not copy the citations: the browser blocked clipboard access', 'error')
        );
      },
      onClearSelection: clearSelection,
    };
  }, [visibleSelectedIds, visibleSelectedDocs, getAccess, handleBulkAction, showToast, closeTabsForDocuments, clearSelection]);

  /** Delete/Backspace: one document keeps the single-item rules; several ask first. */
  const handleDeleteSelectedDocument = useCallback(() => {
    if (visibleSelectedIds.length === 0) return;
    if (visibleSelectedIds.length === 1) {
      if (!visibleSoleDoc) return;
      // As in the row menu: only the owner may trash or delete it (and its tab stays open).
      if (!getAccess(visibleSoleDoc).isOwner) {
        showToast('Only the owner can move this document to Trash', 'error');
        return;
      }
      void requestDeleteDocument(visibleSoleDoc);
      return;
    }
    if (isTrashView) {
      bulkActionHandlers.onDeletePermanently();
      return;
    }
    const count = visibleSelectedIds.length;
    if (window.confirm(`Move ${count} documents to Trash?`)) bulkActionHandlers.onTrash();
  }, [visibleSelectedIds, visibleSoleDoc, getAccess, showToast, isTrashView, requestDeleteDocument, bulkActionHandlers]);

  const handleAddFromOption = useCallback((type: 'DOI' | 'Upload PDF') => {
    if (type === 'Upload PDF') { fileInputRef.current?.click(); return; }
    if (type === 'DOI') { openDoiModal(); }
  }, [openDoiModal]);

  const handleToggleSort = useCallback((key: SortKey) => {
    setSortState((prev) => ({
      key,
      direction: prev.key === key ? (prev.direction === 'asc' ? 'desc' : 'asc') : 'asc',
    }));
  }, []);

  const handleLogout = useCallback(() => {
    setShowUserMenu(false);
    logout();
    navigate('/login');
  }, [logout, navigate]);

  const userInitials = useMemo(() => {
    if (!user?.name) return 'U';
    return user.name.split(' ').map((n) => n[0]).slice(0, 2).join('').toUpperCase();
  }, [user]);

  // ─── Keyboard Shortcuts ───────────────────────────────────────────────────
  useKeyboardShortcuts({
    onSwitchTabByIndex: handleSwitchTabByIndex,
    onFocusSearch: handleFocusSearch,
    onCreateNewDocument: () => fileInputRef.current?.click(),
    onDeleteSelectedDocument: handleDeleteSelectedDocument,
    isLibraryViewActive: isLibraryView,
    hasExplicitSelection: visibleSelectedIds.length > 0,
  });

  // ─── Collection Handlers ──────────────────────────────────────────────────
  const handleCreateCollection = useCallback(
    async (name: string, color?: string, parentId?: string | null) => {
      // Errors propagate to the modal, which shows them next to the form.
      await createCollection({ name, color, parentId });
      showToast(`Collection "${name}" created`);
    },
    [createCollection, showToast]
  );

  // ─── Left sidebar right-click actions ─────────────────────────────────────
  const handleRenameCollection = useCallback(async (col: Collection, name: string) => {
    try {
      await updateCollection(col.id, { name });
      // The document list shows the collection name in "Document Groups"
      setDocuments((prev) =>
        prev.map((d) =>
          d.collectionId === col.id ? { ...d, metadata: { ...d.metadata, documentGroups: [name] } } : d
        )
      );
      showToast(`Renamed collection to "${name}"`);
    } catch (err) {
      showToast(describeApiError(err, `Could not rename "${col.name}"`), 'error');
    }
  }, [updateCollection, setDocuments, showToast]);

  const handleRecolorCollection = useCallback(async (col: Collection, color: string) => {
    try {
      await updateCollection(col.id, { color });
    } catch (err) {
      showToast(describeApiError(err, `Could not change the color of "${col.name}"`), 'error');
    }
  }, [updateCollection, showToast]);

  const handleDeleteCollection = useCallback(async (col: Collection) => {
    const filed = documents.filter((d) => d.collectionId === col.id).length;
    const children = col.children?.length ?? 0;
    const effects = [
      filed > 0 ? `its ${filed} document${filed === 1 ? '' : 's'} become unfiled (they are not deleted)` : '',
      children > 0 ? `its ${children} subcollection${children === 1 ? '' : 's'} move to the top level` : '',
    ].filter(Boolean);
    const ok = window.confirm(
      `Delete the collection "${col.name}"?${effects.length ? `\n\n${effects.join('; ')}.` : ''}`
    );
    if (!ok) return;
    try {
      await deleteCollection(col.id);
      setDocuments((prev) =>
        prev.map((d) =>
          d.collectionId === col.id ? { ...d, collectionId: null, metadata: { ...d.metadata, documentGroups: [] } } : d
        )
      );
      if (selectedCollectionId === col.id) {
        setSelectedCollectionId(null);
        setActiveNavId('all');
      }
      showToast(`Deleted collection "${col.name}"`);
    } catch (err) {
      showToast(describeApiError(err, `Could not delete "${col.name}"`), 'error');
    }
  }, [documents, deleteCollection, setDocuments, selectedCollectionId, showToast]);

  const handleSidebarRenameTag = useCallback(async (oldTag: string, newTag: string) => {
    const changed = await handleRenameTag(oldTag, newTag);
    if (changed && selectedTag === oldTag) setSelectedTag(newTag);
  }, [handleRenameTag, selectedTag]);

  const handleSidebarDeleteTag = useCallback(async (tag: string) => {
    const n = documents.filter((d) => d.metadata.tags?.includes(tag)).length;
    if (!window.confirm(`Remove the tag "${tag}" from ${n} document${n === 1 ? '' : 's'}? The documents themselves are kept.`)) return;
    const changed = await handleDeleteTag(tag);
    if (changed && selectedTag === tag) {
      setSelectedTag(null);
      setActiveNavId('all');
    }
  }, [documents, handleDeleteTag, selectedTag]);

  const handleEmptyTrash = useCallback(async () => {
    // The Trash also lists shared papers their owners trashed; only the owner may delete those.
    const trashed = documents.filter((d) => d.inTrash);
    const ids = trashed.filter((d) => getAccess(d).isOwner).map((d) => d.id);
    if (ids.length === 0) {
      if (trashed.length > 0) showToast('The Trash only holds papers shared with you; only their owners can delete them', 'error');
      return;
    }
    const others = trashed.length - ids.length;
    const ok = window.confirm(
      `Permanently delete ${others > 0 ? 'your' : 'all'} ${ids.length} document${ids.length === 1 ? '' : 's'} in the Trash? This removes their PDFs and AI indexes and cannot be undone.` +
        (others > 0 ? `\n\n${others} shared with you stay${others === 1 ? 's' : ''}: only the owner can delete ${others === 1 ? 'it' : 'them'}.` : '')
    );
    if (!ok) return;
    closeTabsForDocuments(ids);
    clearSelection();
    await handleBulkAction('delete', ids);
  }, [documents, getAccess, showToast, closeTabsForDocuments, clearSelection, handleBulkAction]);

  const handleAddToCollection = useCallback(
    (docId: string, colId: string | null, colName: string | null) => {
      void handleSetDocumentCollection(docId, colId, colName);
    },
    [handleSetDocumentCollection]
  );

  /** One dropped document the user does not own: say so instead of a refused request.
   *  (Several go through the bulk action, which reports the ones the server refuses.) */
  const refuseMoveOfOthers = useCallback((ids: string[]) => {
    const doc = ids.length === 1 ? documents.find((d) => d.id === ids[0]) : undefined;
    if (!doc || getAccess(doc).isOwner) return false;
    showToast('Only the owner can move this document to another collection', 'error');
    return true;
  }, [documents, getAccess, showToast]);

  const handleDropDocsOnCollection = useCallback(
    (docIds: string[], colId: string, colName: string) => {
      if (!canAddToCollection(findCollection(collections, colId))) {
        showToast(`You cannot add documents to "${colName}"`, 'error');
        return;
      }
      // Documents already filed in the target collection need no request.
      const moving = docIds.filter((id) => documents.find((d) => d.id === id)?.collectionId !== colId);
      if (moving.length === 0) {
        showToast(docIds.length === 1 ? `Already in "${colName}"` : `All ${docIds.length} documents are already in "${colName}"`);
        return;
      }
      if (refuseMoveOfOthers(moving)) return;
      if (moving.length === 1) void handleSetDocumentCollection(moving[0], colId, colName);
      else void handleBulkAction('move', moving, { collectionId: colId, collectionName: colName });
    },
    [collections, documents, refuseMoveOfOthers, handleSetDocumentCollection, handleBulkAction, showToast]
  );

  /** Dropped on "Unfiled Items": take the documents out of their collection. */
  const handleDropDocsOnUnfiled = useCallback(
    (docIds: string[]) => {
      const filed = docIds.filter((id) => documents.find((d) => d.id === id)?.collectionId);
      if (filed.length === 0) {
        showToast(docIds.length === 1 ? 'This document is not in a collection' : 'None of these documents is in a collection');
        return;
      }
      if (refuseMoveOfOthers(filed)) return;
      if (filed.length === 1) void handleSetDocumentCollection(filed[0], null, null);
      else void handleBulkAction('remove_from_collection', filed);
    },
    [documents, refuseMoveOfOthers, handleSetDocumentCollection, handleBulkAction, showToast]
  );

  const handleAddTagPrompt = useCallback(
    (doc: Document) => {
      selectOnly(doc.id);
      const tagName = window.prompt(`Enter a new tag for "${doc.title}":`);
      if (tagName && tagName.trim()) {
        void handleAddTagToDocument(doc.id, tagName.trim());
      }
    },
    [handleAddTagToDocument, selectOnly]
  );

  const handlePickFile = useCallback((files: FileList | null | undefined) => {
    const file = files?.[0];
    if (!file) return;
    if (uploadModalFile) {
      // Never swap the file under an import that is being reviewed or uploaded.
      showToast('Finish or cancel the current import first', 'error');
      return;
    }
    if (!(file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) {
      showToast('Only PDF files can be imported', 'error');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      showToast(`"${file.name}" is larger than the 50 MB limit`, 'error');
      return;
    }
    if (files && files.length > 1) {
      showToast(`One PDF is imported at a time; importing "${file.name}"`);
    }
    void handleFileUpload(file);
  }, [handleFileUpload, showToast, uploadModalFile]);

  // Why the table is empty, in the user's terms.
  const tableEmptyMessage = useMemo(() => {
    if (isLoadingDocs && documents.length === 0) return 'Loading library…';
    if (loadError && documents.length === 0) return 'Could not load your library. Use Retry above once the server is reachable.';
    if (searchQuery.trim()) return `No documents match "${searchQuery.trim()}".`;
    if (isTrashView) return 'Trash is empty.';
    if (selectedTag) return `No documents are tagged "${selectedTag}".`;
    if (selectedCollectionId) {
      const empty = includeSubcollections
        ? 'This collection and its subcollections are empty.'
        : 'No documents are filed directly in this collection.';
      return canAddToSelected ? `${empty} Drag documents onto the folder to add them.` : empty;
    }
    if (navItemCounts.all === 0) {
      return 'Your library is empty. Use Add → Upload PDF File, drop a PDF here, or add a paper from its DOI.';
    }
    return 'No documents in this view.';
  }, [isLoadingDocs, loadError, documents.length, searchQuery, isTrashView, selectedTag, selectedCollectionId, canAddToSelected, includeSubcollections, navItemCounts.all]);

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <ChatSessionProvider
      namespace={user?.id ?? 'anonymous'}
      setRagStatus={setDocumentRagStatus}
      refreshDocument={refreshDocument}
    >
      <div
        className={styles.appContainer}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          handlePickFile(e.dataTransfer.files);
        }}
      >
        {/* 1. Tab Bar + User Menu */}
        <div className={styles.topBarWrapper}>
          <div className={styles.tabBarContainer}>
            <TabBar
              tabs={displayTabs}
              activeTabId={activeTabId}
              onSelectTab={handleSelectTab}
              onCloseTab={handleCloseTab}
              onNewTab={handleNewTab}
            />
          </div>

          <UserMenu
            user={user}
            isAuthenticated={isAuthenticated}
            isLiveApiConnected={isLiveApiConnected}
            apiReachable={apiReachable}
            ollamaConnected={ollamaConnected}
            isLoadingDocs={isLoadingDocs || isCheckingModel}
            showMenu={showUserMenu}
            userInitials={userInitials}
            menuRef={userMenuRef}
            onToggleMenu={() => setShowUserMenu((prev) => !prev)}
            onNavigate={navigate}
            onLogout={handleLogout}
          />
        </div>

        {loadError && (
          <div className={styles.offlineBanner} role="alert">
            <FaCircleExclamation aria-hidden="true" />
            <span>{loadError.replace(/\.$/, '')}. Showing no documents until the server is reachable.</span>
            <button type="button" className={styles.offlineRetryBtn} onClick={() => { reloadDocuments(); refetchCollections(); }} disabled={isLoadingDocs}>
              {isLoadingDocs ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}

        {/* 2. 3-Column Main Layout */}
        <div className={styles.mainLayout}>
          <LeftSidebar
            collapsed={sidebarCollapsed}
            onToggleCollapse={() => setSidebarCollapsed((prev) => !prev)}
            activeNavId={activeNavId}
            onSelectNav={(id) => {
              if (id !== activeNavId) clearSelection();
              setActiveNavId(id);
              setSelectedCollectionId(null);
              setSelectedTag(null);
              setActiveTabId(LIBRARY_TAB.id);
            }}
            collections={collectionsWithCounts}
            selectedCollectionId={selectedCollectionId}
            onSelectCollection={(colId) => {
              if (colId !== selectedCollectionId) clearSelection();
              setSelectedCollectionId(colId);
              setSelectedTag(null);
              setActiveNavId(colId ? null : 'all');
              setActiveTabId(LIBRARY_TAB.id);
            }}
            onCreateCollection={handleCreateCollection}
            onRenameCollection={(col, name) => void handleRenameCollection(col, name)}
            onRecolorCollection={(col, color) => void handleRecolorCollection(col, color)}
            onShareCollection={(col) => setShareTarget({ kind: 'collection', id: col.id, title: col.name })}
            onDeleteCollection={(col) => void handleDeleteCollection(col)}
            onRenameTag={(oldTag, newTag) => void handleSidebarRenameTag(oldTag, newTag)}
            onDeleteTag={(tag) => void handleSidebarDeleteTag(tag)}
            onEmptyTrash={() => void handleEmptyTrash()}
            collectionsError={collectionsError}
            isLoadingCollections={isLoadingCollections}
            onRetryCollections={refetchCollections}
            onDropDocsOnCollection={handleDropDocsOnCollection}
            onDropDocsOnUnfiled={handleDropDocsOnUnfiled}
            includeSubcollections={includeSubcollections}
            onToggleIncludeSubcollections={() => setIncludeSubcollections((v) => !v)}
            tags={availableTags}
            selectedTag={selectedTag}
            onSelectTag={(tag) => {
              if (tag !== selectedTag) clearSelection();
              setSelectedTag(tag);
              setSelectedCollectionId(null);
              setActiveNavId(tag ? null : 'all');
              setActiveTabId(LIBRARY_TAB.id);
            }}
            navItemCounts={navItemCounts}
            documents={documents}
            selectedDocId={visibleSoleDoc?.id ?? null}
            onSelectDoc={(id) => {
              selectOnly(id);
              setActiveTabId(LIBRARY_TAB.id);
            }}
          />

          <main className={styles.centerPane}>
            {isLibraryView ? (
              <>
                <MainToolbar
                  searchRef={searchInputRef}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  onAddFromOption={handleAddFromOption}
                />
                {selectedCollectionPath.length > 0 && (
                  <nav className={styles.collectionPath} aria-label="Collection path">
                    <FaFolderTree aria-hidden="true" className={styles.collectionPathIcon} />
                    {selectedCollectionPath.map((c, i) => {
                      const last = i === selectedCollectionPath.length - 1;
                      return (
                        <Fragment key={c.id}>
                          {i > 0 && <FaChevronRight aria-hidden="true" className={styles.collectionPathSep} />}
                          {last ? (
                            <span className={styles.collectionPathCurrent} aria-current="page">{c.name}</span>
                          ) : (
                            <button
                              type="button"
                              className={styles.collectionPathLink}
                              onClick={() => {
                                clearSelection();
                                setSelectedCollectionId(c.id);
                              }}
                              onDragOver={(e) => {
                                if (e.dataTransfer.types.includes(DOC_IDS_DRAG_TYPE)) e.preventDefault();
                              }}
                              onDrop={(e) => {
                                e.preventDefault();
                                const raw = e.dataTransfer.getData(DOC_IDS_DRAG_TYPE);
                                try {
                                  const ids = (JSON.parse(raw) as unknown[]).map(String);
                                  if (ids.length) handleDropDocsOnCollection(ids, c.id, c.name);
                                } catch {
                                  /* not a document drag */
                                }
                              }}
                              title={`Open "${c.name}" (or drop documents here to move them)`}
                            >
                              {c.name}
                            </button>
                          )}
                        </Fragment>
                      );
                    })}
                    {includeSubcollections && (
                      <span className={styles.collectionPathHint}>including subcollections</span>
                    )}
                  </nav>
                )}
                {isMultiSelection && (
                  <BulkActions
                    variant="bar"
                    count={visibleSelectedIds.length}
                    isTrashView={isTrashView}
                    anyInCollection={visibleSelectedDocs.some((d) => Boolean(d.collectionId))}
                    collections={collections}
                    handlers={bulkActionHandlers}
                  />
                )}
                <DocumentTable
                  documents={processedDocuments}
                  selectedIds={visibleSelectedSet}
                  onRowSelect={selectRow}
                  onToggleRow={toggleRow}
                  onSelectAllVisible={selectAllVisible}
                  onClearSelection={clearSelection}
                  bulkActions={bulkActionHandlers}
                  onOpenPdf={handleOpenPdf}
                  onRestoreDoc={(id) => void handleRestoreDocument(id)}
                  onEditDoc={(doc) => {
                    selectOnly(doc.id);
                    void startEditing(doc);
                  }}
                  onDuplicateDoc={(doc) => {
                    void handleDuplicateDocument(doc).then((cloned) => {
                      if (cloned) selectOnly(cloned.id);
                    });
                  }}
                  onToggleReadStatus={(doc) => void handleToggleReadStatus(doc)}
                  onTogglePublication={(doc) => void handleTogglePublication(doc)}
                  onTrashDoc={(doc) => void requestDeleteDocument(doc)}
                  onCopyCitation={handleCopyCitation}
                  collections={collections}
                  onAddToCollection={handleAddToCollection}
                  onAddTag={handleAddTagPrompt}
                  onInspectChunks={setInspectingDoc}
                  onRetryIndexing={(doc) => void handleRetryIndexing(doc)}
                  onFindFullText={(doc) => void handleFindFullText(doc)}
                  onShareDoc={(doc) => setShareTarget({ kind: 'document', id: doc.id, title: doc.title })}
                  isTrashView={isTrashView}
                  isLoading={isLoadingDocs && documents.length === 0}
                  emptyMessage={tableEmptyMessage}
                  sortState={sortState}
                  onToggleSort={handleToggleSort}
                />
              </>
            ) : activePdfDoc ? (
              <PdfViewer
                document={activePdfDoc}
                annotationsState={annotationsState}
                onFileAttached={refreshDocument}
                onInspectChunks={setInspectingDoc}
                jumpRequest={jumpRequest && jumpRequest.docId === activePdfDoc.id ? jumpRequest : null}
              />
            ) : selectedDocTab ? (
              <div className={styles.emptyViewer}>
                <span>
                  <strong>{selectedDocTab.title}</strong> is already open in its own tab.{' '}
                  <button type="button" className={styles.viewerLinkBtn} onClick={() => activateTab(selectedDocTab)}>
                    Go to tab
                  </button>
                </span>
              </div>
            ) : (
              <div className={styles.emptyViewer}>
                Double-click a document in the Library to view it here.
              </div>
            )}
          </main>

          <MetadataPanel
            document={panelDoc}
            annotationsState={annotationsState}
            isEditing={Boolean(panelDoc && editingDocId === panelDoc.id)}
            onToggleEdit={(editing) => {
              if (editing && panelDoc) void startEditing(panelDoc);
              else setEditingDocId(null);
            }}
            onUpdateDocument={handleUpdateDocument}
            collections={collections}
            onSetCollection={handleAddToCollection}
            onInspectChunks={setInspectingDoc}
            onShareDocument={(doc) => setShareTarget({ kind: 'document', id: doc.id, title: doc.title })}
            onJumpToPage={(doc, page, source) => {
              if (!doc.file) return;
              handleOpenPdf(doc, { collapseSidebars: false });
              setJumpRequest((prev) => ({ docId: doc.id, page, source, seq: (prev?.seq ?? 0) + 1 }));
            }}
            collapsed={rightSidebarCollapsed}
            onToggleCollapse={() => setRightSidebarCollapsed((prev) => !prev)}
            selectionSummary={
              isMultiSelection ? (
                <BulkActions
                  variant="panel"
                  count={visibleSelectedIds.length}
                  isTrashView={isTrashView}
                  anyInCollection={visibleSelectedDocs.some((d) => Boolean(d.collectionId))}
                  collections={collections}
                  handlers={bulkActionHandlers}
                  titles={visibleSelectedDocs.map((d) => d.title)}
                />
              ) : undefined
            }
          />
        </div>

        {/* Hidden File Input */}
        <input
          ref={fileInputRef}
          type="file"
          accept="application/pdf"
          style={{ display: 'none' }}
          aria-hidden="true"
          tabIndex={-1}
          onChange={(e) => {
            handlePickFile(e.target.files);
            if (fileInputRef.current) fileInputRef.current.value = '';
          }}
        />

        <DoiModal
          isOpen={showDoiModal}
          doiInput={doiInput}
          isLookingUpDoi={isLookingUpDoi}
          isSaving={isSavingDoi}
          doiPreview={doiPreview}
          error={doiError}
          onInputChange={setDoiInput}
          onLookup={() => void handleLookupDoi()}
          onSave={() =>
            // Filed like an upload: in the open collection when papers can be added to it.
            void handleSaveDoiDocument((doc) => {
              setDocuments((prev) => [doc, ...prev]);
              selectOnly(doc.id);
              if (selectedCollection && !canAddToSelected) {
                showToast(`Added to your library. You cannot add documents to "${selectedCollection.name}".`);
              }
            }, canAddToSelected ? selectedCollectionId : null)
          }
          onClose={closeDoiModal}
        />

        <UploadModal
          isOpen={Boolean(uploadModalFile)}
          file={uploadModalFile}
          isExtracting={isExtractingUpload}
          extractionFailed={uploadExtractionFailed}
          isUploading={isUploading}
          metadata={uploadPreviewMeta}
          onMetadataChange={handleUpdateUploadMeta}
          onConfirm={(overrides) => {
            // A paper cannot be filed in a collection that is only shared for viewing or commenting.
            void handleConfirmUpload(overrides, canAddToSelected ? selectedCollectionId : null).then((doc) => {
              if (!doc) return;
              handleOpenPdf(doc);
              if (selectedCollection && !canAddToSelected) {
                showToast(`Added to your library. You cannot add documents to "${selectedCollection.name}".`);
              }
            });
          }}
          onClose={handleCancelUpload}
        />

        <ChunkInspectorModal
          isOpen={Boolean(inspectingDoc)}
          document={inspectingDoc}
          onClose={() => setInspectingDoc(null)}
        />

        <ShareModal
          isOpen={Boolean(shareTarget)}
          target={shareTarget}
          onClose={() => setShareTarget(null)}
          onNotify={showToast}
        />

        {/* Toast Notification (live region always mounted so screen readers announce changes) */}
        <div role="status" aria-live="polite" className={styles.toastRegion}>
          {toast && (
            <div className={`${styles.toastNotification} ${toast.type === 'error' ? styles.toastError : ''}`}>
              {toast.type === 'error' ? (
                <FaCircleExclamation aria-hidden="true" style={{ color: '#ffffff' }} />
              ) : (
                <FaCheck aria-hidden="true" style={{ color: '#10b981' }} />
              )}
              <span>{toast.message}</span>
            </div>
          )}
        </div>
      </div>
    </ChatSessionProvider>
  );
}

export default HomePage;
