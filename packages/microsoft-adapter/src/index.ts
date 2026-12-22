import {
  appendQuotedOriginal,
  assertAttachmentDownloadSize,
  assertDraftAttachmentBudget,
  DRAFT_FILE_COPY_DEADLINE_MS,
  attachmentNotFound,
  malformedProviderResponse,
  readProviderJson,
  extractHtmlBodyContent,
  GatewayError,
  textToHtml,
  type AccessTokenProvider,
  type DraftAttachmentReference,
  type DraftAttachmentSummary,
  type DraftUploadedAttachment,
  type GatewayErrorCode,
  type InboxChanges,
  type MailDraftAdapter,
  type MailProviderAdapter,
  type NormalizedAttachment,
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

const GRAPH_API_BASE = 'https://graph.microsoft.com/v1.0';
const GRAPH_ORIGIN_PREFIX = 'https://graph.microsoft.com/';
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RESULT_LIMIT = 20;
const MAX_RESULT_LIMIT = 100;

const SUMMARY_FIELDS = [
  'id',
  'conversationId',
  'internetMessageId',
  'subject',
  'bodyPreview',
  'from',
  'sender',
  'toRecipients',
  'ccRecipients',
  'replyTo',
  'isRead',
  'isDraft',
  'hasAttachments',
  'receivedDateTime',
  'sentDateTime',
  'webLink',
  'categories',
  'parentFolderId',
] as const;

const BODY_FIELDS = [...SUMMARY_FIELDS, 'body', 'uniqueBody'] as const;

/** What `email.received` needs from a delta entry, and nothing more. */
const INBOX_DELTA_FIELDS = [
  'id',
  'conversationId',
  'subject',
  'from',
  'sender',
  'receivedDateTime',
  'isDraft',
] as const;
const INBOX_DELTA_PATH = '/me/mailFolders/inbox/messages/delta';
const INBOX_DELTA_PAGE_SIZE = 100;

/**
 * Asked only where an `email.received` event id is involved: the Inbox delta
 * that produces the events, and a read or thread the caller marks as using
 * an event id. A regular id changes when the message moves between folders,
 * so an event id read later must be immutable. Every other request (search,
 * drafts, send, delete) keeps regular ids, the ones stored before events
 * existed (see docs/ADR/0004).
 */
const IMMUTABLE_ID_PREFERENCE = 'IdType="ImmutableId"';

const DRAFT_FIELDS = [
  'id',
  'subject',
  'isDraft',
  'conversationId',
  'internetMessageId',
  'webLink',
  'from',
  'toRecipients',
  'ccRecipients',
] as const;

const QUOTE_SOURCE_FIELDS = ['body', 'from', 'sentDateTime', 'receivedDateTime'] as const;

/** Attachment metadata only: never `contentBytes`, which carries the whole file as base64. */
const ATTACHMENT_FIELDS = ['id', 'name', 'contentType', 'size', 'isInline'] as const;
/** Only file attachments are files; attached Outlook items and cloud links are not. */
const FILE_ATTACHMENT_TYPE = '#microsoft.graph.fileAttachment';
/** Graph writes the type with its `#`; a response without it names the same type. */
const FILE_ATTACHMENT_TYPES: ReadonlySet<string | undefined> = new Set([
  FILE_ATTACHMENT_TYPE,
  FILE_ATTACHMENT_TYPE.slice(1),
]);
/** Attachment types Graph lists that are known not to be files; any other type is malformed. */
const NON_FILE_ATTACHMENT_TYPES: ReadonlySet<string> = new Set(
  ['itemAttachment', 'referenceAttachment'].flatMap((type) => [
    `#microsoft.graph.${type}`,
    `microsoft.graph.${type}`,
  ]),
);
/** Pages read when one message or draft lists its files; Graph pages by 20 or more. */
const MAX_ATTACHMENT_PAGES = 10;
/** A rollback delete runs on its own timeout: the copy deadline has often expired by then. */
const ATTACHMENT_CLEANUP_TIMEOUT_MS = 15_000;
/** Graph takes a file under 3 MiB in one POST; a larger file needs an upload session. */
const UPLOAD_SESSION_THRESHOLD_BYTES = 3 * 1024 * 1024;
/** 12 x 320 KiB: a multiple of 320 KiB, under the 4 MB Graph recommends per PUT. */
const UPLOAD_CHUNK_BYTES = 12 * 320 * 1024;
/**
 * Ceiling for one request that moves file bytes: the download of a file, its
 * single POST, or one upload chunk. The default 15 s is too short for a few MB.
 */
const ATTACHMENT_TRANSFER_TIMEOUT_MS = 30_000;

/**
 * Id of the container that holds the gateway-written part of an Outlook reply
 * draft. Graph composes the quoted conversation only once, at createReply, so a
 * later body update must swap this container's content and leave the quote
 * Graph wrote around it untouched.
 */
export const REPLY_BODY_CONTAINER_ID = 'yempik-reply-body';
/** Class on the same container, so the marker is also visible to CSS and to humans reading the HTML. */
export const REPLY_BODY_CONTAINER_CLASS = 'yempik_reply_body';
/** Class on the wrapper of the quote Graph composed, kept outside the body container. */
export const REPLY_HISTORY_CLASS = 'yempik_reply_history';

interface MicrosoftAdapterOptions {
  mailboxId: string;
  emailAddress: string;
  aliases?: string[];
  correlationId: string;
  tokenProvider: AccessTokenProvider;
  fetchImpl?: typeof fetch;
}

interface GraphEmailAddress {
  name?: string | null;
  address?: string | null;
}

interface GraphRecipient {
  emailAddress?: GraphEmailAddress | null;
}

interface GraphItemBody {
  contentType?: string | null;
  content?: string | null;
}

interface GraphMessage {
  id?: string;
  conversationId?: string;
  internetMessageId?: string;
  subject?: string | null;
  bodyPreview?: string;
  body?: GraphItemBody | null;
  uniqueBody?: GraphItemBody | null;
  from?: GraphRecipient | null;
  sender?: GraphRecipient | null;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  replyTo?: GraphRecipient[];
  isRead?: boolean;
  isDraft?: boolean;
  hasAttachments?: boolean;
  receivedDateTime?: string;
  sentDateTime?: string;
  webLink?: string;
  categories?: string[];
  parentFolderId?: string;
}

interface GraphAttachment {
  '@odata.type'?: string;
  id?: string;
  name?: string | null;
  contentType?: string | null;
  size?: number;
  isInline?: boolean;
}

interface GraphAttachmentList {
  value?: GraphAttachment[];
  '@odata.nextLink'?: string;
}

/** A source file as Graph describes it; `size` is absent when Graph does not report one. */
interface ResolvedAttachment extends DraftAttachmentReference {
  name: string;
  contentType: string;
  size?: number;
}

/** A source file downloaded or uploaded and counted, ready to write to a draft. */
interface DownloadedAttachment {
  source: { name: string; contentType: string };
  bytes: Uint8Array<ArrayBuffer>;
}

interface GraphMessageList {
  value?: GraphMessage[];
  '@odata.nextLink'?: string;
}

interface GraphDeltaPage {
  value?: (GraphMessage & { '@removed'?: unknown })[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

const isOptional = (value: unknown, type: 'string' | 'boolean'): boolean =>
  value === undefined || value === null || typeof value === type;

/**
 * A validated delta page: every entry has an id, the fields the event reads
 * have the documented types, and the links are strings. Anything else fails
 * the read, because the page is committed as a cursor.
 */
/** A tombstone: Graph marks a removal with an `@removed` object, never with null. */
function isDeltaTombstone(entry: { '@removed'?: unknown }): boolean {
  return isRecord(entry['@removed']);
}

function parseDeltaPage(payload: unknown, correlationId: string): GraphDeltaPage {
  const malformed = () =>
    malformedProviderResponse('Microsoft Graph', 'a malformed delta page', correlationId);
  if (!isRecord(payload)) throw malformed();
  const value = payload.value;
  const nextLink = payload['@odata.nextLink'];
  const deltaLink = payload['@odata.deltaLink'];
  if (!isOptional(nextLink, 'string') || !isOptional(deltaLink, 'string')) throw malformed();
  // Every delta page, the last one included, carries a value list.
  if (!Array.isArray(value)) throw malformed();
  const entries = (value as unknown[]).map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id === '') throw malformed();
    // A live entry is judged by its date against the cutoff: without a
    // readable one it can be neither kept nor dropped safely. A removal
    // names an id only.
    const received = entry.receivedDateTime;
    if (
      !isDeltaTombstone(entry) &&
      (typeof received !== 'string' || Number.isNaN(Date.parse(received)))
    ) {
      throw malformed();
    }
    const fieldsValid =
      isOptional(entry.conversationId, 'string') &&
      isOptional(entry.subject, 'string') &&
      isOptional(entry.isDraft, 'boolean') &&
      (entry.from === undefined || entry.from === null || isRecord(entry.from)) &&
      (entry.sender === undefined || entry.sender === null || isRecord(entry.sender));
    if (!fieldsValid) throw malformed();
    // Graph may send null for an id it has none of: absent, so nothing
    // downstream mistakes null for an id.
    return entry.conversationId === null ? { ...entry, conversationId: undefined } : entry;
  });
  return { ...payload, value: entries };
}

