import {
  appendQuotedOriginal,
  DRAFT_FILE_COPY_DEADLINE_MS,
  assertAttachmentDownloadSize,
  assertDraftAttachmentBudget,
  attachmentNotFound,
  malformedProviderResponse,
  readProviderJson,
  GatewayError,
  parseAddressHeader,
  parseHeaderDateIso,
  parseReferences,
  textToHtml,
  type AccessTokenProvider,
  type DraftAttachmentReference,
  type DraftAttachmentSummary,
  type DraftUploadedAttachment,
  type GatewayErrorCode,
  type InboxChanges,
  type MailDraftAdapter,
  type MailProviderAdapter,
  type NormalizedEmail,
  type NormalizedEmailAddress,
  type NormalizedSearchQuery,
  type NormalizedThread,
  type ProviderDraftInput,
  type ProviderDraftSnapshot,
  type ProviderDraftUpdate,
  type ProviderReplyDraftInput,
  type ProviderSendReceipt,
} from '@yempik/core';

/**
 * Zoho Mail adapter. Three provider traits shape everything below.
 *
 * 1. Message paths are folder-scoped: content, headers and delete all require
 *    the folder id alongside the message id. The normalized `messageId` is
 *    therefore a composite `folderId:messageId` ref (see `encodeMessageRef`).
 *    A message moved to another folder invalidates a previously handed-out ref.
 * 2. RFC 5322 headers are a separate request per message. `searchEmails` stays
 *    on the cheap list payload and leaves `internetMessageId`/`references`
 *    empty (the same posture the Microsoft adapter already takes), while
 *    `getEmail` and `createReplyDraft` hydrate them.
 * 3. There is no endpoint that edits a draft in place, so `updateDraft` writes
 *    a replacement draft and then removes the previous one. The draft service
 *    persists the returned `providerDraftId`, so the gateway-side draft id is
 *    unaffected.
 *
 * Zoho has no endpoint documented for delivering an existing Zoho Mail draft.
 * `sendDraft` therefore reads the gateway-owned draft, submits the same content
 * to the send endpoint, and best-effort removes the old provider draft.
 */

const REQUEST_TIMEOUT_MS = 15_000;
/**
 * One absolute deadline for everything a send does before its delivery
 * request: draft read, listing, file copy and token. The draft service stops
 * waiting for a Zoho send after 45 s. Preparation (25 s) plus the delivery
 * request (`REQUEST_TIMEOUT_MS`, 15 s) is 40 s, which stays inside that bound.
 */
const ZOHO_SEND_PREPARATION_DEADLINE_MS = 25_000;
/**
 * Bounds the best-effort removal of the draft copy after Zoho accepted
 * delivery. Preparation (25 s) plus delivery (15 s) plus cleanup (4 s) is 44 s,
 * which stays inside the 45 s the draft service waits for a Zoho send, so a
 * slow delete cannot turn a confirmed send into an unknown one.
 */
const ZOHO_SEND_CLEANUP_TIMEOUT_MS = 4_000;
const DEFAULT_RESULT_LIMIT = 20;
const MAX_RESULT_LIMIT = 200;
const DRAFT_MODE = 'draft';

interface ZohoAdapterOptions {
  mailboxId: string;
  emailAddress: string;
  aliases?: string[];
  correlationId: string;
  tokenProvider: AccessTokenProvider;
  /** Region-specific mail host, e.g. `https://mail.zoho.eu`. */
  apiBaseUrl: string;
  fetchImpl?: typeof fetch;
}

interface ZohoEnvelope<T> {
  status?: { code?: number; description?: string };
  data?: T;
}

/** Message shape shared by the list, search and details endpoints. */
interface ZohoMessage {
  messageId?: string | number;
  folderId?: string | number;
  threadId?: string | number;
  subject?: string;
  summary?: string;
  fromAddress?: string;
  sender?: string;
  toAddress?: string;
  ccAddress?: string;
  mailFormat?: string;
  receivedTime?: string | number;
  sentDateInGMT?: string | number;
  hasAttachment?: string | number;
  status?: string | number;
}

interface ZohoFolder {
  folderId?: string | number;
  folderName?: string;
  folderType?: string;
}

interface ZohoAccount {
  accountId?: string | number;
  primaryEmailAddress?: string;
}

type NotFoundCode = Extract<
  GatewayErrorCode,
  'MESSAGE_NOT_FOUND' | 'THREAD_NOT_FOUND' | 'DRAFT_NOT_FOUND'
>;

type ZohoMethod = 'GET' | 'POST' | 'DELETE';

interface ZohoRequestOptions {
  method?: ZohoMethod;
  body?: unknown;
  notFoundCode?: NotFoundCode;
  /** The caller's deadline, on top of the per-request timeout. */
  signal?: AbortSignal | undefined;
  /**
   * Set by the event worker (the Inbox scan), whose page becomes a cursor, by
   * the file listing of a draft, and by the content and header reads of a
   * send, whose results decide what a send carries: a success body must be
   * read in full. Every other call reads its body
   * leniently, exactly as before MCP Events.
   */
  eventRead?: boolean;
  /**
   * A deadline that holds only until the request is dispatched. It bounds the
   * token acquisition, and the call is refused with `deliveryNotAttempted`
   * when the deadline has passed before the request leaves. Once dispatched,
   * only the per-request timeout bounds the call.
   */
  dispatchDeadline?: AbortSignal;
}

export interface ZohoMessageRef {
  folderId: string;
  messageId: string;
}

/** Joins the two identifiers Zoho needs into the single id the contract exposes. */
export function encodeMessageRef(ref: ZohoMessageRef): string {
  return `${ref.folderId}:${ref.messageId}`;
}

/**
 * Splits a composite ref. Zoho ids are numeric, so the first colon is an
 * unambiguous separator.
 */
export function parseMessageRef(value: string): ZohoMessageRef | undefined {
  const separator = value.indexOf(':');
  if (separator <= 0) return undefined;
  const folderId = value.slice(0, separator);
  const messageId = value.slice(separator + 1);
  if (!folderId || !messageId) return undefined;
  return { folderId, messageId };
}

function escapeSearchValue(value: string): string {
  // `::` separates conditions in Zoho's search grammar, so a literal colon pair
  // inside a user term would silently start a new condition.
  return value.replaceAll('::', ': :').trim();
}

/**
 * Builds Zoho's `searchKey`: `field:value` conditions joined by `::`, which
 * Zoho reads as AND. Returns undefined when the query has nothing the search
 * endpoint understands, so the caller falls back to the folder listing.
 */
export function translateZohoSearchKey(query: NormalizedSearchQuery): string | undefined {
  const conditions: string[] = [];
  if (query.text) conditions.push(`entire:${escapeSearchValue(query.text)}`);
  if (query.from) conditions.push(`from:${escapeSearchValue(query.from)}`);
  if (query.to) conditions.push(`to:${escapeSearchValue(query.to)}`);
  if (query.subject) conditions.push(`subject:${escapeSearchValue(query.subject)}`);
  if (query.hasAttachment === true) conditions.push('has:attachment');
  return conditions.length === 0 ? undefined : conditions.join('::');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const retryAt = Date.parse(value);
  if (Number.isNaN(retryAt)) return undefined;
  return Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
}

function isTimeoutError(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.name === 'string' &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function gatewayError(
  code: GatewayErrorCode,
  message: string,
  correlationId: string,
  retryable: boolean,
  details: { cause?: unknown; retryAfterSeconds?: number } = {},
): GatewayError {
  return new GatewayError(code, message, {
    retryable,
    correlationId,
    ...(details.cause === undefined ? {} : { cause: details.cause }),
    ...(details.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: details.retryAfterSeconds }),
  });
}

const DETAIL_FIELD_MAX_LENGTH = 200;

function detailField(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).trim();
  if (text.length === 0) return undefined;
  return text.length <= DETAIL_FIELD_MAX_LENGTH
    ? text
    : `${text.slice(0, DETAIL_FIELD_MAX_LENGTH)}…`;
}

/**
 * Builds the evidence every failed Zoho call carries: the HTTP status plus
 * whatever the error envelope (`{status: {description}, data: {errorCode,
 * moreInfo}}`) says about the refusal. Fields are trimmed, bounded and skipped
 * when absent, so a non-JSON body still yields `HTTP <status>`. Pure: the
 * caller passes the already-parsed payload.
 */
