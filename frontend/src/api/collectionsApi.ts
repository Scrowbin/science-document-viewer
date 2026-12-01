import apiClient from './client';
import { mapShareEntry, type RawShareEntry } from './documentsApi';
import type { ShareEntry, SharePermission } from '../types';

/** Matches CollectionTreeSerializer response shape from backend. */
export interface CollectionNode {
  id: string | number;
  name: string;
  color?: string;
  parent?: string | number | null;
  document_count: number;
  /** Only in the tree response. */
  user_permission?: 'OWNER' | SharePermission | null;
  children: CollectionNode[];
}

export const collectionsApi = {
  /**
   * Fetch the full nested collection tree for the current user.
   * Returns root-level collections with their children recursively nested.
   */
  async getCollectionTree(): Promise<CollectionNode[]> {
    const res = await apiClient.get<CollectionNode[]>('/collections/tree/');
    return res.data;
  },

  /**
   * Fetch flat list of all collections (owned + shared).
   */
  async getCollections(): Promise<CollectionNode[]> {
    const res = await apiClient.get<CollectionNode[]>('/collections/');
    return res.data;
  },

  /**
   * Create a new collection.
   */
  async createCollection(data: { name: string; color?: string; parent?: string | number | null }): Promise<CollectionNode> {
    const payload = {
      name: data.name,
      color: data.color || '#3b82f6',
      parent: data.parent ? data.parent : null,
    };
    const res = await apiClient.post<CollectionNode>('/collections/', payload);
    return res.data;
  },

  /**
   * Update an existing collection's name or color.
   */
  async updateCollection(
    id: string | number,
    data: Partial<{ name: string; color: string; parent: number | null }>
  ): Promise<CollectionNode> {
    const res = await apiClient.patch<CollectionNode>(`/collections/${id}/`, data);
    return res.data;
  },

  /**
   * Delete a collection by ID.
   */
  async deleteCollection(id: string | number): Promise<void> {
    await apiClient.delete(`/collections/${id}/`);
  },

  /** Fetch active shares for a collection (owner only). */
  async getShares(colId: string | number): Promise<ShareEntry[]> {
    const res = await apiClient.get<RawShareEntry[]>(`/collections/${colId}/shares/`);
    return res.data.map(mapShareEntry);
  },

  /** Grant or update a user's permission on a collection (owner only). */
  async shareCollection(colId: string | number, email: string, permission: SharePermission): Promise<ShareEntry> {
    const res = await apiClient.post<RawShareEntry>(`/collections/${colId}/shares/`, {
      shared_with_email: email,
      permission,
    });
    return mapShareEntry(res.data);
  },

  /** Revoke a share on a collection (owner only). */
  async revokeShare(colId: string | number, shareId: string): Promise<void> {
    await apiClient.delete(`/collections/${colId}/shares/${shareId}/`);
  },
};

export default collectionsApi;
