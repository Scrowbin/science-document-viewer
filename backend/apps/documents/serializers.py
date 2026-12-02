from rest_framework import serializers
from django.contrib.auth import get_user_model
from django.db import transaction
from django.http import Http404
from django.urls import reverse
from .pdf_checks import PASSWORD_PROTECTED_MESSAGE, pdf_problem
from .models import (
    Author, Tag, Domain, Document, DocumentAuthor,
    Annotation, Note, DocumentShare, RelatedDocument
)

from ..collections_app.serializers import ShareCreateMixin
from .permissions import can_file_into_collection

User = get_user_model()

class AuthorSerializer(serializers.ModelSerializer):
    class Meta:
        model = Author
        fields = ('id', 'first_name', 'last_name')

class TagSerializer(serializers.ModelSerializer):
    class Meta:
        model = Tag
        fields = ('id', 'name')

class DomainSerializer(serializers.ModelSerializer):
    class Meta:
        model = Domain
        fields = ('id', 'name')

class AnnotationSerializer(serializers.ModelSerializer):
    username = serializers.ReadOnlyField(source='user.username')

    class Meta:
        model = Annotation
        fields = (
            'id', 'document', 'user', 'username', 'page_number',
            'type', 'color', 'rects', 'selected_text', 'comment',
            'created_at', 'updated_at'
        )
        read_only_fields = ('document', 'user', 'created_at', 'updated_at')

    def validate_rects(self, value):
        # JSON fields do not check their text, and PostgreSQL rejects NUL inside jsonb.
        def has_nul(item):
            if isinstance(item, str):
                return '\x00' in item
            if isinstance(item, dict):
                return any(has_nul(k) or has_nul(v) for k, v in item.items())
            return isinstance(item, list) and any(has_nul(v) for v in item)

        if has_nul(value):
            raise serializers.ValidationError("Null characters are not allowed.")
        return value

class NoteSerializer(serializers.ModelSerializer):
    username = serializers.ReadOnlyField(source='user.username')

    class Meta:
        model = Note
        fields = ('id', 'user', 'username', 'document', 'title', 'content', 'created_at', 'updated_at')
        read_only_fields = ('user', 'created_at', 'updated_at')

class DocumentShareSerializer(ShareCreateMixin, serializers.ModelSerializer):
    target_field = 'document'
    shared_with_email = serializers.EmailField(write_only=True, required=False)
    shared_with_username = serializers.ReadOnlyField(source='shared_with_user.username')
    shared_with_email_display = serializers.ReadOnlyField(source='shared_with_user.email')

    class Meta:
        model = DocumentShare
        fields = (
            'id', 'document', 'shared_with_user', 'shared_with_email',
            'shared_with_username', 'shared_with_email_display',
            'permission', 'created_at'
        )
        read_only_fields = ('document', 'shared_with_user', 'created_at')

class RelatedDocumentSerializer(serializers.ModelSerializer):
    class Meta:
        model = RelatedDocument
        fields = ('id', 'document_1', 'document_2', 'relation_type', 'created_at')

class FileUrlMixin:
    """
    file_url points at the permission-checked API endpoint GET /api/v1/documents/{id}/file/
    (MEDIA is no longer served publicly); absolute when a request is available.
    """

    def get_file_url(self, obj):
        if obj.file:
            path = reverse('document-file', args=[obj.pk])
            request = self.context.get('request')
            return request.build_absolute_uri(path) if request else path
        return None


def ordered_authors(document):
    """Authors in their saved order. `document.authors` ignores it: the order is on the link rows.
    Prefetch "documentauthor_set__author" to avoid one query per document."""
    links = sorted(document.documentauthor_set.all(), key=lambda link: (link.author_order, link.id))
    return [link.author for link in links]


class DocumentListSerializer(FileUrlMixin, serializers.ModelSerializer):
    authors = serializers.SerializerMethodField()
    tags = serializers.SlugRelatedField(many=True, read_only=True, slug_field='name')
    primary_collection_name = serializers.ReadOnlyField(source='primary_collection.name')
    owner_username = serializers.ReadOnlyField(source='owner.username')
    file_url = serializers.SerializerMethodField()

    class Meta:
        model = Document
        fields = (
            'id', 'owner_username', 'title', 'short_title', 'item_type', 'repository',
            # archive_id, genre and loc_in_archive are needed to copy citations from the list
            'archive_id', 'genre', 'loc_in_archive',
            'doi', 'url', 'date', 'authors', 'tags', 'primary_collection',
            'primary_collection_name', 'file_url', 'file_size', 'rag_status',
            'in_trash', 'is_publication', 'is_duplicate', 'last_read',
            'date_added', 'date_modified'
        )

    def get_authors(self, obj):
        return [str(a) for a in ordered_authors(obj)]

