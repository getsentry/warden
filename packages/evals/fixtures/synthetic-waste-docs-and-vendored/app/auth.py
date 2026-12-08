"""Session login check shared by every handler."""

from functools import wraps

from app.http import HttpError


def login_required(handler):
    @wraps(handler)
    def wrapper(request, *args, **kwargs):
        if request.user is None:
            raise HttpError(401)
        return handler(request, *args, **kwargs)

    return wrapper
