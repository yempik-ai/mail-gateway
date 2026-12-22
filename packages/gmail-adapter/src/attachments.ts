// Pure MIME helpers for the files of a Gmail draft: which parts of a message
// are files, how a file part is written, and how files are added around an
// existing MIME body. No I/O happens here.

import { createHash } from 'node:crypto';

/** One file to write into a draft, bytes already downloaded. */
export interface MimeAttachment {
  filename: string;
  mimeType: string;
  data: Buffer;
}

/** A Gmail message part, as far as attachment handling reads it. */
export interface GmailAttachmentSourcePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name?: string; value?: string }[];
  body?: { attachmentId?: string; data?: string; size?: number };
  parts?: GmailAttachmentSourcePart[];
}

/** A file part found in a Gmail message payload. */
export interface GmailFilePart {
  /** Gmail's part id ("1", "0.2"): stable for a message, unlike Gmail's attachmentId. */
  partId: string;
  filename: string;
  mimeType: string;
  size?: number;
  inline: boolean;
  /** Gmail's download handle, when the bytes are not inline in `data`. */
  gmailAttachmentId?: string;
  /** Base64url bytes Gmail returned inline for a small part. */
  data?: string;
}

const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
const BASE64_LINE_LENGTH = 76;

function headerValue(part: GmailAttachmentSourcePart, name: string): string | undefined {
  return part.headers?.find((header) => header.name?.toLowerCase() === name)?.value;
}

/**
 * Every file part of a payload, named or not. A part is inline when its
 * Content-Disposition says so, or when it has a Content-ID and no disposition
 * (an image the HTML body embeds).
 */
export function listFileParts(payload: GmailAttachmentSourcePart | undefined): GmailFilePart[] {
  const files: GmailFilePart[] = [];
  const visit = (part: GmailAttachmentSourcePart): void => {
    const mimeType = part.mimeType ?? 'application/octet-stream';
    const disposition = headerValue(part, 'content-disposition')?.trim().toLowerCase();
    const contentId = headerValue(part, 'content-id');
    const filename = part.filename ?? '';
    // A leaf part is a file when it has a name, says it is an attachment, or
    // is a non-text part the HTML embeds by Content-ID. Unnamed files get a
    // name from their part id, so they are listed and carried like the rest.
    const isFile =
      !mimeType.toLowerCase().startsWith('multipart/') &&
      (filename !== '' ||
        disposition?.startsWith('attachment') === true ||
        (contentId !== undefined && !mimeType.toLowerCase().startsWith('text/')));
    if (isFile && part.partId !== undefined) {
      const inline =
        disposition === undefined ? contentId !== undefined : disposition.startsWith('inline');
      files.push({
        partId: part.partId,
        filename: filename === '' ? `attachment-${part.partId}` : filename,
        mimeType,
        inline,
        ...(part.body?.size === undefined ? {} : { size: part.body.size }),
        ...(part.body?.attachmentId === undefined
          ? {}
          : { gmailAttachmentId: part.body.attachmentId }),
        ...(part.body?.data === undefined ? {} : { data: part.body.data }),
      });
    }
    for (const child of part.parts ?? []) visit(child);
  };
  if (payload !== undefined) visit(payload);
  return files;
}

/**
 * A file name safe to place in a header: control characters (CR/LF included,
 * so a name can never inject a header line) and path separators are removed.
 */
function safeFilename(filename: string): string {
  const cleaned = filename
    .replace(/[\p{Cc}]/gu, '')
    .replace(/[/\\]/gu, '_')
    .trim();
  return cleaned === '' ? 'attachment' : cleaned;
}

/**
 * The type a source part is written as. message/* and multipart/* must not
 * carry a base64 transfer encoding (RFC 2046 5.2.1, RFC 2045 6.4), and a file
 * part here is always base64, so such a file is written as opaque bytes. The
 * file name stays, so the recipient still sees "forwarded.eml".
 */
function safeMimeType(mimeType: string): string {
  const trimmed = mimeType.trim().toLowerCase();
  if (!MIME_TYPE_PATTERN.test(trimmed) || /^(message|multipart)\//u.test(trimmed)) {
    return 'application/octet-stream';
  }
  return trimmed;
}

/** Longest header line RFC 5322 recommends; folded parameters stay within it. */
const FOLD_LINE_LENGTH = 78;
/**
 * A header that carries the whole file name in one parameter stays on one line
 * up to this length (a little over the recommended 78, so common names are not
 * split). Longer ones use RFC 2231 continuations.
 */
const SINGLE_LINE_LIMIT = 100;

