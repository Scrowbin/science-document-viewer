import React, { useState, useEffect, useRef } from 'react';
import styles from './DocumentTable.module.css';
import type { Document, SortKey, SortState, Collection } from '../../types';
import { flattenAddableCollections } from '../../utils/collections';
import { useDocumentAccess } from '../../hooks/useDocumentAccess';
import type { RowSelectModifiers } from '../../hooks/useDocumentSelection';
import type { BulkActionHandlers } from '../BulkActions/BulkActions';
import { formatDateTime, getDocumentPaperUrl } from '../../utils/format';
import { setDocumentDragImage } from '../../utils/dragImage';
import {
  FaFileLines,
  FaFilePdf,
  FaSortUp,
  FaSortDown,
  FaRotateLeft,
  FaPenToSquare,
  FaCopy,
  FaQuoteLeft,
  FaTrash,
  FaClock,
  FaFolderPlus,
  FaFolder,
  FaChevronRight,
  FaXmark,
  FaTag,
  FaCube,
  FaFolderMinus,
  FaRotateRight,
  FaBook,
  FaDownload,
  FaArrowUpRightFromSquare,
  FaShareNodes,
} from 'react-icons/fa6';

/** drag-and-drop payload type carrying a JSON array of document ids. */
export const DOC_IDS_DRAG_TYPE = 'application/x-scidoc-ids';

export interface DocumentTableProps {
  documents: Document[];
  /** Selected ids among the visible rows. */
  selectedIds: ReadonlySet<string>;
  /** Row click: plain = select only; toggle = Ctrl/Cmd; range = Shift. */
  onRowSelect: (id: string, mods?: RowSelectModifiers) => void;
  /** Checkbox: toggle one row without touching the rest. */
  onToggleRow: (id: string) => void;
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  /** Actions applied to the whole selection (context menu inside a multi-selection). */
  bulkActions?: BulkActionHandlers;
  onOpenPdf: (doc: Document) => void;
  onRestoreDoc?: (id: string) => void;
  onEditDoc?: (doc: Document) => void;
  onDuplicateDoc?: (doc: Document) => void;
  onToggleReadStatus?: (doc: Document) => void;
  onTogglePublication?: (doc: Document) => void;
  onTrashDoc?: (doc: Document) => void;
  onCopyCitation?: (doc: Document) => void;
  collections?: Collection[];
  onAddToCollection?: (docId: string, colId: string | null, colName: string | null) => void;
  onAddTag?: (doc: Document) => void;
  onInspectChunks?: (doc: Document) => void;
  /** Re-run AI indexing for a document whose indexing failed. */
  onRetryIndexing?: (doc: Document) => void;
  /** Locate and download an open-access PDF for a DOI/URL document without a file. */
  onFindFullText?: (doc: Document) => void;
  /** Open the Share modal for a document. */
  onShareDoc?: (doc: Document) => void;
  isTrashView?: boolean;
  isLoading?: boolean;
  /** Text for the empty table (why nothing is shown and what to do). */
  emptyMessage?: string;
  sortState: SortState;
  onToggleSort: (key: SortKey) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  doc: Document;
  /** Opened inside a multi-selection: the menu acts on every selected row. */
  multiCount: number;
  /** Row to return focus to when the menu closes via keyboard. */
  returnFocusTo: HTMLElement | null;
}

const COLUMNS: Array<{ key: SortKey; label: string; width: string }> = [
  { key: 'title', label: 'Title', width: '48%' },
  { key: 'creator', label: 'Creator', width: '30%' },
  { key: 'lastRead', label: 'Last Read', width: '22%' },
];

