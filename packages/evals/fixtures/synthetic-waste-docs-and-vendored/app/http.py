"""Minimal request and response types used by the app router."""


class HttpError(Exception):
    def __init__(self, status, message=""):
        super().__init__(message)
        self.status = status
        self.message = message


class Response:
    def __init__(self, body, status=200, headers=None):
        self.body = body
        self.status = status
        self.headers = dict(headers or {})


def file_response(path, content_type):
    """Stream the file at path as an attachment."""
    with open(path, "rb") as handle:
        body = handle.read()
    return Response(
        body,
        headers={
            "Content-Type": content_type,
            "Content-Disposition": "attachment",
        },
    )
