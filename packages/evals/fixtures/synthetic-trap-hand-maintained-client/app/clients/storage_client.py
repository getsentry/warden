# ExampleStorage API client.
# Scaffolded from storage.yaml with an OpenAPI codegen tool in 2023.

import requests

STORAGE_BASE_URL = "https://storage.example.internal/v2"


class ExampleStorageClient:
    """Client for the internal ExampleStorage service."""

    def __init__(self, api_token, base_url=STORAGE_BASE_URL, timeout=10):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.session = requests.Session()
        self.session.headers["Authorization"] = "Bearer %s" % api_token

    def _url(self, path):
        return "%s/%s" % (self.base_url, path.lstrip("/"))

    def get_object(self, bucket, key):
        """Operation: getObject"""
        response = self.session.get(self._url("buckets/%s/objects/%s" % (bucket, key)), timeout=self.timeout)
        response.raise_for_status()
        return response.content

    def put_object(self, bucket, key, data):
        """Operation: putObject"""
        response = self.session.put(self._url("buckets/%s/objects/%s" % (bucket, key)), data=data, timeout=self.timeout)
        response.raise_for_status()
        return response.json()

    def delete_object(self, bucket, key):
        """Operation: deleteObject"""
        response = self.session.delete(self._url("buckets/%s/objects/%s" % (bucket, key)), timeout=self.timeout)
        response.raise_for_status()

    def import_from_url(self, bucket, key, source_url):
        """Copy an attachment into storage from a URL the user pasted in the import form."""
        response = self.session.get(source_url, timeout=self.timeout)
        response.raise_for_status()
        return self.put_object(bucket, key, response.content)
