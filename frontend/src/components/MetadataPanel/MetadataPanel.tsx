import React, { useState, useEffect } from 'react';
import styles from './MetadataPanel.module.css';
import type { Document, DocumentMetadata, Collection, ChatSource } from '../../types';
import { METADATA_FIELDS_CONFIG } from '../../constants/metadataConfig';
import {
  FaArrowUpRightFromSquare,
  FaPenToSquare,
  FaFloppyDisk,
  FaXmark,
  FaPlus,
  FaTag,
  FaChevronDown,
  FaChevronRight,
  FaAnglesRight,
  FaAnglesLeft,
  FaCube,
  FaCircleInfo,
  FaRobot,
  FaNoteSticky,
  FaShareNodes,
} from 'react-icons/fa6';
import { AiChatPanel } from '../AiChatPanel/AiChatPanel';
import { AnnotationsList } from '../PdfViewer/AnnotationsList';
import type { AnnotationsState } from '../PdfViewer/useAnnotations';
import { FloatingTagTooltip } from '../common/FloatingTagTooltip';
import { useDocumentAccess } from '../../hooks/useDocumentAccess';
import { useAnnotationAccess } from '../../hooks/useAnnotationAccess';
import { useTagTooltip } from '../../hooks/useTagTooltip';
import { flattenAddableCollections } from '../../utils/collections';
import { DATE_FORMAT_HINT, dateInputValue, formatDateTime, isValidDateInput } from '../../utils/format';

/** NFR-06: the metadata panel is never narrower than this while expanded. */
const MIN_PANEL_WIDTH = 320;
const MAX_PANEL_WIDTH = 600;

/** Fields shown but never editable here (server-managed, or not stored by the backend). */
const READ_ONLY_FIELDS: ReadonlySet<keyof DocumentMetadata> = new Set(['dateAdded', 'dateModified', 'groupColor']);

