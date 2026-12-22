export const MAILBOX_PROVIDERS = ['gmail', 'microsoft', 'zoho'] as const;
export type MailboxProvider = (typeof MAILBOX_PROVIDERS)[number];

export const MAILBOX_CONNECTION_STATUSES = [
  'connected',
  'disconnected',
  'expired',
  'revoked',
  'error',
  'disabled',
] as const;
export type MailboxConnectionStatus = (typeof MAILBOX_CONNECTION_STATUSES)[number];

export interface Mailbox {
  id: string;
  provider: MailboxProvider;
  emailAddress: string;
  displayName: string;
  enabled: boolean;
  connectionStatus: MailboxConnectionStatus;
  perRunDraftLimit: number;
  dailyDraftLimit: number;
  routingPriority: number;
  lastSuccessfulReadAt?: string;
  lastSuccessfulDraftAt?: string;
  lastTokenRefreshAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MailboxSummary {
  id: string;
  provider: MailboxProvider;
  emailAddress: string;
  connectionStatus: MailboxConnectionStatus;
  remainingDailyCapacity: number;
  lastSuccessfulReadAt?: string;
  requiresReconnection: boolean;
}

export interface NormalizedEmailAddress {
  name?: string;
  address: string;
}

/**
 * A file attached to a message, as `get_email` lists it. `attachmentId` is
 * opaque and only valid together with the message id, in the same mailbox:
 * the pair is what a draft tool accepts to attach the same file again.
 */
export interface NormalizedAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  /** Size in bytes, when the provider reports it. */
  size?: number;
  /** True for a part referenced from the HTML body (an embedded image), not a file. */
  inline: boolean;
}

export interface NormalizedEmail {
  mailboxId: string;
  provider: MailboxProvider;
  messageId: string;
  threadId?: string;
  conversationId?: string;
  internetMessageId?: string;
  from?: NormalizedEmailAddress;
  replyTo: NormalizedEmailAddress[];
  to: NormalizedEmailAddress[];
  cc: NormalizedEmailAddress[];
  subject: string;
  snippet?: string;
  textBody?: string;
  htmlBody?: string;
  receivedAt?: string;
  sentAt?: string;
  isRead: boolean;
  isDraft: boolean;
  hasAttachments: boolean;
  /** The message's files. Present only on a body read (`includeBody`); never on summaries. */
  attachments?: NormalizedAttachment[];
  folderIds: string[];
  labelIds: string[];
  inReplyTo?: string;
  references: string[];
  providerWebUrl?: string;
}

export interface NormalizedThread {
  mailboxId: string;
  provider: MailboxProvider;
  threadId: string;
  subject: string;
  participants: NormalizedEmailAddress[];
  messages: NormalizedEmail[];
  lastActivityAt: string;
}