/** Graph lost the sync state behind a stored delta link (410, syncStateNotFound). */
class DeltaSyncStateExpired extends Error {
  override readonly name = 'DeltaSyncStateExpired';
}

function isSyncStateError(status: number, payload: unknown): boolean {
  if (status === 410) return true;
  if (status !== 400 && status !== 404) return false;
  const error = isRecord(payload) ? payload.error : undefined;
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  return /syncstate|resync/iu.test(code);
}

/** A delta or next link, accepted only when it points back at Graph. */
function graphLink(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'graph.microsoft.com' ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Position in an Inbox delta round: the link to read next (a nextLink inside
 * the round, the deltaLink after it) and the round's cutoff. Every message
 * received at or after the cutoff is new mail, on any page, baseline pages
 * included; anything older is the snapshot Graph replays, or a read-state
 * change of an old message, and is never announced.
 */
export interface InboxDeltaCursor {
  link: string;
  /** ISO 8601, second precision, as written into the round's `$filter`. */
  cutoff: string;
}

export function encodeInboxDeltaCursor(cursor: InboxDeltaCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Undefined unless the value is a cursor this adapter wrote, pointing at Graph. */
export function parseInboxDeltaCursor(value: string): InboxDeltaCursor | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { link, cutoff } = parsed;
  if (typeof link !== 'string' || typeof cutoff !== 'string') return undefined;
  if (graphLink(link) === undefined || Number.isNaN(Date.parse(cutoff))) return undefined;
  return { link, cutoff };
}

/** Every live entry's date was validated when the page was parsed. */
function receivedSince(message: GraphMessage, cutoff: string): boolean {
  return Date.parse(message.receivedDateTime ?? '') >= Date.parse(cutoff);
}

type NotFoundCode = Extract<
  GatewayErrorCode,
  'MESSAGE_NOT_FOUND' | 'THREAD_NOT_FOUND' | 'DRAFT_NOT_FOUND' | 'ATTACHMENT_NOT_FOUND'
>;

type GraphMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

interface GraphRequestOptions {
  method?: GraphMethod;
  body?: unknown;
  notFoundCode?: NotFoundCode;
  /** Extra request headers, such as `Prefer`. */
  headers?: Record<string, string>;
  /** Map a lost sync state to DeltaSyncStateExpired instead of an error code. */
  deltaCursor?: boolean;
  /** The caller's deadline, on top of the per-request timeout. */
  signal?: AbortSignal | undefined;
  /** Per-request timeout; REQUEST_TIMEOUT_MS when absent. */
  timeoutMs?: number;
  /** Ask for (and accept) immutable ids; only on event paths. */
  immutableIds?: boolean;
  /**
   * A success body must be read in full as JSON, or the call fails: the event
   * worker's Inbox delta page becomes a cursor, and a draft's file listing
   * becomes a size budget. Every other call reads its body leniently.
   */
  strictRead?: boolean;
}

type GraphQueryTranslation =
  { mode: 'search'; search: string } | { mode: 'filter'; filter?: string; orderby: string };

function graphDate(value: string): string {
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  return value.slice(0, 10);
}

/** Lower bound for filters without `after`: older than any mailbox. */
const OPEN_LOWER_BOUND = '1900-01-01T00:00:00Z';

function graphDateTime(value: string): string {
  return `${graphDate(value)}T00:00:00Z`;
}

function quoteKqlPhrase(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function quoteODataString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Translates a provider-neutral query without performing I/O or mutating the input. */
export function translateGraphQuery(query: NormalizedSearchQuery): GraphQueryTranslation {
  // Graph has no working $filter for recipients (toRecipients/any fails with
  // ErrorInvalidUrlQueryFilter), so a recipient query goes through KQL search.
  if (query.text || query.to) {
    const terms = query.text ? [query.text] : [];
    if (query.from) terms.push(`from:${query.from}`);
    if (query.to) terms.push(`to:${query.to}`);
    if (query.subject) terms.push(`subject:${quoteKqlPhrase(query.subject)}`);
    if (query.hasAttachment !== undefined) {
      terms.push(`hasattachments:${String(query.hasAttachment)}`);
    }
    if (query.unreadOnly) terms.push('isread:false');
    if (query.after) terms.push(`received>=${graphDate(query.after)}`);
    if (query.before) terms.push(`received<${graphDate(query.before)}`);

    // Graph does not permit filter/order clauses with $search, and it parses
    // KQL property terms (from:, received>=) only inside one quoted expression:
    // unquoted, every query beyond a bare word fails with 400.
    return { mode: 'search', search: quoteKqlPhrase(terms.join(' ')) };
  }

  const terms: string[] = [];
  if (query.from) {
    terms.push(`from/emailAddress/address eq ${quoteODataString(query.from)}`);
  }
  if (query.subject) terms.push(`contains(subject, ${quoteODataString(query.subject)})`);
  if (query.unreadOnly) terms.push('isRead eq false');
  if (query.hasAttachment !== undefined) {
    terms.push(`hasAttachments eq ${String(query.hasAttachment)}`);
  }

  if (terms.length === 0 && !query.after && !query.before) {
    return { mode: 'filter', orderby: 'receivedDateTime desc' };
  }

  // Graph rejects $filter with $orderby unless the ordered property leads the
  // filter ("InefficientFilter"), so the date bounds always come first. Without
  // any date bound, an open lower bound keeps receivedDateTime in the lead.
  const dateTerms = [
    ...(query.after ? [`receivedDateTime ge ${graphDateTime(query.after)}`] : []),
    ...(query.before ? [`receivedDateTime lt ${graphDateTime(query.before)}`] : []),
  ];
  if (dateTerms.length === 0) dateTerms.push(`receivedDateTime ge ${OPEN_LOWER_BOUND}`);
  return {
    mode: 'filter',
    filter: [...dateTerms, ...terms].join(' and '),
    orderby: 'receivedDateTime desc',
  };
}

/** Maps a provider-neutral folder onto the corresponding Graph message collection. */
export function folderPath(folder: NormalizedSearchQuery['folder']): string {
  switch (folder) {
    case 'inbox':
      return '/me/mailFolders/inbox/messages';
    case 'sent':
      return '/me/mailFolders/sentitems/messages';
    case 'drafts':
      return '/me/mailFolders/drafts/messages';
    case 'archive':
      return '/me/mailFolders/archive/messages';
    case 'all':
    case undefined:
      return '/me/messages';
  }
  return '/me/messages';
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

function responseError(
  response: Response,
  correlationId: string,
  notFoundCode?: NotFoundCode,
): GatewayError {
  if (response.status === 401) {
    return gatewayError(
      'TOKEN_EXPIRED',
      'Microsoft rejected the access token',
      correlationId,
      false,
    );
  }

  if (response.status === 429) {
    const retryAfter = retryAfterSeconds(response);
    return gatewayError(
      'PROVIDER_RATE_LIMIT',
      'Microsoft Graph rate limit exceeded',
      correlationId,
      true,
      retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter },
    );
  }

  if (response.status === 404 && notFoundCode) {
    const notFoundMessage = {
      MESSAGE_NOT_FOUND: 'Microsoft message not found',
      THREAD_NOT_FOUND: 'Microsoft thread not found',
      DRAFT_NOT_FOUND: 'Microsoft draft not found',
      ATTACHMENT_NOT_FOUND: 'Microsoft attachment not found',
    } as const;
    return gatewayError(notFoundCode, notFoundMessage[notFoundCode], correlationId, false);
  }

  if (response.status >= 500) {
    return gatewayError(
      'PROVIDER_UNAVAILABLE',
      'Microsoft Graph is temporarily unavailable',
      correlationId,
      true,
    );
  }

  if (response.status === 400) {
    return gatewayError(
      'INVALID_QUERY',
      'Microsoft Graph rejected the request',
      correlationId,
      false,
    );
  }

  return gatewayError(
    response.status === 403 ? 'AUTH_REQUIRED' : 'PROVIDER_REJECTED',
    `Microsoft Graph request failed with status ${response.status}`,
    correlationId,
    false,
  );
}

function normalizedAddress(
  recipient: GraphRecipient | null | undefined,
): NormalizedEmailAddress | undefined {
  const address = recipient?.emailAddress?.address?.trim();
  if (!address) return undefined;
  const name = recipient?.emailAddress?.name?.trim();
  return name ? { name, address } : { address };
}

function normalizedAddresses(recipients: GraphRecipient[] | undefined): NormalizedEmailAddress[] {
  return (recipients ?? []).flatMap((recipient) => {
    const address = normalizedAddress(recipient);
    return address === undefined ? [] : [address];
  });
}

function graphRecipients(addresses: string[]): GraphRecipient[] {
  return addresses.map((address) => ({ emailAddress: { address } }));
}

/** The sender with its display name; Graph otherwise shows the mailbox default name. */
function graphFrom(address: string, displayName: string | undefined): GraphRecipient {
  const name = displayName?.trim();
  return { emailAddress: name ? { address, name } : { address } };
}

/** The new body as HTML, the only form a body can take once a quote is attached to it. */
function newBodyHtml(input: { textBody?: string; htmlBody?: string }): string {
  return input.htmlBody ?? textToHtml(input.textBody ?? '');
}

/** Inner HTML of a Graph body, whatever representation the mailbox stores it in. */
function graphBodyHtml(body: GraphItemBody | null | undefined): string {
  const content = body?.content ?? '';
  return body?.contentType?.toLowerCase() === 'text'
    ? textToHtml(content)
    : extractHtmlBodyContent(content);
}

function graphDraftBody(input: { textBody?: string; htmlBody?: string }): {
  contentType: 'HTML' | 'Text';
  content: string;
} {
  // Graph accepts one body representation. When both are present, HTML wins and text is ignored.
  if (input.htmlBody !== undefined) {
    return { contentType: 'HTML', content: input.htmlBody };
  }
  return { contentType: 'Text', content: input.textBody ?? '' };
}

/** Body of a fresh reply draft: the new body in the marked container, Graph's quote below it. */
function replyDraftHtml(newHtml: string, graphQuotedHtml: string): string {
  const replyBody = `<div id="${REPLY_BODY_CONTAINER_ID}" class="${REPLY_BODY_CONTAINER_CLASS}">${newHtml}</div>`;
  return graphQuotedHtml.trim().length === 0
    ? replyBody
    : `${replyBody}<div class="${REPLY_HISTORY_CLASS}">${graphQuotedHtml}</div>`;
}

interface HtmlTag {
  /** Lower-cased element name. */
  name: string;
  closing: boolean;
  /** Raw text between the element name and the closing `>`. */
  attributes: string;
  /** Index just past the tag's `>`. */
  end: number;
}

const TAG_NAME = /[a-z][a-z0-9-]*/iy;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;

/** The tag starting at `start` (a `<`), or undefined when the `<` does not open a tag. */
function tagAt(html: string, start: number): HtmlTag | undefined {
  const closing = html[start + 1] === '/';
  TAG_NAME.lastIndex = start + (closing ? 2 : 1);
  const name = TAG_NAME.exec(html)?.[0];
  if (name === undefined) return undefined;
  const attributesStart = TAG_NAME.lastIndex;
  // Walk to the closing `>`, skipping quoted attribute values: a `>` inside
  // style="a>b" or title="x > y" does not end the tag.
  let index = attributesStart;
  while (index < html.length) {
    const character = html[index];
    if (character === '>') {
      return {
        name: name.toLowerCase(),
        closing,
        attributes: html.slice(attributesStart, index),
        end: index + 1,
      };
    }
    if (character === '=') {
      index += 1;
      while (index < html.length && /\s/u.test(html[index] ?? '')) index += 1;
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, index + 1);
        if (close === -1) return undefined;
        index = close + 1;
        continue;
      }
      continue;
    }
    index += 1;
  }
  return undefined;
}