export function zohoErrorDetail(status: number, payload: unknown): string {
  const envelope = isRecord(payload) ? payload : {};
  const envelopeStatus = isRecord(envelope.status) ? envelope.status : {};
  const data = isRecord(envelope.data) ? envelope.data : {};
  return [
    `HTTP ${status}`,
    detailField(data.errorCode),
    detailField(envelopeStatus.description),
    detailField(data.moreInfo),
  ]
    .filter((part): part is string => part !== undefined)
    .join(', ');
}

/**
 * Maps a non-2xx Zoho response onto a gateway error. Every message ends with
 * the `zohoErrorDetail` evidence, which is the only trace of the provider's own
 * explanation. Only 5xx is retryable; any other unmapped status (a bare 404
 * included) is a definitive refusal, so it becomes `PROVIDER_REJECTED` rather
 * than the uncertain `PROVIDER_UNAVAILABLE`.
 */
function responseError(
  response: Response,
  payload: unknown,
  correlationId: string,
  notFoundCode?: NotFoundCode,
): GatewayError {
  const detail = zohoErrorDetail(response.status, payload);
  if (response.status === 401) {
    return gatewayError(
      'TOKEN_EXPIRED',
      `Zoho rejected the access token (${detail})`,
      correlationId,
      false,
    );
  }
  if (response.status === 429) {
    const retryAfter = retryAfterSeconds(response);
    return gatewayError(
      'PROVIDER_RATE_LIMIT',
      `Zoho Mail rate limit exceeded (${detail})`,
      correlationId,
      true,
      retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter },
    );
  }
  if (response.status === 404 && notFoundCode) {
    const notFoundMessage = {
      MESSAGE_NOT_FOUND: 'Zoho message not found',
      THREAD_NOT_FOUND: 'Zoho thread not found',
      DRAFT_NOT_FOUND: 'Zoho draft not found',
    } as const;
    return gatewayError(
      notFoundCode,
      `${notFoundMessage[notFoundCode]} (${detail})`,
      correlationId,
      false,
    );
  }
  if (response.status >= 500) {
    return gatewayError(
      'PROVIDER_UNAVAILABLE',
      `Zoho Mail is temporarily unavailable (${detail})`,
      correlationId,
      true,
    );
  }
  if (response.status === 400) {
    return gatewayError(
      'INVALID_QUERY',
      `Zoho Mail rejected the request (${detail})`,
      correlationId,
      false,
    );
  }
  return gatewayError(
    response.status === 403 ? 'AUTH_REQUIRED' : 'PROVIDER_REJECTED',
    `Zoho Mail refused the request (${detail})`,
    correlationId,
    false,
  );
}

const isIdentifier = (value: unknown): value is string | number =>
  typeof value === 'string' || typeof value === 'number';

/**
 * The messages of a validated listing envelope: `data` must be a list whose
 * entries carry a message id, with text or numeric fields where Zoho
 * documents them. An Inbox scan commits its position after every page, so a
 * listing it cannot vouch for fails the read instead of ending the scan.
 */
function parseMessageList(payload: unknown, correlationId: string): ZohoMessage[] {
  const malformed = () =>
    malformedProviderResponse('Zoho Mail', 'a malformed message listing', correlationId);
  if (!isRecord(payload) || !Array.isArray(payload.data)) throw malformed();
  return payload.data.map((entry: unknown) => {
    if (!isRecord(entry) || !isIdentifier(entry.messageId)) throw malformed();
    for (const field of ['folderId', 'threadId', 'receivedTime', 'sentDateInGMT'] as const) {
      if (entry[field] !== undefined && !isIdentifier(entry[field])) throw malformed();
    }
    for (const field of ['subject', 'summary', 'fromAddress', 'sender', 'toAddress'] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') throw malformed();
    }
    return entry;
  });
}

function asString(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  return text.length === 0 ? undefined : text;
}

function epochIso(value: string | number | undefined): string | undefined {
  const text = asString(value);
  if (text === undefined) return undefined;
  const milliseconds = Number(text);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return undefined;
  return new Date(milliseconds).toISOString();
}

function zohoFlag(value: string | number | undefined): boolean {
  const text = asString(value);
  return text === '1' || text === 'true';
}

/**
 * Case-insensitive lookup over the `headerContent` map, which returns every
 * header as an array because headers may repeat.
 */
export function headerValue(headerContent: unknown, name: string): string | undefined {
  if (!isRecord(headerContent)) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headerContent)) {
    if (key.toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) {
      for (const entry of value as unknown[]) {
        if (typeof entry === 'string' && entry.trim().length > 0) return entry.trim();
      }
      return undefined;
    }
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  }
  return undefined;
}

/** Zoho writes this literal into address fields that carry no address. */
const ZOHO_ABSENT_FIELD = 'Not Provided';

const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  quot: '"',
  amp: '&',
  apos: "'",
  nbsp: ' ',
};

/** Decodes the HTML entities Zoho applies to text fields of list and details payloads. */
export function decodeZohoText(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (entity: string, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith('#')) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return HTML_NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

function zohoAddressField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const decoded = decodeZohoText(value).trim();
  return decoded.length === 0 || decoded === ZOHO_ABSENT_FIELD ? undefined : decoded;
}

const ZOHO_ADDRESS_FIELDS = ['fromAddress', 'sender', 'toAddress', 'ccAddress'] as const;
const ZOHO_TEXT_FIELDS = ['subject', 'summary'] as const;

/**
 * Restores the wire form of a Zoho message. Zoho HTML-escapes addresses,
 * subject and summary (`&lt;a@b&gt;`, `&quot;Name&quot;`) and writes the
 * literal `Not Provided` into empty address fields. Decoding once, where a
 * payload enters the adapter, keeps search results and the send path honest:
 * echoing `&lt;a@b&gt;` back as `toAddress` made Zoho refuse every delivery
 * with "Special characters present in recipients' address".
 */
export function decodeZohoMessage(message: ZohoMessage): ZohoMessage {
  const decoded: ZohoMessage = { ...message };
  for (const field of ZOHO_ADDRESS_FIELDS) {
    const value = zohoAddressField(message[field]);
    if (value === undefined) delete decoded[field];
    else decoded[field] = value;
  }
  for (const field of ZOHO_TEXT_FIELDS) {
    const value = message[field];
    if (value !== undefined) decoded[field] = decodeZohoText(value);
  }
  return decoded;
}

/** Normalizes a Zoho list/details entry. Body and RFC headers are layered on separately. */
export function normalizeZohoMessage(message: ZohoMessage, mailboxId: string): NormalizedEmail {
  const folderId = asString(message.folderId) ?? '';
  const rawMessageId = asString(message.messageId) ?? '';
  const threadId = asString(message.threadId);
  const from = parseAddressHeader(message.fromAddress ?? message.sender)[0];
  const receivedAt = epochIso(message.receivedTime);
  const sentAt = epochIso(message.sentDateInGMT);

  return {
    mailboxId,
    provider: 'zoho',
    messageId: encodeMessageRef({ folderId, messageId: rawMessageId }),
    replyTo: [],
    to: parseAddressHeader(message.toAddress),
    cc: parseAddressHeader(message.ccAddress),
    subject: message.subject ?? '',
    // Zoho marks a read message with status "1".
    isRead: zohoFlag(message.status),
    isDraft: false,
    hasAttachments: zohoFlag(message.hasAttachment),
    folderIds: folderId ? [folderId] : [],
    labelIds: [],
    references: [],
    ...(threadId === undefined ? {} : { threadId, conversationId: threadId }),
    ...(from === undefined ? {} : { from }),
    ...(message.summary === undefined ? {} : { snippet: message.summary }),
    ...(receivedAt === undefined ? {} : { receivedAt }),
    ...(sentAt === undefined ? {} : { sentAt }),
  };
}

