export type FolderId = string | null;

export type Entry = {
  id: string;
  parent: FolderId;
  name: string;
  modifiedAt: number;
} & ({ kind: 'folder' } | { kind: 'file'; size: number });

export type Listing = {
  entries: Entry[];
  pendingUploads: Pick<UploadInput, 'id' | 'name' | 'size'>[];
  path: { id: string; name: string }[];
  quota: { used: number; reserved: number; limit: number };
  maxUploadBytes: number;
};

export type UploadInput = { id: string; parent: FolderId; name: string; size: number };
export type Upload = { id: string; partBytes: number };
export type Download = { url: string; expiresAt: number };
export type Member = { name: string };

export const problems = {
  invalid: [400, 'Check the file or folder details and try again.'],
  unauthorized: [401, 'Sign in to continue.'],
  forbidden: [403, 'The preview key is incorrect.'],
  origin: [403, 'This request must come from the Drive workspace.'],
  missing: [404, 'This file, folder or upload could not be found.'],
  duplicate: [409, 'An item with that name already exists in this folder.'],
  notEmpty: [409, 'Empty this folder before deleting it.'],
  incomplete: [409, 'The upload is incomplete. Retry the upload.'],
  tooLarge: [413, 'The file exceeds the upload limit.'],
  quota: [409, 'There is insufficient space in your storage quota.'],
  workspaceFull: [409, 'This preview has reached its item limit.'],
  expired: [410, 'This download link expired. Open a new link from your files.'],
  unavailable: [503, 'Drive is unavailable. Try again later.']
} as const;

export type Problem = keyof typeof problems;
export type Result<T> = { ok: true; value: T } | { ok: false; problem: Problem };
export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const problem = (code: Problem): Result<never> => ({ ok: false, problem: code });

export interface CoreFilesClient {
  list(folder: FolderId): Promise<Result<Listing>>;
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
  signIn(input: { returnTo: string; previewKey?: string }): Promise<Result<SignIn>>;
  session(credential: string): Promise<{ member: Member; files: CoreFilesClient } | null>;
  signOut(credential: string): Promise<void>;
}