function RagBadge({ doc, onRetry }: { doc: Document; onRetry?: (doc: Document) => void }) {
  if (!doc.file) {
    return null;
  }
  switch (doc.ragStatus) {
    case 'INDEXED':
      return (
        <span className={styles.ragIndexedBadge} title="Indexed: the AI assistant can answer questions about this PDF">
          <span className={styles.statusDotGreen} aria-hidden="true" /> Indexed
        </span>
      );
    case 'INDEXING':
      return (
        <span className={styles.ragIndexingBadge} title="Indexing for the AI assistant in the background. You can keep working.">
          <span className={styles.statusDotYellow} aria-hidden="true" /> Indexing…
        </span>
      );
    case 'PENDING':
      return (
        <span className={styles.ragPendingBadge} title="Waiting to be indexed for the AI assistant (runs in the background)">
          <span className={styles.statusDotGrey} aria-hidden="true" /> Queued
        </span>
      );
    case 'FAILED':
      return (
        <>
          <span
            className={styles.ragFailedBadge}
            title="AI indexing failed, so the assistant cannot answer questions about this PDF yet. The document itself is fine."
          >
            <span className={styles.statusDotRed} aria-hidden="true" /> Index failed
          </span>
          {onRetry && !doc.inTrash && (
            <button
              type="button"
              className={styles.ragRetryBtn}
              onClick={(e) => {
                e.stopPropagation();
                onRetry(doc);
              }}
              title="Retry AI indexing (document owner only)"
              aria-label={`Retry AI indexing for ${doc.title}`}
            >
              <FaRotateRight aria-hidden="true" /> Retry
            </button>
          )}
        </>
      );
    default:
      return null;
  }
}

function menuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(':scope > [role="menuitem"]'));
}

/** Arrow-key / Home / End navigation between the direct menuitems of a menu. */
function moveFocus(container: HTMLElement | null, current: Element | null, delta: number | 'first' | 'last') {
  const items = menuItems(container);
  if (items.length === 0) return;
  const idx = items.findIndex((el) => el === current);
  let next: number;
  if (delta === 'first') next = 0;
  else if (delta === 'last') next = items.length - 1;
  else next = idx === -1 ? 0 : (idx + delta + items.length) % items.length;
  items[next].focus();
}