function hasReplyBodyId(attributes: string): boolean {
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    if (match[1]?.toLowerCase() !== 'id') continue;
    const value = match[2] ?? match[3] ?? match[4];
    if (value === REPLY_BODY_CONTAINER_ID) return true;
  }
  return false;
}

/**
 * Bounds of the inner HTML of the reply-body container, or undefined when the
 * container is missing or never closed. Nested divs are counted so the match is
 * the container's own `</div>`, not the first one inside the body. Comments
 * and the raw text of <style>/<script> are skipped because a `<div` there is
 * not markup. The first container in document order wins: ours is written
 * before the quoted history, and Exchange rewrites ids inside quoted messages
 * (`x_` prefix), so a container quoted from an earlier reply does not match.
 */
function findReplyBodyContainer(
  html: string,
): { innerStart: number; innerEnd: number } | undefined {
  let innerStart: number | undefined;
  let depth = 0;
  let position = 0;
  while (position < html.length) {
    const start = html.indexOf('<', position);
    if (start === -1) return undefined;
    if (html.startsWith('<!--', start)) {
      const close = html.indexOf('-->', start + 4);
      if (close === -1) return undefined;
      position = close + 3;
      continue;
    }
    const tag = tagAt(html, start);
    if (tag === undefined) {
      position = start + 1;
      continue;
    }
    position = tag.end;
    if (!tag.closing && (tag.name === 'style' || tag.name === 'script')) {
      const closer = new RegExp(`</${tag.name}\\b`, 'giu');
      closer.lastIndex = position;
      const match = closer.exec(html);
      if (match === null) return undefined;
      position = match.index;
      continue;
    }
    if (tag.name !== 'div') continue;
    if (innerStart === undefined) {
      if (!tag.closing && hasReplyBodyId(tag.attributes)) {
        innerStart = tag.end;
        depth = 1;
      }
      continue;
    }
    // HTML has no self-closing div: `<div/>` still opens an element.
    depth += tag.closing ? -1 : 1;
    if (depth === 0) return { innerStart, innerEnd: start };
  }
  return undefined;
}

/**
 * The stored draft body with only the reply-body container's content replaced,
 * every other byte (Graph's document wrapper, the quoted history) unchanged.
 * Undefined when the draft carries no container to replace.
 */
function replaceReplyBody(
  body: GraphItemBody | null | undefined,
  newHtml: string,
): string | undefined {
  if (body?.contentType?.toLowerCase() !== 'html') return undefined;
  const content = body.content ?? '';
  const container = findReplyBodyContainer(content);
  if (container === undefined) return undefined;
  return `${content.slice(0, container.innerStart)}${newHtml}${content.slice(container.innerEnd)}`;
}

function draftSnapshot(message: GraphMessage): ProviderDraftSnapshot {
  const id = message.id ?? '';
  const conversationId = message.conversationId;
  const internetMessageId = message.internetMessageId;
  const providerWebUrl = message.webLink;
  const subject = message.subject ?? undefined;
  const from = normalizedAddress(message.from)?.address;
  const to = normalizedAddresses(message.toRecipients).map((recipient) => recipient.address);
  const cc = normalizedAddresses(message.ccRecipients).map((recipient) => recipient.address);

  return {
    providerDraftId: id,
    providerMessageId: id,
    ...(conversationId === undefined ? {} : { conversationId, threadId: conversationId }),
    ...(internetMessageId === undefined ? {} : { internetMessageId }),
    ...(providerWebUrl === undefined ? {} : { providerWebUrl }),
    ...(subject === undefined ? {} : { subject }),
    ...(from === undefined ? {} : { from }),
    to,
    ...(cc.length === 0 ? {} : { cc }),
  };
}

