import {
  appendQuotedOriginal,
  malformedProviderResponse,
  readProviderJson,
  GatewayError,
  parseAddressHeader,
  parseHeaderDateIso,
  parseReferences,
  assertAttachmentDownloadSize,
  assertDraftAttachmentBudget,
  DRAFT_FILE_COPY_DEADLINE_MS,
  attachmentNotFound,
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
  type ProviderSendingIdentity,
} from '@yempik/core';
import { randomUUID } from 'node:crypto';
import {
  appendAttachmentsToRawMime,
  listFileParts,
  mixedBody,
  type GmailFilePart,
  type MimeAttachment,
} from './attachments.js';

export { appendAttachmentsToRawMime, listFileParts, type MimeAttachment } from './attachments.js';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GMAIL_UPLOAD_BASE = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';
const GMAIL_WEB_BASE = 'https://mail.google.com/mail/u/0/#all';
const GMAIL_DRAFT_WEB_BASE = 'https://mail.google.com/mail/u/0/#drafts';
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Raw MIME size from which a draft is saved through the upload URI. Gmail caps
 * the JSON `raw` field near 5 MB (undocumented; base64 adds a third), while
 * the upload URI accepts message/rfc822 up to 35 MB.
 */
const UPLOAD_THRESHOLD_BYTES = 1024 * 1024;
const DEFAULT_RESULT_LIMIT = 20;
const MAX_RESULT_LIMIT = 100;

const METADATA_HEADERS = [
  'From',
  'To',
  'Cc',
  'Reply-To',
  'Subject',
  'Date',
  'Message-ID',
  'In-Reply-To',
  'References',
] as const;

interface GmailAdapterOptions {
  mailboxId: string;
  emailAddress: string;
  aliases?: string[];
  correlationId: string;
  tokenProvider: AccessTokenProvider;
  fetchImpl?: typeof fetch;
}

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailBody {
  attachmentId?: string;
  data?: string;
  size?: number;
}

interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: GmailBody;
  parts?: GmailMessagePart[];
}

interface GmailMessage {
  id?: string;
  threadId?: string;
  raw?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailMessagePart;
}

interface GmailMessageList {
  messages?: { id?: string; threadId?: string }[];
  nextPageToken?: string;
}

interface GmailThread {
  id?: string;
  messages?: GmailMessage[];
}

interface GmailDraft {
  id?: string;
  message?: GmailMessage;
}

interface GmailDraftList {
  drafts?: GmailDraft[];
  nextPageToken?: string;
}

interface GmailHistoryList {
  history?: { id?: string; messagesAdded?: { message?: GmailMessage }[] }[];
  nextPageToken?: string;
  historyId?: string;
}

/** History records per `listInboxChanges` call: one page. */
const HISTORY_PAGE_SIZE = 100;
/** Messages hydrated per call; the rest waits for the next read. */
const MAX_INBOX_CHANGES = 100;
const METADATA_BATCH_SIZE = 20;

/** Gmail history ids are unsigned 64-bit integers, written in decimal. */
const MAX_HISTORY_ID = 18_446_744_073_709_551_615n;

/**
 * True for a history id Gmail can have issued: decimal digits, 1 to 2^64-1
 * (compared as a BigInt). Checked wherever an id enters or resumes a cursor.
 */
function isHistoryId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{1,20}$/u.test(value)) return false;
  const id = BigInt(value);
  return id >= 1n && id <= MAX_HISTORY_ID;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * A validated history page. Anything else is malformed: a page is committed
 * as a cursor, so a shape it cannot vouch for must fail the read.
 */
function parseHistoryPage(payload: unknown, correlationId: string): GmailHistoryList {
  const malformed = () =>
    malformedProviderResponse('Gmail', 'a malformed history page', correlationId);
  if (!isRecord(payload)) throw malformed();
  const { history, nextPageToken, historyId } = payload;
  // A token is stored to resume from: an empty one would resume nowhere.
  if (nextPageToken !== undefined && (typeof nextPageToken !== 'string' || nextPageToken === '')) {
    throw malformed();
  }
  // Both ids become the next cursor: they must be history ids.
  if (historyId !== undefined && !isHistoryId(historyId)) throw malformed();
  if (history !== undefined && !Array.isArray(history)) throw malformed();
  const records = ((history as unknown[] | undefined) ?? []).map((record) => {
    if (!isRecord(record) || !isHistoryId(record.id)) throw malformed();
    const added = record.messagesAdded;
    if (added !== undefined && !Array.isArray(added)) throw malformed();
    return {
      id: record.id,
      messagesAdded: ((added as unknown[] | undefined) ?? []).map((entry) => {
        const message = isRecord(entry) ? entry.message : undefined;
        if (!isRecord(message) || typeof message.id !== 'string' || message.id === '') {
          throw malformed();
        }
        const labelIds = message.labelIds;
        if (labelIds !== undefined && !isStringArray(labelIds)) throw malformed();
        return { message: { id: message.id, ...(labelIds === undefined ? {} : { labelIds }) } };
      }),
    };
  });
  return {
    history: records,
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
    ...(historyId === undefined ? {} : { historyId }),
  };
}

/**
 * Where a history read resumes. Usually a bare historyId (the last record
 * taken). A page that carries a continuation token but no record to
 * checkpoint is resumed by that token, which Gmail ties to the
 * startHistoryId it was issued for, so both are stored together.
 */
interface HistoryPosition {
  startHistoryId: string;
  pageToken?: string;
}

function encodeHistoryPosition(position: HistoryPosition): string {
  return position.pageToken === undefined
    ? position.startHistoryId
    : Buffer.from(JSON.stringify(position), 'utf8').toString('base64url');
}

/** Undefined when the value is not a position this adapter wrote. */
function parseHistoryPosition(value: string): HistoryPosition | undefined {
  if (isHistoryId(value)) return { startHistoryId: value };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { startHistoryId, pageToken } = parsed;
  if (!isHistoryId(startHistoryId)) return undefined;
  if (typeof pageToken !== 'string' || pageToken.length === 0) return undefined;
  return { startHistoryId, pageToken };
}

/** Gmail answered 404 to a `startHistoryId` it no longer keeps. */
class HistoryCursorExpired extends Error {
  override readonly name = 'HistoryCursorExpired';
}

interface GmailSendAs {
  sendAsEmail?: string;
  displayName?: string;
  signature?: string;
  isPrimary?: boolean;
}

interface GmailSendAsList {
  sendAs?: GmailSendAs[];
}

/** A file part and the message of this mailbox it belongs to. */
interface SourcedFilePart {
  messageId: string;
  part: GmailFilePart;
}

type NotFoundCode = Extract<
  GatewayErrorCode,
  'MESSAGE_NOT_FOUND' | 'THREAD_NOT_FOUND' | 'DRAFT_NOT_FOUND'
>;

interface MimeMessageOptions {
  to: string[];
  cc?: string[];
  from?: string;
  /** Display name paired with `from`; ignored without `from`. */
  fromDisplayName?: string;
  subject: string;
  textBody?: string;
  htmlBody?: string;
  replyTo?: string;
  inReplyTo?: string;
  references?: string[];
  /** Files to attach; the message becomes multipart/mixed when there is one. */
  attachments?: readonly MimeAttachment[];
}

