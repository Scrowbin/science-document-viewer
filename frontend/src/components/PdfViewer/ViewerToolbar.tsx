import React, { useState } from 'react';
import {
  FaHighlighter,
  FaNoteSticky,
  FaAngleLeft,
  FaAngleRight,
  FaMagnifyingGlassMinus,
  FaMagnifyingGlassPlus,
  FaMagnifyingGlass,
  FaArrowsLeftRight,
  FaExpand,
  FaCircleCheck,
  FaArrowPointer,
  FaEraser,
  FaCube,
} from 'react-icons/fa6';
import styles from './PdfViewer.module.css';
import { HIGHLIGHT_COLORS, type Tool } from './viewerConstants';
import type { ZoomMode } from './useZoom';

export interface ViewerToolbarProps {
  tool: Tool;
  onToolChange: (tool: Tool) => void;
  selectedColor: string;
  onColorChange: (color: string) => void;
  hasHighlights: boolean;
  onClearHighlights: () => void;

  currentPage: number;
  numPages: number;
  onGoToPage: (page: number) => void;
  /** Enter or Escape in the page box: give focus back to the document, so its shortcuts work. */
  onLeavePageInput: () => void;

  zoom: number;
  zoomMode: ZoomMode;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitWidth: () => void;
  onFitPage: () => void;

  findOpen: boolean;
  onToggleFind: () => void;
  onInspectChunks?: () => void;
}

