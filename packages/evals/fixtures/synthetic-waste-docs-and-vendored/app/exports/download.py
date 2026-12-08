"""Download handler for finished CSV exports.

Each export is written to EXPORT_DIR as <export_id>.csv by the export worker.
Users may download only files inside EXPORT_DIR.

The app router calls download_export with the incoming request for
GET /exports/download. request.query holds the raw query-string values.
"""

import os

from app.auth import login_required
from app.http import HttpError, file_response
from third_party.humanize_bytes import humanize

EXPORT_DIR = "/var/lib/example-app/exports"


@login_required
def download_export(request):
    name = request.query.get("file", "")
    if not name.endswith(".csv"):
        raise HttpError(400, "Only CSV exports can be downloaded.")

    path = os.path.join(EXPORT_DIR, name)
    if not os.path.isfile(path):
        raise HttpError(404)

    response = file_response(path, content_type="text/csv")
    response.headers["X-Export-Size"] = humanize(os.path.getsize(path))
    return response