function isFileAttachment(attachment: GraphAttachment): boolean {
  return FILE_ATTACHMENT_TYPES.has(attachment['@odata.type']);
}

function attachmentFilename(attachment: GraphAttachment): string {
  return attachment.name?.trim() || 'attachment';
}

function attachmentMimeType(attachment: GraphAttachment): string {
  return attachment.contentType?.trim() || 'application/octet-stream';
}

/** `size` is Graph's item size, a little above the file's byte length: a conservative budget. */
function attachmentSize(attachment: GraphAttachment): number | undefined {
  return typeof attachment.size === 'number' && attachment.size >= 0 ? attachment.size : undefined;
}

function normalizeAttachment(attachment: GraphAttachment): NormalizedAttachment {
  const size = attachmentSize(attachment);
  return {
    attachmentId: attachment.id ?? '',
    filename: attachmentFilename(attachment),
    mimeType: attachmentMimeType(attachment),
    ...(size === undefined ? {} : { size }),
    inline: attachment.isInline === true,
  };
}

function attachmentSummary(attachment: GraphAttachment): DraftAttachmentSummary {
  const size = attachmentSize(attachment);
  return {
    filename: attachmentFilename(attachment),
    mimeType: attachmentMimeType(attachment),
    ...(size === undefined ? {} : { size }),
  };
}

function normalizeMessage(message: GraphMessage, mailboxId: string): NormalizedEmail {
  const messageId = message.id ?? '';
  const conversationId = message.conversationId;
  const internetMessageId = message.internetMessageId;
  const from = normalizedAddress(message.from) ?? normalizedAddress(message.sender);
  const body = message.body ?? message.uniqueBody;
  const content = body?.content ?? undefined;
  const contentType = body?.contentType?.toLowerCase();
  const textBody = contentType === 'text' ? content : undefined;
  const htmlBody = contentType === 'html' ? content : undefined;
  const labels = [...(message.categories ?? [])];

  return {
    mailboxId,
    provider: 'microsoft',
    messageId,
    replyTo: normalizedAddresses(message.replyTo),
    to: normalizedAddresses(message.toRecipients),
    cc: normalizedAddresses(message.ccRecipients),
    subject: message.subject ?? '',
    isRead: message.isRead ?? false,
    isDraft: message.isDraft ?? false,
    hasAttachments: message.hasAttachments ?? false,
    folderIds: message.parentFolderId === undefined ? [] : [message.parentFolderId],
    labelIds: labels,
    references: [],
    ...(conversationId === undefined ? {} : { threadId: conversationId, conversationId }),
    ...(internetMessageId === undefined ? {} : { internetMessageId }),
    ...(from === undefined ? {} : { from }),
    ...(message.bodyPreview === undefined ? {} : { snippet: message.bodyPreview }),
    ...(textBody === undefined ? {} : { textBody }),
    ...(htmlBody === undefined ? {} : { htmlBody }),
    ...(message.receivedDateTime === undefined ? {} : { receivedAt: message.receivedDateTime }),
    ...(message.sentDateTime === undefined ? {} : { sentAt: message.sentDateTime }),
    ...(message.webLink === undefined ? {} : { providerWebUrl: message.webLink }),
  };
}

function messageTimestamp(message: NormalizedEmail): number {
  const value = message.receivedAt ?? message.sentAt;
  if (!value) return 0;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function normalizeThread(
  graphMessages: GraphMessage[],
  mailboxId: string,
  threadId: string,
): NormalizedThread {
  const messages = graphMessages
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
    provider: 'microsoft',
    threadId,
    subject: newest?.subject ?? '',
    participants,
    messages,
    lastActivityAt: newest?.receivedAt ?? newest?.sentAt ?? new Date(0).toISOString(),
  };
}

function selectParameters(includeBody: boolean): URLSearchParams {
  return new URLSearchParams({ $select: (includeBody ? BODY_FIELDS : SUMMARY_FIELDS).join(',') });
}

function decodeCursor(cursor: string, correlationId: string): URL {
  let value: string;
  try {
    value = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch (error) {
    throw gatewayError(
      'INVALID_QUERY',
      'Invalid Microsoft pagination cursor',
      correlationId,
      false,
      {
        cause: error,
      },
    );
  }

  if (!value.startsWith(GRAPH_ORIGIN_PREFIX)) {
    throw gatewayError(
      'INVALID_QUERY',
      'Invalid Microsoft pagination cursor',
      correlationId,
      false,
    );
  }

  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'graph.microsoft.com') throw new Error();
    return url;
  } catch (error) {
    throw gatewayError(
      'INVALID_QUERY',
      'Invalid Microsoft pagination cursor',
      correlationId,
      false,
      {
        cause: error,
      },
    );
  }
}

function encodeCursor(url: string): string {
  return Buffer.from(url, 'utf8').toString('base64url');
}

