// Search, draft and delivery contracts. The normalized email/thread model
// lives in types.ts. Delivery is deliberately restricted to drafts already
// owned by the gateway; adapters never expose arbitrary message sending.

import type { MailboxProvider, NormalizedEmail, NormalizedThread } from './types.js';

export type SearchFolder = 'inbox' | 'sent' | 'drafts' | 'archive' | 'all';

/** Provider-neutral search filters; adapters translate to Gmail `q` / Graph `$filter`. */
export interface NormalizedSearchQuery {
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  /** ISO 8601 date or datetime (inclusive lower bound). */
  after?: string;
  /** ISO 8601 date or datetime (exclusive upper bound). */
  before?: string;
  unreadOnly?: boolean;
  hasAttachment?: boolean;
  folder?: SearchFolder;
  limit?: number;
  cursor?: string;
}

/**
 * The form of a message id, where the provider has more than one. Only
 * Microsoft 365 does: `immutable` ids (the ones `email.received` events
 * carry) survive folder moves, regular ids (every other tool) do not. Gmail
 * and Zoho ignore it. With `immutable`, a read also returns immutable ids.
 */
export type MessageIdType = 'immutable';

export interface PaginatedResult<T> {
  items: T[];
  nextCursor?: string;
}

/**
 * A send-as identity as the provider reports it. Only Gmail exposes the
 * signature through its API; Microsoft Graph and Zoho have no equivalent, so
 * their adapters do not implement `listSendingIdentities`.
 */
export interface ProviderSendingIdentity {
  emailAddress: string;
  displayName?: string;
  /** Provider-side HTML signature; absent when the identity has none. */
  signatureHtml?: string;
  isPrimary: boolean;
}

export interface ConnectionHealth {
  status: 'ok' | 'error';
  emailAddress?: string;
  detail?: string;
}

/**
 * Read-side provider contract. One adapter instance is bound to one
 * mailbox. Body content is fetched on demand (`includeBody`) and never
 * persisted. Draft and delivery operations live in a separate interface.
 */
export interface MailProviderAdapter {
  readonly mailboxId: string;
  readonly provider: MailboxProvider;
  verifyConnection(): Promise<ConnectionHealth>;
  searchEmails(query: NormalizedSearchQuery): Promise<PaginatedResult<NormalizedEmail>>;
  getEmail(
    messageId: string,
    options?: { includeBody?: boolean; idType?: MessageIdType },
  ): Promise<NormalizedEmail>;
  getThread(threadId: string, options?: { idType?: MessageIdType }): Promise<NormalizedThread>;
  /** Send-as identities with their provider-side signature, when the provider exposes them (Gmail). */
  listSendingIdentities?(): Promise<ProviderSendingIdentity[]>;
  /**
   * One bounded page of the messages that arrived in the Inbox since
   * `cursor`, for the `email.received` event. `undefined` means the mailbox
   * was never read: the adapter starts a baseline, so a first run never
   * backfills. Every provider request honours `options.signal`.
   */
  listInboxChanges?(
    cursor: string | undefined,
    options?: InboxChangeOptions,
  ): Promise<InboxChanges>;
  /**
   * The bytes of one file of a message in this mailbox, for
   * `prepare_attachment_download`. The ids are the ones `getEmail` lists. A
   * file over the size limit is refused (ATTACHMENT_TOO_LARGE) on the size the
   * provider reports before the download, and on the real byte count after
   * it. Every provider request honours `options.signal`.
   */
  readAttachment?(
    reference: DraftAttachmentReference,
    options: { signal: AbortSignal },
  ): Promise<AttachmentContent>;
}

export interface InboxChangeOptions {
  /** The caller's absolute deadline; aborting it fails the read with PROVIDER_TIMEOUT. */
  signal?: AbortSignal;
}

/**
 * Result of one inbox change read. The cursor is opaque, provider-specific,
 * stored as is after every page, and only valid for the adapter that issued
 * it: a read that stops anywhere resumes from the last stored cursor.
 *
 * Messages may repeat across reads (the event ledger deduplicates them) and
 * are not filtered by sender: the caller skips the mailbox's own identities.
 */
export interface InboxChanges {
  messages: NormalizedEmail[];
  cursor: string;
  /** More changes are ready now: read again with `cursor`. */
  more: boolean;
  /**
   * The read started over from "now": `first_run` when no cursor was given,
   * `cursor_expired` when the provider no longer knows it (Gmail 404, Graph
   * sync state lost, an unreadable stored value). Mail older than the new
   * baseline is never announced.
   */
  reset?: 'first_run' | 'cursor_expired';
}

/**
 * Resolves a live provider access token for a mailbox (refresh handled
 * inside). A refresh honours `options.signal`, the deadline of the request
 * that needed the token.
 */
