# Exports

Finished exports appear on the **Exports** page. Each row links to
`/exports/download?file=<export_id>.csv`.

## Retention

The export worker deletes files older than 7 days. Download links stop
working after that, and the page shows the export as expired.

## Size

The `X-Export-Size` response header shows the file size in a human-readable
form, such as `12.4 MB`. Large exports can take a few minutes to finish.

## Troubleshooting

- **404 on download**: the export expired or has not finished yet.
- **400 on download**: the link was edited. Use the link from the Exports page.
