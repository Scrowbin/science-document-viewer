"""Checks that an uploaded PDF can be used by the viewer and the indexer."""
import logging

logger = logging.getLogger(__name__)

PASSWORD_PROTECTED_MESSAGE = (
    "This PDF is password protected, so it cannot be opened, read or indexed. "
    "Remove the password (for example, save or print it as a new PDF) and upload it again."
)
DAMAGED_MESSAGE = "This PDF is damaged or cannot be read."


def pdf_problem(path=None, data=None):
    """Returns a message when the PDF cannot be used, or None when it opens.

    A PDF that needs a password to open is refused; one with only an owner password
    (printing or copying restrictions) opens without one and is accepted.
    """
    try:
        import pymupdf
        pdf = pymupdf.open(path) if path is not None else pymupdf.open(stream=data, filetype="pdf")
        with pdf:
            if pdf.needs_pass:
                return PASSWORD_PROTECTED_MESSAGE
            if pdf.page_count < 1:
                return DAMAGED_MESSAGE
    except Exception as e:
        logger.warning("File could not be opened as a PDF: %s", e)
        return DAMAGED_MESSAGE
    return None
