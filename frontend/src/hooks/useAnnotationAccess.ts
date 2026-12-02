import { useCallback } from 'react';
import type { Annotation, Document } from '../types';
import { useAuth } from './useAuth';
import { useDocumentAccess } from './useDocumentAccess';

/**
 * What the current user may do with one highlight or note, following the server's rules:
 * only its author may change it (with COMMENT access or more), and its author or the
 * document's owner may delete it. A note still being created has no author yet: it is the
 * user's own.
 */
export function useAnnotationAccess(doc: Document | null) {
  const { user } = useAuth();
  const getAccess = useDocumentAccess();
  const isOwner = doc ? getAccess(doc).isOwner : false;
  const canComment = isOwner || doc?.userPermission === 'EDIT' || doc?.userPermission === 'COMMENT';
  const username = user?.name;

  const isMine = useCallback(
    (anno: Annotation) => !anno.username || (Boolean(username) && anno.username === username),
    [username],
  );
  const canChange = useCallback((anno: Annotation) => canComment && isMine(anno), [canComment, isMine]);
  const canRemove = useCallback((anno: Annotation) => isOwner || isMine(anno), [isOwner, isMine]);
  return { canChange, canRemove };
}