export interface AccessTokenProvider {
  getAccessToken(
    mailboxId: string,
    correlationId: string,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<{ accessToken: string }>;
}

// ---- Attachments ----
// A draft attaches either files that already sit in the same mailbox (copied
// provider to provider) or local files staged in temporary S3-compatible
// storage via `prepare_attachment_upload`. With DOWNLOAD_ATTACHMENTS on, a
// mailbox file reaches the client through the same storage
// (`prepare_attachment_download`). File bytes never pass through MCP
// arguments or tool responses.

/** A file of a message in a mailbox: ids from `get_email`. */
export interface DraftAttachmentReference {
  messageId: string;
  attachmentId: string;
}

/** A mailbox file with its bytes, as an adapter read it for a download. */
export interface AttachmentContent {
  filename: string;
  mimeType: string;
  data: Uint8Array;
}

/** A local file staged for this mailbox via `prepare_attachment_upload`. */
export interface DraftAttachmentUploadReference {
  uploadId: string;
}

/** Either a mailbox-resident file or a staged local upload. */
export type DraftAttachmentSpec = DraftAttachmentReference | DraftAttachmentUploadReference;

export function isUploadedAttachmentReference(
  spec: DraftAttachmentSpec,
): spec is DraftAttachmentUploadReference {
  return 'uploadId' in spec;
}

/** A staged local file whose bytes have been fetched and verified by the gateway. */
export interface DraftUploadedAttachment {
  filename: string;
  mimeType: string;
  data: Uint8Array;
}

/** What a draft carries after the call, as the provider reports it. */
export interface DraftAttachmentSummary {
  filename: string;
  mimeType: string;
  size?: number;
}

// ---- Draft and delivery contract ----
// Sending accepts a provider draft id only. Creating and sending an arbitrary
// message in one provider call is intentionally not part of this contract.

export interface ProviderDraftInput {
  to: string[];
  /** Addresses in copy, already validated and deduplicated by the gateway. */
  cc?: string[];
  /** Optional verified sending identity of the mailbox (primary address or alias). */
  from?: string;
  /** Display name to pair with `from`; adapters format it per provider. */
  fromDisplayName?: string;
  subject: string;
  textBody?: string;
  htmlBody?: string;
  replyTo?: string;
  /** Files to copy into the draft, from messages of this mailbox. */
  attachments?: DraftAttachmentReference[];
  /** Staged local files to attach directly to the draft. */
  uploadedAttachments?: DraftUploadedAttachment[];
}

export interface ProviderReplyDraftInput {
  sourceMessageId: string;
  replyMode: 'reply' | 'replyAll';
  /** Optional verified sending identity of the mailbox (primary address or alias). */
  from?: string;
  /** Display name to pair with `from`; adapters format it per provider. */
  fromDisplayName?: string;
  textBody?: string;
  htmlBody?: string;
  /** Append the quoted original below the body (default true); the body already carries the signature. */
  quoteOriginal?: boolean;
  /** IANA time zone for the quote attribution line (default UTC). */
  quoteTimeZone?: string;
  /** Files to copy into the draft, from messages of this mailbox. */
  attachments?: DraftAttachmentReference[];
  /** Staged local files to attach directly to the draft. */
  uploadedAttachments?: DraftUploadedAttachment[];
}

export interface ProviderDraftUpdate {
  to?: string[];
  /**
   * Replaces the draft's cc list; an empty list removes every cc address.
   * Absent: the draft keeps its cc, also when the body is replaced.
   */
  cc?: string[];
  /** Optional verified sending identity of the mailbox (primary address or alias). */
  from?: string;
  /** Display name to pair with `from`; adapters format it per provider. */
  fromDisplayName?: string;
  subject?: string;
  textBody?: string;
  htmlBody?: string;
  /**
   * When a reply draft's body is replaced, the provider message to quote again
   * below the new body, so the update does not drop the conversation history.
   */
  quoteOriginalMessageId?: string;
  /** IANA time zone for the quote attribution line (default UTC). */
  quoteTimeZone?: string;
  /**
   * Files to add to the draft, from messages of this mailbox. The files the
   * draft already carries are always kept, also when the body is replaced.
   */
  addAttachments?: DraftAttachmentReference[];
  /**
   * Staged local files to add to the draft. The files the draft already carries
   * are always kept, also when the body is replaced.
   */
  addUploadedAttachments?: DraftUploadedAttachment[];
}

export interface ProviderDraftSnapshot {
  providerDraftId: string;
  providerMessageId?: string;
  /** Resolved mailbox primary/alias identity when the provider exposes it. */
  from?: string;
  threadId?: string;
  conversationId?: string;
  internetMessageId?: string;
  providerWebUrl?: string;
  subject?: string;
  to?: string[];
  /** The draft's cc addresses; absent when it has none or the provider did not report them. */
  cc?: string[];
  /**
   * True when the provider's original quote could not be preserved and the
   * gateway rebuilt it from the source message.
   */
  quoteRebuilt?: boolean;
  /**
   * The draft's files after a call that attached some. Absent when the call
   * attached nothing: a create or an update without files does not list them.
   */
  attachments?: DraftAttachmentSummary[];
}

export interface ProviderSendReceipt {
  /** Provider id of the accepted/sent message when the API returns one. */
  providerMessageId?: string;
  threadId?: string;
  conversationId?: string;
  internetMessageId?: string;
}

export interface MailDraftAdapter {
  readonly mailboxId: string;
  readonly provider: MailboxProvider;
  createDraft(input: ProviderDraftInput): Promise<ProviderDraftSnapshot>;
  createReplyDraft(input: ProviderReplyDraftInput): Promise<ProviderDraftSnapshot>;
  updateDraft(providerDraftId: string, update: ProviderDraftUpdate): Promise<ProviderDraftSnapshot>;
  getDraft(providerDraftId: string): Promise<ProviderDraftSnapshot>;
  /** Resolves the stable provider draft behind a message id returned by draft-folder search. */
  getDraftByMessageId(providerMessageId: string): Promise<ProviderDraftSnapshot>;
  /** Sends exactly this existing draft; it must not accept arbitrary content. */
  sendDraft(providerDraftId: string): Promise<ProviderSendReceipt>;
  /** MUST verify the target is a draft and refuse anything else. */
  deleteDraft(providerDraftId: string): Promise<void>;
}