function messageTimestamp(message: NormalizedEmail): number {
  const value = message.receivedAt ?? message.sentAt;
  if (!value) return 0;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function normalizeThread(
  messages: NormalizedEmail[],
  mailboxId: string,
  threadId: string,
): NormalizedThread {
  const ordered = [...messages].sort(
    (left, right) => messageTimestamp(left) - messageTimestamp(right),
  );
  const participants: NormalizedEmailAddress[] = [];
  const seenAddresses = new Set<string>();

  for (const message of ordered) {
    const addresses = [...(message.from ? [message.from] : []), ...message.to, ...message.cc];
    for (const address of addresses) {
      const key = address.address.trim().toLowerCase();
      if (key && !seenAddresses.has(key)) {
        seenAddresses.add(key);
        participants.push(address);
      }
    }
  }

  const newest = ordered.at(-1);
  return {
    mailboxId,
    provider: 'zoho',
    threadId,
    subject: newest?.subject ?? '',
    participants,
    messages: ordered,
    lastActivityAt: newest?.receivedAt ?? newest?.sentAt ?? new Date(0).toISOString(),
  };
}

function decodeCursor(cursor: string, correlationId: string): number {
  const decoded = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!Number.isInteger(decoded) || decoded < 1) {
    throw gatewayError('INVALID_QUERY', 'Invalid Zoho pagination cursor', correlationId, false);
  }
  return decoded;
}

function encodeCursor(start: number): string {
  return Buffer.from(String(start), 'utf8').toString('base64url');
}

const INBOX_PAGE_SIZE = 50;
/**
 * Rows re-read from the previous page. Offsets shift between calls when
 * messages leave the Inbox; the next page must still contain these rows,
 * which proves no row fell between the two pages. When they are missing the
 * scan starts over from the watermark, and the event ledger drops what is
 * read twice.
 */
const INBOX_PAGE_OVERLAP = 10;

/** The newest receivedTime seen and every id seen at exactly that millisecond. */
export interface ZohoInboxMark {
  receivedTime: number;
  messageIds: string[];
}

/**
 * Inbox position for `email.received`. `watermark` is what the last complete
 * scan reached: everything at or before it was read. A scan reads newest
 * first, one page per call, and only replaces the watermark once it reaches
 * it, so a burst larger than one call never moves the watermark past mail
 * still unread. `scan` is the scan in progress: the next offset and the
 * newest mark it has seen so far.
 */
export interface ZohoInboxCursor {
  watermark: ZohoInboxMark;
  /** `overlap`: ids of the previous page's last rows, which the next page must contain. */
  scan?: { start: number; newest: ZohoInboxMark; overlap: string[] };
}

export function encodeInboxCursor(cursor: ZohoInboxCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function parseMark(value: unknown): ZohoInboxMark | undefined {
  if (!isRecord(value)) return undefined;
  const { receivedTime, messageIds } = value;
  if (typeof receivedTime !== 'number' || !Number.isSafeInteger(receivedTime) || receivedTime < 0) {
    return undefined;
  }
  if (!Array.isArray(messageIds) || !messageIds.every((id) => typeof id === 'string')) {
    return undefined;
  }
  return { receivedTime, messageIds };
}

/** Undefined when the value is not a cursor this adapter wrote. */
export function decodeInboxCursor(value: string): ZohoInboxCursor | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const watermark = parseMark(parsed.watermark);
  if (watermark === undefined) return undefined;
  if (parsed.scan === undefined) return { watermark };
  const scan = parsed.scan;
  if (!isRecord(scan)) return undefined;
  const newest = parseMark(scan.newest);
  const { start, overlap } = scan;
  if (
    newest === undefined ||
    typeof start !== 'number' ||
    !Number.isSafeInteger(start) ||
    start < 1
  ) {
    return undefined;
  }
  // A scan written without its overlap ids cannot prove continuity: start it
  // again from the top. The watermark, and the backlog behind it, stay.
  if (overlap === undefined) return { watermark };
  if (!Array.isArray(overlap) || !overlap.every((id) => typeof id === 'string')) return undefined;
  return { watermark, scan: { start, newest, overlap } };
}

/** No Inbox message predates this (2000-01-01 UTC). */
const EARLIEST_RECEIVED_TIME = Date.UTC(2000, 0, 1);
/** How far ahead of our clock a provider timestamp may be. */
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * The page, once every row has an id and a plausible receivedTime. Both
 * decide where a scan stops and what the next cursor holds, so a row that
 * lacks one fails the page instead of being read as time 0.
 */
function requireScanRows(page: ZohoMessage[], correlationId: string): ZohoMessage[] {
  // A receivedTime outside these bounds is no time a message arrived: stored
  // as a watermark, it would hide every later message.
  const latest = Date.now() + MAX_CLOCK_SKEW_MS;
  for (const message of page) {
    const receivedTime = Number(asString(message.receivedTime));
    if (
      asString(message.messageId) === undefined ||
      !Number.isSafeInteger(receivedTime) ||
      receivedTime < EARLIEST_RECEIVED_TIME ||
      receivedTime > latest
    ) {
      throw malformedProviderResponse(
        'Zoho Mail',
        'an Inbox row without a readable id or receivedTime',
        correlationId,
      );
    }
  }
  return page;
}

function receivedTimeOf(message: ZohoMessage): number {
  const milliseconds = Number(asString(message.receivedTime));
  return Number.isSafeInteger(milliseconds) && milliseconds > 0 ? milliseconds : 0;
}

/** The mark after `messages`, carried forward from `previous` when nothing is newer. */
function advanceMark(previous: ZohoInboxMark, messages: readonly ZohoMessage[]): ZohoInboxMark {
  let newest = previous.receivedTime;
  for (const message of messages) newest = Math.max(newest, receivedTimeOf(message));
  const atNewest = messages
    .filter((message) => receivedTimeOf(message) === newest)
    .flatMap((message) => {
      const id = asString(message.messageId);
      return id === undefined ? [] : [id];
    });
  const carried = newest === previous.receivedTime ? previous.messageIds : [];
  return { receivedTime: newest, messageIds: [...new Set([...carried, ...atNewest])] };
}

/** One entry of the `attachmentinfo` lists (`attachments`, `inline`). */
interface ZohoAttachmentInfo {
  attachmentId?: string | number;
  attachmentName?: string;
  attachmentSize?: string | number;
}

/** A file of a mailbox message, as `attachmentinfo` describes it. */
interface ZohoMessageFile {
  ref: ZohoMessageRef;
  attachmentId: string;
  filename: string;
  size?: number;
  inline: boolean;
}

/** What the upload endpoint returns and the draft and send payloads take back. */
interface ZohoUploadedAttachment {
  storeName: string;
  attachmentPath: string;
  attachmentName: string;
}

/** Files uploaded for one draft write, with the summaries the snapshot reports. */
interface StagedAttachments {
  uploaded: ZohoUploadedAttachment[];
  summaries: DraftAttachmentSummary[];
}

/**
 * The files of one `attachmentinfo` payload. Zoho lists regular files under
 * `attachments` and, with `includeInline=true`, embedded parts under `inline`.
 * A regular entry that is not an object or has no usable id cannot be attached
 * again, and dropping it would let a send go out without that file, so it
 * fails the whole parse. Malformed `inline` entries are skipped: no send or
 * replacement carries them. A payload without a `data` object, or with a list
 * that is not an array, fails too. Every failure is PROVIDER_UNAVAILABLE: a
 * send must never go out on a listing it could not read.
 */
export function parseZohoAttachmentInfo(
  payload: unknown,
  ref: ZohoMessageRef,
  correlationId: string,
): ZohoMessageFile[] {
  if (!isRecord(payload) || !isRecord(payload.data)) {
    throw malformedProviderResponse(
      'Zoho Mail',
      'an attachment listing without data',
      correlationId,
    );
  }
  const { data } = payload;
  const files = (list: unknown, inline: boolean): ZohoMessageFile[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
      throw malformedProviderResponse(
        'Zoho Mail',
        'an attachment listing that is not a list',
        correlationId,
      );
    }
    return (list as unknown[]).flatMap((entry) => {
      const info: ZohoAttachmentInfo | undefined = isRecord(entry) ? entry : undefined;
      const attachmentId =
        info !== undefined && isIdentifier(info.attachmentId)
          ? asString(info.attachmentId)
          : undefined;
      if (info === undefined || attachmentId === undefined) {
        if (inline) return [];
        throw malformedProviderResponse(
          'Zoho Mail',
          'an attachment entry without an id',
          correlationId,
        );
      }
      const size = Number(isIdentifier(info.attachmentSize) ? info.attachmentSize : Number.NaN);
      const filename =
        typeof info.attachmentName === 'string' && info.attachmentName.trim().length > 0
          ? decodeZohoText(info.attachmentName.trim())
          : attachmentId;
      return [
        {
          ref,
          attachmentId,
          filename,
          inline,
          ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
        },
      ];
    });
  };
  return [...files(data.attachments, false), ...files(data.inline, true)];
}

