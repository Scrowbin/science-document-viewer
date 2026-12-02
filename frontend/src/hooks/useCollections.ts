import { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import type { Collection } from '../types';
import { collectionsApi, type CollectionNode } from '../api/collectionsApi';
import { describeApiError } from './useDocuments';

function mapNodeToCollection(node: CollectionNode): Collection {
  return {
    id: String(node.id),
    name: node.name,
    color: node.color,
    parent: node.parent ? String(node.parent) : null,
    count: node.document_count,
    permission: node.user_permission ?? undefined,
    children: node.children?.map(mapNodeToCollection),
  };
}

export interface UseCollectionsReturn {
  collections: Collection[];
  isLoading: boolean;
  /** Set when the last load failed (the previous tree, if any, is kept). */
  error: string | null;
  refetch: () => void;
  createCollection: (data: { name: string; color?: string; parentId?: string | null }) => Promise<Collection>;
  /** Rename and/or recolor; resolves after the tree is refetched. Throws on failure. */
  updateCollection: (id: string, data: { name?: string; color?: string }) => Promise<void>;
  /** Server side: subcollections move to the top level, documents become unfiled. Throws on failure
   *  (a collection that is already gone counts as deleted). */
  deleteCollection: (id: string) => Promise<void>;
}

/**
 * Fetches the live collection tree from the Django API.
 * On error the previous tree is kept and `error` is set so the sidebar can offer a retry.
 */
export function useCollections(): UseCollectionsReturn {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refetchTrigger, setRefetchTrigger] = useState(0);

  useEffect(() => {
    let isMounted = true;

    collectionsApi
      .getCollectionTree()
      .then((nodes) => {
        if (!isMounted) return;
        setCollections(nodes.map(mapNodeToCollection));
        setError(null);
      })
      .catch((err) => {
        if (!isMounted) return;
        console.warn('Failed to load collections:', err);
        setError(describeApiError(err, 'Could not load collections'));
      })
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });

    return () => { isMounted = false; };
  }, [refetchTrigger]);

  const refetch = useCallback(() => {
    setIsLoading(true);
    setRefetchTrigger((n) => n + 1);
  }, []);

  const createCollection = useCallback(async (data: { name: string; color?: string; parentId?: string | null }): Promise<Collection> => {
    const node = await collectionsApi.createCollection({
      name: data.name,
      color: data.color,
      parent: data.parentId ? data.parentId : null,
    });
    refetch();
    return mapNodeToCollection(node);
  }, [refetch]);

  // After any change, successful or not, the tree is loaded again: a failure can mean the collection
  // was deleted or unshared elsewhere, and it must not stay in the sidebar.
  const updateCollection = useCallback(async (id: string, data: { name?: string; color?: string }) => {
    try {
      await collectionsApi.updateCollection(id, data);
    } finally {
      refetch();
    }
  }, [refetch]);

  const deleteCollection = useCallback(async (id: string) => {
    try {
      await collectionsApi.deleteCollection(id);
    } catch (err) {
      // Already deleted elsewhere: what the user asked for is done.
      if (!(axios.isAxiosError(err) && err.response?.status === 404)) throw err;
    } finally {
      refetch();
    }
  }, [refetch]);

  return { collections, isLoading, error, refetch, createCollection, updateCollection, deleteCollection };
}
