import { useCallback } from 'react';
import type { Document } from '../types';
import { useAuth } from './useAuth';

/**
 * What the current user may do with a document. The library list does not carry the permission, only
 * the owner: own documents are recognised at once, a shared one allows nothing until its detail arrives.
 */
export function useDocumentAccess() {
  const { user } = useAuth();
  const username = user?.name;
  return useCallback((doc: Document) => {
    const isOwner = doc.userPermission
      ? doc.userPermission === 'OWNER'
      : Boolean(username) && doc.ownerUsername === username;
    return { isOwner, canEdit: isOwner || doc.userPermission === 'EDIT' };
  }, [username]);
}