const MIME_TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  txt: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  ics: 'text/calendar',
  eml: 'message/rfc822',
  json: 'application/json',
  xml: 'application/xml',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
};

/**
 * Zoho's attachment metadata carries no MIME type, so it is derived from the
 * file name; unknown extensions are `application/octet-stream`.
 */
export function zohoMimeType(filename: string): string {
  const extension = /\.([a-z0-9]+)$/iu.exec(filename)?.[1]?.toLowerCase();
  return (extension && MIME_TYPES_BY_EXTENSION[extension]) ?? 'application/octet-stream';
}

/**
 * The same error, marked as raised before the delivery request left the
 * gateway, so the draft service does not lock the draft in SEND_STATUS_UNKNOWN.
 * Errors that are not gateway errors become a non-retryable INTERNAL_ERROR
 * that keeps the original as its cause.
 */
function beforeDelivery(error: unknown, correlationId: string): GatewayError {
  if (!(error instanceof GatewayError)) {
    return new GatewayError('INTERNAL_ERROR', 'Zoho send preparation failed', {
      retryable: false,
      correlationId,
      deliveryNotAttempted: true,
      cause: error,
    });
  }
  return new GatewayError(error.code, error.message, {
    retryable: error.retryable,
    correlationId: error.correlationId,
    deliveryNotAttempted: true,
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.retryAfterSeconds }),
    ...(error.cause === undefined ? {} : { cause: error.cause }),
  });
}