export const ViewerToolbar: React.FC<ViewerToolbarProps> = ({
  tool,
  onToolChange,
  selectedColor,
  onColorChange,
  hasHighlights,
  onClearHighlights,
  currentPage,
  numPages,
  onGoToPage,
  onLeavePageInput,
  zoom,
  zoomMode,
  onZoomIn,
  onZoomOut,
  onFitWidth,
  onFitPage,
  findOpen,
  onToggleFind,
  onInspectChunks,
}) => {
  // Page input: a draft while the user types, otherwise it mirrors the current page.
  const [pageDraft, setPageDraft] = useState<string | null>(null);

  const commitPage = () => {
    if (pageDraft === null) return;
    const n = Number.parseInt(pageDraft, 10);
    if (Number.isFinite(n)) onGoToPage(Math.min(numPages, Math.max(1, n)));
    setPageDraft(null);
  };

  return (
    <div className={styles.pdfToolbar}>
      {/* Annotation Tools */}
      <div className={styles.pdfToolbarGroup}>
        <button
          type="button"
          className={`${styles.pdfToolBtn} ${tool === 'select' ? styles.pdfToolBtnActive : ''}`}
          onClick={() => onToolChange('select')}
          title="Select Tool (text selection)"
          aria-pressed={tool === 'select'}
        >
          <FaArrowPointer />
          <span>Select</span>
        </button>

        <button
          type="button"
          className={`${styles.pdfToolBtn} ${tool === 'highlight' ? styles.pdfToolBtnActive : ''}`}
          onClick={() => onToolChange(tool === 'highlight' ? 'select' : 'highlight')}
          title="Highlight Text Tool (drag over text to highlight)"
          aria-pressed={tool === 'highlight'}
        >
          <FaHighlighter />
          <span>Highlight</span>
        </button>

        {tool === 'highlight' && (
          <div className={styles.pdfToolbarGroup}>
            {HIGHLIGHT_COLORS.map((hc) => (
              <button
                key={hc.color}
                type="button"
                className={styles.toolbarColorBtn}
                onClick={() => onColorChange(hc.color)}
                style={{
                  backgroundColor: hc.color,
                  border: selectedColor === hc.color ? `2px solid ${hc.border}` : undefined,
                }}
                title={hc.name}
                aria-label={`${hc.name} highlight`}
              >
                {selectedColor === hc.color && <FaCircleCheck style={{ fontSize: 10, color: hc.border }} />}
              </button>
            ))}
            {hasHighlights && (
              <button
                type="button"
                className={styles.clearHighlightsSmallBtn}
                onClick={onClearHighlights}
                title="Clear all highlights in document"
              >
                <FaEraser />
                <span>Clear All</span>
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          className={`${styles.pdfToolBtn} ${tool === 'note' ? styles.pdfToolBtnNoteActive : ''}`}
          onClick={() => onToolChange(tool === 'note' ? 'select' : 'note')}
          title="Sticky Note Tool (click on a page to place a note)"
          aria-pressed={tool === 'note'}
        >
          <FaNoteSticky />
          <span>Note</span>
        </button>
      </div>

      {/* Page Navigation */}
      <div className={styles.pdfToolbarGroup}>
        <button
          type="button"
          className={styles.pdfToolBtn}
          onClick={() => onGoToPage(currentPage - 1)}
          disabled={currentPage <= 1}
          title="Previous Page"
          aria-label="Previous page"
        >
          <FaAngleLeft />
        </button>
        <input
          className={styles.pageInput}
          value={pageDraft ?? String(currentPage)}
          onFocus={(e) => {
            setPageDraft(String(currentPage));
            e.currentTarget.select();
          }}
          onChange={(e) => setPageDraft(e.target.value.replace(/[^0-9]/g, ''))}
          onBlur={() => setPageDraft(null)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitPage();
              onLeavePageInput();
            } else if (e.key === 'Escape') {
              setPageDraft(null);
              onLeavePageInput();
            }
          }}
          inputMode="numeric"
          aria-label="Page number"
          title="Type a page number and press Enter"
        />
        <span className={styles.pdfPageIndicator}>/ {numPages}</span>
        <button
          type="button"
          className={styles.pdfToolBtn}
          onClick={() => onGoToPage(currentPage + 1)}
          disabled={currentPage >= numPages}
          title="Next Page"
          aria-label="Next page"
        >
          <FaAngleRight />
        </button>
      </div>

      {/* Zoom, Find & Open File */}
      <div className={styles.pdfToolbarGroup}>
        <button type="button" className={styles.pdfToolBtn} onClick={onZoomOut} title="Zoom Out (Ctrl+Scroll, Ctrl+-)" aria-label="Zoom out">
          <FaMagnifyingGlassMinus />
        </button>
        <span className={styles.pdfZoomIndicator} aria-live="polite" title="Current zoom (Ctrl+0 resets)">{Math.round(zoom)}%</span>
        <button type="button" className={styles.pdfToolBtn} onClick={onZoomIn} title="Zoom In (Ctrl+Scroll, Ctrl+=)" aria-label="Zoom in">
          <FaMagnifyingGlassPlus />
        </button>
        <button
          type="button"
          className={`${styles.pdfToolBtn} ${zoomMode === 'fit-width' ? styles.pdfToolBtnActive : ''}`}
          onClick={onFitWidth}
          title="Fit page width"
          aria-pressed={zoomMode === 'fit-width'}
        >
          <FaArrowsLeftRight />
          <span>Width</span>
        </button>
        <button
          type="button"
          className={`${styles.pdfToolBtn} ${zoomMode === 'fit-page' ? styles.pdfToolBtnActive : ''}`}
          onClick={onFitPage}
          title="Fit whole page"
          aria-pressed={zoomMode === 'fit-page'}
        >
          <FaExpand />
          <span>Page</span>
        </button>
        <button
          type="button"
          className={`${styles.pdfToolBtn} ${findOpen ? styles.pdfToolBtnActive : ''}`}
          onClick={onToggleFind}
          title="Find in document (Ctrl+F)"
          aria-label="Find in document"
          aria-pressed={findOpen}
        >
          <FaMagnifyingGlass />
        </button>
      </div>

      {/* Chunks */}
      {onInspectChunks && (
        <div className={styles.pdfToolbarGroup}>
          <button
            type="button"
            className={styles.pdfToolBtn}
            onClick={onInspectChunks}
            title="Inspect extracted sections and RAG chunks"
          >
            <FaCube />
            <span>Chunks</span>
          </button>
        </div>
      )}
    </div>
  );
};

export default ViewerToolbar;