class DocumentDetailSerializer(FileUrlMixin, serializers.ModelSerializer):
    authors = serializers.SerializerMethodField()
    tags = serializers.SlugRelatedField(many=True, read_only=True, slug_field='name')
    domains = serializers.SlugRelatedField(many=True, read_only=True, slug_field='name')
    primary_collection_name = serializers.ReadOnlyField(source='primary_collection.name')
    file_url = serializers.SerializerMethodField()
    owner_username = serializers.ReadOnlyField(source='owner.username')
    user_permission = serializers.SerializerMethodField()

    class Meta:
        model = Document
        fields = (
            'id', 'owner', 'owner_username', 'user_permission',
            'title', 'short_title', 'item_type', 'repository', 'archive_id',
            'doi', 'url', 'genre', 'date', 'language', 'license', 'version',
            'citation_key', 'loc_in_archive', 'file_url', 'file_size',
            'rag_status', 'extra', 'in_trash', 'is_publication', 'is_duplicate',
            'last_read', 'primary_collection', 'primary_collection_name',
            'authors', 'tags', 'domains', 'date_added', 'date_modified'
        )

    def get_authors(self, obj):
        return [
            {'first_name': a.first_name, 'last_name': a.last_name, 'full_name': str(a)}
            for a in ordered_authors(obj)
        ]

    def get_user_permission(self, obj):
        request = self.context.get('request')
        if not request or not request.user or not request.user.is_authenticated:
            return 'NONE'
        if obj.owner == request.user:
            return 'OWNER'
        share = obj.shares.filter(shared_with_user=request.user).first()
        if share:
            return share.permission
        if obj.primary_collection:
            col_share = obj.primary_collection.shares.filter(shared_with_user=request.user).first()
            if col_share:
                return col_share.permission
        return 'NONE'