function replySubject(subject: string): string {
  return /^re:/iu.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`;
}

export function createZohoAdapter(
  options: ZohoAdapterOptions,
): MailProviderAdapter &
  MailDraftAdapter &
  Required<Pick<MailProviderAdapter, 'listInboxChanges' | 'readAttachment'>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = `${options.apiBaseUrl.replace(/\/+$/u, '')}/api`;
  const ownAddresses = new Set(
    [options.emailAddress, ...(options.aliases ?? [])].map((address) =>
      address.trim().toLowerCase(),
    ),
  );

  let accountIdPromise: Promise<string> | undefined;
  let foldersPromise: Promise<ZohoFolder[]> | undefined;

  function transportError(error: unknown): GatewayError {
    return gatewayError(
      isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
      isTimeoutError(error) ? 'Zoho Mail request timed out' : 'Zoho Mail is unreachable',
      options.correlationId,
      true,
      { cause: error },
    );
  }

  /**
   * One authorized Zoho call. Returns the response when it is a success and
   * throws the mapped gateway error otherwise. `wire` carries the body as it
   * goes on the wire (JSON text or raw file bytes) and how long it may take.
   * Without `timeoutMs` only the caller's signal bounds the call.
   */
  async function send(
    url: URL,
    requestOptions: ZohoRequestOptions,
    wire: { accept: string; contentType?: string; body?: string | ArrayBuffer; timeoutMs?: number },
  ): Promise<Response> {
    const { dispatchDeadline } = requestOptions;
    // A deadline reaches the token provider only when the caller has one.
    const tokenSignal = requestOptions.signal ?? dispatchDeadline;
    let accessToken: string;
    try {
      ({ accessToken } =
        tokenSignal === undefined
          ? await options.tokenProvider.getAccessToken(options.mailboxId, options.correlationId)
          : await options.tokenProvider.getAccessToken(options.mailboxId, options.correlationId, {
              signal: tokenSignal,
            }));
      // A late token must not dispatch after the service gave up.
      if (dispatchDeadline?.aborted) {
        throw gatewayError(
          'PROVIDER_TIMEOUT',
          'Zoho Mail request deadline passed before dispatch',
          options.correlationId,
          true,
        );
      }
    } catch (error) {
      if (dispatchDeadline === undefined) throw error;
      throw beforeDelivery(
        isTimeoutError(error) ? transportError(error) : error,
        options.correlationId,
      );
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: requestOptions.method ?? 'GET',
        headers: {
          authorization: `Zoho-oauthtoken ${accessToken}`,
          accept: wire.accept,
          ...(wire.contentType === undefined ? {} : { 'content-type': wire.contentType }),
        },
        ...(wire.body === undefined ? {} : { body: wire.body }),
        signal: AbortSignal.any([
          ...(wire.timeoutMs === undefined ? [] : [AbortSignal.timeout(wire.timeoutMs)]),
          ...(requestOptions.signal === undefined ? [] : [requestOptions.signal]),
        ]),
      });
    } catch (error) {
      throw transportError(error);
    }
    if (!response.ok) {
      throw responseError(
        response,
        await readJson(response),
        options.correlationId,
        requestOptions.notFoundCode,
      );
    }
    return response;
  }

  async function request<T>(url: URL, requestOptions: ZohoRequestOptions = {}): Promise<T> {
    const hasBody = requestOptions.body !== undefined;
    const response = await send(url, requestOptions, {
      accept: 'application/json',
      ...(hasBody
        ? { contentType: 'application/json', body: JSON.stringify(requestOptions.body) }
        : {}),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    // The event worker reads a success body in full or fails: a body cut
    // off after the headers must never become a committed empty page.
    const payload =
      requestOptions.eventRead === true
        ? await readProviderJson(response, 'Zoho Mail', options.correlationId)
        : await readJson(response);
    return payload as T;
  }

  async function accountId(signal?: AbortSignal): Promise<string> {
    accountIdPromise ??= (async () => {
      const payload = await request<ZohoEnvelope<ZohoAccount[]>>(
        new URL(`${apiBase}/accounts`),
        signal === undefined ? {} : { signal },
      );
      const id = asString(payload.data?.[0]?.accountId);
      if (id === undefined) {
        throw gatewayError(
          'AUTH_REQUIRED',
          'Zoho returned no account for this token',
          options.correlationId,
          false,
        );
      }
      return id;
    })();
    return accountIdPromise;
  }

  async function folders(signal?: AbortSignal): Promise<ZohoFolder[]> {
    foldersPromise ??= (async () => {
      const payload = await request<ZohoEnvelope<ZohoFolder[]>>(
        new URL(`${apiBase}/accounts/${await accountId(signal)}/folders`),
        signal === undefined ? {} : { signal },
      );
      return payload.data ?? [];
    })();
    return foldersPromise;
  }

  /** Resolves a provider-neutral folder onto a Zoho folder id. */
  async function folderId(
    folder: NormalizedSearchQuery['folder'],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (folder === undefined || folder === 'all') return undefined;
    const wanted = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', archive: 'archive' }[folder];
    for (const entry of await folders(signal)) {
      const type = entry.folderType?.trim().toLowerCase();
      const name = entry.folderName?.trim().toLowerCase();
      if (type === wanted || name === wanted) return asString(entry.folderId);
    }
    return undefined;
  }

  async function draftsFolderId(signal?: AbortSignal): Promise<string> {
    const id = await folderId('drafts', signal);
    if (id === undefined) {
      throw gatewayError(
        'PROVIDER_UNAVAILABLE',
        'Zoho mailbox has no Drafts folder',
        options.correlationId,
        false,
      );
    }
    return id;
  }

  function requireRef(value: string, notFoundCode: NotFoundCode): ZohoMessageRef {
    const ref = parseMessageRef(value);
    if (!ref) {
      throw gatewayError(
        notFoundCode,
        `"${value}" is not a Zoho message reference (expected folderId:messageId)`,
        options.correlationId,
        false,
      );
    }
    return ref;
  }

  function messagePath(ref: ZohoMessageRef, account: string, suffix: string): URL {
    return new URL(
      `${apiBase}/accounts/${account}/folders/${encodeURIComponent(ref.folderId)}/messages/${encodeURIComponent(ref.messageId)}${suffix}`,
    );
  }

  /** `strict` reads the body in full and requires the envelope (a send's reference headers). */
  async function readHeaders(
    ref: ZohoMessageRef,
    notFoundCode: NotFoundCode,
    signal?: AbortSignal,
    strict = false,
  ): Promise<Record<string, unknown>> {
    const url = messagePath(ref, await accountId(signal), '/header');
    url.searchParams.set('raw', 'false');
    const payload = await request<ZohoEnvelope<{ headerContent?: unknown }>>(url, {
      notFoundCode,
      signal,
      ...(strict ? { eventRead: true } : {}),
    });
    const headerContent = payload.data?.headerContent;
    // A send takes its reply headers from here: an absent header map must not
    // pass for a message that has none (an empty map is a real answer).
    if (
      strict &&
      (!isRecord(payload.data) || !isRecord(headerContent) || Array.isArray(headerContent))
    ) {
      throw malformedProviderResponse('Zoho Mail', 'no header data', options.correlationId);
    }
    return isRecord(headerContent) ? headerContent : {};
  }

  /**
   * `strict` reads the body in full and requires a string `content`, which may
   * be empty: a send must not go out with the body of a broken read.
   */
  async function readContent(
    ref: ZohoMessageRef,
    signal?: AbortSignal,
    strict = false,
  ): Promise<string | undefined> {
    const payload = await request<ZohoEnvelope<{ content?: string }>>(
      messagePath(ref, await accountId(signal), '/content'),
      { notFoundCode: 'MESSAGE_NOT_FOUND', signal, ...(strict ? { eventRead: true } : {}) },
    );
    if (strict && (!isRecord(payload.data) || typeof payload.data.content !== 'string')) {
      throw malformedProviderResponse('Zoho Mail', 'no message content', options.correlationId);
    }
    return payload.data?.content;
  }

  async function readMessage(
    ref: ZohoMessageRef,
    notFoundCode: NotFoundCode,
    signal?: AbortSignal,
  ): Promise<ZohoMessage> {
    const payload = await request<ZohoEnvelope<ZohoMessage>>(
      messagePath(ref, await accountId(signal), '/details'),
      { notFoundCode, signal },
    );
    const message = payload.data;
    if (!message) {
      throw gatewayError(notFoundCode, 'Zoho message not found', options.correlationId, false);
    }
    // The details payload does not always echo the ids back.
    return decodeZohoMessage({ folderId: ref.folderId, messageId: ref.messageId, ...message });
  }

  /**
   * The files of one message. Regular files always; embedded parts only with
   * `includeInline`. Zoho documents a 400 "Invalid Input" for an unknown
   * message id on this endpoint, so a 400 means the same as a 404 here.
   */
  async function messageFiles(
    ref: ZohoMessageRef,
    notFoundCode: NotFoundCode,
    includeInline: boolean,
    signal?: AbortSignal,
  ): Promise<ZohoMessageFile[]> {
    const url = messagePath(ref, await accountId(signal), '/attachmentinfo');
    if (includeInline) url.searchParams.set('includeInline', 'true');
    try {
      const payload = await request<unknown>(url, { notFoundCode, eventRead: true, signal });
      return parseZohoAttachmentInfo(payload, ref, options.correlationId);
    } catch (error) {
      if (error instanceof GatewayError && error.code === 'INVALID_QUERY') {
        throw gatewayError(notFoundCode, error.message, options.correlationId, false, {
          cause: error,
        });
      }
      throw error;
    }
  }

  /**
   * Resolves attachment references onto mailbox files, one `attachmentinfo`
   * call per distinct message. Inline parts count: `getEmail` lists them too.
   */
  async function resolveAttachments(
    references: readonly DraftAttachmentReference[],
    signal?: AbortSignal,
  ): Promise<ZohoMessageFile[]> {
    const messageIds = [...new Set(references.map((reference) => reference.messageId))];
    const filesByMessage = new Map(
      await Promise.all(
        messageIds.map(
          async (messageId) =>
            [
              messageId,
              await messageFiles(
                requireRef(messageId, 'MESSAGE_NOT_FOUND'),
                'MESSAGE_NOT_FOUND',
                true,
                signal,
              ),
            ] as const,
        ),
      ),
    );
    return references.map(({ messageId, attachmentId }) => {
      const file = filesByMessage
        .get(messageId)
        ?.find((candidate) => candidate.attachmentId === attachmentId);
      if (file === undefined) {
        throw attachmentNotFound(messageId, attachmentId, options.correlationId);
      }
      return file;
    });
  }

  /** The raw bytes of one file, within the caller's copy deadline. */
  async function downloadFile(file: ZohoMessageFile, signal: AbortSignal): Promise<ArrayBuffer> {
    const response = await send(
      messagePath(
        file.ref,
        await accountId(signal),
        `/attachments/${encodeURIComponent(file.attachmentId)}`,
      ),
      { notFoundCode: 'MESSAGE_NOT_FOUND', signal },
      { accept: 'application/octet-stream' },
    );
    try {
      return await response.arrayBuffer();
    } catch (error) {
      throw transportError(error);
    }
  }

  /** Stores bytes with Zoho's raw upload and returns the reference a draft or send takes. */
  async function uploadFile(
    filename: string,
    bytes: ArrayBuffer,
    signal: AbortSignal,
  ): Promise<ZohoUploadedAttachment> {
    const url = new URL(`${apiBase}/accounts/${await accountId(signal)}/messages/attachments`);
    url.searchParams.set('fileName', filename);
    const response = await send(
      url,
      { method: 'POST', signal },
      { accept: 'application/json', contentType: 'application/octet-stream', body: bytes },
    );
    const payload = await readJson(response);
    const data = isRecord(payload) && isRecord(payload.data) ? payload.data : {};
    const { storeName, attachmentPath, attachmentName } = data;
    if (
      typeof storeName !== 'string' ||
      typeof attachmentPath !== 'string' ||
      typeof attachmentName !== 'string'
    ) {
      throw malformedProviderResponse(
        'Zoho Mail',
        'an attachment upload without a store reference',
        options.correlationId,
      );
    }
    return { storeName, attachmentPath, attachmentName };
  }

  /**
   * Copies files into Zoho's upload store for one draft write or send. The
   * budget is checked on the reported sizes before any download, and again on
   * the real byte counts before any upload, so a refused call writes nothing.
   * Files move in parallel, and every download and upload of the call shares
   * one deadline (the caller's, or a fresh copy deadline), so the copy ends
   * before the draft service stops waiting.
   */
  async function stageAttachments(
    files: readonly ZohoMessageFile[],
    signal: AbortSignal = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS),
    uploadedFiles: readonly DraftUploadedAttachment[] = [],
  ): Promise<StagedAttachments | undefined> {
    if (files.length === 0 && uploadedFiles.length === 0) return undefined;
    const uploadedBytes = uploadedFiles.reduce((total, file) => total + file.data.byteLength, 0);
    assertDraftAttachmentBudget(
      files.reduce((total, file) => total + (file.size ?? 0), uploadedBytes),
      options.correlationId,
    );
    const copies = await Promise.all(
      files.map(async (file) => ({
        filename: file.filename,
        mimeType: zohoMimeType(file.filename),
        bytes: await downloadFile(file, signal),
      })),
    );
    const localCopies = uploadedFiles.map((file) => {
      const buffer = new ArrayBuffer(file.data.byteLength);
      new Uint8Array(buffer).set(file.data);
      return {
        filename: file.filename,
        mimeType: file.mimeType,
        bytes: buffer,
      };
    });
    const allCopies = [...copies, ...localCopies];
    assertDraftAttachmentBudget(
      allCopies.reduce((total, { bytes }) => total + bytes.byteLength, 0),
      options.correlationId,
    );
    return {
      uploaded: await Promise.all(
        allCopies.map(({ filename, bytes }) => uploadFile(filename, bytes, signal)),
      ),
      summaries: allCopies.map(({ filename, mimeType, bytes }) => ({
        filename,
        mimeType,
        size: bytes.byteLength,
      })),
    };
  }

  /**
   * A message listing. `eventRead` (the Inbox scan only) reads the body in
   * full and validates every entry; ordinary listings (search, thread) read
   * leniently, exactly as before MCP Events.
   */
  async function listMessages(
    parameters: URLSearchParams,
    eventRead?: { signal: AbortSignal | undefined },
  ): Promise<ZohoMessage[]> {
    const url = new URL(`${apiBase}/accounts/${await accountId(eventRead?.signal)}/messages/view`);
    url.search = parameters.toString();
    if (eventRead === undefined) {
      const payload = await request<ZohoEnvelope<ZohoMessage[]>>(url);
      return (payload.data ?? []).map(decodeZohoMessage);
    }
    const payload = await request<unknown>(url, { signal: eventRead.signal, eventRead: true });
    return parseMessageList(payload, options.correlationId).map(decodeZohoMessage);
  }

  function draftBody(input: { textBody?: string; htmlBody?: string }): {
    content: string;
    mailFormat: 'html' | 'plaintext';
  } {
    // Zoho stores one representation. HTML wins when both are supplied.
    if (input.htmlBody !== undefined) return { content: input.htmlBody, mailFormat: 'html' };
    return { content: input.textBody ?? '', mailFormat: 'plaintext' };
  }

  /**
   * The new body followed by the quoted original, Gmail-style. Zoho's draft
   * endpoint composes no quote itself and stores a single representation, so
   * the result is always HTML: a text-only body is escaped into HTML first.
   * `sourceHeaders` are the original's headers, already read by the caller.
   */
  async function quotedDraftBody(
    body: { textBody?: string; htmlBody?: string },
    sourceRef: ZohoMessageRef,
    sourceHeaders: Record<string, unknown>,
    timeZone: string | undefined,
  ): Promise<{ content: string; mailFormat: 'html' }> {
    const original = await readContent(sourceRef);
    const from = parseAddressHeader(headerValue(sourceHeaders, 'from'))[0];
    const sentAt = parseHeaderDateIso(headerValue(sourceHeaders, 'date'));
    const quoted = appendQuotedOriginal(
      // Only the HTML form is posted, so the text form is left empty.
      { text: '', html: body.htmlBody ?? textToHtml(body.textBody ?? '') },
      {
        ...(from === undefined ? {} : { from }),
        ...(sentAt === undefined ? {} : { sentAt }),
        ...(original === undefined ? {} : { htmlBody: original }),
      },
      timeZone === undefined ? {} : { timeZone },
    );
    return { content: quoted.html, mailFormat: 'html' };
  }

  interface DraftPayload {
    to: string[];
    cc?: string[];
    from?: string;
    subject: string;
    content: string;
    mailFormat: 'html' | 'plaintext';
    replyTo?: string;
    inReplyTo?: string;
    references?: string[];
    /** Files already in Zoho's upload store, attached to the draft. */
    files?: StagedAttachments;
  }

  async function postDraft(payload: DraftPayload): Promise<ProviderDraftSnapshot> {
    const account = await accountId();
    const created = await request<ZohoEnvelope<ZohoMessage>>(
      new URL(`${apiBase}/accounts/${account}/messages`),
      {
        method: 'POST',
        body: {
          // Draft creation always pins the provider endpoint to draft mode.
          mode: DRAFT_MODE,
          // Zoho's draft API takes the bare address only and shows the name
          // configured for that address in Zoho, so `fromDisplayName` is not
          // sent anywhere on this provider.
          fromAddress: payload.from ?? options.emailAddress,
          toAddress: payload.to.join(','),
          subject: payload.subject,
          content: payload.content,
          mailFormat: payload.mailFormat,
          ...(payload.cc === undefined || payload.cc.length === 0
            ? {}
            : { ccAddress: payload.cc.join(',') }),
          ...(payload.replyTo === undefined ? {} : { replyTo: payload.replyTo }),
          ...(payload.inReplyTo === undefined ? {} : { inReplyTo: payload.inReplyTo }),
          ...(payload.references === undefined || payload.references.length === 0
            ? {}
            : { refHeader: payload.references.join(' ') }),
          ...(payload.files === undefined ? {} : { attachments: payload.files.uploaded }),
        },
      },
    );

    const messageId = asString(created.data?.messageId);
    if (messageId === undefined) {
      throw gatewayError(
        'PROVIDER_UNAVAILABLE',
        'Zoho returned no message id for the created draft',
        options.correlationId,
        true,
      );
    }
    const draftFolder = asString(created.data?.folderId) ?? (await draftsFolderId());
    const ref = encodeMessageRef({ folderId: draftFolder, messageId });
    const threadId = asString(created.data?.threadId);

    return {
      providerDraftId: ref,
      providerMessageId: ref,
      ...(threadId === undefined ? {} : { threadId, conversationId: threadId }),
      ...(payload.inReplyTo === undefined ? {} : { internetMessageId: payload.inReplyTo }),
      subject: payload.subject,
      to: payload.to,
      ...(payload.cc === undefined || payload.cc.length === 0 ? {} : { cc: payload.cc }),
    };
  }

  /**
   * The regular files a draft carries, which a replacement or a delivery must
   * copy again. `hasAttachment` on the details payload gates the extra call.
   * A draft that reports files but lists none at all, embedded ones
   * included, fails retryably: proceeding would send or replace it without
   * them. Embedded images of an adopted draft are not carried by a send or a
   * replacement, so a draft with only embedded images proceeds without files.
   */
  async function draftFiles(
    ref: ZohoMessageRef,
    draft: ZohoMessage,
    signal?: AbortSignal,
  ): Promise<ZohoMessageFile[]> {
    if (!zohoFlag(draft.hasAttachment)) return [];
    const listed = await messageFiles(ref, 'DRAFT_NOT_FOUND', true, signal);
    const files = listed.filter((file) => !file.inline);
    if (listed.length === 0) {
      throw malformedProviderResponse(
        'Zoho Mail',
        'no files for a draft that reports attachments',
        options.correlationId,
      );
    }
    return files;
  }

  /** Copies the referenced files and stages uploaded files for a new draft; undefined when there are none. */
  async function stageReferences(
    references: readonly DraftAttachmentReference[] | undefined,
    uploaded: readonly DraftUploadedAttachment[] | undefined,
  ): Promise<StagedAttachments | undefined> {
    const refs = references ?? [];
    const staged = uploaded ?? [];
    if (refs.length === 0 && staged.length === 0) return undefined;
    const resolved = refs.length === 0 ? [] : await resolveAttachments(refs);
    return stageAttachments(resolved, AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS), staged);
  }

  /** The snapshot field: the draft's files, only when the call attached some. */
  function attachmentSummaries(
    staged: StagedAttachments | undefined,
  ): Pick<ProviderDraftSnapshot, 'attachments'> {
    return staged === undefined ? {} : { attachments: staged.summaries };
  }

  async function requireDraftRef(
    providerDraftId: string,
    signal?: AbortSignal,
  ): Promise<ZohoMessageRef> {
    const ref = requireRef(providerDraftId, 'DRAFT_NOT_FOUND');
    if (ref.folderId !== (await draftsFolderId(signal))) {
      throw gatewayError(
        'DRAFT_NOT_FOUND',
        'Zoho message is not in the Drafts folder',
        options.correlationId,
        false,
      );
    }
    return ref;
  }

  async function deleteRef(ref: ZohoMessageRef, signal?: AbortSignal): Promise<void> {
    await request<unknown>(messagePath(ref, await accountId(signal), ''), {
      method: 'DELETE',
      notFoundCode: 'DRAFT_NOT_FOUND',
      signal,
    });
  }

  async function draftSnapshotOf(ref: ZohoMessageRef): Promise<ProviderDraftSnapshot> {
    const message = await readMessage(ref, 'DRAFT_NOT_FOUND');
    const headers = await readHeaders(ref, 'DRAFT_NOT_FOUND');
    const internetMessageId = headerValue(headers, 'message-id');
    const threadId = asString(message.threadId);
    const from =
      parseAddressHeader(message.fromAddress)[0]?.address ??
      parseAddressHeader(headerValue(headers, 'from'))[0]?.address;
    const encoded = encodeMessageRef(ref);
    const cc = parseAddressHeader(message.ccAddress).map((address) => address.address);

    return {
      providerDraftId: encoded,
      providerMessageId: encoded,
      ...(threadId === undefined ? {} : { threadId, conversationId: threadId }),
      ...(internetMessageId === undefined ? {} : { internetMessageId }),
      ...(message.subject === undefined ? {} : { subject: message.subject }),
      ...(from === undefined ? {} : { from }),
      to: parseAddressHeader(message.toAddress).map((address) => address.address),
      ...(cc.length === 0 ? {} : { cc }),
    };
  }

  /** One page of the Inbox, newest first. */
  async function inboxPage(
    inbox: string,
    start: number,
    signal: AbortSignal | undefined,
  ): Promise<ZohoMessage[]> {
    return listMessages(
      new URLSearchParams({
        folderId: inbox,
        start: String(start),
        limit: String(INBOX_PAGE_SIZE),
        sortBy: 'date',
        sortorder: 'false',
      }),
      { signal },
    );
  }

  return {
    mailboxId: options.mailboxId,
    provider: 'zoho',

    async listInboxChanges(cursor, changeOptions): Promise<InboxChanges> {
      const signal = changeOptions?.signal;
      const inbox = await folderId('inbox', signal);
      if (inbox === undefined) {
        throw gatewayError(
          'PROVIDER_UNAVAILABLE',
          'Zoho mailbox has no Inbox folder',
          options.correlationId,
          false,
        );
      }
      const previous = cursor === undefined ? undefined : decodeInboxCursor(cursor);
      if (previous === undefined) {
        const newest = requireScanRows(await inboxPage(inbox, 1, signal), options.correlationId);
        return {
          messages: [],
          cursor: encodeInboxCursor({
            watermark: advanceMark({ receivedTime: 0, messageIds: [] }, newest),
          }),
          more: false,
          reset: cursor === undefined ? 'first_run' : 'cursor_expired',
        };
      }

      const { watermark } = previous;
      const scan = previous.scan ?? { start: 1, newest: watermark, overlap: [] };
      const seenAtWatermark = new Set(watermark.messageIds);
      const page = await inboxPage(inbox, scan.start, signal);
      requireScanRows(page, options.correlationId);
      const pageIds = page.flatMap((message) => {
        const id = asString(message.messageId);
        return id === undefined ? [] : [id];
      });
      const fresh: ZohoMessage[] = [];
      let reachedWatermark = false;
      for (const message of page) {
        const receivedTime = receivedTimeOf(message);
        if (receivedTime < watermark.receivedTime) {
          reachedWatermark = true;
          break;
        }
        const id = asString(message.messageId);
        if (
          receivedTime === watermark.receivedTime &&
          id !== undefined &&
          seenAtWatermark.has(id)
        ) {
          continue;
        }
        fresh.push(message);
      }
      const messages = fresh.map((message) =>
        normalizeZohoMessage({ folderId: inbox, ...message }, options.mailboxId),
      );

      // Rows left the Inbox between the pages and moved others past the
      // overlap: something may have been skipped, so scan again from the top.
      const present = new Set(pageIds);
      if (!scan.overlap.every((id) => present.has(id))) {
        return { messages, cursor: encodeInboxCursor({ watermark }), more: true };
      }

      const newest = advanceMark(scan.newest, fresh);
      const complete = reachedWatermark || page.length < INBOX_PAGE_SIZE;
      return {
        messages,
        cursor: encodeInboxCursor(
          complete
            ? { watermark: newest }
            : {
                watermark,
                scan: {
                  start: scan.start + INBOX_PAGE_SIZE - INBOX_PAGE_OVERLAP,
                  newest,
                  overlap: pageIds.slice(-INBOX_PAGE_OVERLAP),
                },
              },
        ),
        more: !complete,
      };
    },

    async verifyConnection() {
      await accountId();
      return { status: 'ok', emailAddress: options.emailAddress };
    },

    async searchEmails(query) {
      const limit = Math.min(
        MAX_RESULT_LIMIT,
        Math.max(1, Math.trunc(query.limit ?? DEFAULT_RESULT_LIMIT)),
      );
      const start = query.cursor ? decodeCursor(query.cursor, options.correlationId) : 1;
      const searchKey = translateZohoSearchKey(query);
      const folder = await folderId(query.folder);

      const parameters = new URLSearchParams({
        start: String(start),
        limit: String(limit),
        includeto: 'true',
      });
      if (folder !== undefined) parameters.set('folderId', folder);

      let raw: ZohoMessage[];
      if (searchKey === undefined) {
        // `status=unread` is only available on the folder listing.
        if (query.unreadOnly) parameters.set('status', 'unread');
        raw = await listMessages(parameters);
      } else {
        const url = new URL(`${apiBase}/accounts/${await accountId()}/messages/search`);
        parameters.set('searchKey', searchKey);
        // The search endpoint takes an upper time bound only.
        if (query.before) {
          const before = Date.parse(query.before);
          if (!Number.isNaN(before)) parameters.set('receivedTime', String(before));
        }
        url.search = parameters.toString();
        const payload = await request<ZohoEnvelope<ZohoMessage[]>>(url);
        raw = (payload.data ?? []).map(decodeZohoMessage);
      }

      let items = raw.map((message) => normalizeZohoMessage(message, options.mailboxId));

      // Zoho filters neither bound on the listing endpoint and only the upper
      // bound on search, so the remaining date narrowing happens here. It
      // applies within the fetched page: a caller paginating a date-bounded
      // query may see short pages.
      const after = query.after ? Date.parse(query.after) : Number.NaN;
      const before = query.before ? Date.parse(query.before) : Number.NaN;
      if (!Number.isNaN(after)) items = items.filter((item) => messageTimestamp(item) >= after);
      if (!Number.isNaN(before)) items = items.filter((item) => messageTimestamp(item) < before);
      if (query.unreadOnly && searchKey !== undefined) items = items.filter((item) => !item.isRead);

      return {
        items,
        ...(raw.length < limit ? {} : { nextCursor: encodeCursor(start + limit) }),
      };
    },

    async getEmail(messageId, readOptions) {
      const ref = requireRef(messageId, 'MESSAGE_NOT_FOUND');
      const message = await readMessage(ref, 'MESSAGE_NOT_FOUND');
      const normalized = normalizeZohoMessage(message, options.mailboxId);
      const headers = await readHeaders(ref, 'MESSAGE_NOT_FOUND');

      const internetMessageId = headerValue(headers, 'message-id');
      const inReplyTo = headerValue(headers, 'in-reply-to');
      const replyTo = parseAddressHeader(headerValue(headers, 'reply-to'));
      const references = parseReferences(headerValue(headers, 'references'));
      const includeBody = readOptions?.includeBody !== false;
      const [content, files] = await Promise.all([
        includeBody ? readContent(ref) : undefined,
        // One extra call, only for a body read of a message that has files.
        // A failed listing leaves the message readable, without its files.
        includeBody && normalized.hasAttachments
          ? messageFiles(ref, 'MESSAGE_NOT_FOUND', true).catch((error: unknown) => {
              if (error instanceof GatewayError) return undefined;
              throw error;
            })
          : undefined,
      ]);
      const htmlBody = content ?? undefined;
      const attachments = files?.map((file) => ({
        attachmentId: file.attachmentId,
        filename: file.filename,
        mimeType: zohoMimeType(file.filename),
        inline: file.inline,
        ...(file.size === undefined ? {} : { size: file.size }),
      }));

      return {
        ...normalized,
        replyTo,
        references,
        ...(internetMessageId === undefined ? {} : { internetMessageId }),
        ...(inReplyTo === undefined ? {} : { inReplyTo }),
        ...(htmlBody === undefined ? {} : { htmlBody }),
        ...(attachments === undefined ? {} : { attachments }),
      };
    },

    async getThread(threadId) {
      const raw = await listMessages(
        new URLSearchParams({
          threadId,
          limit: String(MAX_RESULT_LIMIT),
          start: '1',
          includeto: 'true',
        }),
      );
      if (raw.length === 0) {
        throw gatewayError(
          'THREAD_NOT_FOUND',
          'Zoho thread not found',
          options.correlationId,
          false,
        );
      }
      return normalizeThread(
        raw.map((message) => normalizeZohoMessage(message, options.mailboxId)),
        options.mailboxId,
        threadId,
      );
    },

    /** The bytes of one file of a message, refused over the download size limit. */
    async readAttachment(reference, { signal }) {
      const [file] = await resolveAttachments([reference], signal);
      if (file === undefined) {
        throw attachmentNotFound(
          reference.messageId,
          reference.attachmentId,
          options.correlationId,
        );
      }
      if (file.size !== undefined) {
        assertAttachmentDownloadSize(file.size, options.correlationId);
      }
      const data = new Uint8Array(await downloadFile(file, signal));
      assertAttachmentDownloadSize(data.byteLength, options.correlationId);
      return { filename: file.filename, mimeType: zohoMimeType(file.filename), data };
    },

    async createDraft(input: ProviderDraftInput) {
      const files = await stageReferences(input.attachments, input.uploadedAttachments);
      const snapshot = await postDraft({
        to: input.to,
        ...(input.from === undefined ? {} : { from: input.from }),
        subject: input.subject,
        ...draftBody(input),
        ...(input.cc === undefined ? {} : { cc: input.cc }),
        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
        ...(files === undefined ? {} : { files }),
      });
      return { ...snapshot, ...attachmentSummaries(files) };
    },

    async createReplyDraft(input: ProviderReplyDraftInput) {
      const ref = requireRef(input.sourceMessageId, 'MESSAGE_NOT_FOUND');
      const headers = await readHeaders(ref, 'MESSAGE_NOT_FOUND');

      const sourceMessageId = headerValue(headers, 'message-id');
      const sourceReferences = parseReferences(headerValue(headers, 'references'));
      const replyTargets = parseAddressHeader(headerValue(headers, 'reply-to'));
      const fromTargets = parseAddressHeader(headerValue(headers, 'from'));
      const primary = replyTargets.length > 0 ? replyTargets : fromTargets;

      const everyone =
        input.replyMode === 'replyAll'
          ? [
              ...primary,
              ...parseAddressHeader(headerValue(headers, 'to')),
              ...parseAddressHeader(headerValue(headers, 'cc')),
            ]
          : primary;

      const recipients: string[] = [];
      const seen = new Set<string>(ownAddresses);
      for (const entry of everyone) {
        const key = entry.address.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        recipients.push(entry.address);
      }
      if (recipients.length === 0) {
        throw gatewayError(
          'MESSAGE_NOT_FOUND',
          'Zoho source message carries no reply recipient',
          options.correlationId,
          false,
        );
      }

      const quotes =
        input.quoteOriginal !== false &&
        (input.textBody !== undefined || input.htmlBody !== undefined);
      const body = quotes
        ? await quotedDraftBody(input, ref, headers, input.quoteTimeZone)
        : draftBody(input);
      const files = await stageReferences(input.attachments, input.uploadedAttachments);
      const snapshot = await postDraft({
        to: recipients,
        ...(input.from === undefined ? {} : { from: input.from }),
        subject: replySubject(headerValue(headers, 'subject') ?? ''),
        ...body,
        ...(sourceMessageId === undefined
          ? {}
          : {
              inReplyTo: sourceMessageId,
              references: [...sourceReferences, sourceMessageId],
            }),
        ...(files === undefined ? {} : { files }),
      });
      return { ...snapshot, ...attachmentSummaries(files) };
    },

    async updateDraft(providerDraftId: string, update: ProviderDraftUpdate) {
      const ref = await requireDraftRef(providerDraftId);
      const current = await readMessage(ref, 'DRAFT_NOT_FOUND');
      const headers = await readHeaders(ref, 'DRAFT_NOT_FOUND');

      const to =
        update.to ?? parseAddressHeader(current.toAddress).map((address) => address.address);
      let body: { content: string; mailFormat: 'html' | 'plaintext' };
      if (update.textBody === undefined && update.htmlBody === undefined) {
        body = { content: (await readContent(ref)) ?? '', mailFormat: 'html' };
      } else if (update.quoteOriginalMessageId !== undefined) {
        // The replacement draft would otherwise carry only the new body and
        // drop the conversation history, so the original is quoted again.
        const sourceRef = requireRef(update.quoteOriginalMessageId, 'MESSAGE_NOT_FOUND');
        body = await quotedDraftBody(
          update,
          sourceRef,
          await readHeaders(sourceRef, 'MESSAGE_NOT_FOUND'),
          update.quoteTimeZone,
        );
      } else {
        body = draftBody(update);
      }

      // The replacement carries the cc of the draft unless the update replaces it.
      const cc =
        update.cc ?? parseAddressHeader(current.ccAddress).map((address) => address.address);
      const inReplyTo = headerValue(headers, 'in-reply-to');

      // The replacement is a new message, so it carries the draft's own files
      // forward (copied again) next to the added ones. Embedded parts belong
      // to the old body's HTML and are not carried.
      const added = update.addAttachments ?? [];
      const addedUploaded = update.addUploadedAttachments ?? [];
      const addingAny = added.length > 0 || addedUploaded.length > 0;
      const [kept, adding] = await Promise.all([
        draftFiles(ref, current),
        added.length === 0 ? [] : resolveAttachments(added),
      ]);
      const files = await stageAttachments(
        [...kept, ...adding],
        AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS),
        addedUploaded,
      );

      // Zoho cannot edit a draft in place. The replacement is written before
      // the previous draft is removed, so a failure here leaves the original
      // intact rather than losing the content.
      const replacement = await postDraft({
        to,
        ...(update.from === undefined
          ? current.fromAddress === undefined
            ? {}
            : { from: current.fromAddress }
          : { from: update.from }),
        subject: update.subject ?? current.subject ?? '',
        ...body,
        ...(cc.length === 0 ? {} : { cc }),
        ...(inReplyTo === undefined
          ? {}
          : { inReplyTo, references: parseReferences(headerValue(headers, 'references')) }),
        ...(files === undefined ? {} : { files }),
      });
      await deleteRef(ref);
      return { ...replacement, ...(!addingAny ? {} : attachmentSummaries(files)) };
    },

    async getDraft(providerDraftId: string) {
      return draftSnapshotOf(await requireDraftRef(providerDraftId));
    },

    async getDraftByMessageId(providerMessageId: string) {
      return draftSnapshotOf(await requireDraftRef(providerMessageId));
    },

    async sendDraft(providerDraftId: string): Promise<ProviderSendReceipt> {
      // Everything up to the delivery request is preparation: a failure here
      // proves nothing was delivered, and says so. One absolute deadline bounds
      // every preparation request, and the delivery request may not dispatch
      // after it. Delivery then takes only its own 15 s timeout, so preparation
      // (25 s) plus delivery (15 s) stays inside the 45 s the draft service
      // waits for a Zoho send.
      const signal = AbortSignal.timeout(ZOHO_SEND_PREPARATION_DEADLINE_MS);
      let account: string;
      let ref: ZohoMessageRef;
      let delivery: Record<string, unknown>;
      try {
        ref = await requireDraftRef(providerDraftId, signal);
        const [message, headers, content] = await Promise.all([
          readMessage(ref, 'DRAFT_NOT_FOUND', signal),
          readHeaders(ref, 'DRAFT_NOT_FOUND', signal, true),
          readContent(ref, signal, true),
        ]);
        const to = parseAddressHeader(message.toAddress).map((entry) => entry.address);
        if (to.length === 0) {
          throw gatewayError(
            'INVALID_RECIPIENT',
            'Zoho draft has no valid recipient',
            options.correlationId,
            false,
          );
        }
        const from =
          parseAddressHeader(message.fromAddress)[0]?.address ??
          parseAddressHeader(headerValue(headers, 'from'))[0]?.address ??
          options.emailAddress;
        const cc = parseAddressHeader(message.ccAddress).map((entry) => entry.address);
        const inReplyTo = headerValue(headers, 'in-reply-to');
        const references = parseReferences(headerValue(headers, 'references'));
        // The sent message is a new message: it carries exactly the draft's files,
        // copied again, because Zoho cannot reference a draft's stored files.
        const files = await stageAttachments(await draftFiles(ref, message, signal), signal);
        account = await accountId(signal);
        delivery = {
          fromAddress: from,
          toAddress: to.join(','),
          ...(cc.length === 0 ? {} : { ccAddress: cc.join(',') }),
          subject: message.subject ?? '',
          content: content ?? '',
          mailFormat: message.mailFormat?.toLowerCase() === 'plaintext' ? 'plaintext' : 'html',
          ...(inReplyTo === undefined ? {} : { inReplyTo }),
          ...(references.length === 0 ? {} : { refHeader: references.join(' ') }),
          ...(files === undefined ? {} : { attachments: files.uploaded }),
        };
      } catch (error) {
        throw beforeDelivery(error, options.correlationId);
      }
      const sent = await request<ZohoEnvelope<ZohoMessage>>(
        new URL(`${apiBase}/accounts/${account}/messages`),
        { method: 'POST', body: delivery, dispatchDeadline: signal },
      );

      // Sending above is the irreversible operation. A cleanup failure must
      // not turn it into a retryable failure and risk a duplicate delivery.
      await deleteRef(ref, AbortSignal.timeout(ZOHO_SEND_CLEANUP_TIMEOUT_MS)).catch(
        () => undefined,
      );
      const providerMessageId = asString(sent.data?.messageId);
      const threadId = asString(sent.data?.threadId);
      return {
        ...(providerMessageId === undefined ? {} : { providerMessageId }),
        ...(threadId === undefined ? {} : { threadId, conversationId: threadId }),
      };
    },

    async deleteDraft(providerDraftId: string) {
      await deleteRef(await requireDraftRef(providerDraftId));
    },
  };
}