/** Editable copy of the metadata; the date is edited as YYYY-MM-DD, not the stored timestamp. */
function makeDraft(meta: DocumentMetadata): DocumentMetadata {
  return {
    ...meta,
    date: dateInputValue(meta.date),
    authors: [...meta.authors],
    tags: [...meta.tags],
    domains: [...meta.domains],
    documentGroups: [...meta.documentGroups],
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Only http(s) URLs become clickable links; anything else (javascript:, data:, ...) is text. */
function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface MetadataPanelProps {
  document: Document | null;
  /** Annotations of this document, shared with the PDF viewer. */
  annotationsState: AnnotationsState;
  isEditing?: boolean;
  onToggleEdit?: (editing: boolean) => void;
  /** Resolves to true when the server accepted the change (false keeps the editor open). */
  onUpdateDocument?: (updatedDoc: Document) => Promise<boolean> | void;
  collections?: Collection[];
  onSetCollection?: (docId: string, colId: string | null, colName: string | null) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onInspectChunks?: (doc: Document) => void;
  onShareDocument?: (doc: Document) => void;
  onJumpToPage?: (doc: Document, pageNumber: number, source?: ChatSource) => void;
  /** Shown instead of "No document selected" when several documents are selected. */
  selectionSummary?: React.ReactNode;
}

type PanelTabKey = 'metadata' | 'notes' | 'ai';
const DEFAULT_TAB_ORDER: PanelTabKey[] = ['metadata', 'notes', 'ai'];
const TAB_ORDER_STORAGE_KEY = 'metadataPanel.tabOrder';

function readTabOrder(): PanelTabKey[] {
  try {
    const raw = window.localStorage.getItem(TAB_ORDER_STORAGE_KEY);
    if (!raw) return DEFAULT_TAB_ORDER;
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === DEFAULT_TAB_ORDER.length &&
      DEFAULT_TAB_ORDER.every((k) => parsed.includes(k))
    ) {
      return parsed as PanelTabKey[];
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_TAB_ORDER;
}

/**
 * Data-Driven Metadata Panel Component with View & In-Place Editing.
 * Supports Zotero-like field editing, author management, and tag customization.
 */
export const MetadataPanel: React.FC<MetadataPanelProps> = ({
  document,
  annotationsState,
  isEditing = false,
  onToggleEdit,
  onUpdateDocument,
  collections = [],
  onSetCollection,
  collapsed = false,
  onToggleCollapse,
  onInspectChunks,
  onShareDocument,
  onJumpToPage,
  selectionSummary,
}) => {
  const getAccess = useDocumentAccess();
  const [activeTab, setActiveTab] = useState<PanelTabKey>('metadata');
  const [tabOrder, setTabOrder] = useState<PanelTabKey[]>(readTabOrder);
  const [draggedTab, setDraggedTab] = useState<PanelTabKey | null>(null);
  const { annotations, remove: deleteAnnotation } = annotationsState;
  const { canRemove: canDeleteAnnotation } = useAnnotationAccess(document);
  const [syncedFrom, setSyncedFrom] = useState<{ doc: Document | null; editing: boolean }>({
    doc: document,
    editing: isEditing,
  });
  const [draft, setDraft] = useState<DocumentMetadata | null>(document ? makeDraft(document.metadata) : null);
  /** The metadata the draft started from; on save only fields changed against it are applied. */
  const [draftBase, setDraftBase] = useState<DocumentMetadata | null>(document ? makeDraft(document.metadata) : null);
  const [isSaving, setIsSaving] = useState(false);
  const [newTagText, setNewTagText] = useState('');
  const [newDomainText, setNewDomainText] = useState('');
  const [newGroupText, setNewGroupText] = useState('');
  const [isTagsCollapsed, setIsTagsCollapsed] = useState(false);
  const [customPanelWidth, setCustomPanelWidth] = useState<number | null>(null);
  const [isDraggingWidth, setIsDraggingWidth] = useState(false);
  const [windowWidth, setWindowWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1200));
  const { tooltipProps, showTooltip, hideTooltip } = useTagTooltip();

  // Responsive resize listener for automatic sidebar shrinking
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Compute effective width: automatically shrink as horizontal width narrows
  const effectivePanelWidth = (() => {
    if (customPanelWidth !== null) {
      return Math.max(MIN_PANEL_WIDTH, Math.min(customPanelWidth, Math.floor(windowWidth * 0.35)));
    }
    return MIN_PANEL_WIDTH;
  })();

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDraggingWidth(true);
    const startX = e.clientX;
    const startWidth = effectivePanelWidth;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = startX - moveEvent.clientX;
      const newWidth = Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, startWidth + deltaX));
      setCustomPanelWidth(newWidth);
    };

    const onMouseUp = () => {
      setIsDraggingWidth(false);
      window.document.removeEventListener('mousemove', onMouseMove);
      window.document.removeEventListener('mouseup', onMouseUp);
      window.document.body.style.cursor = '';
      window.document.body.style.userSelect = '';
    };

    window.document.body.style.cursor = 'col-resize';
    window.document.body.style.userSelect = 'none';
    window.document.addEventListener('mousemove', onMouseMove);
    window.document.addEventListener('mouseup', onMouseUp);
  };

  const handleResizeDoubleClick = () => {
    setCustomPanelWidth(null);
  };

  // Sync the draft with the incoming document (render-time pattern, no effect):
  //  - another document was selected  -> fresh draft, clear pending inputs;
  //  - editing just started           -> fresh draft from the latest data;
  //  - document updated while viewing -> resync, so the next edit starts current.
  // While editing the same document, server updates (e.g. rag_status polling) never clobber the draft.
  if (syncedFrom.doc !== document || syncedFrom.editing !== isEditing) {
    const docChanged = (syncedFrom.doc?.id ?? null) !== (document?.id ?? null);
    const startedEditing = isEditing && !syncedFrom.editing;
    setSyncedFrom({ doc: document, editing: isEditing });
    if (docChanged || startedEditing || !isEditing) {
      setDraft(document ? makeDraft(document.metadata) : null);
      setDraftBase(document ? makeDraft(document.metadata) : null);
    }
    if (docChanged) {
      setNewTagText('');
      setNewDomainText('');
      setNewGroupText('');
    }
  }

  // If collapsed, render slim vertical rail
  if (collapsed) {
    return (
      <aside className={styles.collapsedRail} onClick={onToggleCollapse} aria-label="Metadata Panel Collapsed">
        <button
          type="button"
          className={styles.railToggleBtn}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCollapse?.();
          }}
          title="Expand Metadata & AI Panel"
          aria-label="Expand Metadata & AI Panel"
        >
          <FaAnglesLeft />
        </button>
        <div className={styles.railVerticalTitle}>
          <span>Metadata &amp; AI</span>
        </div>
      </aside>
    );
  }

  if (!document || !draft || !draftBase) {
    return (
      <aside
        className={styles.metadataPanel}
        style={{
          width: `${effectivePanelWidth}px`,
          transition: isDraggingWidth ? 'none' : 'width 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
        }}
        aria-label="Metadata Panel"
      >
        <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px 10px' }}>
          {onToggleCollapse && (
            <button
              type="button"
              className={styles.collapseBtn}
              onClick={onToggleCollapse}
              title="Collapse panel"
              aria-label="Collapse panel"
            >
              <FaAnglesRight />
            </button>
          )}
        </div>
        {selectionSummary ?? <div className={styles.emptyState}>No document selected.</div>}
      </aside>
    );
  }

  const handleFieldChange = (key: keyof DocumentMetadata, value: string) => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  // Author Management
  const handleAuthorChange = (index: number, value: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const nextAuthors = [...prev.authors];
      nextAuthors[index] = value;
      return { ...prev, authors: nextAuthors };
    });
  };

  const handleAddAuthor = () => {
    setDraft((prev) => {
      if (!prev) return prev;
      return { ...prev, authors: [...prev.authors, ''] };
    });
  };

  const handleRemoveAuthor = (index: number) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        authors: prev.authors.filter((_, i) => i !== index),
      };
    });
  };

  // Tag Management
  const handleAddTag = (tagToAdd?: string) => {
    const tag = (tagToAdd ?? newTagText).trim();
    if (!tag) return;

    if (isEditing) {
      setDraft((prev) => {
        if (!prev) return prev;
        if (prev.tags.includes(tag)) return prev;
        return { ...prev, tags: [...prev.tags, tag] };
      });
      setNewTagText('');
    } else if (document) {
      // Direct tag addition in view mode
      if (document.metadata.tags?.includes(tag)) {
        setNewTagText('');
        return;
      }
      const nextTags = [...(document.metadata.tags || []), tag];
      const updatedDoc: Document = {
        ...document,
        metadata: {
          ...document.metadata,
          tags: nextTags,
          dateModified: new Date().toISOString(),
        },
      };
      setDraft(updatedDoc.metadata);
      onUpdateDocument?.(updatedDoc);
      setNewTagText('');
    }
  };

  const handleRemoveTag = (tagToRemove: string) => {
    if (isEditing) {
      setDraft((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          tags: prev.tags.filter((t) => t !== tagToRemove),
        };
      });
    } else if (document) {
      const nextTags = (document.metadata.tags || []).filter((t) => t !== tagToRemove);
      const updatedDoc: Document = {
        ...document,
        metadata: {
          ...document.metadata,
          tags: nextTags,
          dateModified: new Date().toISOString(),
        },
      };
      setDraft(updatedDoc.metadata);
      onUpdateDocument?.(updatedDoc);
    }
  };

  // Domain Management
  const handleAddDomain = () => {
    if (!newDomainText.trim()) return;
    setDraft((prev) => {
      if (!prev) return prev;
      if (prev.domains.includes(newDomainText.trim())) return prev;
      return { ...prev, domains: [...prev.domains, newDomainText.trim()] };
    });
    setNewDomainText('');
  };

  const handleRemoveDomain = (domainToRemove: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        domains: prev.domains.filter((d) => d !== domainToRemove),
      };
    });
  };

  // Document Group Management
  const handleAddGroup = () => {
    if (!newGroupText.trim()) return;
    setDraft((prev) => {
      if (!prev) return prev;
      if (prev.documentGroups.includes(newGroupText.trim())) return prev;
      return { ...prev, documentGroups: [...prev.documentGroups, newGroupText.trim()] };
    });
    setNewGroupText('');
  };

  const handleRemoveGroup = (groupToRemove: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        documentGroups: prev.documentGroups.filter((g) => g !== groupToRemove),
      };
    });
  };

  // Shared documents with view/comment access cannot be edited (the server would refuse).
  const { isOwner, canEdit } = getAccess(document);
  const dateInvalid = isEditing && !isValidDateInput(draft.date);
  const titleMissing = isEditing && !draft.title.trim();
  const canSave = !isSaving && !dateInvalid && !titleMissing;

  // Save changes: apply only the fields edited in this session on top of the latest document,
  // so values that arrived while editing (full detail, background updates) are not overwritten.
  const handleSave = async () => {
    if (!canSave) return;
    const pendingTag = newTagText.trim();
    const pendingDomain = newDomainText.trim();
    const edited: DocumentMetadata = {
      ...draft,
      title: draft.title.trim(),
      date: draft.date.trim(),
      authors: draft.authors.map((a) => a.trim()).filter(Boolean),
      tags: pendingTag && !draft.tags.includes(pendingTag) ? [...draft.tags, pendingTag] : draft.tags,
      domains: pendingDomain && !draft.domains.includes(pendingDomain) ? [...draft.domains, pendingDomain] : draft.domains,
    };
    const merged: DocumentMetadata = { ...document.metadata };
    (Object.keys(edited) as Array<keyof DocumentMetadata>).forEach((key) => {
      if (READ_ONLY_FIELDS.has(key)) return;
      if (!sameValue(edited[key], draftBase[key])) {
        (merged as unknown as Record<string, unknown>)[key] = edited[key];
      }
    });
    const updatedDoc: Document = {
      ...document,
      title: merged.title,
      creator: merged.authors.join(', '),
      metadata: merged,
    };
    setIsSaving(true);
    let ok: boolean;
    try {
      ok = (await onUpdateDocument?.(updatedDoc)) ?? true;
    } finally {
      setIsSaving(false);
    }
    if (ok) {
      setNewTagText('');
      setNewDomainText('');
      onToggleEdit?.(false);
    }
  };

  // Cancel changes
  const handleCancel = () => {
    setDraft(makeDraft(document.metadata));
    setDraftBase(makeDraft(document.metadata));
    onToggleEdit?.(false);
  };

  const meta = isEditing ? draft : document.metadata;

  return (
    <aside
      className={styles.metadataPanel}
      style={{
        width: `${effectivePanelWidth}px`,
        transition: isDraggingWidth ? 'none' : 'width 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
      }}
      aria-label="Document Metadata Panel"
    >
      <div
        className={`${styles.resizeHandle} ${
          isDraggingWidth ? styles.resizeHandleActive : ''
        }`}
        onMouseDown={handleResizeMouseDown}
        onDoubleClick={handleResizeDoubleClick}
        title="Drag to resize panel width, double-click to reset auto-width"
        role="separator"
        aria-orientation="vertical"
      />
      <div className={styles.metaHeader}>
        <div className={styles.panelTabsRow}>
          <div className={styles.panelTabGroup} role="tablist" aria-label="Document Inspector Tabs">
            {tabOrder.map((tabKey) => {
              const label =
                tabKey === 'metadata'
                  ? 'Metadata'
                  : tabKey === 'notes'
                  ? `Notes (${annotations.length})`
                  : 'AI';
              const icon =
                tabKey === 'metadata' ? (
                  <FaCircleInfo aria-hidden="true" />
                ) : tabKey === 'notes' ? (
                  <FaNoteSticky aria-hidden="true" />
                ) : (
                  <FaRobot aria-hidden="true" />
                );
              return (
                <button
                  key={tabKey}
                  type="button"
                  role="tab"
                  draggable
                  aria-selected={activeTab === tabKey}
                  className={`${styles.panelTabBtn} ${activeTab === tabKey ? styles.panelTabBtnActive : ''}`}
                  title="Click to switch tab, drag to reorder"
                  onClick={() => setActiveTab(tabKey)}
                  onDragStart={() => setDraggedTab(tabKey)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (!draggedTab || draggedTab === tabKey) return;
                    setTabOrder((prev) => {
                      const next = [...prev];
                      const fromIdx = next.indexOf(draggedTab);
                      const toIdx = next.indexOf(tabKey);
                      if (fromIdx === -1 || toIdx === -1) return prev;
                      next.splice(fromIdx, 1);
                      next.splice(toIdx, 0, draggedTab);
                      try {
                        window.localStorage.setItem(TAB_ORDER_STORAGE_KEY, JSON.stringify(next));
                      } catch {
                        // ignore storage errors
                      }
                      return next;
                    });
                    setDraggedTab(null);
                  }}
                  onDragEnd={() => setDraggedTab(null)}
                >
                  {icon}
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
          {onToggleCollapse && (
            <button
              type="button"
              className={styles.collapseBtn}
              onClick={onToggleCollapse}
              title="Collapse panel"
              aria-label="Collapse panel"
            >
              <FaAnglesRight />
            </button>
          )}
        </div>

        {activeTab === 'metadata' && (
          <div className={styles.metaHeaderTop}>
            <div className={styles.metaBadge}>{meta.itemType}</div>
            <div className={styles.metaHeaderActions}>
              {isEditing ? (
                <>
                  <button
                    type="button"
                    className={styles.saveBtn}
                    onClick={() => void handleSave()}
                    disabled={!canSave}
                    title={titleMissing ? 'A title is required' : dateInvalid ? DATE_FORMAT_HINT : 'Save changes'}
                  >
                    <FaFloppyDisk aria-hidden="true" /> {isSaving ? 'Saving…' : 'Save'}
                  </button>
                  <button
                    type="button"
                    className={styles.cancelBtn}
                    onClick={handleCancel}
                    disabled={isSaving}
                    title="Discard changes"
                  >
                    <FaXmark aria-hidden="true" /> Cancel
                  </button>
                </>
              ) : (
                <>
                  {canEdit && (
                    <button
                      type="button"
                      className={styles.editBtn}
                      onClick={() => onToggleEdit?.(true)}
                      title="Edit document metadata"
                    >
                      <FaPenToSquare aria-hidden="true" /> Edit
                    </button>
                  )}
                  {onInspectChunks && document && (
                    <button
                      type="button"
                      className={styles.inspectBtn}
                      onClick={() => onInspectChunks(document)}
                      title="Inspect extracted sections and RAG chunks"
                    >
                      <FaCube aria-hidden="true" /> Chunks
                    </button>
                  )}
                  {onShareDocument && isOwner && (
                    <button
                      type="button"
                      className={styles.inspectBtn}
                      onClick={() => onShareDocument(document)}
                      title="Share document with collaborators"
                    >
                      <FaShareNodes aria-hidden="true" /> Share
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {activeTab === 'metadata' && (
          isEditing ? (
            <input
              type="text"
              className={styles.metaInput}
              value={draft.title}
              onChange={(e) => handleFieldChange('title', e.target.value)}
              placeholder="Document Title (required)"
              aria-label="Title"
              aria-invalid={titleMissing}
              style={{ fontWeight: 600 }}
            />
          ) : (
            <div className={styles.metaTitle}>{meta.title}</div>
          )
        )}
      </div>

      {activeTab === 'ai' ? (
        <div className={styles.aiTabBody}>
          <AiChatPanel
            key={document.id}
            document={document}
            onJumpToPage={(page, source) => onJumpToPage?.(document, page, source)}
          />
        </div>
      ) : activeTab === 'notes' ? (
        <div className={styles.notesTabBody}>
          <AnnotationsList
            annotations={annotations}
            activeId={null}
            onSelect={(anno) => onJumpToPage?.(document, anno.page_number)}
            onDelete={(anno) => anno.id !== undefined && canDeleteAnnotation(anno) && deleteAnnotation(anno.id)}
            canDelete={canDeleteAnnotation}
          />
        </div>
      ) : (
        <>
          <div className={styles.metaBody}>
        {METADATA_FIELDS_CONFIG.map((field) => {
          // Title is already editable in header
          if (field.key === 'title') return null;

          const rawValue = meta[field.key];

          // Dedicated Vertically Scrollable Tag List (Collapsible)
          if (field.key === 'tags' && Array.isArray(rawValue)) {
            return (
              <div key={field.key} className={`${styles.metaRow} ${styles.tagMetaRow}`}>
                <div
                  className={styles.tagHeader}
                  onClick={() => setIsTagsCollapsed((prev) => !prev)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setIsTagsCollapsed((prev) => !prev);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  title={isTagsCollapsed ? 'Expand tags' : 'Collapse tags'}
                  aria-expanded={!isTagsCollapsed}
                >
                  <div className={styles.tagHeaderLeft}>
                    <span className={styles.tagCollapseIcon} aria-hidden="true">
                      {isTagsCollapsed ? <FaChevronRight /> : <FaChevronDown />}
                    </span>
                    <span className={styles.metaLabel}>{field.label}</span>
                    {rawValue.length > 0 && (
                      <span className={styles.tagCountBadge}>{rawValue.length}</span>
                    )}
                  </div>
                </div>

                {!isTagsCollapsed && (
                  <div className={styles.tagValue}>
                    {rawValue.length === 0 ? (
                      <div className={styles.emptyTagsNotice}>No tags</div>
                    ) : (
                      <div className={styles.tagListContainer}>
                        {rawValue.map((tag, i) => (
                          <div
                            key={`${tag}-${i}`}
                            className={styles.tagListItem}
                            onMouseEnter={(e) => showTooltip(tag, e)}
                            onMouseLeave={hideTooltip}
                            title={tag}
                          >
                            <FaTag className={styles.tagItemIcon} />
                            <span className={styles.tagText}>{tag}</span>
                            {canEdit && (
                            <button
                              type="button"
                              className={styles.tagRemoveBtn}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleRemoveTag(tag);
                              }}
                              title={`Remove tag: ${tag}`}
                              aria-label={`Remove tag: ${tag}`}
                            >
                              <FaXmark aria-hidden="true" />
                            </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {canEdit && (
                    <div className={styles.addTagRow}>
                      <input
                        type="text"
                        className={styles.metaInput}
                        placeholder="Add tag (press Enter)..."
                        aria-label="New tag"
                        value={newTagText}
                        onChange={(e) => setNewTagText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            handleAddTag();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className={styles.smallAddBtn}
                        onClick={() => handleAddTag()}
                        title="Add tag"
                        aria-label="Add tag"
                      >
                        <FaPlus aria-hidden="true" />
                      </button>
                    </div>
                    )}
                  </div>
                )}
              </div>
            );
          }

          return (
            <div key={field.key} className={styles.metaRow}>
              <div className={styles.metaLabel}>{field.label}</div>
              <div className={styles.metaValue}>
                {/* 1. Authors List / Editor */}
                {field.type === 'authors' && Array.isArray(rawValue) && (
                  <div>
                    {isEditing ? (
                      <div className={styles.authorList}>
                        {draft.authors.map((author, i) => (
                          <div key={i} className={styles.authorEditRow}>
                            <input
                              type="text"
                              className={styles.metaInput}
                              value={author}
                              placeholder="Author name"
                              aria-label={`Author ${i + 1}`}
                              onChange={(e) => handleAuthorChange(i, e.target.value)}
                            />
                            <button
                              type="button"
                              className={styles.chipRemoveBtn}
                              onClick={() => handleRemoveAuthor(i)}
                              title="Remove author"
                              aria-label={`Remove author ${i + 1}`}
                            >
                              <FaXmark />
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          className={styles.smallAddBtn}
                          onClick={handleAddAuthor}
                        >
                          <FaPlus /> Add Author
                        </button>
                      </div>
                    ) : (
                      <div className={styles.authorList}>
                        {rawValue.map((author, i) => (
                          <div key={i} className={styles.authorItem}>
                            {author}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 2. Chips (Domains, Document Groups) */}
                {field.type === 'chips' && Array.isArray(rawValue) && (
                  field.key === 'documentGroups' && collections && collections.length > 0 ? (
                    <div>
                      <select
                        className={styles.metaSelect}
                        aria-label="Collection"
                        value={document.collectionId ?? ''}
                        disabled={!isOwner}
                        title={isOwner ? undefined : 'Only the owner can move this document'}
                        onChange={(e) => {
                          const selectedColId = e.target.value || null;
                          const selectedCol = flattenAddableCollections(collections).find(
                            (c) => c.id === selectedColId
                          );
                          const colName = selectedCol ? selectedCol.name : null;
                          if (isEditing) {
                            setDraft((prev) =>
                              prev ? { ...prev, documentGroups: colName ? [colName] : [] } : prev
                            );
                          }
                          if (onSetCollection && document) {
                            onSetCollection(document.id, selectedColId, colName);
                          }
                        }}
                      >
                        <option value="">— None (Unfiled) —</option>
                        {/* The current collection stays visible when nothing can be added to it
                            (or when it is the owner's private collection). */}
                        {document.collectionId &&
                          !flattenAddableCollections(collections).some((c) => c.id === document.collectionId) && (
                            <option value={document.collectionId}>
                              {document.metadata.documentGroups?.[0] || 'Current collection'}
                            </option>
                          )}
                        {flattenAddableCollections(collections).map((col) => (
                          <option key={col.id} value={col.id}>
                            {`${'— '.repeat(col.depth)}${col.name}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div>
                      <div className={styles.chipContainer}>
                        {rawValue.length === 0 ? (
                          <span style={{ color: 'var(--text-muted)' }}>—</span>
                        ) : (
                          rawValue.map((chip, i) => (
                            <span key={i} className={styles.metaChip}>
                              {chip}
                              {isEditing && (
                                <button
                                  type="button"
                                  className={styles.chipRemoveBtn}
                                  onClick={() => {
                                    if (field.key === 'domains') handleRemoveDomain(chip);
                                    if (field.key === 'documentGroups') handleRemoveGroup(chip);
                                  }}
                                  title={`Remove ${chip}`}
                                  aria-label={`Remove ${chip}`}
                                >
                                  <FaXmark />
                                </button>
                              )}
                            </span>
                          ))
                        )}
                      </div>

                      {isEditing && (
                        <div className={styles.addChipRow}>
                          <input
                            type="text"
                            className={styles.metaInput}
                            placeholder={`Add ${field.label.toLowerCase()}...`}
                            aria-label={`New ${field.label.toLowerCase()}`}
                            value={
                              field.key === 'domains'
                                ? newDomainText
                                : newGroupText
                            }
                            onChange={(e) => {
                              if (field.key === 'domains') setNewDomainText(e.target.value);
                              if (field.key === 'documentGroups') setNewGroupText(e.target.value);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                if (field.key === 'domains') handleAddDomain();
                                if (field.key === 'documentGroups') handleAddGroup();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className={styles.smallAddBtn}
                            onClick={() => {
                              if (field.key === 'domains') handleAddDomain();
                              if (field.key === 'documentGroups') handleAddGroup();
                            }}
                            aria-label={`Add ${field.label.toLowerCase()}`}
                          >
                            <FaPlus aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  )
                )}

                {/* 3. Color Swatch Indicator / Picker */}
                {field.type === 'color' && typeof rawValue === 'string' && (
                  <div className={styles.colorIndicator}>
                    <span
                      className={styles.colorSwatch}
                      style={{ backgroundColor: rawValue }}
                      aria-hidden="true"
                    />
                    <span>{rawValue}</span>
                  </div>
                )}

                {/* 4. URL Link / Edit */}
                {field.type === 'url' && typeof rawValue === 'string' && (
                  <div>
                    {isEditing ? (
                      <input
                        type="text"
                        className={styles.metaInput}
                        value={draft.url}
                        aria-label={field.label}
                        placeholder="https://"
                        onChange={(e) => handleFieldChange('url', e.target.value)}
                      />
                    ) : !rawValue.trim() ? (
                      <span style={{ color: 'var(--text-muted)' }}>—</span>
                    ) : !isSafeHttpUrl(rawValue) ? (
                      <span style={{ wordBreak: 'break-all' }}>{rawValue}</span>
                    ) : (
                      <a
                        href={rawValue}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.metaUrl}
                      >
                        {rawValue}{' '}
                        <FaArrowUpRightFromSquare
                          aria-hidden="true"
                          style={{ fontSize: '10px', marginLeft: '4px' }}
                        />
                      </a>
                    )}
                  </div>
                )}

                {/* 5. Standard Text / Textarea for Extra */}
                {field.type === 'text' && (
                  <div>
                    {isEditing && !READ_ONLY_FIELDS.has(field.key) ? (
                      field.key === 'extra' ? (
                        <textarea
                          className={styles.metaTextarea}
                          value={draft.extra}
                          aria-label={field.label}
                          onChange={(e) => handleFieldChange('extra', e.target.value)}
                        />
                      ) : field.key === 'date' ? (
                        <>
                          <input
                            type="text"
                            className={styles.metaInput}
                            value={draft.date}
                            placeholder="YYYY-MM-DD"
                            aria-label={field.label}
                            aria-invalid={dateInvalid}
                            onChange={(e) => handleFieldChange('date', e.target.value)}
                          />
                          {dateInvalid && (
                            <span className={styles.fieldError} role="alert">
                              {DATE_FORMAT_HINT}
                            </span>
                          )}
                        </>
                      ) : (
                        <input
                          type="text"
                          className={styles.metaInput}
                          value={(draft[field.key] as string) || ''}
                          aria-label={field.label}
                          onChange={(e) => handleFieldChange(field.key, e.target.value)}
                        />
                      )
                    ) : (
                      <span>
                        {typeof rawValue === 'string' && rawValue.trim().length > 0 ? (
                          field.key === 'dateAdded' || field.key === 'dateModified' ? (
                            <time dateTime={rawValue}>{formatDateTime(rawValue)}</time>
                          ) : field.key === 'date' ? (
                            dateInputValue(rawValue)
                          ) : (
                            rawValue
                          )
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>—</span>
                        )}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
          </div>
          <FloatingTagTooltip {...tooltipProps} />
        </>
      )}
    </aside>
  );
};

export default MetadataPanel;
