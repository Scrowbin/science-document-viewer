import { useCallback, useEffect, useRef, useState } from 'react';
import type { Annotation, Rect } from '../../types';
import axios from 'axios';
import { annotationsApi } from '../../api/annotationsApi';

export type AnnotationId = string | number;
export type AnnotationPatch = Partial<Pick<Annotation, 'comment' | 'color' | 'rects' | 'selected_text'>>;
export type NewAnnotation = Pick<Annotation, 'page_number' | 'type' | 'color' | 'rects'> &
  Partial<Pick<Annotation, 'selected_text' | 'comment'>>;

/** A user-visible sync failure (the optimistic change has already been rolled back). */
export interface AnnotationError {
  id: number;
  /** Document the failed change belongs to. */
  docId: string;
  message: string;
}

const TEMP_PREFIX = 'tmp-';
const NO_ANNOTATIONS: Annotation[] = [];

/** Ids the server has not assigned yet (current temp ids and the legacy `anno-`/`note-` ones). */
export function isTemporaryId(id: AnnotationId | undefined): boolean {
  if (id === undefined) return true;
  if (typeof id === 'number') return false;
  return id.startsWith(TEMP_PREFIX) || id.startsWith('anno-') || id.startsWith('note-');
}

function newTempId(): string {
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${TEMP_PREFIX}${uuid}`;
}

/**
 * Normalises rects to the stored PDF-point format. Legacy rects (no `space`) were captured in
 * container pixels at 100% zoom, where 1 CSS px == 1 PDF point, so the numbers carry over.
 */
export function toPdfRects(rects: Rect[] | undefined): Rect[] {
  if (!Array.isArray(rects)) return [];
  return rects
    .filter((r) => r && [r.x1, r.y1, r.x2, r.y2].every((v) => typeof v === 'number' && Number.isFinite(v)))
    .map((r) => ({
      x1: Math.min(r.x1, r.x2),
      y1: Math.min(r.y1, r.y2),
      x2: Math.max(r.x1, r.x2),
      y2: Math.max(r.y1, r.y2),
      space: 'pdf' as const,
    }));
}

/**
 * Deleting something the server no longer has is a success. A 404 can also mean the annotation
 * still exists but belongs to someone else, so check the document before treating it as gone.
 */
function deleteOnServer(docId: string, serverId: AnnotationId): Promise<void> {
  return annotationsApi.deleteAnnotation(serverId).catch(async (err: unknown) => {
    if (!axios.isAxiosError(err) || err.response?.status !== 404) throw err;
    const remaining = await annotationsApi.getDocumentAnnotations(docId);
    if (remaining.some((a) => a.id === serverId)) throw err;
  });
}

const kindLabel = (a: Pick<Annotation, 'type'>) => (a.type === 'note' ? 'note' : 'highlight');

/**
 * Document annotations with optimistic local updates that are rolled back when the server
 * rejects them (FR-10: annotations live in the server database, not only in the browser).
 *
 * New annotations keep a collision-free local id (`tmp-<uuid>`). Updates and deletes on it are
 * chained on the create request and sent with the server id once the create call returns.
 *
 * Used once (HomePage) and shared by the viewer and the side panel, so both show the same list.
 * Each document has its own list: a late response or rollback only changes the document it
 * belongs to, and another document's annotations are never shown while a list is loading.
 */
export function useAnnotations(
  docId: string,
  /** Called for each error; return true when it was shown, so it is not kept in `error`. */
  onError?: (message: string) => boolean,
  /** Called when the server refuses a change (403): the user's access changed, so reload the document. */
  onRefused?: (docId: string) => void,
) {
  const [byDoc, setByDoc] = useState<Record<string, Annotation[] | undefined>>({});
  const setAnnotations = useCallback(
    (change: (prev: Annotation[]) => Annotation[]) =>
      setByDoc((prev) => ({ ...prev, [docId]: change(prev[docId] ?? NO_ANNOTATIONS) })),
    [docId],
  );
  const [error, setError] = useState<AnnotationError | null>(null);
  const pendingCreates = useRef(new Map<string, Promise<AnnotationId | null>>());
  /** tempId -> server id, once the create call has returned. */
  const serverIds = useRef(new Map<string, AnnotationId>());
  /** Newest unfinished change (edit or delete) of each annotation; later changes wait for it. */
  const unfinished = useRef(new Map<AnnotationId, { docId: string; done: Promise<unknown> }>());
  /** Number of changes made in each document, to notice one made while its list is loading. */
  const changeCounts = useRef<Record<string, number | undefined>>({});
  /** What the server has for annotations with unfinished edits (the rollback target). */
  const lastSaved = useRef(new Map<AnnotationId, Annotation>());
  const errorSeq = useRef(0);
  const mounted = useRef(true);
  // Errors arrive late: use the handler of the view that is open by then.
  const onErrorRef = useRef(onError);
  const onRefusedRef = useRef(onRefused);
  useEffect(() => {
    onErrorRef.current = onError;
    onRefusedRef.current = onRefused;
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const report = useCallback((message: string, err: unknown) => {
    console.warn(message, err);
    if (axios.isAxiosError(err) && err.response?.status === 403) onRefusedRef.current?.(docId);
    if (!mounted.current || onErrorRef.current?.(message)) return;
    errorSeq.current += 1;
    setError({ id: errorSeq.current, docId, message });
  }, [docId]);

  const dismissError = useCallback(() => setError(null), []);

  useEffect(() => {
    if (!docId) return;
    let cancelled = false;
    const load = async () => {
      for (;;) {
        // A list read before a change reaches the server would bring back its old state.
        for (;;) {
          const waiting = [...unfinished.current.values()].filter((c) => c.docId === docId);
          if (waiting.length === 0) break;
          await Promise.allSettled(waiting.map((c) => c.done));
        }
        if (cancelled) return null;
        // Saved before this request: if the answer lacks one of these, it was deleted.
        const savedBefore = new Set(serverIds.current.keys());
        const changes = changeCounts.current[docId];
        const data = await annotationsApi.getDocumentAnnotations(docId);
        if (cancelled) return null;
        if (changeCounts.current[docId] === changes) return { data, savedBefore };
      }
    };
    load()
      .then((loaded) => {
        if (cancelled || !loaded) return;
        const { data, savedBefore } = loaded;
        const fetched = data.map((a) => ({ ...a, rects: toPdfRects(a.rects) }));
        const fetchedIds = new Set(fetched.map((a) => String(a.id)));
        // Keep annotations created locally before the list arrived (unless the list already has them).
        setAnnotations((prev) => [
          ...fetched,
          ...prev.filter((a) => {
            if (typeof a.id !== 'string' || !isTemporaryId(a.id) || savedBefore.has(a.id)) return false;
            const sid = serverIds.current.get(a.id);
            return sid === undefined || !fetchedIds.has(String(sid));
          }),
        ]);
      })
      .catch((err) => {
        if (!cancelled) report("Couldn't load this document's highlights and notes. Reopen the document to try again.", err);
      });
    return () => {
      cancelled = true;
    };
  }, [docId, report, setAnnotations]);

  /**
   * Runs `op` with the server id, after a pending create and earlier changes to the same
   * annotation: requests sent together can arrive in any order, so an older edit could win.
   */
  const withServerId = useCallback((id: AnnotationId, op: (serverId: AnnotationId) => Promise<unknown>) => {
    const send = (): Promise<unknown> => {
      if (!isTemporaryId(id)) return op(id);
      const pending = typeof id === 'string' ? pendingCreates.current.get(id) : undefined;
      if (!pending) return Promise.resolve(); // local-only legacy annotation
      return pending.then((serverId) => (serverId === null ? undefined : op(serverId)));
    };
    const earlier = unfinished.current.get(id);
    const done = earlier ? earlier.done.then(send, send) : send();
    unfinished.current.set(id, { docId, done });
    changeCounts.current[docId] = (changeCounts.current[docId] ?? 0) + 1;
    const finish = () => {
      if (unfinished.current.get(id)?.done === done) unfinished.current.delete(id);
    };
    done.then(finish, finish);
    return done;
  }, [docId]);

  /** Puts removed annotations back at their previous positions (rollback of a failed delete). */
  const restore = useCallback((removed: Array<{ anno: Annotation; index: number }>) => {
    if (removed.length === 0) return;
    setAnnotations((prev) => {
      const next = [...prev];
      for (const { anno, index } of [...removed].sort((a, b) => a.index - b.index)) {
        if (next.some((a) => a.id === anno.id)) continue;
        next.splice(Math.min(index, next.length), 0, anno);
      }
      return next;
    });
  }, [setAnnotations]);

  const create = useCallback(
    (input: NewAnnotation): string => {
      const tempId = newTempId();
      const rects = toPdfRects(input.rects);
      const local: Annotation = {
        ...input,
        rects,
        id: tempId,
        document: docId,
        selected_text: input.selected_text ?? '',
        comment: input.comment ?? '',
        created_at: new Date().toISOString(),
      };
      setAnnotations((prev) => [...prev, local]);

      const request = annotationsApi
        .createAnnotation(docId, {
          page_number: input.page_number,
          type: input.type,
          color: input.color,
          rects,
          selected_text: input.selected_text,
          comment: input.comment,
        })
        .then((created) => {
          // The local id stays stable (selection, drag and queued operations keep working);
          // the server id is resolved through `pendingCreates` / `serverIds`.
          if (created.id !== undefined) serverIds.current.set(tempId, created.id);
          setAnnotations((prev) =>
            prev.map((a) =>
              a.id === tempId
                ? { ...a, user: created.user, username: created.username, created_at: created.created_at ?? a.created_at }
                : a,
            ),
          );
          return created.id ?? null;
        })
        .catch((err) => {
          // Not saved: remove it rather than show something that disappears after a reload.
          setAnnotations((prev) => prev.filter((a) => a.id !== tempId));
          const status = axios.isAxiosError(err) ? err.response?.status : undefined;
          const why = status === 403
            ? 'You can no longer comment on this document.'
            : status === 404 ? 'This document is no longer available.' : 'Please try again.';
          report(`Couldn't save the ${kindLabel(input)} to the server, so it was removed. ${why}`, err);
          return null;
        });
      pendingCreates.current.set(tempId, request);
      return tempId;
    },
    [docId, report, setAnnotations],
  );

  const update = useCallback(
    (id: AnnotationId, patch: AnnotationPatch) => {
      const normalized: AnnotationPatch = patch.rects ? { ...patch, rects: toPdfRects(patch.rects) } : patch;
      const box: { before?: Annotation } = {};
      setAnnotations((prev) =>
        prev.map((a) => {
          if (a.id !== id) return a;
          box.before = a;
          return { ...a, ...normalized };
        }),
      );
      // Changes run in order, so before the first one the server has what was shown.
      const savedVersion = () => lastSaved.current.get(id) ?? box.before;
      withServerId(id, (serverId) => annotationsApi.updateAnnotation(serverId, normalized))
        .then(() => {
          const saved = savedVersion();
          if (saved) lastSaved.current.set(id, { ...saved, ...normalized });
        })
        .catch((err) => {
          const saved = savedVersion();
          if (axios.isAxiosError(err) && err.response?.status === 404) {
            // Deleted elsewhere (another tab or device): putting it back would show a ghost.
            setAnnotations((prev) => prev.filter((a) => a.id !== id));
            report(`This ${saved ? kindLabel(saved) : 'annotation'} was deleted elsewhere, so it was removed.`, err);
            return;
          }
          if (saved) {
            lastSaved.current.set(id, saved);
            const keys = Object.keys(normalized) as Array<keyof AnnotationPatch>;
            setAnnotations((prev) =>
              prev.map((a) => {
                if (a.id !== id) return a;
                // A newer edit of the same field is still on its way: leave it alone.
                const undo = keys.filter((k) => a[k] === normalized[k]).map((k) => [k, saved[k]]);
                return { ...a, ...Object.fromEntries(undo) };
              }),
            );
          }
          report(`Couldn't save the change to this ${saved ? kindLabel(saved) : 'annotation'}; it was undone.`, err);
        })
        .finally(() => {
          if (!unfinished.current.has(id)) lastSaved.current.delete(id);
        });
    },
    [withServerId, report, setAnnotations],
  );

  const removeMany = useCallback(
    (ids: AnnotationId[]) => {
      if (ids.length === 0) return;
      const set = new Set(ids);
      const box: { removed: Array<{ anno: Annotation; index: number }> } = { removed: [] };
      setAnnotations((prev) => {
        box.removed = [];
        prev.forEach((a, index) => {
          if (a.id !== undefined && set.has(a.id)) box.removed.push({ anno: a, index });
        });
        return prev.filter((a) => a.id === undefined || !set.has(a.id));
      });
      void Promise.allSettled(
        ids.map((id) => withServerId(id, (serverId) => deleteOnServer(docId, serverId))),
      ).then((results) => {
        const failedIds = new Set(ids.filter((_, i) => results[i].status === 'rejected'));
        if (failedIds.size === 0) return;
        restore(box.removed.filter((r) => r.anno.id !== undefined && failedIds.has(r.anno.id)));
        const firstErr = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
        report(
          failedIds.size === 1
            ? "Couldn't delete the annotation on the server; it was restored."
            : `Couldn't delete ${failedIds.size} annotations on the server; they were restored.`,
          firstErr,
        );
      });
    },
    [docId, withServerId, restore, report, setAnnotations],
  );

  const remove = useCallback((id: AnnotationId) => removeMany([id]), [removeMany]);

  return {
    annotations: (docId ? byDoc[docId] : undefined) ?? NO_ANNOTATIONS,
    create,
    update,
    remove,
    removeMany,
    error: error?.docId === docId ? error : null,
    dismissError,
  };
}

export type AnnotationsState = ReturnType<typeof useAnnotations>;