export function createMicrosoftAdapter(options: {
  mailboxId: string;
  emailAddress: string;
  aliases?: string[];
  correlationId: string;
  tokenProvider: AccessTokenProvider;
  fetchImpl?: typeof fetch;
}): MailProviderAdapter &
  MailDraftAdapter &
  Required<Pick<MailProviderAdapter, 'listInboxChanges' | 'readAttachment'>> {
  const adapterOptions: MicrosoftAdapterOptions = options;
  const fetchImpl = adapterOptions.fetchImpl ?? fetch;

  /** Errors `transportError` built: the request was dispatched and got no complete answer. */
  const transportErrors = new WeakSet<GatewayError>();

  /** PROVIDER_TIMEOUT or PROVIDER_UNAVAILABLE for a request that got no complete answer. */
  function transportError(error: unknown): GatewayError {
    const failure = gatewayError(
      isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
      isTimeoutError(error)
        ? 'Microsoft Graph request timed out'
        : 'Microsoft Graph is unreachable',
      adapterOptions.correlationId,
      true,
      { cause: error },
    );
    transportErrors.add(failure);
    return failure;
  }

  function requestSignal(requestOptions: GraphRequestOptions): AbortSignal {
    const timeout = AbortSignal.timeout(requestOptions.timeoutMs ?? REQUEST_TIMEOUT_MS);
    return requestOptions.signal === undefined
      ? timeout
      : AbortSignal.any([timeout, requestOptions.signal]);
  }

  /** Sends one authorized Graph request; the caller reads and checks the response. */
  async function send(url: URL, requestOptions: GraphRequestOptions): Promise<Response> {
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

    try {
      const hasBody = requestOptions.body !== undefined;
      return await fetchImpl(url, {
        method: requestOptions.method ?? 'GET',
        headers: {
          ...requestOptions.headers,
          ...(requestOptions.immutableIds === true
            ? {
                prefer: [requestOptions.headers?.prefer, IMMUTABLE_ID_PREFERENCE]
                  .filter((preference) => preference !== undefined)
                  .join(', '),
              }
            : {}),
          authorization: `Bearer ${accessToken}`,
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(requestOptions.body) } : {}),
        signal: requestSignal(requestOptions),
      });
    } catch (error) {
      throw transportError(error);
    }
  }

  async function request<T>(url: URL, requestOptions: GraphRequestOptions = {}): Promise<T> {
    const response = await send(url, requestOptions);

    // The event worker reads a success body in full or fails: a body cut
    // off after the headers must never become a committed empty page.
    const payload =
      response.ok && requestOptions.strictRead === true
        ? await readProviderJson(response, 'Microsoft Graph', adapterOptions.correlationId)
        : await readJson(response);
    if (requestOptions.deltaCursor === true && isSyncStateError(response.status, payload)) {
      throw new DeltaSyncStateExpired('Microsoft Graph delta sync state expired');
    }
    if (!response.ok) {
      throw responseError(response, adapterOptions.correlationId, requestOptions.notFoundCode);
    }
    return payload as T;
  }

  /** The raw body of a successful request: the bytes of a file attachment's `$value`. */
  async function requestBytes(
    url: URL,
    requestOptions: GraphRequestOptions,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const response = await send(url, requestOptions);
    if (!response.ok) {
      throw responseError(response, adapterOptions.correlationId, requestOptions.notFoundCode);
    }
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw transportError(error);
    }
  }

  function messageUrl(messageId: string): URL {
    return new URL(`${GRAPH_API_BASE}/me/messages/${encodeURIComponent(messageId)}`);
  }

  /** The message's attachment collection, or one attachment (`/$value` for its bytes). */
  function attachmentsUrl(messageId: string, attachmentId?: string, suffix = ''): URL {
    const item = attachmentId === undefined ? '' : `/${encodeURIComponent(attachmentId)}`;
    return new URL(`${messageUrl(messageId).toString()}/attachments${item}${suffix}`);
  }

  function malformedAttachmentList(what = 'a malformed attachment list'): GatewayError {
    return malformedProviderResponse('Microsoft Graph', what, adapterOptions.correlationId);
  }

  /**
   * The message's file attachments, metadata only. Reads at most
   * MAX_ATTACHMENT_PAGES pages and fails retryably when the list is malformed
   * or longer than that, rather than return part of it.
   */
  async function listFileAttachments(
    messageId: string,
    listOptions: { notFoundCode: NotFoundCode; immutableIds?: boolean },
  ): Promise<GraphAttachment[]> {
    let url: URL | undefined = attachmentsUrl(messageId);
    url.search = new URLSearchParams({ $select: ATTACHMENT_FIELDS.join(',') }).toString();
    const files: GraphAttachment[] = [];
    for (let page = 0; url !== undefined && page < MAX_ATTACHMENT_PAGES; page += 1) {
      const result = await request<unknown>(url, { ...listOptions, strictRead: true });
      if (!isRecord(result) || !Array.isArray(result.value)) throw malformedAttachmentList();
      const list = result as GraphAttachmentList;
      // Every row is checked before any is dropped: an untyped row could be a
      // file whose size the draft budget needs.
      const rows: unknown[] = result.value;
      for (const row of rows) {
        const type = isRecord(row) ? row['@odata.type'] : undefined;
        if (typeof type !== 'string') throw malformedAttachmentList('an attachment without a type');
        if (FILE_ATTACHMENT_TYPES.has(type)) files.push(row as GraphAttachment);
        else if (!NON_FILE_ATTACHMENT_TYPES.has(type)) {
          throw malformedAttachmentList('an attachment of an unknown type');
        }
      }
      const nextLink = list['@odata.nextLink'];
      if (nextLink === undefined) {
        url = undefined;
        continue;
      }
      url = graphLink(nextLink);
      if (url === undefined) throw malformedAttachmentList('an unusable next page link');
    }
    // A cut-off listing would under-count the draft's bytes and hide files.
    if (url !== undefined) throw malformedAttachmentList('more pages than the page cap');
    return files;
  }

  /**
   * Checks that a reference names a file of a message in this mailbox. Graph
   * answers 404 for a missing message and for a missing attachment alike, so
   * on 404 the message itself is read to tell the two apart.
   */
  async function resolveAttachment(
    reference: DraftAttachmentReference,
    signal?: AbortSignal,
  ): Promise<ResolvedAttachment> {
    const { messageId, attachmentId } = reference;
    const url = attachmentsUrl(messageId, attachmentId);
    url.search = new URLSearchParams({ $select: ATTACHMENT_FIELDS.join(',') }).toString();
    let attachment: GraphAttachment;
    try {
      attachment = await request<GraphAttachment>(url, {
        notFoundCode: 'ATTACHMENT_NOT_FOUND',
        signal,
      });
    } catch (error) {
      if (!(error instanceof GatewayError) || error.code !== 'ATTACHMENT_NOT_FOUND') throw error;
      await request<unknown>(selectUrl(messageId, ['id']), {
        notFoundCode: 'MESSAGE_NOT_FOUND',
        signal,
      });
      throw attachmentNotFound(messageId, attachmentId, adapterOptions.correlationId);
    }
    if (!isFileAttachment(attachment)) {
      // get_email never lists these, so for the caller the id names no file.
      throw gatewayError(
        'ATTACHMENT_NOT_FOUND',
        `Attachment ${attachmentId} of message ${messageId} is an attached Outlook item or a cloud link, not a file`,
        adapterOptions.correlationId,
        false,
      );
    }
    const size = attachmentSize(attachment);
    return {
      ...reference,
      name: attachmentFilename(attachment),
      contentType: attachmentMimeType(attachment),
      ...(size === undefined ? {} : { size }),
    };
  }

  /**
   * Resolves every reference, then downloads the files one after the other
   * under the call's copy `signal`. The budget (the draft's `existingBytes`
   * included) is checked on the sizes Graph reports before the first download,
   * and again on the real byte count after each download, so a source whose
   * size Graph left out is still caught before the call writes anything.
   */
  async function prepareAttachments(
    references: DraftAttachmentReference[] | undefined,
    uploaded: DraftUploadedAttachment[] | undefined,
    existingBytes: number,
    signal: AbortSignal,
  ): Promise<DownloadedAttachment[]> {
    const refs = references ?? [];
    const staged = uploaded ?? [];
    if (refs.length === 0 && staged.length === 0) return [];
    const resolved = await Promise.all(refs.map((reference) => resolveAttachment(reference)));
    const uploadedBytes = staged.reduce((sum, file) => sum + file.data.byteLength, 0);
    assertDraftAttachmentBudget(
      resolved.reduce((sum, source) => sum + (source.size ?? 0), existingBytes + uploadedBytes),
      adapterOptions.correlationId,
    );
    const downloaded: DownloadedAttachment[] = [];
    let total = existingBytes + uploadedBytes;
    for (const source of resolved) {
      const bytes = await requestBytes(
        attachmentsUrl(source.messageId, source.attachmentId, '/$value'),
        { timeoutMs: ATTACHMENT_TRANSFER_TIMEOUT_MS, signal, notFoundCode: 'ATTACHMENT_NOT_FOUND' },
      );
      total += bytes.byteLength;
      assertDraftAttachmentBudget(total, adapterOptions.correlationId);
      downloaded.push({ source, bytes });
    }
    for (const file of staged) {
      const copy = new Uint8Array(new ArrayBuffer(file.data.byteLength));
      copy.set(file.data);
      downloaded.push({
        source: { name: file.filename, contentType: file.mimeType },
        bytes: copy,
      });
    }
    return downloaded;
  }

  function malformedUpload(what: string): GatewayError {
    return malformedProviderResponse('Microsoft Graph', what, adapterOptions.correlationId);
  }

  const FILE_MAY_BE_ON_DRAFT =
    'The file may already be on the draft: check the draft with get_draft_status or get_email before retrying';

  /**
   * A write to the draft's attachments whose outcome is not confirmed: the file
   * may be on the draft and rollback cannot name it, so a blind retry would
   * duplicate it. Never retryable.
   */
  function uncertainAttachmentWrite(what: string, cause?: unknown): GatewayError {
    return gatewayError(
      'PROVIDER_UNAVAILABLE',
      `${what}. ${FILE_MAY_BE_ON_DRAFT}`,
      adapterOptions.correlationId,
      false,
      cause === undefined ? {} : { cause },
    );
  }

  /**
   * Passes `error` through, except a transport failure of an attachment write
   * (the request left, no answer came back), which becomes an uncertain write.
   * A definitive HTTP error response keeps its mapped error.
   */
  function unconfirmedWrite(error: unknown): unknown {
    // A transport failure, a timeout or a 5xx (a gateway in front of Graph
    // can answer 504 after Graph stored the file) leaves the write unknown.
    const unknownOutcome =
      error instanceof GatewayError &&
      (transportErrors.has(error) ||
        error.code === 'PROVIDER_UNAVAILABLE' ||
        error.code === 'PROVIDER_TIMEOUT');
    return unknownOutcome
      ? uncertainAttachmentWrite('Microsoft Graph did not confirm an attachment write', error)
      : error;
  }

  /**
   * The error a failed call throws when removing the files it added also
   * failed: the original code, never retryable, because a retry would add them
   * again on top of the leftovers.
   */
  function rollbackIncomplete(error: unknown): GatewayError {
    return gatewayError(
      error instanceof GatewayError ? error.code : 'PROVIDER_UNAVAILABLE',
      `${error instanceof Error ? error.message : 'Attaching files failed'}, and removing the files this call added failed. ${FILE_MAY_BE_ON_DRAFT}`,
      adapterOptions.correlationId,
      false,
      { cause: error },
    );
  }

  /**
   * Id of the attachment an upload session created, from the `Location` header
   * of the final 201: `.../Attachments('<id>')`, with OData quotes doubled.
   */
  function createdAttachmentId(response: Response): string {
    const location = response.headers.get('location');
    const path = location === null ? null : URL.parse(location)?.pathname;
    let decoded: string | undefined;
    try {
      decoded = path === null || path === undefined ? undefined : decodeURIComponent(path);
    } catch {
      decoded = undefined;
    }
    const id = decoded?.match(/\/Attachments\('((?:[^']|'')+)'\)$/i)?.[1]?.replaceAll("''", "'");
    if (id === undefined)
      throw uncertainAttachmentWrite(
        'Microsoft Graph accepted an attachment but returned no usable id for it',
      );
    return id;
  }

  /**
   * Whether an intermediate chunk response says the session expects the next
   * byte to be `nextStart`. `nextExpectedRanges` entries read `start` or `start-end`.
   */
  async function expectsByte(response: Response, nextStart: number): Promise<boolean> {
    const payload = await readProviderJson(
      response,
      'Microsoft Graph',
      adapterOptions.correlationId,
    );
    const ranges = isRecord(payload) ? payload.nextExpectedRanges : undefined;
    const first: unknown = Array.isArray(ranges) ? ranges[0] : undefined;
    return (
      typeof first === 'string' && /^\d+(?:-\d*)?$/.test(first) && parseInt(first, 10) === nextStart
    );
  }

  /**
   * PUTs the file in order to the upload session's pre-authenticated URL. The
   * URL carries its own token for outlook.office.com: no Authorization header
   * goes with it, as Graph requires, and the mailbox token never leaves Graph.
   * Only a 201 on the last chunk commits the attachment; a 200 is progress and
   * must name the next byte this call sends. Returns the new attachment's id.
   */
  async function uploadInChunks(
    uploadUrl: unknown,
    bytes: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<string> {
    const url = typeof uploadUrl === 'string' ? URL.parse(uploadUrl) : null;
    if (url === null || url.protocol !== 'https:') {
      throw malformedUpload('an upload session without a valid upload URL');
    }
    for (let start = 0; start < bytes.byteLength; start += UPLOAD_CHUNK_BYTES) {
      const end = Math.min(start + UPLOAD_CHUNK_BYTES, bytes.byteLength);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${end - 1}/${bytes.byteLength}`,
          },
          body: bytes.subarray(start, end),
          signal: requestSignal({ timeoutMs: ATTACHMENT_TRANSFER_TIMEOUT_MS, signal }),
        });
      } catch (error) {
        const failure = transportError(error);
        throw end === bytes.byteLength ? unconfirmedWrite(failure) : failure;
      }
      if (!response.ok) {
        await readJson(response);
        const failure = responseError(response, adapterOptions.correlationId);
        throw end === bytes.byteLength ? unconfirmedWrite(failure) : failure;
      }
      if (end === bytes.byteLength) {
        if (response.status !== 201) {
          throw uncertainAttachmentWrite(
            `Microsoft Graph returned status ${response.status} instead of 201 for the last chunk`,
          );
        }
        return createdAttachmentId(response);
      }
      if (response.status !== 200 || !(await expectsByte(response, end))) {
        throw malformedUpload('an upload progress that does not continue at the next byte');
      }
    }
    // Unreachable for a non-empty file: the last chunk returns above.
    throw malformedUpload('an upload that sent no bytes');
  }

  /**
   * Writes one downloaded file to the draft: one POST under 3 MiB, an upload
   * session above. Returns the id of the new attachment; a response that does
   * not give one fails the call, because the file could not be rolled back.
   */
  async function attachFile(
    draftId: string,
    { source, bytes }: DownloadedAttachment,
    signal: AbortSignal,
  ): Promise<string> {
    const transfer = { timeoutMs: ATTACHMENT_TRANSFER_TIMEOUT_MS, signal };
    if (bytes.byteLength < UPLOAD_SESSION_THRESHOLD_BYTES) {
      const created = await request<GraphAttachment>(attachmentsUrl(draftId), {
        ...transfer,
        method: 'POST',
        body: {
          '@odata.type': FILE_ATTACHMENT_TYPE,
          name: source.name,
          contentType: source.contentType,
          contentBytes: Buffer.from(bytes).toString('base64'),
        },
        notFoundCode: 'DRAFT_NOT_FOUND',
      }).catch((error: unknown) => {
        throw unconfirmedWrite(error);
      });
      if (typeof created.id !== 'string' || created.id === '') {
        throw uncertainAttachmentWrite(
          'Microsoft Graph accepted an attachment but returned an attachment without an id',
        );
      }
      return created.id;
    }
    const session = await request<{ uploadUrl?: unknown }>(
      attachmentsUrl(draftId, undefined, '/createUploadSession'),
      {
        signal,
        method: 'POST',
        body: {
          AttachmentItem: {
            attachmentType: 'file',
            name: source.name,
            size: bytes.byteLength,
            contentType: source.contentType,
          },
        },
        notFoundCode: 'DRAFT_NOT_FOUND',
      },
    );
    return uploadInChunks(session.uploadUrl, bytes, signal);
  }

  /**
   * Writes the files one at a time to the draft under the call's copy
   * `signal`, then lists the draft's files as Graph now reports them. The id of
   * every attachment this call creates goes into `created` as soon as Graph
   * returns it, so the caller can remove exactly those when a later step fails.
   */
  async function copyAttachments(
    draftId: string,
    files: DownloadedAttachment[],
    signal: AbortSignal,
    created: string[],
  ): Promise<DraftAttachmentSummary[]> {
    for (const file of files) {
      created.push(await attachFile(draftId, file, signal));
    }
    const listed = await listFileAttachments(draftId, { notFoundCode: 'DRAFT_NOT_FOUND' });
    return listed.map(attachmentSummary);
  }

  /**
   * Deletes the attachments a failed call created, on a fresh timeout: the
   * copy deadline has often expired by then. Rethrows `error`, or, when any
   * delete failed, a non-retryable error of the same code, so no retry piles
   * a second copy onto the leftovers.
   */
  async function failAfterRemoving(
    draftId: string,
    attachmentIds: string[],
    error: unknown,
  ): Promise<never> {
    const results = await Promise.allSettled(
      attachmentIds.map((attachmentId) =>
        request<unknown>(attachmentsUrl(draftId, attachmentId), {
          method: 'DELETE',
          timeoutMs: ATTACHMENT_CLEANUP_TIMEOUT_MS,
        }),
      ),
    );
    throw results.some((result) => result.status === 'rejected')
      ? rollbackIncomplete(error)
      : error;
  }

  /**
   * Adds the files to a draft this call has just created. When that fails the
   * draft is deleted (best effort) and the original error is rethrown, so a
   * failed call leaves no half-built draft behind.
   */
  async function attachToNewDraft(
    snapshot: ProviderDraftSnapshot,
    files: DownloadedAttachment[],
    signal: AbortSignal,
  ): Promise<ProviderDraftSnapshot> {
    if (files.length === 0) return snapshot;
    try {
      return {
        ...snapshot,
        attachments: await copyAttachments(snapshot.providerDraftId, files, signal, []),
      };
    } catch (error) {
      await request<unknown>(messageUrl(snapshot.providerDraftId), {
        method: 'DELETE',
        timeoutMs: ATTACHMENT_CLEANUP_TIMEOUT_MS,
      }).catch(() => undefined);
      throw error;
    }
  }

  function selectUrl(messageId: string, fields: readonly string[]): URL {
    const url = messageUrl(messageId);
    url.search = new URLSearchParams({ $select: fields.join(',') }).toString();
    return url;
  }

  function draftReadUrl(providerDraftId: string): URL {
    return selectUrl(providerDraftId, DRAFT_FIELDS);
  }

  async function readDraft(
    providerDraftId: string,
    readOptions: { includeBody?: boolean } = {},
  ): Promise<GraphMessage> {
    const url =
      readOptions.includeBody === true
        ? selectUrl(providerDraftId, [...DRAFT_FIELDS, 'body'])
        : draftReadUrl(providerDraftId);
    return request<GraphMessage>(url, { notFoundCode: 'DRAFT_NOT_FOUND' });
  }

  function requireDraft(message: GraphMessage): void {
    if (message.isDraft !== true) {
      throw gatewayError(
        'DRAFT_NOT_FOUND',
        'Microsoft draft not found',
        adapterOptions.correlationId,
        false,
      );
    }
  }

  /** Reads one page of an Inbox delta round and keeps the arrivals since its cutoff. */
  async function readInboxDeltaPage(
    url: URL,
    cutoff: string,
    signal: AbortSignal | undefined,
  ): Promise<InboxChanges> {
    const result = parseDeltaPage(
      await request<unknown>(url, {
        headers: { prefer: `odata.maxpagesize=${INBOX_DELTA_PAGE_SIZE}` },
        deltaCursor: true,
        strictRead: true,
        immutableIds: true,
        signal,
      }),
      adapterOptions.correlationId,
    );
    const messages = (result.value ?? [])
      .filter((entry) => !isDeltaTombstone(entry) && entry.isDraft !== true)
      .filter((entry) => receivedSince(entry, cutoff))
      .map((entry) => normalizeMessage(entry, adapterOptions.mailboxId));
    const deltaLink = result['@odata.deltaLink'];
    const nextLink = result['@odata.nextLink'];
    const next = deltaLink ?? nextLink;
    if (next === undefined || graphLink(next) === undefined) {
      throw gatewayError(
        'PROVIDER_UNAVAILABLE',
        'Microsoft Graph delta returned neither a next nor a delta link',
        adapterOptions.correlationId,
        true,
      );
    }
    return {
      messages,
      cursor: encodeInboxDeltaCursor({ link: next, cutoff }),
      more: deltaLink === undefined,
    };
  }

  /**
   * A new round that only tracks messages received from now on. Graph supports
   * no `$deltatoken=latest` for messages, and walking the whole Inbox just to
   * reach a deltaLink is wasteful, so the round starts filtered on
   * receivedDateTime (one of the two filters message delta accepts); Graph
   * encodes the filter into every later link, and the cutoff travels in the
   * cursor so each page, the first one included, keeps arrivals since it.
   */
  async function inboxBaseline(
    reset: 'first_run' | 'cursor_expired',
    signal: AbortSignal | undefined,
  ): Promise<InboxChanges> {
    const cutoff = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
    const url = new URL(`${GRAPH_API_BASE}${INBOX_DELTA_PATH}`);
    url.search = new URLSearchParams({
      changeType: 'created',
      $select: INBOX_DELTA_FIELDS.join(','),
      $filter: `receivedDateTime ge ${cutoff}`,
    }).toString();
    return { ...(await readInboxDeltaPage(url, cutoff, signal)), reset };
  }

  return {
    mailboxId: adapterOptions.mailboxId,
    provider: 'microsoft',

    async listInboxChanges(cursor, changeOptions): Promise<InboxChanges> {
      const signal = changeOptions?.signal;
      if (cursor === undefined) return inboxBaseline('first_run', signal);
      const position = parseInboxDeltaCursor(cursor);
      const url = position === undefined ? undefined : graphLink(position.link);
      if (position === undefined || url === undefined) {
        return inboxBaseline('cursor_expired', signal);
      }
      try {
        return await readInboxDeltaPage(url, position.cutoff, signal);
      } catch (error) {
        if (error instanceof DeltaSyncStateExpired) return inboxBaseline('cursor_expired', signal);
        throw error;
      }
    },

    async verifyConnection() {
      await request<unknown>(new URL(`${GRAPH_API_BASE}/me/mailFolders/inbox`));
      return { status: 'ok', emailAddress: adapterOptions.emailAddress };
    },

    async searchEmails(query) {
      let url: URL;
      if (query.cursor) {
        url = decodeCursor(query.cursor, adapterOptions.correlationId);
      } else {
        url = new URL(`${GRAPH_API_BASE}${folderPath(query.folder)}`);
        const limit = Math.min(
          MAX_RESULT_LIMIT,
          Math.max(1, Math.trunc(query.limit ?? DEFAULT_RESULT_LIMIT)),
        );
        const parameters = selectParameters(false);
        parameters.set('$top', String(limit));
        const translation = translateGraphQuery(query);
        if (translation.mode === 'search') {
          parameters.set('$search', translation.search);
        } else {
          if (translation.filter !== undefined) parameters.set('$filter', translation.filter);
          parameters.set('$orderby', translation.orderby);
        }
        url.search = parameters.toString();
      }

      const result = await request<GraphMessageList>(url);
      const nextLink = result['@odata.nextLink'];
      return {
        items: (result.value ?? []).map((message) =>
          normalizeMessage(message, adapterOptions.mailboxId),
        ),
        ...(nextLink === undefined ? {} : { nextCursor: encodeCursor(nextLink) }),
      };
    },

    async getEmail(messageId, readOptions) {
      const includeBody = readOptions?.includeBody !== false;
      const immutableIds = readOptions?.idType === 'immutable';
      const url = messageUrl(messageId);
      url.search = selectParameters(includeBody).toString();
      const message = await request<GraphMessage>(url, {
        notFoundCode: 'MESSAGE_NOT_FOUND',
        immutableIds,
      });
      const email = normalizeMessage(message, adapterOptions.mailboxId);
      if (!includeBody) return email;
      // A second read, only when there are files: `$expand=attachments` does
      // not reliably honour a nested `$select` and could return every file's
      // bytes. `hasAttachments` ignores inline-only images, which are not
      // listed then.
      // A failed listing must not hide the body already read: the message is
      // returned without `attachments`, which `hasAttachments` still flags.
      let files: GraphAttachment[] = [];
      if (message.hasAttachments === true) {
        try {
          files = await listFileAttachments(messageId, {
            notFoundCode: 'MESSAGE_NOT_FOUND',
            immutableIds,
          });
        } catch {
          return email;
        }
      }
      return { ...email, attachments: files.map(normalizeAttachment) };
    },

    async getThread(threadId, threadOptions) {
      const parameters = selectParameters(true);
      parameters.set('$filter', `conversationId eq ${quoteODataString(threadId)}`);
      parameters.set('$orderby', 'receivedDateTime asc');
      parameters.set('$top', '100');
      const url = new URL(`${GRAPH_API_BASE}/me/messages`);
      url.search = parameters.toString();
      const result = await request<GraphMessageList>(url, {
        notFoundCode: 'THREAD_NOT_FOUND',
        immutableIds: threadOptions?.idType === 'immutable',
      });
      if ((result.value?.length ?? 0) === 0) {
        throw gatewayError(
          'THREAD_NOT_FOUND',
          'Microsoft thread not found',
          adapterOptions.correlationId,
          false,
        );
      }
      return normalizeThread(result.value ?? [], adapterOptions.mailboxId, threadId);
    },

    /** The bytes of one file of a message, refused over the download size limit. */
    async readAttachment(reference, { signal }) {
      const source = await resolveAttachment(reference, signal);
      if (source.size !== undefined) {
        assertAttachmentDownloadSize(source.size, adapterOptions.correlationId);
      }
      const bytes = await requestBytes(
        attachmentsUrl(source.messageId, source.attachmentId, '/$value'),
        { timeoutMs: ATTACHMENT_TRANSFER_TIMEOUT_MS, signal, notFoundCode: 'ATTACHMENT_NOT_FOUND' },
      );
      assertAttachmentDownloadSize(bytes.byteLength, adapterOptions.correlationId);
      return { filename: source.name, mimeType: source.contentType, data: bytes };
    },

    async createDraft(input: ProviderDraftInput) {
      const copySignal = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS);
      const files = await prepareAttachments(
        input.attachments,
        input.uploadedAttachments,
        0,
        copySignal,
      );
      const message = await request<GraphMessage>(new URL(`${GRAPH_API_BASE}/me/messages`), {
        method: 'POST',
        body: {
          subject: input.subject,
          body: graphDraftBody(input),
          toRecipients: graphRecipients(input.to),
          ...(input.from === undefined
            ? {}
            : { from: graphFrom(input.from, input.fromDisplayName) }),
          ...(input.cc === undefined ? {} : { ccRecipients: graphRecipients(input.cc) }),
          ...(input.replyTo === undefined ? {} : { replyTo: graphRecipients([input.replyTo]) }),
        },
      });
      return attachToNewDraft(draftSnapshot(message), files, copySignal);
    },

    async createReplyDraft(input: ProviderReplyDraftInput) {
      const copySignal = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS);
      const files = await prepareAttachments(
        input.attachments,
        input.uploadedAttachments,
        0,
        copySignal,
      );
      const action = input.replyMode === 'replyAll' ? 'createReplyAll' : 'createReply';
      const url = new URL(
        `${GRAPH_API_BASE}/me/messages/${encodeURIComponent(input.sourceMessageId)}/${action}`,
      );
      const created = await request<GraphMessage>(url, {
        method: 'POST',
        notFoundCode: 'MESSAGE_NOT_FOUND',
      });

      const hasBody = input.textBody !== undefined || input.htmlBody !== undefined;
      if (!hasBody && input.from === undefined) {
        return attachToNewDraft(draftSnapshot(created), files, copySignal);
      }

      const draftId = created.id ?? '';
      let body: { contentType: 'HTML' | 'Text'; content: string } | undefined;
      if (hasBody && input.quoteOriginal === false) {
        body = graphDraftBody(input);
      } else if (hasBody) {
        // Graph already composed the quoted conversation (with its own
        // From/Sent/To header block), so the new body goes on top of it the
        // way Outlook does, instead of re-quoting the original here. The new
        // body sits in a marked container so updateDraft can replace it
        // later without losing that quote, which Graph cannot compose again.
        const graphBody =
          created.body ??
          (
            await request<GraphMessage>(selectUrl(draftId, ['body']), {
              notFoundCode: 'DRAFT_NOT_FOUND',
            })
          ).body;
        body = {
          contentType: 'HTML',
          content: replyDraftHtml(newBodyHtml(input), graphBodyHtml(graphBody)),
        };
      }

      const updated = await request<GraphMessage>(messageUrl(draftId), {
        method: 'PATCH',
        body: {
          ...(body === undefined ? {} : { body }),
          ...(input.from === undefined
            ? {}
            : { from: graphFrom(input.from, input.fromDisplayName) }),
        },
        notFoundCode: 'DRAFT_NOT_FOUND',
      });
      return attachToNewDraft(draftSnapshot({ ...created, ...updated }), files, copySignal);
    },

    async updateDraft(providerDraftId: string, update: ProviderDraftUpdate) {
      const replacesBody = update.textBody !== undefined || update.htmlBody !== undefined;
      const keepsQuote = replacesBody && update.quoteOriginalMessageId !== undefined;
      const current = await readDraft(providerDraftId, { includeBody: keepsQuote });
      requireDraft(current);

      let body: { contentType: 'HTML' | 'Text'; content: string } | undefined;
      let quoteRebuilt = false;
      const preserved = keepsQuote
        ? replaceReplyBody(current.body, newBodyHtml(update))
        : undefined;
      if (preserved !== undefined) {
        // The quote Graph composed at creation (full conversation, Outlook
        // header block) stays as it is; only the gateway's own part changes.
        body = { contentType: 'HTML', content: preserved };
      } else if (keepsQuote && update.quoteOriginalMessageId !== undefined) {
        // No container to replace: the draft predates the marker or was
        // rewritten in Outlook. There is no Graph action to compose the quote
        // again, so the source message is quoted here, Gmail-style, and the
        // caller is told the older history and Outlook layout are gone.
        quoteRebuilt = true;
        const source = await request<GraphMessage>(
          selectUrl(update.quoteOriginalMessageId, QUOTE_SOURCE_FIELDS),
          { notFoundCode: 'MESSAGE_NOT_FOUND' },
        );
        const from = normalizedAddress(source.from);
        const sentAt = source.sentDateTime ?? source.receivedDateTime;
        const sourceContent = source.body?.content ?? undefined;
        const sourceIsText = source.body?.contentType?.toLowerCase() === 'text';
        const quoted = appendQuotedOriginal(
          // Graph stores one body and it is HTML here, so the text form stays empty.
          { text: '', html: newBodyHtml(update) },
          {
            ...(from === undefined ? {} : { from }),
            ...(sentAt === undefined ? {} : { sentAt }),
            ...(sourceContent === undefined
              ? {}
              : sourceIsText
                ? { textBody: sourceContent }
                : { htmlBody: sourceContent }),
          },
          update.quoteTimeZone === undefined ? {} : { timeZone: update.quoteTimeZone },
        );
        body = { contentType: 'HTML', content: quoted.html };
      } else if (replacesBody) {
        body = graphDraftBody(update);
      }

      // The files are downloaded and counted before the first write, so a
      // refused call leaves the draft as it was. They go in before the PATCH,
      // which never drops attachments. A later failure removes the files this
      // call added, so a retry does not attach them twice.
      const copySignal = AbortSignal.timeout(DRAFT_FILE_COPY_DEADLINE_MS);
      const addingAny =
        (update.addAttachments?.length ?? 0) > 0 ||
        (update.addUploadedAttachments?.length ?? 0) > 0;
      const existing = !addingAny
        ? []
        : await listFileAttachments(providerDraftId, { notFoundCode: 'DRAFT_NOT_FOUND' });
      const existingBytes = existing.reduce((sum, file) => {
        const size = attachmentSize(file);
        // An unsized file would count as 0 and let the draft pass the budget.
        if (size === undefined) throw malformedAttachmentList('a draft file without a size');
        return sum + size;
      }, 0);
      const files = await prepareAttachments(
        update.addAttachments,
        update.addUploadedAttachments,
        existingBytes,
        copySignal,
      );

      const fields = {
        ...(update.subject === undefined ? {} : { subject: update.subject }),
        ...(update.to === undefined ? {} : { toRecipients: graphRecipients(update.to) }),
        // An empty list clears the cc; without `cc` the PATCH leaves it as it is.
        ...(update.cc === undefined ? {} : { ccRecipients: graphRecipients(update.cc) }),
        ...(update.from === undefined
          ? {}
          : { from: graphFrom(update.from, update.fromDisplayName) }),
        ...(body === undefined ? {} : { body }),
      };
      const created: string[] = [];
      let attachments: DraftAttachmentSummary[] | undefined;
      let updated: GraphMessage = {};
      try {
        if (files.length > 0) {
          attachments = await copyAttachments(providerDraftId, files, copySignal, created);
        }
        if (Object.keys(fields).length > 0) {
          updated = await request<GraphMessage>(messageUrl(providerDraftId), {
            method: 'PATCH',
            body: fields,
            notFoundCode: 'DRAFT_NOT_FOUND',
          });
        }
      } catch (error) {
        return failAfterRemoving(providerDraftId, created, error);
      }
      const snapshot = {
        ...draftSnapshot({ ...current, ...updated }),
        ...(attachments === undefined ? {} : { attachments }),
      };
      return quoteRebuilt ? { ...snapshot, quoteRebuilt } : snapshot;
    },

    async getDraft(providerDraftId: string) {
      const message = await readDraft(providerDraftId);
      requireDraft(message);
      return draftSnapshot(message);
    },

    async getDraftByMessageId(providerMessageId: string) {
      const message = await readDraft(providerMessageId);
      requireDraft(message);
      return draftSnapshot(message);
    },

    async sendDraft(providerDraftId: string): Promise<ProviderSendReceipt> {
      const message = await readDraft(providerDraftId);
      requireDraft(message);
      await request<unknown>(new URL(`${messageUrl(providerDraftId).toString()}/send`), {
        method: 'POST',
        notFoundCode: 'DRAFT_NOT_FOUND',
      });
      // Graph answers 202 without the id of the item created in Sent Items.
      // The draft id may change when the message moves, so do not persist it
      // as though it were the sent-item id.
      return {
        ...(message.conversationId === undefined
          ? {}
          : { threadId: message.conversationId, conversationId: message.conversationId }),
        ...(message.internetMessageId === undefined
          ? {}
          : { internetMessageId: message.internetMessageId }),
      };
    },

    async deleteDraft(providerDraftId: string) {
      const message = await readDraft(providerDraftId);
      requireDraft(message);
      await request<unknown>(messageUrl(providerDraftId), {
        method: 'DELETE',
        notFoundCode: 'DRAFT_NOT_FOUND',
      });
    },
  };
}