class DocumentCreateUpdateSerializer(serializers.ModelSerializer):
    author_names = serializers.ListField(child=serializers.CharField(allow_blank=True), required=False, write_only=True)
    tag_names = serializers.ListField(child=serializers.CharField(allow_blank=True), required=False, write_only=True)
    domain_names = serializers.ListField(child=serializers.CharField(allow_blank=True), required=False, write_only=True)

    class Meta:
        model = Document
        fields = (
            'id', 'title', 'short_title', 'item_type', 'repository', 'archive_id',
            'doi', 'url', 'genre', 'date', 'language', 'license', 'version',
            'citation_key', 'loc_in_archive', 'file', 'primary_collection',
            'extra', 'in_trash', 'is_publication', 'is_duplicate', 'last_read',
            'author_names', 'tag_names', 'domain_names'
        )
        # The stored path ("documents/<name>") must fit the 100-character column, but papers
        # often have longer file names: storage shortens the name instead of refusing the upload.
        extra_kwargs = {'file': {'max_length': None}}

    def to_internal_value(self, data):
        # QueryDict (multipart) keeps each key's last value only.
        # Build a plain Python dict first so we can store real lists.
        list_fields = ('author_names', 'tag_names', 'domain_names')
        if hasattr(data, 'getlist'):
            plain: dict = {}
            for key in data.keys():
                if key in list_fields:
                    plain[key] = data.getlist(key)
                else:
                    plain[key] = data[key]
            data = plain
        elif isinstance(data, dict):
            data = dict(data)  # never modify request.data
        else:
            return super().to_internal_value(data)  # not an object: DRF answers 400

        # Normalize date: "2016" → "2016-01-01T00:00:00Z", "2016-05" → "2016-05-01T00:00:00Z"
        # An update that does not send a date must keep the stored one.
        date_val = data.get('date')
        if 'date' in data and (date_val is None or (isinstance(date_val, str) and not date_val.strip())):
            data['date'] = None
        elif isinstance(date_val, str):
            cleaned = date_val.strip()
            if len(cleaned) == 4 and cleaned.isdigit():
                data['date'] = f"{cleaned}-01-01T00:00:00Z"
            elif len(cleaned) == 7 and cleaned[:4].isdigit() and cleaned[4] == '-' and cleaned[5:].isdigit():
                data['date'] = f"{cleaned}-01T00:00:00Z"

        return super().to_internal_value(data)

    def to_representation(self, instance):
        # Delegate representation to DocumentDetailSerializer so response includes tags, authors, domains
        return DocumentDetailSerializer(instance, context=self.context).data

    def validate_primary_collection(self, value):
        # The field accepts any collection id; only allow ones this user may file into.
        # Keeping a document in the collection it already has is always allowed.
        if value is None:
            return value
        if self.instance is not None and self.instance.primary_collection_id == value.id:
            return value
        request = self.context.get('request')
        user = getattr(request, 'user', None)
        if not can_file_into_collection(user, value):
            raise serializers.ValidationError("You cannot add documents to this collection.")
        return value

    @staticmethod
    def _clean_names(values, max_length):
        """Trimmed, whitespace-collapsed, de-duplicated names cut to the column length.

        Extracted metadata can contain stray text (line breaks, whole sentences); a name
        longer than its column would otherwise fail in the database with an HTTP 500.
        """
        cleaned = []
        for v in values or []:
            name = " ".join(str(v).split())[:max_length].strip()
            if name and name not in cleaned:
                cleaned.append(name)
        return cleaned

    def validate_author_names(self, value):
        # Each part (first/last name) must fit its column: last name is the final word.
        # De-duplicate after cutting: two long names can become the same author, which
        # would break the unique (document, author) link with an HTTP 500.
        out = []
        for name in self._clean_names(value, 300):
            parts = name.rsplit(" ", 1)
            first = parts[0][:Author._meta.get_field("first_name").max_length].strip() if len(parts) > 1 else ""
            last = parts[-1][:Author._meta.get_field("last_name").max_length]
            full = f"{first} {last}".strip()
            if full not in out:
                out.append(full)
        return out

    def validate_tag_names(self, value):
        return self._clean_names(value, Tag._meta.get_field("name").max_length)

    def validate_domain_names(self, value):
        return self._clean_names(value, Domain._meta.get_field("name").max_length)

    def validate_file(self, value):
        if not value:
            return value

        # 1. Size check: 50 MB limit
        max_size = 50 * 1024 * 1024
        if value.size > max_size:
            raise serializers.ValidationError("File size exceeds maximum allowed limit (50 MB).")

        # 2. Extension check
        name = getattr(value, 'name', '')
        if not name.lower().endswith('.pdf'):
            raise serializers.ValidationError("Only PDF files (.pdf) are allowed.")

        # 3. Content / Magic bytes check (detects renamed malicious/non-PDF files)
        pos = value.tell() if hasattr(value, 'tell') else 0
        chunk = value.read(1024)
        if hasattr(value, 'seek'):
            value.seek(pos)

        if not chunk.startswith(b'%PDF-') and b'%PDF-' not in chunk[:1024]:
            raise serializers.ValidationError("Invalid file content: uploaded file is not a valid PDF document.")

        # 4. A PDF that needs a password cannot be shown, read or indexed.
        if hasattr(value, 'seek'):
            value.seek(0)
            data = value.read()
            value.seek(pos)
            if pdf_problem(data=data) == PASSWORD_PROTECTED_MESSAGE:
                raise serializers.ValidationError(PASSWORD_PROTECTED_MESSAGE)

        return value

    def create(self, validated_data):
        author_names = validated_data.pop('author_names', [])
        tag_names = validated_data.pop('tag_names', [])
        domain_names = validated_data.pop('domain_names', [])

        uploaded_file = validated_data.get('file')
        if uploaded_file:
            validated_data['file_size'] = uploaded_file.size

        # One transaction: a failure while linking authors/tags must not leave a document behind,
        # and the PDF already written to storage is removed again.
        document = None
        try:
            with transaction.atomic():
                document = Document.objects.create(**validated_data)
                self._set_m2m(document, author_names, tag_names, domain_names)
        except Exception:
            if document is not None and document.file:
                document.file.storage.delete(document.file.name)
            raise
        return document

    def update(self, instance, validated_data):
        author_names = validated_data.pop('author_names', None)
        tag_names = validated_data.pop('tag_names', None)
        domain_names = validated_data.pop('domain_names', None)

        uploaded_file = validated_data.get('file')
        if uploaded_file:
            validated_data['file_size'] = uploaded_file.size

        old_file_name = instance.file.name if instance.file else ""
        try:
            with transaction.atomic():
                # Saving writes every field (and inserts a missing row again), so start from the
                # current row: `instance` was read earlier and may miss newer changes.
                current = Document.objects.select_for_update().filter(pk=instance.pk).first()
                if current is None:
                    raise Http404
                instance = current
                old_file_name = instance.file.name if instance.file else ""
                document = super().update(instance, validated_data)

                if author_names is not None or tag_names is not None or domain_names is not None:
                    self._set_m2m(
                        document,
                        author_names=author_names,
                        tag_names=tag_names,
                        domain_names=domain_names,
                        is_update=True
                    )
        except Exception:
            # The rolled-back row still points at the old PDF; drop the newly written one.
            new_file_name = instance.file.name if instance.file else ""
            if uploaded_file and new_file_name and new_file_name != old_file_name:
                instance.file.storage.delete(new_file_name)
            raise
        return document

    def _set_m2m(self, document, author_names=None, tag_names=None, domain_names=None, is_update=False):
        # Authors: global Zotero-style registry — same (first_name, last_name) pair is
        # intentionally shared across documents, matching Zotero's Author entity model.
        if author_names is not None:
            if is_update:
                document.documentauthor_set.all().delete()
            for idx, name in enumerate(author_names, start=1):
                parts = name.strip().rsplit(' ', 1)
                first_name = parts[0] if len(parts) > 1 else ''
                last_name = parts[1] if len(parts) > 1 else parts[0]
                author, _ = Author.objects.get_or_create(first_name=first_name, last_name=last_name)
                DocumentAuthor.objects.create(document=document, author=author, author_order=idx)

        if tag_names is not None:
            if is_update:
                document.tags.clear()
            for name in tag_names:
                clean_name = name.strip()
                if clean_name:
                    tag, _ = Tag.objects.get_or_create(name=clean_name)
                    document.tags.add(tag)

        if domain_names is not None:
            if is_update:
                document.domains.clear()
            for name in domain_names:
                clean_name = name.strip()
                if clean_name:
                    domain, _ = Domain.objects.get_or_create(name=clean_name)
                    document.domains.add(domain)
