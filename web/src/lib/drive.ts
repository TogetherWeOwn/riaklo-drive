export type FolderId = string | null;

export type Entry = {
  id: string;
  parent: FolderId;
  name: string;
  modifiedAt: number;
} & ({ kind: 'folder' } | { kind: 'file'; size: number; stored?: true; moderated?: true });

export type Listing = {
  entries: Entry[];
  path: { id: string; name: string }[];
};

export type LibraryListing = Listing & { used: number; previous: string | null; next: string | null };

export type SearchHit = Entry & { path: Listing['path'] };

export type SearchListing = { query: string; hits: SearchHit[]; previous: string | null; next: string | null };

export type PreviewListing = Listing & {
  pendingUploads: Pick<UploadInput, 'id' | 'name' | 'size'>[];
  quota: { used: number; reserved: number; limit: number };
  maxUploadBytes: number;
};

export type UploadInput = { id: string; parent: FolderId; name: string; size: number };
export type Quota = { used: number; reserved: number; limit: number; readAt: number };
export type Upload = { id: string; partBytes: number; acceptedPartDigests?: string[]; quota?: Quota; completed?: Entry };
export type Download = { url: string; expiresAt: number };
// Only the core session adapter supplies this opaque account identifier.
export type Member = { accountId: string; name: string };

export const problems = {
  invalid: [400, 'Check the file or folder details and try again.'],
  searchInvalid: [400, 'Search for 1 to 120 characters without control characters.'],
  unauthorized: [401, 'Sign in to continue.'],
  inviteRequired: [403, 'A Drive invitation is required. Enter the code you received and sign in again.'],
  inviteInvalid: [403, 'This Drive invitation code is invalid. Check the code and try again.'],
  inviteUsed: [409, 'This Drive invitation was already used.'],
  inviteRevoked: [403, 'This Drive invitation was revoked. Ask the operator for a new code.'],
  inviteExpired: [403, 'This Drive invitation expired. Ask the operator for a new code.'],
  inviteNotFound: [404, 'The invitation could not be found.'],
  inviteRequestInvalid: [400, 'Check the invitation details and try again.'],
  cohortFull: [403, 'The beta has reached its invitation limit.'],
  forbidden: [403, 'The preview key is incorrect.'],
  origin: [403, 'This request must come from the Drive workspace.'],
  missing: [404, 'This file, folder or upload could not be found.'],
  duplicate: [409, 'An item with that name already exists in this folder.'],
  folderCycle: [409, 'Choose a destination outside the folder you are moving.'],
  notEmpty: [409, 'Empty this folder before deleting it.'],
  incomplete: [409, 'The upload is incomplete. Retry the upload.'],
  partMismatch: [409, 'Choose the original file to resume this upload.'],
  tooLarge: [413, 'The file exceeds the upload limit.'],
  enrollmentPaused: [503, 'New enrollment is paused. If you have not enrolled yet, try again when enrollment reopens.'],
  readOnly: [503, 'The workspace is read-only. You can still download and export files. Try making changes again later.'],
  accountClosed: [409, 'This workspace is closed.'],
  pendingInTrash: [409, 'Finish or discard uploads in this item before moving it to Trash.'],
  exportUnavailable: [403, 'Export is unavailable for this account.'],
  planRequired: [403, 'An active Drive plan is required to open a workspace.'],
  checkoutUnavailable: [403, 'Checkout is unavailable for this account.'],
  checkoutPending: [409, 'Checkout is already pending or a plan is active. Refresh your workspace before trying again.'],
  billingUnavailable: [503, 'Plan details could not be loaded. Try again in a moment.'],
  quota: [409, 'There is insufficient space in your storage quota.'],
  workspaceFull: [409, 'This preview has reached its item limit.'],
  pendingUploadsFull: [409, 'Finish or discard a pending upload before starting another.'],
  expired: [410, 'This download link expired. Open a new link from your files.'],
  downloadUnavailable: [503, 'The file could not be opened. Try the download again.'],
  shareMissing: [404, 'This shared item is unavailable.'],
  reportWithdrawn: [404, 'Report received. This shared item is no longer available.'],
  shareCreate: [409, 'This item cannot be shared or the workspace has reached 100 current links.'],
  reportInvalid: [400, 'Choose a reason for your report.'],
  reportLimited: [429, 'This link has received too many reports. Try again later.'],
  unavailable: [503, 'Drive is unavailable. Try again later.']
} as const;

export type Problem = keyof typeof problems;
export type Result<T, P extends Problem = Problem> = { ok: true; value: T } | { ok: false; problem: P };
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const problem = <P extends Problem>(code: P): Result<never, P> => ({ ok: false, problem: code });

export interface CoreFilesClient {
  list(folder: FolderId): Promise<Result<PreviewListing>>;
  createFolder(parent: FolderId, name: string): Promise<Result<Entry>>;
  rename(id: string, name: string): Promise<Result<Entry>>;
  remove(id: string): Promise<Result<null>>;
  beginUpload(input: UploadInput): Promise<Result<Upload>>;
  putPart(id: string, part: number, bytes: ArrayBuffer): Promise<Result<null>>;
  completeUpload(id: string): Promise<Result<Entry>>;
  abortUpload(id: string): Promise<Result<null>>;
  presignDownload(id: string): Promise<Result<Download>>;
}

export type SignIn =
  | { kind: 'redirect'; url: string }
  | { kind: 'session'; credential: string };

export interface CoreClient {
  signIn(input: { returnTo: string; previewKey?: string; inviteCode?: string }): Promise<Result<SignIn>>;
  session(credential: string): Promise<Member | null>;
  signOut(credential: string): Promise<void>;
}
