import type { Document, SortKey, SortDirection } from '../types';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/**
 * Search text without case or accents, like the sort order: "nguyen" finds "Nguyễn", and text taken
 * from PDFs in decomposed Unicode still matches what the user types.
 */
function foldForSearch(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
}

/**
 * Generic sort for the document table (one SortState: key + direction).
 * Text columns compare case- and accent-insensitively with natural number order; empty values
 * always sort last in either direction; ties fall back to the title so the order is stable.
 */
export function sortDocuments(
  docs: Document[],
  key: SortKey,
  direction: SortDirection
): Document[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...docs].sort((a, b) => {
    if (key === 'lastRead') {
      // Sort by the ISO timestamp value; unread documents always sort last.
      const tA = a.lastRead ? Date.parse(a.lastRead) : NaN;
      const tB = b.lastRead ? Date.parse(b.lastRead) : NaN;
      const hasA = !Number.isNaN(tA);
      const hasB = !Number.isNaN(tB);
      if (!hasA && !hasB) {
        // Never-read documents: newest upload first, so a new import is easy to find.
        const addedA = Date.parse(a.metadata?.dateAdded ?? '') || 0;
        const addedB = Date.parse(b.metadata?.dateAdded ?? '') || 0;
        return addedB - addedA || collator.compare(a.title, b.title);
      }
      if (!hasA) return 1;
      if (!hasB) return -1;
      return (tA - tB) * sign || collator.compare(a.title, b.title);
    }
    const valA = (a[key] ?? '').toString().trim();
    const valB = (b[key] ?? '').toString().trim();
    if (!valA && !valB) return collator.compare(a.title, b.title);
    if (!valA) return 1;
    if (!valB) return -1;
    return collator.compare(valA, valB) * sign || (key === 'title' ? 0 : collator.compare(a.title, b.title));
  });
}

/**
 * Filter documents based on:
 * 1. Active Library Navigation section (recent, publications, duplicates, unfiled, trash)
 * 2. Selected collection scope (see utils/collections.ts `collectionScope`)
 * 3. Selected tag
 * 4. Free-text search query (title, creator, tags, domains)
 */
export function filterDocuments(
  docs: Document[],
  query: string,
  activeNavId: string | null,
  collectionScope: ReadonlySet<string> | null,
  selectedTag: string | null,
  sharedDocIds?: ReadonlySet<string>
): Document[] {
  return docs.filter((doc) => {
    // 1. Library Section Filtering
    if (activeNavId) {
      switch (activeNavId) {
        case 'all':
          if (doc.inTrash) return false;
          break;
        case 'shared':
          if (doc.inTrash || !sharedDocIds?.has(doc.id)) return false;
          break;
        case 'recent':
          if (doc.inTrash || !doc.lastRead) return false;
          break;
        case 'publications':
          // The user's own work: a shared paper the owner marked is not the user's publication.
          if (doc.inTrash || !doc.isPublication || sharedDocIds?.has(doc.id)) return false;
          break;
        case 'duplicates':
          if (doc.inTrash || !doc.isDuplicate) return false;
          break;
        case 'unfiled':
          if (doc.inTrash || doc.collectionId) return false;
          break;
        case 'trash':
          if (!doc.inTrash) return false;
          break;
        default:
          if (doc.inTrash) return false;
          break;
      }
    } else {
      if (doc.inTrash) return false;
    }

    // 2. Collection Filtering — by id (names are not unique across the tree). The scope is
    //    the selected collection, plus its descendants when "show subcollection items" is on.
    if (collectionScope && !(doc.collectionId && collectionScope.has(doc.collectionId))) {
      return false;
    }

    // 3. Tag Filtering
    if (selectedTag && !doc.metadata.tags?.some((t) => t.trim() === selectedTag)) {
      return false;
    }

    // 4. Search Query Filtering
    if (query.trim()) {
      const q = foldForSearch(query.trim());
      const has = (text: string | undefined) => (text ? foldForSearch(text).includes(q) : false);
      const matchTitle = has(doc.title);
      const matchCreator = has(doc.creator);
      const matchTags = doc.metadata.tags?.some(has) ?? false;
      const matchDomains = doc.metadata.domains?.some(has) ?? false;
      const matchDoi = has(doc.metadata.doi);
      const matchAbstract = has(doc.metadata.extra);
      return matchTitle || matchCreator || matchTags || matchDomains || matchDoi || matchAbstract;
    }

    return true;
  });
}
