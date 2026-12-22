# Architecture decision records

Each record states a decision, the context behind it, the alternatives that were rejected and the
consequences.

| ADR                                                       | Title                                             | Status                                 |
| --------------------------------------------------------- | ------------------------------------------------- | -------------------------------------- |
| [0001](0001-multitenant-entra-app-with-tenant-pinning.md) | Multi-tenant Entra app with tenant pinning        | Accepted                               |
| [0002](0002-zoho-provider-code-level-non-delivery.md)     | Zoho as a third provider                          | Accepted; non-delivery part superseded |
| [0003](0003-autonomous-draft-delivery.md)                 | Autonomous, idempotent delivery of managed drafts | Accepted                               |
| [0004](0004-mcp-events-email-received.md)                 | Wake AI clients on new mail with MCP Events       | Accepted                               |
| [0005](0005-draft-attachments-by-reference.md)            | Draft attachments by reference                    | Accepted; no-download rule superseded  |
| [0006](0006-local-draft-attachment-uploads.md)            | Local draft attachment uploads via S3 storage     | Accepted; no-download rule superseded  |
| [0007](0007-attachment-downloads.md)                      | Attachment downloads through signed storage URLs  | Accepted                               |

ADR 0003 supersedes the non-delivery rule in ADR 0002. ADR 0007 supersedes the rule of ADR 0005 and
ADR 0006 that file content never reaches a client: `DOWNLOAD_ATTACHMENTS` is now an opt-in flag. The gateway keeps delegated OAuth per
mailbox, provider-neutral tools, PostgreSQL with encrypted tokens, no permanent email-body storage
and stable prospect assignments.
