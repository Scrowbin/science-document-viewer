from django.db import transaction
from rest_framework.exceptions import NotFound


def save_current_row(serializer, **kwargs):
    """serializer.save() on the row as it is now.

    The instance was read at the start of the request, and save() writes every field of it; if
    the row was deleted meanwhile (e.g. from another tab), save() would even insert it again.
    The current row is locked and used instead, or the request ends with 404.
    """
    model = type(serializer.instance)
    with transaction.atomic():
        current = model.objects.select_for_update().filter(pk=serializer.instance.pk).first()
        if current is None:
            raise NotFound()
        serializer.instance = current
        return serializer.save(**kwargs)