function crlf(value: string): string {
  return value.replace(/\r\n|\r|\n/gu, '\r\n');
}

function isPrintableAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/u.test(value);
}

function encodedWord(value: string): string {
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function mimeSubject(subject: string): string {
  return isPrintableAscii(subject) ? subject : encodedWord(subject);
}

/**
 * Formats a From header value. An ASCII name is sent as an RFC 5322 quoted
 * string so commas, dots and parentheses in it cannot be read as address
 * syntax; anything else becomes an RFC 2047 encoded word, which must stand
 * outside quotes to be decoded. Whitespace runs (CR/LF included) collapse to
 * one space so a name can never inject another header line.
 */
function mimeFromHeader(address: string, displayName: string | undefined): string {
  const name = displayName?.replace(/\s+/gu, ' ').trim();
  if (!name) return address;
  const phrase = isPrintableAscii(name)
    ? `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    : encodedWord(name);
  return `${phrase} <${address}>`;
}

/**
 * Re-emits a From header read back from Gmail. Gmail may hand the display name
 * back decoded, so a non-ASCII value is parsed and re-encoded instead of being
 * written raw into the rebuilt message.
 */
function existingFrom(value: string): { from: string; fromDisplayName?: string } {
  if (isPrintableAscii(value)) return { from: value };
  const parsed = parseAddressHeader(value)[0];
  if (parsed === undefined) return { from: value };
  return {
    from: parsed.address,
    ...(parsed.name === undefined ? {} : { fromDisplayName: parsed.name }),
  };
}

const QP_MAX_LINE = 76;

function quotedPrintableLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8');
  let output = '';
  let current = '';
  for (const [index, byte] of bytes.entries()) {
    const isLast = index === bytes.length - 1;
    // Space and tab stay literal except at the end of a line, where transports
    // may strip them; '=' is always escaped because it introduces an escape.
    const literal =
      (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !isLast);
    const token = literal
      ? String.fromCharCode(byte)
      : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    // A soft break ("=" + CRLF) keeps every encoded line within 76 characters
    // and never splits an =XX escape.
    if (current.length + token.length > QP_MAX_LINE - 1) {
      output += `${current}=\r\n`;
      current = '';
    }
    current += token;
  }
  return output + current;
}

/**
 * RFC 2045 quoted-printable encoding of a UTF-8 body. Hard line breaks stay
 * CRLF; long lines get soft breaks, so a paragraph written on a single line
 * can no longer exceed the 998-character SMTP line limit that 8bit allowed.
 */
export function encodeQuotedPrintable(value: string): string {
  return crlf(value).split('\r\n').map(quotedPrintableLine).join('\r\n');
}

function alternativeBoundary(textBody: string, htmlBody: string): string {
  const seed = Buffer.from(`${textBody}\0${htmlBody}`, 'utf8').toString('base64url').slice(0, 32);
  return `yempik-alternative-${seed || 'empty'}`;
}

/**
 * The body entity of a message: the Content-Type lines that describe it and
 * the encoded body below them. A text and an HTML part become one
 * multipart/alternative; a single part is sent as is.
 */
function bodyEntity(options: Pick<MimeMessageOptions, 'textBody' | 'htmlBody'>): {
  headers: string[];
  body: string;
} {
  const hasText = options.textBody !== undefined;
  const hasHtml = options.htmlBody !== undefined;
  if (hasText && hasHtml) {
    const textBody = encodeQuotedPrintable(options.textBody ?? '');
    const htmlBody = encodeQuotedPrintable(options.htmlBody ?? '');
    const boundary = alternativeBoundary(textBody, htmlBody);
    return {
      headers: [`Content-Type: multipart/alternative; boundary="${boundary}"`],
      body: [
        `--${boundary}`,
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        textBody,
        `--${boundary}`,
        'Content-Type: text/html; charset=UTF-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        htmlBody,
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    };
  }

  const contentType = hasHtml ? 'text/html' : 'text/plain';
  return {
    headers: [
      `Content-Type: ${contentType}; charset=UTF-8`,
      'Content-Transfer-Encoding: quoted-printable',
    ],
    body: encodeQuotedPrintable(hasHtml ? (options.htmlBody ?? '') : (options.textBody ?? '')),
  };
}

/** Longest header line RFC 5322 recommends; an address list folds to stay within it. */
const ADDRESS_HEADER_LINE_LENGTH = 78;

/**
 * A `To:` or `Cc:` header. A list that does not fit one line is folded after a
 * comma (CRLF and a space), so many long addresses never exceed the 998-octet
 * line limit of RFC 5322.
 */
function addressHeader(name: 'To' | 'Cc', addresses: readonly string[]): string {
  const lines = [`${name}:`];
  addresses.forEach((address, index) => {
    const piece = index < addresses.length - 1 ? `${address},` : address;
    const current = lines[lines.length - 1] ?? '';
    const fits = current.length + 1 + piece.length <= ADDRESS_HEADER_LINE_LENGTH;
    // The first address always stays on the header's own line.
    if (index === 0 || fits) {
      lines[lines.length - 1] = `${current} ${piece}`;
    } else {
      lines.push(` ${piece}`);
    }
  });
  return lines.join('\r\n');
}

/**
 * Builds a deterministic UTF-8 MIME message without performing I/O. With
 * files, the body entity becomes the first part of a multipart/mixed.
 */
export function buildMimeMessage(options: MimeMessageOptions): string {
  const headers = [
    ...(options.from === undefined
      ? []
      : [`From: ${mimeFromHeader(options.from, options.fromDisplayName)}`]),
    addressHeader('To', options.to),
  ];
  if (options.cc && options.cc.length > 0) headers.push(addressHeader('Cc', options.cc));
  if (options.replyTo) headers.push(`Reply-To: ${options.replyTo}`);
  headers.push(`Subject: ${mimeSubject(options.subject)}`);
  if (options.inReplyTo) headers.push(`In-Reply-To: ${options.inReplyTo}`);
  if (options.references && options.references.length > 0) {
    headers.push(`References: ${options.references.join(' ')}`);
  }
  headers.push('MIME-Version: 1.0');

  const entity = bodyEntity(options);
  const attachments = options.attachments ?? [];
  if (attachments.length === 0) {
    return [...headers, ...entity.headers, '', entity.body].join('\r\n');
  }
  const mixed = mixedBody([...entity.headers, '', entity.body].join('\r\n'), attachments);
  return [...headers, mixed.contentType, '', mixed.body].join('\r\n');
}

function formatGmailDate(value: string): string {
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) {
    return date.toISOString().slice(0, 10).replaceAll('-', '/');
  }
  return value.slice(0, 10).replaceAll('-', '/');
}

function quoteGmailPhrase(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Translates a provider-neutral query without performing I/O or mutating the input. */
export function translateGmailQuery(query: NormalizedSearchQuery): string {
  const terms: string[] = [];

  if (query.from) terms.push(`from:${query.from}`);
  if (query.to) terms.push(`to:${query.to}`);
  if (query.subject) terms.push(`subject:${quoteGmailPhrase(query.subject)}`);
  if (query.unreadOnly) terms.push('is:unread');
  if (query.hasAttachment) terms.push('has:attachment');
  if (query.after) terms.push(`after:${formatGmailDate(query.after)}`);
  if (query.before) terms.push(`before:${formatGmailDate(query.before)}`);

  switch (query.folder) {
    case 'inbox':
      terms.push('in:inbox');
      break;
    case 'sent':
      terms.push('in:sent');
      break;
    case 'drafts':
      terms.push('in:drafts');
      break;
    case 'archive':
      terms.push('-in:inbox', '-in:sent', '-in:drafts', '-in:trash');
      break;
    case 'all':
    case undefined:
      break;
  }

  if (query.text) terms.push(query.text);
  return terms.join(' ');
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

function errorReasons(payload: unknown): string[] {
  if (!isRecord(payload)) return [];
  const error = payload.error;
  if (!isRecord(error) || !Array.isArray(error.errors)) return [];
  return error.errors.flatMap((item) =>
    isRecord(item) && typeof item.reason === 'string' ? [item.reason] : [],
  );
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

function responseError(
  response: Response,
  payload: unknown,
  correlationId: string,
  notFoundCode?: NotFoundCode,
): GatewayError {
  if (response.status === 401) {
    return gatewayError('TOKEN_EXPIRED', 'Gmail rejected the access token', correlationId, false);
  }

  const reasons = errorReasons(payload);
  const isRateLimit =
    response.status === 429 ||
    (response.status === 403 &&
      reasons.some((reason) =>
        [
          'rateLimitExceeded',
          'userRateLimitExceeded',
          'quotaExceeded',
          'dailyLimitExceeded',
        ].includes(reason),
      ));
  if (isRateLimit) {
    const retryAfter = retryAfterSeconds(response);
    return gatewayError(
      'PROVIDER_RATE_LIMIT',
      'Gmail rate limit exceeded',
      correlationId,
      true,
      retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter },
    );
  }

  if (response.status === 404 && notFoundCode) {
    const notFoundMessage = {
      MESSAGE_NOT_FOUND: 'Gmail message not found',
      THREAD_NOT_FOUND: 'Gmail thread not found',
      DRAFT_NOT_FOUND: 'Gmail draft not found',
    }[notFoundCode];
    return gatewayError(notFoundCode, notFoundMessage, correlationId, false);
  }

  if (response.status >= 500) {
    return gatewayError(
      'PROVIDER_UNAVAILABLE',
      'Gmail is temporarily unavailable',
      correlationId,
      true,
    );
  }

  if (response.status === 400) {
    return gatewayError('INVALID_QUERY', 'Gmail rejected the request', correlationId, false);
  }

  return gatewayError(
    response.status === 403 ? 'AUTH_REQUIRED' : 'PROVIDER_REJECTED',
    `Gmail request failed with status ${response.status}`,
    correlationId,
    false,
  );
}

function headersByName(payload: GmailMessagePart | undefined): Map<string, string> {
  const headers = new Map<string, string>();
  for (const header of payload?.headers ?? []) {
    if (header.name && header.value !== undefined) {
      headers.set(header.name.toLowerCase(), header.value);
    }
  }
  return headers;
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8');
}

interface MimeContent {
  textBody?: string;
  htmlBody?: string;
  hasAttachments: boolean;
}

function readMimeContent(payload: GmailMessagePart | undefined): MimeContent {
  let textBody: string | undefined;
  let htmlBody: string | undefined;
  let hasAttachments = false;

  function visit(part: GmailMessagePart): void {
    if ((part.filename?.length ?? 0) > 0 || part.body?.attachmentId !== undefined) {
      hasAttachments = true;
    }
    if (part.body?.data) {
      if (part.mimeType?.toLowerCase() === 'text/plain' && textBody === undefined) {
        textBody = decodeBase64Url(part.body.data);
      }
      if (part.mimeType?.toLowerCase() === 'text/html' && htmlBody === undefined) {
        htmlBody = decodeBase64Url(part.body.data);
      }
    }
    for (const child of part.parts ?? []) visit(child);
  }

  if (payload) visit(payload);
  return {
    hasAttachments,
    ...(textBody === undefined ? {} : { textBody }),
    ...(htmlBody === undefined ? {} : { htmlBody }),
  };
}

function internalDateIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds)) return undefined;
  return new Date(milliseconds).toISOString();
}

interface DraftBodies {
  textBody?: string;
  htmlBody?: string;
}

/**
 * Appends the source message below the new body as a Gmail-style quote, the
 * way the Gmail web client composes a reply. `source` must be a `format=full`
 * message so both its headers and its bodies are present. Only the parts the
 * caller supplied are returned, so a text-only reply stays text-only.
 */
function quoteGmailOriginal(
  body: DraftBodies,
  source: GmailMessage,
  timeZone: string | undefined,
): DraftBodies {
  const headers = headersByName(source.payload);
  const mime = readMimeContent(source.payload);
  const from = parseAddressHeader(headers.get('from'))[0];
  const sentAt = parseHeaderDateIso(headers.get('date')) ?? internalDateIso(source.internalDate);
  const quoted = appendQuotedOriginal(
    { text: body.textBody ?? '', html: body.htmlBody ?? '' },
    {
      ...(from === undefined ? {} : { from }),
      ...(sentAt === undefined ? {} : { sentAt }),
      ...(mime.textBody === undefined ? {} : { textBody: mime.textBody }),
      ...(mime.htmlBody === undefined ? {} : { htmlBody: mime.htmlBody }),
    },
    timeZone === undefined ? {} : { timeZone },
  );
  return {
    ...(body.textBody === undefined ? {} : { textBody: quoted.text }),
    ...(body.htmlBody === undefined ? {} : { htmlBody: quoted.html }),
  };
}

/**
 * `withAttachments`: list the message's files, for a `format=full` body read.
 * The attachment id is Gmail's part id, which stays the same for a message,
 * whereas Gmail's own attachmentId changes from one read to the next.
 */
function normalizeMessage(
  message: GmailMessage,
  mailboxId: string,
  withAttachments = false,
): NormalizedEmail {
  const messageId = message.id ?? '';
  const headers = headersByName(message.payload);
  const labels = [...(message.labelIds ?? [])];
  const mime = readMimeContent(message.payload);
  const from = parseAddressHeader(headers.get('from'))[0];
  const receivedAt = internalDateIso(message.internalDate);
  const sentAt = parseHeaderDateIso(headers.get('date'));
  const internetMessageId = headers.get('message-id');
  const inReplyTo = headers.get('in-reply-to');

  return {
    mailboxId,
    provider: 'gmail',
    messageId,
    replyTo: parseAddressHeader(headers.get('reply-to')),
    to: parseAddressHeader(headers.get('to')),
    cc: parseAddressHeader(headers.get('cc')),
    subject: headers.get('subject') ?? '',
    isRead: !labels.includes('UNREAD'),
    isDraft: labels.includes('DRAFT'),
    hasAttachments: mime.hasAttachments,
    ...(withAttachments
      ? {
          attachments: listFileParts(message.payload).map((part) => ({
            attachmentId: part.partId,
            filename: part.filename,
            mimeType: part.mimeType,
            inline: part.inline,
            ...(part.size === undefined ? {} : { size: part.size }),
          })),
        }
      : {}),
    folderIds: [...labels],
    labelIds: labels,
    references: parseReferences(headers.get('references')),
    providerWebUrl: `${GMAIL_WEB_BASE}/${encodeURIComponent(messageId)}`,
    ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
    ...(internetMessageId === undefined ? {} : { internetMessageId }),
    ...(from === undefined ? {} : { from }),
    ...(message.snippet === undefined ? {} : { snippet: message.snippet }),
    ...(mime.textBody === undefined ? {} : { textBody: mime.textBody }),
    ...(mime.htmlBody === undefined ? {} : { htmlBody: mime.htmlBody }),
    ...(receivedAt === undefined ? {} : { receivedAt }),
    ...(sentAt === undefined ? {} : { sentAt }),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
  };
}

function messageTimestamp(message: NormalizedEmail): number {
  const value = message.receivedAt ?? message.sentAt;
  if (!value) return 0;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function normalizeThread(
  thread: GmailThread,
  mailboxId: string,
  requestedId: string,
): NormalizedThread {
  const messages = (thread.messages ?? [])
    .map((message) => normalizeMessage(message, mailboxId))
    .sort((left, right) => messageTimestamp(left) - messageTimestamp(right));
  const participants: NormalizedEmailAddress[] = [];
  const seenAddresses = new Set<string>();
  for (const message of messages) {
    const addresses = [...(message.from ? [message.from] : []), ...message.to, ...message.cc];
    for (const address of addresses) {
      const key = address.address.trim().toLowerCase();
      if (key && !seenAddresses.has(key)) {
        seenAddresses.add(key);
        participants.push(address);
      }
    }
  }

  const newest = messages.at(-1);
  return {
    mailboxId,
    provider: 'gmail',
    threadId: thread.id ?? requestedId,
    subject: messages.find((message) => message.subject.length > 0)?.subject ?? '',
    participants,
    messages,
    lastActivityAt: newest?.receivedAt ?? newest?.sentAt ?? new Date(0).toISOString(),
  };
}

function metadataSearchParameters(): URLSearchParams {
  const parameters = new URLSearchParams({ format: 'metadata' });
  for (const header of METADATA_HEADERS) parameters.append('metadataHeaders', header);
  return parameters;
}

/**
 * A draft's existing raw MIME is handled as a binary ('latin1') string: one
 * character per octet, so an 8bit part in any charset survives a decode and
 * re-encode byte for byte. Text the gateway writes into such a string (a
 * replaced header, which may hold a UTF-8 address) goes in through
 * `utf8Octets`; a message the gateway builds itself is encoded as UTF-8.
 */
function decodeRawMime(message: string): string {
  return Buffer.from(message, 'base64url').toString('latin1');
}

/** UTF-8 text as a binary string: the octets of its UTF-8 encoding, one character each. */
function utf8Octets(text: string): string {
  return Buffer.from(text, 'utf8').toString('latin1');
}

/** The headers of a raw message read as text: header values are UTF-8, unlike the body octets. */
function rawMimeHeaders(raw: string): Map<string, string> {
  return rawHeadersByName(Buffer.from(raw, 'latin1').toString('utf8'));
}

function rawHeadersByName(message: string): Map<string, string> {
  const normalized = crlf(message);
  const headers = new Map<string, string>();
  const separator = normalized.indexOf('\r\n\r\n');
  if (separator < 0) return headers;
  const headerSection = normalized.slice(0, separator);
  for (const block of headerSection.split(/\r\n(?=[^ \t])/u)) {
    const separator = block.indexOf(':');
    if (separator <= 0) continue;
    const name = block.slice(0, separator).toLowerCase();
    const value = block
      .slice(separator + 1)
      .replace(/\r\n[ \t]+/gu, ' ')
      .trim();
    headers.set(name, value);
  }
  return headers;
}

/**
 * Rewrites only selected headers while preserving the existing MIME body and
 * attachments. A `null` replacement removes that header.
 */
function replaceRawMimeHeaders(
  message: string,
  replacements: ReadonlyMap<string, string | null>,
): string {
  const normalized = crlf(message);
  const separator = normalized.indexOf('\r\n\r\n');
  if (separator < 0) return normalized;
  const blocks = normalized.slice(0, separator).split(/\r\n(?=[^ \t])/u);
  const replaced = new Set<string>();
  const headers = blocks.flatMap((block) => {
    const colon = block.indexOf(':');
    if (colon <= 0) return [block];
    const key = block.slice(0, colon).toLowerCase();
    const replacement = replacements.get(key);
    if (replacement === undefined) return [block];
    replaced.add(key);
    return replacement === null ? [] : [replacement];
  });
  for (const [key, replacement] of replacements) {
    if (!replaced.has(key) && replacement !== null) headers.push(replacement);
  }
  return `${headers.join('\r\n')}${normalized.slice(separator)}`;
}

function draftSnapshot(
  draft: GmailDraft,
  requestedId: string,
  fallback: { subject?: string; to?: string[]; cc?: string[]; threadId?: string } = {},
): ProviderDraftSnapshot {
  const message = draft.message;
  const headers = headersByName(message?.payload);
  const messageId = message?.id;
  const threadId = message?.threadId ?? fallback.threadId;
  const internetMessageId = headers.get('message-id');
  const subject = headers.get('subject') ?? fallback.subject;
  const from = parseAddressHeader(headers.get('from'))[0]?.address;
  const parsedTo = parseAddressHeader(headers.get('to')).map((address) => address.address);
  const to = parsedTo.length > 0 ? parsedTo : fallback.to;
  const parsedCc = parseAddressHeader(headers.get('cc')).map((address) => address.address);
  const cc = parsedCc.length > 0 ? parsedCc : (fallback.cc ?? []);

  return {
    providerDraftId: draft.id ?? requestedId,
    ...(messageId === undefined ? {} : { providerMessageId: messageId }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(internetMessageId === undefined ? {} : { internetMessageId }),
    ...(messageId === undefined
      ? {}
      : { providerWebUrl: `${GMAIL_DRAFT_WEB_BASE}/${encodeURIComponent(messageId)}` }),
    ...(subject === undefined ? {} : { subject }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(cc.length === 0 ? {} : { cc }),
  };
}

function uniqueAddresses(
  addresses: NormalizedEmailAddress[],
  excludedAddresses: readonly string[] = [],
): string[] {
  const unique: string[] = [];
  const seen = new Set(excludedAddresses.map((address) => address.trim().toLowerCase()));
  for (const address of addresses) {
    const key = address.address.trim().toLowerCase();
    if (key && !seen.has(key)) {
      seen.add(key);
      unique.push(address.address.trim());
    }
  }
  return unique;
}

/** Sum of the sizes Gmail reports for file parts; a missing size counts as 0. */
function reportedBytes(files: readonly SourcedFilePart[]): number {
  return files.reduce((total, file) => total + (file.part.size ?? 0), 0);
}

function fileSummary(file: {
  filename: string;
  mimeType: string;
  size?: number | undefined;
}): DraftAttachmentSummary {
  return {
    filename: file.filename,
    mimeType: file.mimeType,
    ...(file.size === undefined ? {} : { size: file.size }),
  };
}

function downloadedSummary(file: MimeAttachment): DraftAttachmentSummary {
  return fileSummary({ ...file, size: file.data.length });
}

function toMimeAttachments(
  files: readonly DraftUploadedAttachment[] | undefined,
): MimeAttachment[] {
  return (files ?? []).map((file) => ({
    filename: file.filename,
    mimeType: file.mimeType,
    data: Buffer.from(file.data),
  }));
}

function mimeAttachmentBytes(files: readonly MimeAttachment[]): number {
  return files.reduce((total, file) => total + file.data.length, 0);
}

/** Adds the files a create call attached to its snapshot; nothing when it attached none. */
function withAttachmentSummary(
  snapshot: ProviderDraftSnapshot,
  files: readonly MimeAttachment[],
  requested: number,
): ProviderDraftSnapshot {
  return requested === 0 ? snapshot : { ...snapshot, attachments: files.map(downloadedSummary) };
}

export function createGmailAdapter(options: {
  mailboxId: string;
  emailAddress: string;
  aliases?: string[];
  correlationId: string;
  tokenProvider: AccessTokenProvider;
  fetchImpl?: typeof fetch;
}): MailProviderAdapter &
  MailDraftAdapter &
  Required<
    Pick<MailProviderAdapter, 'listSendingIdentities' | 'listInboxChanges' | 'readAttachment'>
  > {
  const adapterOptions: GmailAdapterOptions = options;
  const fetchImpl = adapterOptions.fetchImpl ?? fetch;

  async function request<T>(
    pathname: string,
    requestOptions: {
      parameters?: URLSearchParams;
      notFoundCode?: NotFoundCode;
      method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
      body?: unknown;
      /** A 404 means the history cursor expired, not a missing resource. */
      historyCursor?: boolean;
      /** The caller's deadline, on top of the per-request timeout. */
      signal?: AbortSignal | undefined;
      /**
       * Set only by the event worker (listInboxChanges): a success body must
       * be read in full, because its page becomes a cursor. Every other call
       * reads its body leniently, exactly as before MCP Events.
       */
      eventRead?: boolean;
      /**
       * Send through the upload URI as one multipart/related body (JSON
       * metadata, then the message/rfc822 bytes) instead of a JSON body.
       */
      upload?: { boundary: string; content: Buffer };
      /**
       * The call moves file bytes: `signal` (the copy deadline) is its only
       * deadline, instead of the 15 s per-request timeout.
       */
      transfer?: boolean;
    } = {},
  ): Promise<T> {
    // A deadline reaches the token provider only when the caller has one.
    const { accessToken } =
      requestOptions.signal === undefined
        ? await adapterOptions.tokenProvider.getAccessToken(
            adapterOptions.mailboxId,
            adapterOptions.correlationId,
          )
        : await adapterOptions.tokenProvider.getAccessToken(
            adapterOptions.mailboxId,
            adapterOptions.correlationId,
            { signal: requestOptions.signal },
          );
    const upload = requestOptions.upload;
    const url = new URL(`${upload === undefined ? GMAIL_API_BASE : GMAIL_UPLOAD_BASE}${pathname}`);
    if (requestOptions.parameters) url.search = requestOptions.parameters.toString();
    if (upload !== undefined) url.searchParams.set('uploadType', 'multipart');

    const requestHeaders: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      ...(upload === undefined
        ? requestOptions.body === undefined
          ? {}
          : { 'content-type': 'application/json' }
        : { 'content-type': `multipart/related; boundary=${upload.boundary}` }),
    };
    const deadlines = [
      ...(requestOptions.transfer === true ? [] : [AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      ...(requestOptions.signal === undefined ? [] : [requestOptions.signal]),
    ];
    const requestBody =
      upload === undefined
        ? requestOptions.body === undefined
          ? {}
          : { body: JSON.stringify(requestOptions.body) }
        : { body: upload.content };

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: requestOptions.method ?? 'GET',
        headers: requestHeaders,
        signal: AbortSignal.any(deadlines),
        ...requestBody,
      });
    } catch (error) {
      throw gatewayError(
        isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
        isTimeoutError(error) ? 'Gmail request timed out' : 'Gmail is unreachable',
        adapterOptions.correlationId,
        true,
        { cause: error },
      );
    }

    // The event worker reads a success body in full or fails: a body cut
    // off after the headers must never become a committed empty page.
    const payload =
      response.ok && requestOptions.eventRead === true
        ? await readProviderJson(response, 'Gmail', adapterOptions.correlationId)
        : await readJson(response);
    if (response.status === 404 && requestOptions.historyCursor === true) {
      throw new HistoryCursorExpired('Gmail history cursor expired');
    }
    if (!response.ok) {
      throw responseError(
        response,
        payload,
        adapterOptions.correlationId,
        requestOptions.notFoundCode,
      );
    }
    return payload as T;
  }

  /** `eventRead`: the event worker's strict read, with the caller's deadline. */
  async function getMessage(
    messageId: string,
    includeBody: boolean,
    eventRead?: { signal: AbortSignal | undefined },
  ): Promise<NormalizedEmail> {
    const parameters = includeBody
      ? new URLSearchParams({ format: 'full' })
      : metadataSearchParameters();
    const message = await request<GmailMessage>(`/messages/${encodeURIComponent(messageId)}`, {
      parameters,
      notFoundCode: 'MESSAGE_NOT_FOUND',
      ...(eventRead === undefined ? {} : { signal: eventRead.signal, eventRead: true }),
    });
    // The event announces this id: an answer without it is not that message.
    if (eventRead !== undefined && (!isRecord(message) || message.id !== messageId)) {
      throw malformedProviderResponse(
        'Gmail',
        'a message without the requested id',
        adapterOptions.correlationId,
      );
    }
    return normalizeMessage(message, adapterOptions.mailboxId, includeBody);
  }

  /** A `format=full` message of this mailbox: its headers, bodies and file parts. */
  async function getFullMessage(messageId: string, signal?: AbortSignal): Promise<GmailMessage> {
    return request<GmailMessage>(`/messages/${encodeURIComponent(messageId)}`, {
      parameters: new URLSearchParams({ format: 'full' }),
      notFoundCode: 'MESSAGE_NOT_FOUND',
      signal,
    });
  }

  /**
   * Finds the file part behind every reference, reading each source message
   * once. Nothing is downloaded yet: the sizes Gmail reports are checked
   * against the draft limit first.
   */
  async function resolveFileReferences(
    references: readonly DraftAttachmentReference[],
    signal?: AbortSignal,
  ): Promise<SourcedFilePart[]> {
    const messages = new Map<string, Promise<GmailMessage>>();
    const readOnce = (messageId: string) => {
      const pending = messages.get(messageId) ?? getFullMessage(messageId, signal);
      messages.set(messageId, pending);
      return pending;
    };
    return Promise.all(
      references.map(async (reference) => {
        const message = await readOnce(reference.messageId);
        const part = listFileParts(message.payload).find(
          (file) => file.partId === reference.attachmentId,
        );
        if (part === undefined) {
          throw attachmentNotFound(
            reference.messageId,
            reference.attachmentId,
            adapterOptions.correlationId,
          );
        }
        return { messageId: reference.messageId, part };
      }),
    );
  }

  /**
   * The bytes of one file part: one attachments.get call when Gmail gave an
   * attachmentId, the inline `data` only when it did not (an inline `data`
   * of "" beside an attachmentId is not the file). The decoded length must
   * match the size Gmail reported.
   */
  async function downloadFilePart(
    { messageId, part }: SourcedFilePart,
    signal: AbortSignal,
  ): Promise<MimeAttachment> {
    const data =
      part.gmailAttachmentId === undefined
        ? part.data
        : (
            await request<{ data?: unknown }>(
              `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(part.gmailAttachmentId)}`,
              { notFoundCode: 'MESSAGE_NOT_FOUND', signal, transfer: true },
            )
          ).data;
    if (typeof data !== 'string') {
      throw malformedProviderResponse(
        'Gmail',
        'an attachment without content',
        adapterOptions.correlationId,
      );
    }
    const bytes = Buffer.from(data, 'base64url');
    if (part.size !== undefined && bytes.length !== part.size) {
      throw malformedProviderResponse(
        'Gmail',
        'an attachment whose size differs from the reported size',
        adapterOptions.correlationId,
      );
    }
    return { filename: part.filename, mimeType: part.mimeType, data: bytes };
  }

  /**
   * Checks the draft's files against the size limit with the sizes Gmail
   * reports, downloads them, and checks again with the real byte counts.
   * `keptBytes` counts files the draft keeps without a download. Throws
   * before anything is written to the draft. `signal` is the call's copy
   * deadline, shared by every download.
   */
  async function downloadWithinBudget(
    files: readonly SourcedFilePart[],
    signal: AbortSignal,
    keptBytes = 0,
  ): Promise<MimeAttachment[]> {
    assertDraftAttachmentBudget(keptBytes + reportedBytes(files), adapterOptions.correlationId);
    const downloaded = await Promise.all(files.map((file) => downloadFilePart(file, signal)));
    assertDraftAttachmentBudget(
      keptBytes + downloaded.reduce((total, file) => total + file.data.length, 0),
      adapterOptions.correlationId,
    );
    return downloaded;
  }

  /**
   * Creates (POST) or replaces (PUT) a draft. A small message goes as base64
   * JSON; a large one through the upload URI as message/rfc822, which Gmail
   * accepts up to 35 MB. `mime` holds the message octets. `signal` is the
   * call's copy deadline; the upload has no other.
   */
  async function saveDraft(
    method: 'POST' | 'PUT',
    pathname: string,
    mime: Buffer,
    threadId: string | undefined,
    signal: AbortSignal,
  ): Promise<GmailDraft> {
    const notFound = method === 'PUT' ? { notFoundCode: 'DRAFT_NOT_FOUND' as const } : {};
    const metadata = { message: threadId === undefined ? {} : { threadId } };
    if (mime.length < UPLOAD_THRESHOLD_BYTES) {
      return request<GmailDraft>(pathname, {
        method,
        body: { message: { raw: mime.toString('base64url'), ...metadata.message } },
        signal,
        ...notFound,
      });
    }
    const boundary = `yempik_upload_${randomUUID()}`;
    const part = (text: string) => Buffer.from(`${text}\r\n`, 'utf8');
    return request<GmailDraft>(pathname, {
      method,
      upload: {
        boundary,
        content: Buffer.concat([
          part(
            [
              `--${boundary}`,
              'Content-Type: application/json; charset=UTF-8',
              '',
              JSON.stringify(metadata),
              `--${boundary}`,
              'Content-Type: message/rfc822',
              '',
            ].join('\r\n'),
          ),
          mime,
          part(`\r\n--${boundary}--`),
        ]),
      },
      signal,
      transfer: true,
      ...notFound,
    });
  }

  return {
    mailboxId: adapterOptions.mailboxId,
    provider: 'gmail',

    async verifyConnection() {
      const profile = await request<{ emailAddress?: string }>('/profile');
      return {
        status: 'ok',
        emailAddress: profile.emailAddress ?? adapterOptions.emailAddress,
      };
    },

    async searchEmails(query) {
      const limit = Math.min(
        MAX_RESULT_LIMIT,
        Math.max(1, Math.trunc(query.limit ?? DEFAULT_RESULT_LIMIT)),
      );
      const parameters = new URLSearchParams({
        q: translateGmailQuery(query),
        maxResults: String(limit),
      });
      if (query.cursor) parameters.set('pageToken', query.cursor);
      const result = await request<GmailMessageList>('/messages', { parameters });
      const items = await Promise.all(
        (result.messages ?? []).flatMap((message) =>
          message.id ? [getMessage(message.id, false)] : [],
        ),
      );
      return {
        items,
        ...(result.nextPageToken === undefined ? {} : { nextCursor: result.nextPageToken }),
      };
    },

    getEmail(messageId, readOptions) {
      return getMessage(messageId, readOptions?.includeBody === true);
    },

    async listInboxChanges(cursor, changeOptions): Promise<InboxChanges> {
      const signal = changeOptions?.signal;
      const baseline = async (reset: 'first_run' | 'cursor_expired'): Promise<InboxChanges> => {
        const profile = await request<{ historyId?: unknown }>('/profile', {
          signal,
          eventRead: true,
        });
        // The baseline becomes the cursor: it must be a history id.
        if (!isHistoryId(profile.historyId)) {
          throw gatewayError(
            'PROVIDER_UNAVAILABLE',
            'Gmail returned no historyId',
            adapterOptions.correlationId,
            true,
          );
        }
        return { messages: [], cursor: profile.historyId, more: false, reset };
      };
      if (cursor === undefined) return baseline('first_run');
      const position = parseHistoryPosition(cursor);
      if (position === undefined) return baseline('cursor_expired');

      let page: GmailHistoryList;
      try {
        page = parseHistoryPage(
          await request<unknown>('/history', {
            parameters: new URLSearchParams({
              startHistoryId: position.startHistoryId,
              historyTypes: 'messageAdded',
              labelId: 'INBOX',
              maxResults: String(HISTORY_PAGE_SIZE),
              ...(position.pageToken === undefined ? {} : { pageToken: position.pageToken }),
            }),
            historyCursor: true,
            signal,
            eventRead: true,
          }),
          adapterOptions.correlationId,
        );
      } catch (error) {
        if (error instanceof HistoryCursorExpired) return baseline('cursor_expired');
        throw error;
      }

      // One page per call. The checkpoint is the last record fully taken:
      // records come in ascending id order, and the next read starts after it.
      const messageIds: string[] = [];
      const seen = new Set<string>();
      let checkpoint: string | undefined;
      let capped = false;
      for (const record of page.history ?? []) {
        if (messageIds.length >= MAX_INBOX_CHANGES) {
          capped = true;
          break;
        }
        for (const added of record.messagesAdded ?? []) {
          const id = added.message?.id;
          const labels = added.message?.labelIds ?? [];
          if (id === undefined || seen.has(id) || labels.includes('DRAFT')) continue;
          seen.add(id);
          messageIds.push(id);
        }
        checkpoint = record.id ?? checkpoint;
      }
      const more = capped || page.nextPageToken !== undefined;
      // Fully read: jump to the mailbox's current historyId. Partly read: the
      // last record taken. More pages but nothing to checkpoint: the next
      // page's token, with the startHistoryId it belongs to.
      const nextCursor = !more
        ? (page.historyId ?? checkpoint ?? position.startHistoryId)
        : checkpoint !== undefined
          ? checkpoint
          : page.nextPageToken !== undefined
            ? encodeHistoryPosition({
                startHistoryId: position.startHistoryId,
                pageToken: page.nextPageToken,
              })
            : position.startHistoryId;

      const messages: NormalizedEmail[] = [];
      for (let index = 0; index < messageIds.length; index += METADATA_BATCH_SIZE) {
        const batch = await Promise.all(
          messageIds.slice(index, index + METADATA_BATCH_SIZE).map(async (id) => {
            try {
              return await getMessage(id, false, { signal });
            } catch (error) {
              // Deleted between the history read and now: nothing to announce.
              if (error instanceof GatewayError && error.code === 'MESSAGE_NOT_FOUND') {
                return undefined;
              }
              throw error;
            }
          }),
        );
        messages.push(...batch.filter((message) => message !== undefined));
      }
      return { messages, cursor: nextCursor, more };
    },

    async getThread(threadId) {
      const thread = await request<GmailThread>(`/threads/${encodeURIComponent(threadId)}`, {
        parameters: new URLSearchParams({ format: 'full' }),
        notFoundCode: 'THREAD_NOT_FOUND',
      });
      return normalizeThread(thread, adapterOptions.mailboxId, threadId);
    },

    // settings.sendAs.list is readable with the gmail.readonly scope the
    // mailbox already granted, so importing signatures needs no reconnection.
    async listSendingIdentities(): Promise<ProviderSendingIdentity[]> {
      const result = await request<GmailSendAsList>('/settings/sendAs');
      return (result.sendAs ?? []).flatMap((entry) => {
        const emailAddress = entry.sendAsEmail?.trim();
        if (!emailAddress) return [];
        const displayName = entry.displayName?.trim();
        // Gmail returns an empty string, not a missing field, when the
        // identity has no signature.
        const signatureHtml = entry.signature?.trim() ? entry.signature : undefined;
        return [
          {
            emailAddress,
            ...(displayName ? { displayName } : {}),
            ...(signatureHtml === undefined ? {} : { signatureHtml }),
            isPrimary: entry.isPrimary === true,
          },
        ];
      });
    },

    /** The bytes of one file of a message, refused over the download size limit. */
    async readAttachment(reference, { signal }) {
      const [sourced] = await resolveFileReferences([reference], signal);
      if (sourced === undefined)
        throw attachmentNotFound(
          reference.messageId,
          reference.attachmentId,
          adapterOptions.correlationId,
        );
      if (sourced.part.size !== undefined) {
        assertAttachmentDownloadSize(sourced.part.size, adapterOptions.correlationId);
      }
      const file = await downloadFilePart(sourced, signal);
      assertAttachmentDownloadSize(file.data.length, adapterOptions.correlationId);
      return file;
    },

    async createDraft(input: ProviderDraftInput) {
      const { attachments: references = [], uploadedAttachments = [], ...message } = input;
      const uploaded = toMimeAttachments(uploadedAttachments);
      const copyDeadline = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS);
      const copied = await downloadWithinBudget(
        await resolveFileReferences(references),
        copyDeadline,
        mimeAttachmentBytes(uploaded),
      );
      const files = [...copied, ...uploaded];
      const draft = await saveDraft(
        'POST',
        '/drafts',
        Buffer.from(buildMimeMessage({ ...message, attachments: files }), 'utf8'),
        undefined,
        copyDeadline,
      );
      return withAttachmentSummary(
        draftSnapshot(draft, '', {
          subject: input.subject,
          to: input.to,
          ...(input.cc === undefined ? {} : { cc: input.cc }),
        }),
        files,
        references.length + uploaded.length,
      );
    },

    async createReplyDraft(input: ProviderReplyDraftInput) {
      const suppliedBody: DraftBodies = {
        ...(input.textBody === undefined ? {} : { textBody: input.textBody }),
        ...(input.htmlBody === undefined ? {} : { htmlBody: input.htmlBody }),
      };
      const quotes =
        input.quoteOriginal !== false &&
        (suppliedBody.textBody !== undefined || suppliedBody.htmlBody !== undefined);
      const references = input.attachments ?? [];
      const uploaded = toMimeAttachments(input.uploadedAttachments);
      const copyDeadline = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS);
      const copied = await downloadWithinBudget(
        await resolveFileReferences(references),
        copyDeadline,
        mimeAttachmentBytes(uploaded),
      );
      const files = [...copied, ...uploaded];
      // One request either way: `full` carries the same headers as `metadata`
      // plus the bodies the quote needs.
      const source = await request<GmailMessage>(
        `/messages/${encodeURIComponent(input.sourceMessageId)}`,
        {
          parameters: quotes ? new URLSearchParams({ format: 'full' }) : metadataSearchParameters(),
          notFoundCode: 'MESSAGE_NOT_FOUND',
        },
      );
      const headers = headersByName(source.payload);
      const replyTargets = parseAddressHeader(headers.get('reply-to'));
      const fromTargets = parseAddressHeader(headers.get('from'));
      const primaryTargets = replyTargets.length > 0 ? replyTargets : fromTargets;
      const allTargets =
        input.replyMode === 'replyAll'
          ? [
              ...primaryTargets,
              ...parseAddressHeader(headers.get('to')),
              ...parseAddressHeader(headers.get('cc')),
            ]
          : primaryTargets;
      const to = uniqueAddresses(
        allTargets,
        input.replyMode === 'replyAll'
          ? [adapterOptions.emailAddress, ...(adapterOptions.aliases ?? [])]
          : [],
      );
      const sourceSubject = headers.get('subject') ?? '';
      const subject = /^re:/iu.test(sourceSubject) ? sourceSubject : `Re: ${sourceSubject}`;
      const sourceMessageId = headers.get('message-id');
      const threadReferences = [
        ...parseReferences(headers.get('references')),
        ...(sourceMessageId === undefined ? [] : [sourceMessageId]),
      ];
      const body = quotes
        ? quoteGmailOriginal(suppliedBody, source, input.quoteTimeZone)
        : suppliedBody;
      const mime = buildMimeMessage({
        to,
        ...(input.from === undefined ? {} : { from: input.from }),
        ...(input.fromDisplayName === undefined ? {} : { fromDisplayName: input.fromDisplayName }),
        subject,
        ...body,
        ...(sourceMessageId === undefined ? {} : { inReplyTo: sourceMessageId }),
        ...(threadReferences.length === 0 ? {} : { references: threadReferences }),
        attachments: files,
      });
      const draft = await saveDraft(
        'POST',
        '/drafts',
        Buffer.from(mime, 'utf8'),
        source.threadId,
        copyDeadline,
      );
      return withAttachmentSummary(
        draftSnapshot(draft, '', {
          subject,
          to,
          ...(source.threadId === undefined ? {} : { threadId: source.threadId }),
        }),
        files,
        references.length + uploaded.length,
      );
    },

    async updateDraft(providerDraftId: string, update: ProviderDraftUpdate) {
      const pathname = `/drafts/${encodeURIComponent(providerDraftId)}`;
      const replacesBody = update.textBody !== undefined || update.htmlBody !== undefined;
      const added = update.addAttachments ?? [];
      const uploaded = toMimeAttachments(update.addUploadedAttachments);
      const addingAny = added.length > 0 || uploaded.length > 0;
      // The draft's own file parts are needed whenever the call touches files:
      // a new body must carry them again, and new files count against the
      // limit together with them. A header-only edit keeps the raw MIME.
      const full =
        replacesBody || addingAny
          ? await request<GmailDraft>(pathname, {
              parameters: new URLSearchParams({ format: 'full' }),
              notFoundCode: 'DRAFT_NOT_FOUND',
            })
          : undefined;
      const current =
        replacesBody && full !== undefined
          ? full
          : await request<GmailDraft>(pathname, {
              parameters: new URLSearchParams({ format: 'raw' }),
              notFoundCode: 'DRAFT_NOT_FOUND',
            });
      const draftMessageId = full?.message?.id;
      const draftParts: SourcedFilePart[] =
        full === undefined || draftMessageId === undefined
          ? []
          : listFileParts(full.message?.payload).map((part) => ({
              messageId: draftMessageId,
              part,
            }));
      // A new body drops embedded images (they belong to the old HTML); a
      // header-only edit keeps the whole MIME, embedded parts included.
      const carried = draftParts.filter(({ part }) => !part.inline);
      const newParts = await resolveFileReferences(added);
      // A new body is built from scratch, so the files the draft carries are
      // downloaded and written again; a header-only edit keeps them in place
      // and only counts their size.
      const copyDeadline = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS);
      const uploadedBytes = mimeAttachmentBytes(uploaded);
      const copied = replacesBody
        ? await downloadWithinBudget([...carried, ...newParts], copyDeadline, uploadedBytes)
        : await downloadWithinBudget(
            newParts,
            copyDeadline,
            reportedBytes(draftParts) + uploadedBytes,
          );
      const files = [...copied, ...uploaded];
      const currentRaw = current.message?.raw;
      const headers = replacesBody
        ? headersByName(current.message?.payload)
        : rawMimeHeaders(currentRaw === undefined ? '' : decodeRawMime(currentRaw));
      const currentTo = parseAddressHeader(headers.get('to')).map((address) => address.address);
      const cc =
        update.cc ?? parseAddressHeader(headers.get('cc')).map((address) => address.address);
      const to = update.to ?? currentTo;
      const subject = update.subject ?? headers.get('subject') ?? '';
      const currentFrom = headers.get('from');
      const from =
        update.from === undefined
          ? currentFrom === undefined
            ? undefined
            : existingFrom(currentFrom)
          : {
              from: update.from,
              ...(update.fromDisplayName === undefined
                ? {}
                : { fromDisplayName: update.fromDisplayName }),
            };
      const references = parseReferences(headers.get('references'));
      if (!replacesBody && currentRaw === undefined) {
        throw gatewayError(
          'PROVIDER_UNAVAILABLE',
          'Gmail returned no raw content for the draft',
          adapterOptions.correlationId,
          true,
        );
      }
      const suppliedBody: DraftBodies = {
        ...(update.textBody === undefined ? {} : { textBody: update.textBody }),
        ...(update.htmlBody === undefined ? {} : { htmlBody: update.htmlBody }),
      };
      // A reply draft whose body is replaced would otherwise lose the quoted
      // conversation, so the original is fetched again and re-quoted.
      const body =
        replacesBody && update.quoteOriginalMessageId !== undefined
          ? quoteGmailOriginal(
              suppliedBody,
              await getFullMessage(update.quoteOriginalMessageId),
              update.quoteTimeZone,
            )
          : suppliedBody;
      const mime = replacesBody
        ? Buffer.from(
            buildMimeMessage({
              to,
              ...(cc.length === 0 ? {} : { cc }),
              ...from,
              subject,
              ...body,
              ...(headers.get('reply-to') === undefined
                ? {}
                : { replyTo: headers.get('reply-to') ?? '' }),
              ...(headers.get('in-reply-to') === undefined
                ? {}
                : { inReplyTo: headers.get('in-reply-to') ?? '' }),
              ...(references.length === 0 ? {} : { references }),
              attachments: files,
            }),
            'utf8',
          )
        : Buffer.from(
            appendAttachmentsToRawMime(
              replaceRawMimeHeaders(
                decodeRawMime(currentRaw ?? ''),
                new Map([
                  ...(update.to === undefined
                    ? []
                    : [['to', utf8Octets(addressHeader('To', to))] as const]),
                  ...(update.cc === undefined
                    ? []
                    : [
                        [
                          'cc',
                          update.cc.length === 0
                            ? null
                            : utf8Octets(addressHeader('Cc', update.cc)),
                        ] as const,
                      ]),
                  ...(update.from === undefined
                    ? []
                    : [
                        [
                          'from',
                          utf8Octets(
                            `From: ${mimeFromHeader(update.from, update.fromDisplayName)}`,
                          ),
                        ] as const,
                      ]),
                  ...(update.subject === undefined
                    ? []
                    : [['subject', `Subject: ${mimeSubject(subject)}`] as const]),
                ]),
              ),
              files,
            ),
            'latin1',
          );
      const threadId = current.message?.threadId;
      const draft = await saveDraft('PUT', pathname, mime, threadId, copyDeadline);
      const snapshot = draftSnapshot(draft, providerDraftId, {
        subject,
        to,
        cc,
        ...(threadId === undefined ? {} : { threadId }),
      });
      if (!addingAny) return snapshot;
      return {
        ...snapshot,
        attachments: [
          ...(replacesBody ? [] : carried.map(({ part }) => fileSummary(part))),
          ...files.map(downloadedSummary),
        ],
      };
    },

    async getDraft(providerDraftId: string) {
      const draft = await request<GmailDraft>(`/drafts/${encodeURIComponent(providerDraftId)}`, {
        parameters: new URLSearchParams({ format: 'metadata' }),
        notFoundCode: 'DRAFT_NOT_FOUND',
      });
      return draftSnapshot(draft, providerDraftId);
    },

    async getDraftByMessageId(providerMessageId: string) {
      let pageToken: string | undefined;
      const seenTokens = new Set<string>();
      do {
        const parameters = new URLSearchParams({ maxResults: '500' });
        if (pageToken !== undefined) parameters.set('pageToken', pageToken);
        const page = await request<GmailDraftList>('/drafts', { parameters });
        const match = (page.drafts ?? []).find((draft) => draft.message?.id === providerMessageId);
        if (match?.id !== undefined) {
          const draft = await request<GmailDraft>(`/drafts/${encodeURIComponent(match.id)}`, {
            parameters: new URLSearchParams({ format: 'metadata' }),
            notFoundCode: 'DRAFT_NOT_FOUND',
          });
          return draftSnapshot(draft, match.id);
        }
        pageToken = page.nextPageToken;
        if (pageToken !== undefined && seenTokens.has(pageToken)) break;
        if (pageToken !== undefined) seenTokens.add(pageToken);
      } while (pageToken !== undefined);

      throw gatewayError(
        'DRAFT_NOT_FOUND',
        'Gmail draft message not found',
        adapterOptions.correlationId,
        false,
      );
    },

    async sendDraft(providerDraftId: string): Promise<ProviderSendReceipt> {
      const message = await request<GmailMessage>('/drafts/send', {
        method: 'POST',
        body: { id: providerDraftId },
        notFoundCode: 'DRAFT_NOT_FOUND',
      });
      const headers = headersByName(message.payload);
      return {
        ...(message.id === undefined ? {} : { providerMessageId: message.id }),
        ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
        ...(headers.get('message-id') === undefined
          ? {}
          : { internetMessageId: headers.get('message-id') ?? '' }),
      };
    },

    async deleteDraft(providerDraftId: string) {
      await request<unknown>(`/drafts/${encodeURIComponent(providerDraftId)}`, {
        method: 'DELETE',
        notFoundCode: 'DRAFT_NOT_FOUND',
      });
    },
  };
}
