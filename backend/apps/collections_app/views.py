from rest_framework import viewsets, permissions, status
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response
from django.db.models import Q, Count
from django.db.models.functions import Lower
from core.db_utils import save_current_row
from .models import Collection, CollectionShare
from .serializers import CollectionSerializer, CollectionTreeSerializer, CollectionShareSerializer

# Documents filed directly in a collection, excluding Trash. `distinct=True` matters: the
# owner-or-shared filter joins collection_shares, which would otherwise multiply the count
# by the number of shares on the collection.
LIVE_DOCUMENT_COUNT = Count(
    'primary_documents',
    filter=Q(primary_documents__in_trash=False),
    distinct=True,
)

# Django drops the model's default ordering when a query counts related rows, and PostgreSQL
# then moves edited collections.
BY_NAME = (Lower('name'), 'id')

class CollectionViewSet(viewsets.ModelViewSet):
    permission_classes = (permissions.IsAuthenticated,)
    serializer_class = CollectionSerializer

    def get_queryset(self):
        user = self.request.user
        # Return collections owned by user or shared with user, annotated with document count
        return Collection.objects.filter(
            Q(owner=user) | Q(shares__shared_with_user=user)
        ).distinct().annotate(doc_count=LIVE_DOCUMENT_COUNT).order_by(*BY_NAME)

    def check_object_permissions(self, request, obj):
        super().check_object_permissions(request, obj)
        # Shared users (any level) may see a collection but not rename, move or delete it.
        # (An EDIT share only allows filing documents into it; see can_file_into_collection.)
        if self.action in ('update', 'partial_update', 'destroy') and obj.owner_id != request.user.id:
            raise PermissionDenied("Only the collection owner can rename, move or delete it.")

    def perform_create(self, serializer):
        serializer.save(owner=self.request.user)

    def perform_update(self, serializer):
        save_current_row(serializer)

    @action(detail=False, methods=['get'], url_path='tree')
    def tree(self, request):
        """
        Return all collections structured into a nested tree for the current user.
        Two SQL queries (collections, then the user's shares) whatever the tree depth.
        `user_permission` (OWNER, EDIT, COMMENT or VIEW) tells the app which actions to offer.
        """
        user = request.user
        shared = dict(
            CollectionShare.objects.filter(shared_with_user=user).values_list('collection_id', 'permission')
        )
        collections = Collection.objects.filter(
            Q(owner=user) | Q(shares__shared_with_user=user)
        ).distinct().annotate(doc_count=LIVE_DOCUMENT_COUNT).order_by(*BY_NAME)

        nodes = {}
        for c in collections:
            nodes[c.id] = {
                'id': c.id,
                'name': c.name,
                'color': c.color,
                'parent': c.parent_id,
                'document_count': getattr(c, 'doc_count', 0),
                'user_permission': 'OWNER' if c.owner_id == user.id else shared.get(c.id),
                'children': [],
            }

        root_nodes = []
        for c in collections:
            node = nodes[c.id]
            if c.parent_id and c.parent_id in nodes:
                nodes[c.parent_id]['children'].append(node)
            else:
                root_nodes.append(node)

        return Response(root_nodes)

    @action(detail=True, methods=['get', 'post'], url_path='shares')
    def shares(self, request, pk=None):
        collection = self.get_object()
        if collection.owner != request.user:
            return Response({"detail": "Only the collection owner can manage shares."}, status=status.HTTP_403_FORBIDDEN)

        if request.method == 'GET':
            shares = collection.shares.select_related('shared_with_user')
            serializer = CollectionShareSerializer(shares, many=True)
            return Response(serializer.data)

        serializer = CollectionShareSerializer(data=request.data, context={'owner_id': collection.owner_id})
        serializer.is_valid(raise_exception=True)
        serializer.save(collection=collection)
        return Response(
            serializer.data,
            status=status.HTTP_201_CREATED if serializer.created else status.HTTP_200_OK,
        )

    @action(detail=True, methods=['delete'], url_path='shares/(?P<share_id>[^/.]+)')
    def delete_share(self, request, pk=None, share_id=None):
        collection = self.get_object()
        if collection.owner != request.user:
            return Response({"detail": "Only the collection owner can revoke shares."}, status=status.HTTP_403_FORBIDDEN)
        try:
            share = collection.shares.get(id=int(share_id))
        except (ValueError, TypeError, CollectionShare.DoesNotExist):
            return Response({"detail": "Share not found."}, status=status.HTTP_404_NOT_FOUND)
        share.delete()
        return Response(status=status.HTTP_204_NO_CONTENT)
