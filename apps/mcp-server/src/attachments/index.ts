export {
  awsUriEncode,
  createS3AttachmentBlobStore,
  type AttachmentBlobStore,
  type BlobGetResult,
  type PresignedGetInput,
  type PresignedGetResult,
  type PresignedPutInput,
  type PresignedPutResult,
  type S3AttachmentBlobStoreOptions,
} from './s3-storage.js';
export type { CleanupExpiredResult } from './expiry-sweep.js';
export type {
  AttachmentDownloadRecord,
  AttachmentDownloadStore,
  NewAttachmentDownloadRow,
} from './download-store.js';
export { createDatabaseAttachmentDownloadStore } from './download-store-postgres.js';
export {
  createAttachmentDownloadService,
  type AttachmentDownloadMailReader,
  type AttachmentDownloadService,
  type AttachmentDownloadServiceOptions,
  type PrepareAttachmentDownloadContext,
  type PrepareAttachmentDownloadInput,
  type PrepareAttachmentDownloadResult,
} from './download-service.js';
export type {
  AttachmentUploadStore,
  DraftAttachmentUploadRecord,
  NewDraftAttachmentUploadRow,
  UploadMailboxRecord,
} from './store.js';
export { createDatabaseAttachmentUploadStore } from './store-postgres.js';
export {
  createAttachmentUploadService,
  type AttachmentUploadService,
  type AttachmentUploadServiceOptions,
  type PrepareAttachmentUploadContext,
  type PrepareAttachmentUploadInput,
  type PrepareAttachmentUploadResult,
  type ResolveUploadsContext,
} from './service.js';
