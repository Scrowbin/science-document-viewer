from rest_framework.exceptions import ValidationError


def request_object(request):
    """request.data as a mapping (JSON object or form); any other JSON body is a 400, not a crash."""
    if not isinstance(request.data, dict):
        raise ValidationError({"detail": "The request body must be a JSON object."})
    return request.data


def reject_null_characters(value, name):
    """PostgreSQL cannot store or compare text containing NUL."""
    if isinstance(value, str) and "\x00" in value:
        raise ValidationError({name: "Null characters are not allowed."})
    return value
