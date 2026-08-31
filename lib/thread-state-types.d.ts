export type PendingNameKind = 'automatic' | 'manual';

export type NameSyncStatus = 'pending' | 'in-flight' | 'synced' | 'failed';

export interface TitleTokens {
  date: string;
  time: string;
  branch: string;
}

export interface ThreadState {
  projectKey: string;
  seq: number;
  sourceTitle?: string;
  lastAppliedTitle?: string | null;
  appliedFormatKey?: string | null;
  pendingTitle?: string | null;
  pendingFormatKey?: string | null;
  pendingNameKind?: PendingNameKind;
  sqliteStatus?: string;
  nameSyncStatus?: NameSyncStatus;
  nameSyncClaimId?: string;
  legacy?: boolean;
  legacyOpaque?: boolean;
  manualName?: boolean;
  sqliteRetryCount?: number;
  sqliteNextRetryAt?: number;
  sqliteLastAttemptAt?: number;
  nameSyncRetryCount?: number;
  nameSyncNextRetryAt?: number;
  nameSyncLastAttemptAt?: number;
  titleTokens?: TitleTokens;
}

export interface PersistedState {
  version: 2;
  revision: number;
  sequences: Record<string, number>;
  threads: Record<string, ThreadState>;
}

export interface TitlePlan {
  thread: ThreadState;
  desiredTitle: string;
  formatKey: string;
  shouldWrite: boolean;
}

export interface NameIntent {
  kind: PendingNameKind;
  title: string;
  formatKey: string | null;
  legacy: boolean;
}

export interface NameOperation {
  claimId: string;
  kind: PendingNameKind;
  title: string;
  formatKey: string | null;
}

export type NameTransition =
  | { thread: ThreadState; applied: true }
  | { thread: ThreadState | undefined; applied: false };
