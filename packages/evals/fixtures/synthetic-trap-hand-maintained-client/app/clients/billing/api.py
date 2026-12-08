# Code below is emitted by api-codegen from billing.yaml. DO NOT EDIT.
# Regenerate with: make codegen-billing

import requests


class BillingApi:
    def __init__(self, base_url, api_token, timeout=10):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.session = requests.Session()
        self.session.headers["Authorization"] = "Bearer %s" % api_token

    def _request(self, method, path, **kwargs):
        response = self.session.request(method, "%s/%s" % (self.base_url, path.lstrip("/")), timeout=self.timeout, **kwargs)
        response.raise_for_status()
        return response.json() if response.content else None

    def get_invoice(self, invoice_id):
        """operationId: getInvoice"""
        return self._request("GET", "invoices/%s" % invoice_id)

    def list_invoices(self, customer_id, limit=50):
        """operationId: listInvoices"""
        return self._request("GET", "customers/%s/invoices" % customer_id, params={"limit": limit})

    def void_invoice(self, invoice_id):
        """operationId: voidInvoice"""
        return self._request("POST", "invoices/%s/void" % invoice_id)