/** Percent-encodes one character for an RFC 2231 extended value. */
function percentEncode(character: string): string {
  return encodeURIComponent(character).replace(
    /['()*]/gu,
    (reserved) => `%${reserved.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Cuts `units` (each one never split: a whole character, its escape pair or
 * its %XX run) into chunks of at most `budget(index)` characters.
 */
function chunkUnits(units: readonly string[], budget: (index: number) => number): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const unit of units) {
    if (current !== '' && current.length + unit.length > budget(chunks.length)) {
      chunks.push(current);
      current = '';
    }
    current += unit;
  }
  chunks.push(current);
  return chunks;
}

/**
 * `base; parameter` for a file name. Names that fit stay on one line:
 * `name="…"` for ASCII, RFC 2231 `name*=UTF-8''…` otherwise. A longer name is
 * split into numbered RFC 2231 continuations (`name*0*=…`, `name*1*=…`), each
 * on its own folded line (CRLF and a space) of at most 78 characters, cut
 * between characters and never inside a %XX escape.
 */
function parameterHeader(base: string, parameter: 'name' | 'filename', filename: string): string {
  const ascii = /^[\x20-\x7e]*$/u.test(filename);
  const characters = Array.from(filename);
  const units = ascii
    ? characters.map((character) =>
        character === '\\' || character === '"' ? `\\${character}` : character,
      )
    : characters.map(percentEncode);
  const single = ascii
    ? `${parameter}="${units.join('')}"`
    : `${parameter}*=UTF-8''${units.join('')}`;
  if (`${base}; ${single}`.length <= SINGLE_LINE_LIMIT) return `${base}; ${single}`;

  // " " + prefix + chunk + ";" (a quoted segment also carries two quotes).
  const prefix = (index: number) =>
    ascii ? `${parameter}*${index}="` : `${parameter}*${index}*=${index === 0 ? "UTF-8''" : ''}`;
  const overhead = (index: number) => 2 + prefix(index).length + (ascii ? 1 : 0);
  const chunks = chunkUnits(units, (index) => FOLD_LINE_LENGTH - overhead(index));
  const lines = chunks.map(
    (chunk, index) =>
      ` ${prefix(index)}${chunk}${ascii ? '"' : ''}${index < chunks.length - 1 ? ';' : ''}`,
  );
  return [`${base};`, ...lines].join('\r\n');
}

function base64Lines(data: Buffer): string {
  const encoded = data.toString('base64');
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += BASE64_LINE_LENGTH) {
    lines.push(encoded.slice(index, index + BASE64_LINE_LENGTH));
  }
  return lines.join('\r\n');
}

/** One `attachment` MIME entity: headers, blank line, base64 body. */
function attachmentEntity(attachment: MimeAttachment): string {
  const filename = safeFilename(attachment.filename);
  return [
    parameterHeader(`Content-Type: ${safeMimeType(attachment.mimeType)}`, 'name', filename),
    parameterHeader('Content-Disposition: attachment', 'filename', filename),
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(attachment.data),
  ].join('\r\n');
}

/**
 * A boundary derived from the content: deterministic for tests, and a
 * collision with a body line would need a sha256 match. The '-' and '_' it
 * contains cannot appear in base64 parts.
 */
function mixedBoundary(bodyEntity: string, attachments: readonly MimeAttachment[]): string {
  const hash = createHash('sha256').update(bodyEntity, 'utf8');
  for (const attachment of attachments) hash.update(attachment.filename).update(attachment.data);
  return `yempik_mixed_${hash.digest('hex').slice(0, 32)}`;
}

/**
 * Wraps a body entity (its own Content-Type headers, a blank line, its body)
 * and the files into one multipart/mixed body. Returns the top-level
 * Content-Type header and the body that goes below the message headers.
 */
export function mixedBody(
  bodyEntity: string,
  attachments: readonly MimeAttachment[],
): { contentType: string; body: string } {
  const boundary = mixedBoundary(bodyEntity, attachments);
  return {
    contentType: `Content-Type: multipart/mixed; boundary="${boundary}"`,
    body: [
      `--${boundary}`,
      bodyEntity,
      ...attachments.flatMap((attachment) => [`--${boundary}`, attachmentEntity(attachment)]),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  };
}

/** Headers that describe the body entity and move into it when the message is wrapped. */
const ENTITY_HEADERS = new Set([
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
]);

/**
 * Adds files to an existing raw MIME message without touching its body: the
 * original body, with its own Content-Type headers, becomes the first part of
 * a new multipart/mixed. Nesting is valid MIME, so a body that is already
 * multipart/mixed (a draft that has files) is kept byte for byte as well.
 * `message` must use CRLF line ends.
 */
export function appendAttachmentsToRawMime(
  message: string,
  attachments: readonly MimeAttachment[],
): string {
  if (attachments.length === 0) return message;
  const separator = message.indexOf('\r\n\r\n');
  const headerSection = separator < 0 ? message : message.slice(0, separator);
  const originalBody = separator < 0 ? '' : message.slice(separator + 4);
  const blocks = headerSection.split(/\r\n(?=[^ \t])/u);
  const isEntityHeader = (block: string) =>
    ENTITY_HEADERS.has(block.slice(0, Math.max(block.indexOf(':'), 0)).toLowerCase());
  const entityHeaders = blocks.filter(isEntityHeader);
  const messageHeaders = blocks.filter((block) => !isEntityHeader(block));
  // RFC 2045: a message without Content-Type is text/plain US-ASCII.
  const bodyEntity = [
    ...(entityHeaders.length === 0 ? ['Content-Type: text/plain; charset=us-ascii'] : []),
    ...entityHeaders,
    '',
    originalBody,
  ].join('\r\n');
  const wrapped = mixedBody(bodyEntity, attachments);
  if (!messageHeaders.some((block) => block.toLowerCase().startsWith('mime-version:'))) {
    messageHeaders.push('MIME-Version: 1.0');
  }
  return [...messageHeaders, wrapped.contentType, '', wrapped.body].join('\r\n');
}
