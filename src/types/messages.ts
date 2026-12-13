export interface ChatworkAuth {
  myid: string;
  accessToken: string;
  tabId: number;
}

export interface ChatworkMessage {
  id: string;
  accountId: string;
  sendTime: number; // Unix timestamp in seconds
  isDeleted: boolean;
  isSystem?: boolean;
}

export interface MyMessageMeta {
  id: string;
  sendTime: number;
}

export type JobPhase =
  | 'idle'
  | 'scanning'
  | 'scanned'
  | 'deleting'
  | 'completed'
  | 'stopped'
  | 'error';

export type DeleteMode = 'all' | 'date_range';

export interface ExtensionState {
  phase: JobPhase;
  roomUrl: string;
  roomId: string | null;
  myid: string | null;
  totalMessagesInRoom: number;
  myMessagesCount: number;
  myDeletedMessagesCount: number;
  otherDeletedMessagesCount: number;
  unknownDeletedMessagesCount: number;
  scannedPages: number;
  deleteMode: DeleteMode | null;
  targetCount: number;
  processedCount: number;
  deletedCount: number;
  failedCount: number;
  statusMessage: string;
  errorMessage: string | null;
  updatedAt: number;
}

export interface StateSnapshot {
  state: ExtensionState;
  myMessagesMeta: MyMessageMeta[];
}

// ============================================================
// Messages: Popup -> Background
// ============================================================
export type PopupToBackgroundMessage =
  | { type: 'GET_STATE' }
  | { type: 'DETECT_CHATWORK_TAB' }
  | { type: 'START_SCAN'; roomUrl: string }
  | { type: 'START_DELETE_ALL'; roomId: string }
  | {
      type: 'START_DELETE_BY_DATE';
      roomId: string;
      startDate: string;
      endDate: string;
    }
  | { type: 'STOP_JOB' };

export interface DetectTabResponse {
  ok: boolean;
  found: boolean;
  tabUrl?: string;
  roomId?: string | null;
}

export interface CommandResponse {
  ok: boolean;
  error?: string;
}

// ============================================================
// Messages: Background -> Popup (broadcast)
// ============================================================
export interface StateUpdatedBroadcast {
  type: 'STATE_UPDATED';
  snapshot: StateSnapshot;
}

// ============================================================
// Messages: Background -> Content Script
// ============================================================
export type BackgroundToContentMessage =
  | { type: 'CW_PING' }
  | { type: 'CW_GET_AUTH_FALLBACK' }
  | {
      type: 'CW_FETCH_CHAT_PAGE';
      roomId: string;
      myid: string;
      accessToken: string;
      firstChatId?: string;
    }
  | {
      type: 'CW_DELETE_MESSAGE';
      roomId: string;
      myid: string;
      accessToken: string;
      chatId: string;
    };

export interface ContentAuthFallbackResponse {
  ok: boolean;
  myid: string | null;
  accessToken: string | null;
}

export interface ContentFetchPageResponse {
  ok: boolean;
  messages: ChatworkMessage[];
  rawCount: number;
  hasMoreHint: boolean;
  error?: string;
  statusCode?: number;
}

export interface ContentDeleteMessageResponse {
  ok: boolean;
  error?: string;
  statusCode?: number;
}