export const DocumentTable: React.FC<DocumentTableProps> = ({
  documents,
  selectedIds,
  onRowSelect,
  onToggleRow,
  onSelectAllVisible,
  onClearSelection,
  bulkActions,
  onOpenPdf,
  onRestoreDoc,
  onEditDoc,
  onDuplicateDoc,
  onToggleReadStatus,
  onTogglePublication,
  onTrashDoc,
  onCopyCitation,
  collections = [],
  onAddToCollection,
  onAddTag,
  onInspectChunks,
  onRetryIndexing,
  onFindFullText,
  onShareDoc,
  isTrashView = false,
  isLoading = false,
  emptyMessage,
  sortState,
  onToggleSort,
}) => {
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [isCollectionSubmenuOpen, setIsCollectionSubmenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const focusSubmenuOnOpen = useRef(false);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const flatCollections = flattenAddableCollections(collections);
  const getAccess = useDocumentAccess();
  // The permission of a shared document can arrive while its menu is open.
  const menuDoc = contextMenu && (documents.find((d) => d.id === contextMenu.doc.id) ?? contextMenu.doc);
  const menuAccess = menuDoc && getAccess(menuDoc);
  const selectedCount = documents.reduce((n, d) => n + (selectedIds.has(d.id) ? 1 : 0), 0);
  const allSelected = documents.length > 0 && selectedCount === documents.length;
  const someSelected = selectedCount > 0 && !allSelected;

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  // Close context menu on outside click or window scroll
  useEffect(() => {
    const handleClose = () => setContextMenu(null);
    window.addEventListener('click', handleClose);
    window.addEventListener('contextmenu', handleClose);
    window.addEventListener('scroll', handleClose, true);
    return () => {
      window.removeEventListener('click', handleClose);
      window.removeEventListener('contextmenu', handleClose);
      window.removeEventListener('scroll', handleClose, true);
    };
  }, []);

  // Move focus into the menu when it opens (keyboard and mouse alike).
  useEffect(() => {
    if (contextMenu) moveFocus(menuRef.current, null, 'first');
  }, [contextMenu]);

  useEffect(() => {
    if (isCollectionSubmenuOpen && focusSubmenuOnOpen.current) {
      focusSubmenuOnOpen.current = false;
      moveFocus(submenuRef.current, null, 'first');
    }
  }, [isCollectionSubmenuOpen]);

  const openMenuAt = (x: number, y: number, doc: Document, returnFocusTo: HTMLElement | null) => {
    // Right-clicking inside a multi-selection keeps it and acts on all of it (Zotero/Finder);
    // anywhere else, the clicked row becomes the only selection.
    const multiCount = bulkActions && selectedIds.has(doc.id) && selectedCount > 1 ? selectedCount : 0;
    if (!multiCount) onRowSelect(doc.id);
    setIsCollectionSubmenuOpen(false);
    setContextMenu({
      // Keep menu inside viewport boundaries
      x: Math.min(x, window.innerWidth - 220),
      y: Math.min(y, window.innerHeight - 260),
      doc,
      multiCount,
      returnFocusTo,
    });
  };

  const handleRowContextMenu = (e: React.MouseEvent<HTMLTableRowElement>, doc: Document) => {
    e.preventDefault();
    e.stopPropagation();
    openMenuAt(e.clientX, e.clientY, doc, e.currentTarget);
  };

  const handleRowKeyDown = (e: React.KeyboardEvent<HTMLTableRowElement>, doc: Document) => {
    if (e.target !== e.currentTarget) return; // ignore keys from buttons inside the row
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!doc.inTrash) onOpenPdf(doc);
    } else if (e.key === ' ') {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) onToggleRow(doc.id);
      else onRowSelect(doc.id, { range: e.shiftKey });
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const sibling = (e.key === 'ArrowDown'
        ? e.currentTarget.nextElementSibling
        : e.currentTarget.previousElementSibling) as HTMLElement | null;
      if (sibling?.tabIndex === 0) {
        sibling.focus();
        const id = sibling.dataset.docId;
        // Shift+Arrow extends the selection; Ctrl/Cmd+Arrow only moves focus.
        if (id && !(e.ctrlKey || e.metaKey)) onRowSelect(id, { range: e.shiftKey });
      }
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      openMenuAt(rect.left + 40, rect.bottom, doc, e.currentTarget);
    }
  };

  const closeMenu = (restoreFocus: boolean) => {
    const target = contextMenu?.returnFocusTo;
    setContextMenu(null);
    setIsCollectionSubmenuOpen(false);
    if (restoreFocus) target?.focus();
  };

  /** Closes the menu and runs an action. Focus returns to the row first, so a dialog can give it back. */
  const act = (fn: () => void) => () => {
    closeMenu(true);
    fn();
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const inSubmenu = submenuRef.current?.contains(e.target as Node) ?? false;
    const container = inSubmenu ? submenuRef.current : menuRef.current;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        moveFocus(container, e.target as Element, 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        moveFocus(container, e.target as Element, -1);
        break;
      case 'Home':
        e.preventDefault();
        moveFocus(container, null, 'first');
        break;
      case 'End':
        e.preventDefault();
        moveFocus(container, null, 'last');
        break;
      case 'ArrowRight':
        if (!inSubmenu && (e.target as HTMLElement).dataset.submenu === 'collections') {
          e.preventDefault();
          focusSubmenuOnOpen.current = true;
          if (isCollectionSubmenuOpen) moveFocus(submenuRef.current, null, 'first');
          else setIsCollectionSubmenuOpen(true);
        }
        break;
      case 'ArrowLeft':
        if (inSubmenu) {
          e.preventDefault();
          setIsCollectionSubmenuOpen(false);
          menuRef.current?.querySelector<HTMLElement>('[data-submenu="collections"]')?.focus();
        }
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        if (inSubmenu) {
          setIsCollectionSubmenuOpen(false);
          menuRef.current?.querySelector<HTMLElement>('[data-submenu="collections"]')?.focus();
        } else {
          closeMenu(true);
        }
        break;
      case 'Tab':
        closeMenu(true);
        break;
      case 'Enter':
      case ' ':
        if ((e.target as HTMLElement).getAttribute('role') === 'menuitem') {
          e.preventDefault();
          (e.target as HTMLElement).click();
        }
        break;
      default:
        break;
    }
  };

  /** Ctrl/Cmd+A selects every visible row, Escape clears the selection (focus inside the table). */
  const handleContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (menuRef.current?.contains(e.target as Node)) return;
    const target = e.target as HTMLElement;
    const isTextInput = target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'checkbox';
    if (isTextInput || target.isContentEditable) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault();
      onSelectAllVisible();
    } else if (e.key === 'Escape' && selectedCount > 0) {
      e.preventDefault();
      onClearSelection();
    }
  };

  const ariaSortFor = (key: SortKey): 'ascending' | 'descending' | 'none' =>
    sortState.key === key ? (sortState.direction === 'asc' ? 'ascending' : 'descending') : 'none';

  return (
    <div className={styles.tableContainer} onKeyDown={handleContainerKeyDown}>
      <table
        className={styles.table}
        role="grid"
        aria-label="Documents"
        aria-busy={isLoading}
        aria-multiselectable="true"
        aria-rowcount={documents.length + 1}
      >
        <thead className={styles.tableHead}>
          <tr>
            <th scope="col" className={`${styles.th} ${styles.checkboxCell}`}>
              <input
                ref={selectAllRef}
                type="checkbox"
                className={styles.rowCheckbox}
                checked={allSelected}
                disabled={documents.length === 0}
                onChange={() => (allSelected ? onClearSelection() : onSelectAllVisible())}
                aria-label={allSelected ? 'Deselect all documents' : 'Select all visible documents'}
                title={allSelected ? 'Deselect all' : 'Select all visible (Ctrl+A)'}
              />
            </th>
            {COLUMNS.map((col) => (
              <th
                key={col.key}
                scope="col"
                className={`${styles.th} ${sortState.key === col.key ? styles.thActive : ''}`}
                style={{ width: col.width }}
                aria-sort={ariaSortFor(col.key)}
              >
                <button type="button" className={styles.sortButton} onClick={() => onToggleSort(col.key)}>
                  {col.label}
                  {sortState.key === col.key && (
                    <span className={styles.sortIcon} aria-hidden="true">
                      {sortState.direction === 'asc' ? <FaSortUp /> : <FaSortDown />}
                    </span>
                  )}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {documents.length === 0 ? (
            <tr>
              <td colSpan={4} className={styles.emptyState}>
                {emptyMessage ??
                  (isLoading
                    ? 'Loading library…'
                    : isTrashView
                    ? 'Trash is empty.'
                    : 'No documents match the current filter or search query.')}
              </td>
            </tr>
          ) : (
            documents.map((doc) => {
              const isSelected = selectedIds.has(doc.id);
              const isDraggable = !doc.inTrash;
              return (
                <tr
                  key={doc.id}
                  data-doc-id={doc.id}
                  tabIndex={0}
                  aria-selected={isSelected}
                  aria-label={`${doc.title}${doc.inTrash ? ' (in Trash)' : ''}. Press Enter to open, Shift+F10 for actions.`}
                  title={doc.ownerUsername ? `Owner: ${doc.ownerUsername}` : undefined}
                  className={`${styles.tr} ${isSelected ? styles.trSelected : ''} ${
                    isDraggable ? styles.draggableRow : ''
                  }`}
                  onMouseDown={(e) => {
                    // Keep Shift+click from selecting page text.
                    if (e.shiftKey) e.preventDefault();
                  }}
                  onClick={(e) => onRowSelect(doc.id, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })}
                  onDoubleClick={() => !doc.inTrash && onOpenPdf(doc)}
                  onKeyDown={(e) => handleRowKeyDown(e, doc)}
                  onContextMenu={(e) => handleRowContextMenu(e, doc)}
                  draggable={isDraggable}
                  onDragStart={(e) => {
                    // Dragging a row inside a multi-selection drags every selected (non-trashed) row.
                    const ids = isSelected && selectedCount > 1
                      ? documents.filter((d) => selectedIds.has(d.id) && !d.inTrash).map((d) => d.id)
                      : [doc.id];
                    e.dataTransfer.setData(DOC_IDS_DRAG_TYPE, JSON.stringify(ids));
                    e.dataTransfer.setData('text/plain', ids.join(','));
                    e.dataTransfer.setData('application/json', JSON.stringify({ id: doc.id, title: doc.title }));
                    e.dataTransfer.effectAllowed = 'copyMove';
                    setDocumentDragImage(e, ids.length > 1 ? `${ids.length} documents` : doc.title);
                  }}
                >
                  <td className={`${styles.td} ${styles.checkboxCell}`} onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      className={styles.rowCheckbox}
                      checked={isSelected}
                      onChange={() => onToggleRow(doc.id)}
                      aria-label={`Select ${doc.title}`}
                      tabIndex={-1}
                    />
                  </td>
                  <td className={styles.td}>
                    <div className={styles.titleCell}>
                      <FaFileLines className={styles.docIcon} aria-hidden="true" />
                      <span className={styles.docTitleText}>{doc.title}</span>

                      <RagBadge doc={doc} onRetry={getAccess(doc).isOwner ? onRetryIndexing : undefined} />

                      {doc.inTrash ? (
                        <button
                          type="button"
                          className={styles.restoreActionBtn}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRestoreDoc?.(doc.id);
                          }}
                          title="Restore document from Trash"
                        >
                          <FaRotateLeft aria-hidden="true" /> Restore
                        </button>
                      ) : null}
                    </div>
                  </td>
                  <td className={styles.td}>{doc.creator || '—'}</td>
                  <td className={styles.td}>
                    {doc.lastRead ? <time dateTime={doc.lastRead}>{formatDateTime(doc.lastRead)}</time> : '—'}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>

      {/* Right-click context menus (also Shift+F10 / ContextMenu key on a focused row) */}
      {contextMenu && contextMenu.multiCount > 0 && bulkActions && (
        <div
          ref={menuRef}
          className={styles.contextMenu}
          role="menu"
          aria-label={`Actions for ${contextMenu.multiCount} selected documents`}
          style={{ top: `${contextMenu.y}px`, left: `${contextMenu.x}px` }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
        >
          <div className={styles.contextMenuHeader} aria-hidden="true">
            {contextMenu.multiCount} documents selected
          </div>
          {isTrashView ? (
            <>
              <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(bulkActions.onRestore)}>
                <FaRotateLeft aria-hidden="true" style={{ color: '#10b981' }} />
                <span>Restore {contextMenu.multiCount} from Trash</span>
              </div>
              <div
                role="menuitem"
                tabIndex={-1}
                className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
                onClick={act(bulkActions.onDeletePermanently)}
              >
                <FaTrash aria-hidden="true" />
                <span>Delete {contextMenu.multiCount} Permanently...</span>
              </div>
            </>
          ) : (
            <>
              <div
                role="menuitem"
                tabIndex={-1}
                aria-haspopup="menu"
                aria-expanded={isCollectionSubmenuOpen}
                data-submenu="collections"
                className={`${styles.contextMenuItem} ${styles.contextMenuSubmenuContainer}`}
                onMouseEnter={() => setIsCollectionSubmenuOpen(true)}
                onMouseLeave={() => setIsCollectionSubmenuOpen(false)}
                onClick={() => {
                  focusSubmenuOnOpen.current = true;
                  setIsCollectionSubmenuOpen(true);
                }}
              >
                <FaFolderPlus aria-hidden="true" style={{ color: '#0ea5e9' }} />
                <span style={{ flex: 1 }}>Move {contextMenu.multiCount} to Collection</span>
                <FaChevronRight aria-hidden="true" style={{ fontSize: '10px', color: 'var(--text-muted)' }} />
                {isCollectionSubmenuOpen && (
                  <div
                    ref={submenuRef}
                    role="menu"
                    aria-label="Collections"
                    className={styles.contextSubmenu}
                    style={contextMenu.x > window.innerWidth - 440 ? { right: '100%', left: 'auto' } : { left: '100%' }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {flatCollections.length === 0 ? (
                      <div style={{ padding: '8px 12px', fontSize: '11px', color: 'var(--text-muted)' }}>
                        No collections available
                      </div>
                    ) : (
                      flatCollections.map((col) => (
                        <div
                          key={col.id}
                          role="menuitem"
                          tabIndex={-1}
                          className={styles.contextMenuItem}
                          style={{ paddingLeft: `${12 + col.depth * 10}px` }}
                          onClick={act(() => bulkActions.onMove(col.id, col.name))}
                        >
                          <FaFolder aria-hidden="true" style={{ color: col.color || 'var(--accent-blue)', fontSize: '11px' }} />
                          <span style={{ flex: 1 }}>{col.name}</span>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
              <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(bulkActions.onRemoveFromCollection)}>
                <FaFolderMinus aria-hidden="true" style={{ color: '#ef4444' }} />
                <span>Remove from Collection</span>
              </div>
              <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(bulkActions.onAddTag)}>
                <FaTag aria-hidden="true" style={{ color: '#10b981' }} />
                <span>Add Tag to {contextMenu.multiCount}...</span>
              </div>
              <div className={styles.contextMenuDivider} role="separator" />
              <div
                role="menuitem"
                tabIndex={-1}
                className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
                onClick={act(bulkActions.onTrash)}
              >
                <FaTrash aria-hidden="true" />
                <span>Move {contextMenu.multiCount} to Trash</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* Zotero-like Right-Click Context Menu for a single document */}
      {contextMenu && menuDoc && menuAccess && contextMenu.multiCount === 0 && (
        <div
          ref={menuRef}
          className={styles.contextMenu}
          role="menu"
          aria-label={`Actions for ${menuDoc.title}`}
          style={{ top: `${contextMenu.y}px`, left: `${contextMenu.x}px` }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
        >
          {!menuDoc.inTrash && (menuDoc.file || getDocumentPaperUrl(menuDoc)) && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onOpenPdf(menuDoc))}>
              {menuDoc.file ? (
                <>
                  <FaFilePdf aria-hidden="true" style={{ color: 'var(--accent-blue)' }} />
                  <span>Open in New Tab</span>
                </>
              ) : (
                <>
                  <FaArrowUpRightFromSquare aria-hidden="true" style={{ color: 'var(--accent-blue)' }} />
                  <span>Open Paper Website</span>
                </>
              )}
            </div>
          )}

          {!menuDoc.inTrash && !menuDoc.file && onFindFullText && menuAccess.canEdit && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onFindFullText(menuDoc))}>
              <FaDownload aria-hidden="true" style={{ color: 'var(--accent-blue)' }} />
              <span>Find Full Text</span>
            </div>
          )}

          {!menuDoc.inTrash && onAddToCollection && menuAccess.isOwner && (
            <div
              role="menuitem"
              tabIndex={-1}
              aria-haspopup="menu"
              aria-expanded={isCollectionSubmenuOpen}
              data-submenu="collections"
              className={`${styles.contextMenuItem} ${styles.contextMenuSubmenuContainer}`}
              onMouseEnter={() => setIsCollectionSubmenuOpen(true)}
              onMouseLeave={() => setIsCollectionSubmenuOpen(false)}
              onClick={() => {
                focusSubmenuOnOpen.current = true;
                setIsCollectionSubmenuOpen(true);
              }}
            >
              <FaFolderPlus aria-hidden="true" style={{ color: '#0ea5e9' }} />
              <span style={{ flex: 1 }}>Move to Collection</span>
              <FaChevronRight aria-hidden="true" style={{ fontSize: '10px', color: 'var(--text-muted)' }} />

              {isCollectionSubmenuOpen && (
                <div
                  ref={submenuRef}
                  role="menu"
                  aria-label="Collections"
                  className={styles.contextSubmenu}
                  style={contextMenu.x > window.innerWidth - 440 ? { right: '100%', left: 'auto' } : { left: '100%' }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {flatCollections.length === 0 ? (
                    <div style={{ padding: '8px 12px', fontSize: '11px', color: 'var(--text-muted)' }}>
                      No collections available
                    </div>
                  ) : (
                    flatCollections.map((col) => {
                      const isCurrentCollection = menuDoc.collectionId === col.id;
                      return (
                        <div
                          key={col.id}
                          role="menuitem"
                          tabIndex={-1}
                          className={styles.contextMenuItem}
                          style={{ paddingLeft: `${12 + col.depth * 10}px` }}
                          onClick={act(() => onAddToCollection(menuDoc.id, col.id, col.name))}
                        >
                          <FaFolder aria-hidden="true" style={{ color: col.color || 'var(--accent-blue)', fontSize: '11px' }} />
                          <span style={{ flex: 1, fontWeight: isCurrentCollection ? 600 : 400 }}>{col.name}</span>
                          {isCurrentCollection && (
                            <span style={{ fontSize: '10px', color: 'var(--accent-blue)', marginLeft: '4px' }} aria-label="current">
                              ✓
                            </span>
                          )}
                        </div>
                      );
                    })
                  )}

                  {Boolean(menuDoc.collectionId) && (
                    <>
                      <div className={styles.contextMenuDivider} role="separator" />
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className={styles.contextMenuItem}
                        onClick={act(() => onAddToCollection(menuDoc.id, null, null))}
                      >
                        <FaXmark aria-hidden="true" style={{ color: '#ef4444' }} />
                        <span style={{ color: '#ef4444' }}>Remove from Collection</span>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {!menuDoc.inTrash && onAddTag && menuAccess.canEdit && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onAddTag(menuDoc))}>
              <FaTag aria-hidden="true" style={{ color: '#10b981' }} />
              <span>Add Tag...</span>
            </div>
          )}

          {onRetryIndexing && menuAccess.isOwner && menuDoc.file && menuDoc.ragStatus === 'FAILED' && !menuDoc.inTrash && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onRetryIndexing(menuDoc))}>
              <FaRotateRight aria-hidden="true" style={{ color: 'var(--status-danger)' }} />
              <span>Retry AI Indexing</span>
            </div>
          )}

          {onInspectChunks && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onInspectChunks(menuDoc))}>
              <FaCube aria-hidden="true" style={{ color: '#2563eb' }} />
              <span>Inspect Chunks...</span>
            </div>
          )}

          {!menuDoc.inTrash && onShareDoc && menuAccess.isOwner && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onShareDoc(menuDoc))}>
              <FaShareNodes aria-hidden="true" style={{ color: 'var(--accent-blue)' }} />
              <span>Share...</span>
            </div>
          )}

          {menuAccess.canEdit && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onEditDoc?.(menuDoc))}>
              <FaPenToSquare aria-hidden="true" style={{ color: '#0284c7' }} />
              <span>Edit Metadata...</span>
            </div>
          )}

          {menuAccess.isOwner && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onDuplicateDoc?.(menuDoc))}>
              <FaCopy aria-hidden="true" style={{ color: '#d97706' }} />
              <span>Duplicate Item</span>
            </div>
          )}

          <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onCopyCitation?.(menuDoc))}>
            <FaQuoteLeft aria-hidden="true" style={{ color: '#8b5cf6' }} />
            <span>Copy Citation (APA)</span>
          </div>

          {menuAccess.canEdit && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onToggleReadStatus?.(menuDoc))}>
              <FaClock aria-hidden="true" style={{ color: '#10b981' }} />
              <span>{menuDoc.lastRead ? 'Mark as Unread' : 'Mark as Read'}</span>
            </div>
          )}

          {!menuDoc.inTrash && onTogglePublication && menuAccess.canEdit && (
            <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onTogglePublication(menuDoc))}>
              <FaBook aria-hidden="true" style={{ color: '#0f766e' }} />
              <span>{menuDoc.isPublication ? 'Remove from My Publications' : 'Add to My Publications'}</span>
            </div>
          )}

          {menuAccess.isOwner && <div className={styles.contextMenuDivider} role="separator" />}

          {!menuAccess.isOwner ? null : menuDoc.inTrash ? (
            <>
              <div role="menuitem" tabIndex={-1} className={styles.contextMenuItem} onClick={act(() => onRestoreDoc?.(menuDoc.id))}>
                <FaRotateLeft aria-hidden="true" style={{ color: '#10b981' }} />
                <span>Restore from Trash</span>
              </div>
              <div
                role="menuitem"
                tabIndex={-1}
                className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
                onClick={act(() => onTrashDoc?.(menuDoc))}
              >
                <FaTrash aria-hidden="true" />
                <span>Delete Permanently...</span>
              </div>
            </>
          ) : (
            <div
              role="menuitem"
              tabIndex={-1}
              className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
              onClick={act(() => onTrashDoc?.(menuDoc))}
            >
              <FaTrash aria-hidden="true" />
              <span>Move to Trash</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default DocumentTable;
