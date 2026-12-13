import type {
  CommandResponse,
  DetectTabResponse,
  ExtensionState,
  MyMessageMeta,
  PopupToBackgroundMessage,
  StateSnapshot,
  StateUpdatedBroadcast,
} from '../types/messages';
import {
  createInitialState,
  filterMessagesByDateRange,
  formatNumber,
  formatTodayYmd,
  parseChatworkRoomUrl,
  validateDateRange,
} from '../utils/chatwork';

// ============================================================
// DOM Element References
// ============================================================
function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return el as T;
}

const connectionBadge = getEl<HTMLSpanElement>('connectionBadge');
const connectionDot = getEl<HTMLSpanElement>('connectionDot');
const connectionText = getEl<HTMLSpanElement>('connectionText');

const roomUrlInput = getEl<HTMLInputElement>('roomUrlInput');
const btnUseCurrentTab = getEl<HTMLButtonElement>('btnUseCurrentTab');
const urlHintText = getEl<HTMLSpanElement>('urlHintText');
const roomIdBadge = getEl<HTMLSpanElement>('roomIdBadge');
const btnScan = getEl<HTMLButtonElement>('btnScan');
const btnScanLabel = getEl<HTMLSpanElement>('btnScanLabel');

const statTotalRoom = getEl<HTMLParagraphElement>('statTotalRoom');
const statMyMessages = getEl<HTMLParagraphElement>('statMyMessages');
const statMyDeleted = getEl<HTMLParagraphElement>('statMyDeleted');
const statOtherDeleted = getEl<HTMLParagraphElement>('statOtherDeleted');
const unknownDeletedNote = getEl<HTMLParagraphElement>('unknownDeletedNote');
const myIdBadge = getEl<HTMLSpanElement>('myIdBadge');

const startDateInput = getEl<HTMLInputElement>('startDateInput');
const endDateInput = getEl<HTMLInputElement>('endDateInput');
const dateMatchBadge = getEl<HTMLSpanElement>('dateMatchBadge');
const dateErrorText = getEl<HTMLParagraphElement>('dateErrorText');

const btnDeleteByDate = getEl<HTMLButtonElement>('btnDeleteByDate');
const btnDeleteAll = getEl<HTMLButtonElement>('btnDeleteAll');

const statusText = getEl<HTMLSpanElement>('statusText');
const progressPercent = getEl<HTMLSpanElement>('progressPercent');
const progressBarTrack = getEl<HTMLDivElement>('progressBarTrack');
const progressBarFill = getEl<HTMLDivElement>('progressBarFill');
const deleteCountersRow = getEl<HTMLDivElement>('deleteCountersRow');
const counterDeleted = getEl<HTMLElement>('counterDeleted');
const counterFailed = getEl<HTMLElement>('counterFailed');
const btnStop = getEl<HTMLButtonElement>('btnStop');
const errorAlert = getEl<HTMLDivElement>('errorAlert');

const confirmModal = getEl<HTMLDivElement>('confirmModal');
const confirmTitle = getEl<HTMLHeadingElement>('confirmTitle');
const confirmDescription = getEl<HTMLParagraphElement>('confirmDescription');
const btnConfirmCancel = getEl<HTMLButtonElement>('btnConfirmCancel');
const btnConfirmOk = getEl<HTMLButtonElement>('btnConfirmOk');

// ============================================================
// Local UI State
// ============================================================
let currentState: ExtensionState = createInitialState();
let myMessagesMeta: MyMessageMeta[] = [];
let pendingConfirmAction: (() => void) | null = null;
let detectedTabUrl: string | null = null;

function sendToBackground<T>(message: PopupToBackgroundMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: T) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve(response);
    });
  });
}

function isBusyPhase(phase: ExtensionState['phase']): boolean {
  return phase === 'scanning' || phase === 'deleting';
}

// ============================================================
// Confirmation Modal Helpers
// ============================================================
function openConfirmModal(
  title: string,
  description: string,
  onConfirm: () => void,
): void {
  confirmTitle.textContent = title;
  confirmDescription.textContent = description;
  pendingConfirmAction = onConfirm;
  confirmModal.classList.remove('hidden');
  confirmModal.classList.add('flex');
}

function closeConfirmModal(): void {
  pendingConfirmAction = null;
  confirmModal.classList.add('hidden');
  confirmModal.classList.remove('flex');
}

// ============================================================
// Validation & Rendering
// ============================================================
function renderUrlValidation(): { valid: boolean; roomId: string | null } {
  const raw = roomUrlInput.value.trim();

  if (!raw) {
    urlHintText.textContent =
      'Định dạng: https://www.chatwork.com/#!rid<room_id>';
    urlHintText.className = 'text-slate-500';
    roomIdBadge.classList.add('hidden');
    return { valid: false, roomId: null };
  }

  const parsed = parseChatworkRoomUrl(raw);
  if (!parsed.valid || !parsed.roomId) {
    urlHintText.textContent = parsed.error ?? 'URL không hợp lệ.';
    urlHintText.className = 'text-red-600 font-medium';
    roomIdBadge.classList.add('hidden');
    return { valid: false, roomId: null };
  }

  urlHintText.textContent = 'URL Room hợp lệ';
  urlHintText.className = 'text-emerald-600 font-medium';
  roomIdBadge.textContent = `RID: ${parsed.roomId}`;
  roomIdBadge.classList.remove('hidden');
  return { valid: true, roomId: parsed.roomId };
}

function getDateRangeMatchCount(): {
  valid: boolean;
  matchCount: number;
  error?: string;
} {
  const dateValidation = validateDateRange(
    startDateInput.value,
    endDateInput.value,
  );
  if (!dateValidation.valid) {
    return {
      valid: false,
      matchCount: 0,
      error: dateValidation.error,
    };
  }

  const matched = filterMessagesByDateRange(
    myMessagesMeta,
    dateValidation.startUnixSec,
    dateValidation.endUnixSec,
  );

  return {
    valid: true,
    matchCount: matched.length,
  };
}

function renderDateSection(
  isRoomMatched: boolean,
  busy: boolean,
): void {
  const hasStart = startDateInput.value.trim().length > 0;
  const hasEnd = endDateInput.value.trim().length > 0;

  if (!hasStart && !hasEnd) {
    dateErrorText.classList.add('hidden');
    dateMatchBadge.classList.add('hidden');
    btnDeleteByDate.disabled = true;
    return;
  }

  const check = getDateRangeMatchCount();
  if (!check.valid) {
    dateErrorText.textContent = check.error ?? 'Khoảng ngày không hợp lệ.';
    dateErrorText.classList.remove('hidden');
    dateMatchBadge.classList.add('hidden');
    btnDeleteByDate.disabled = true;
    return;
  }

  dateErrorText.classList.add('hidden');

  if (isRoomMatched && currentState.myMessagesCount >= 0) {
    dateMatchBadge.textContent = `Khớp: ${formatNumber(check.matchCount)} tin`;
    dateMatchBadge.classList.remove('hidden');
  } else {
    dateMatchBadge.classList.add('hidden');
  }

  btnDeleteByDate.disabled = busy || !isRoomMatched || check.matchCount === 0;
}

function renderState(): void {
  const busy = isBusyPhase(currentState.phase);
  const urlCheck = renderUrlValidation();
  const isRoomMatched =
    Boolean(currentState.roomId) &&
    urlCheck.valid &&
    urlCheck.roomId === currentState.roomId &&
    currentState.phase !== 'idle';

  // Khóa input khi đang chạy
  roomUrlInput.disabled = busy;
  btnUseCurrentTab.disabled = busy || !detectedTabUrl;
  startDateInput.disabled = busy;
  endDateInput.disabled = busy;

  // Nút 1: Quét tin nhắn
  btnScan.disabled = busy || !urlCheck.valid;
  btnScanLabel.textContent =
    currentState.phase === 'scanning' ? 'Đang quét tin nhắn...' : 'Quét tin nhắn';

  // Thống kê tin nhắn
  if (currentState.roomId && currentState.phase !== 'idle') {
    statTotalRoom.textContent = formatNumber(currentState.totalMessagesInRoom);
    statMyMessages.textContent = formatNumber(currentState.myMessagesCount);
    statMyDeleted.textContent = formatNumber(
      currentState.myDeletedMessagesCount ?? 0,
    );
    statOtherDeleted.textContent = formatNumber(
      currentState.otherDeletedMessagesCount ?? 0,
    );

    const unknownDeleted = currentState.unknownDeletedMessagesCount ?? 0;
    if (unknownDeleted > 0) {
      unknownDeletedNote.textContent = `+ ${formatNumber(unknownDeleted)} tin đã xóa không rõ người gửi (Chatwork ẩn ID).`;
      unknownDeletedNote.classList.remove('hidden');
    } else {
      unknownDeletedNote.classList.add('hidden');
    }
  } else {
    statTotalRoom.textContent = '—';
    statMyMessages.textContent = '—';
    statMyDeleted.textContent = '—';
    statOtherDeleted.textContent = '—';
    unknownDeletedNote.classList.add('hidden');
  }

  if (currentState.myid) {
    myIdBadge.textContent = `ID: ${currentState.myid}`;
    myIdBadge.classList.remove('hidden');
  } else {
    myIdBadge.classList.add('hidden');
  }

  // Nút 2: Xóa tất cả tin nhắn của tôi
  btnDeleteAll.disabled =
    busy || !isRoomMatched || currentState.myMessagesCount === 0;

  // Khu vực ngày & Nút 3: Xóa theo ngày
  renderDateSection(isRoomMatched, busy);

  // Status text
  statusText.textContent = currentState.statusMessage;

  // Progress bar
  if (currentState.phase === 'scanning') {
    progressBarTrack.classList.remove('hidden');
    progressBarFill.classList.add('progress-indeterminate');
    progressPercent.classList.add('hidden');
  } else if (
    currentState.phase === 'deleting' ||
    (currentState.targetCount > 0 &&
      (currentState.phase === 'completed' ||
        currentState.phase === 'stopped' ||
        currentState.phase === 'error'))
  ) {
    const pct =
      currentState.targetCount > 0
        ? Math.min(
            100,
            Math.round(
              (currentState.processedCount / currentState.targetCount) * 100,
            ),
          )
        : 0;
    progressBarTrack.classList.remove('hidden');
    progressBarFill.classList.remove('progress-indeterminate');
    progressBarFill.style.width = `${pct}%`;
    progressPercent.textContent = `${pct}%`;
    progressPercent.classList.remove('hidden');
  } else {
    progressBarTrack.classList.add('hidden');
    progressBarFill.classList.remove('progress-indeterminate');
    progressPercent.classList.add('hidden');
  }

  // Delete counters row
  if (currentState.targetCount > 0) {
    deleteCountersRow.classList.remove('hidden');
    deleteCountersRow.classList.add('flex');
    counterDeleted.textContent = formatNumber(currentState.deletedCount);
    counterFailed.textContent = formatNumber(currentState.failedCount);
  } else {
    deleteCountersRow.classList.add('hidden');
    deleteCountersRow.classList.remove('flex');
  }

  // Nút Dừng khẩn cấp (Stop / Cancel)
  if (busy) {
    btnStop.classList.remove('hidden');
    btnStop.classList.add('flex');
  } else {
    btnStop.classList.add('hidden');
    btnStop.classList.remove('flex');
  }

  // Thông báo lỗi
  if (currentState.errorMessage) {
    errorAlert.textContent = currentState.errorMessage;
    errorAlert.classList.remove('hidden');
  } else {
    errorAlert.classList.add('hidden');
  }
}

function applySnapshot(snapshot: StateSnapshot, syncUrlInput = false): void {
  currentState = snapshot.state;
  myMessagesMeta = snapshot.myMessagesMeta;

  if (syncUrlInput && snapshot.state.roomUrl && !roomUrlInput.value.trim()) {
    roomUrlInput.value = snapshot.state.roomUrl;
  }

  renderState();
}

// ============================================================
// Event Handlers
// ============================================================
roomUrlInput.addEventListener('input', () => {
  renderState();
});

startDateInput.addEventListener('change', () => {
  renderState();
});

endDateInput.addEventListener('change', () => {
  renderState();
});

btnUseCurrentTab.addEventListener('click', () => {
  if (!detectedTabUrl) return;
  roomUrlInput.value = detectedTabUrl;
  renderState();
});

btnScan.addEventListener('click', () => {
  const parsed = parseChatworkRoomUrl(roomUrlInput.value);
  if (!parsed.valid) {
    renderState();
    return;
  }

  void sendToBackground<CommandResponse>({
    type: 'START_SCAN',
    roomUrl: parsed.normalizedUrl,
  }).then((res) => {
    if (!res.ok && res.error) {
      errorAlert.textContent = res.error;
      errorAlert.classList.remove('hidden');
    }
  });
});

btnDeleteAll.addEventListener('click', () => {
  if (!currentState.roomId || currentState.myMessagesCount <= 0) return;
  const targetRoomId = currentState.roomId;
  const count = currentState.myMessagesCount;

  openConfirmModal(
    'Xác nhận xóa tất cả tin nhắn của bạn',
    `Bạn chuẩn bị xóa toàn bộ ${formatNumber(count)} tin nhắn của mình trong Room ${targetRoomId}. Quá trình sẽ chạy tuần tự với độ trễ 0.8s–1.5s/tin nhắn để an toàn.`,
    () => {
      void sendToBackground<CommandResponse>({
        type: 'START_DELETE_ALL',
        roomId: targetRoomId,
      }).then((res) => {
        if (!res.ok && res.error) {
          errorAlert.textContent = res.error;
          errorAlert.classList.remove('hidden');
        }
      });
    },
  );
});

btnDeleteByDate.addEventListener('click', () => {
  if (!currentState.roomId) return;
  const check = getDateRangeMatchCount();
  if (!check.valid || check.matchCount <= 0) {
    renderState();
    return;
  }

  const targetRoomId = currentState.roomId;
  const startDate = startDateInput.value;
  const endDate = endDateInput.value;

  openConfirmModal(
    'Xác nhận xóa tin nhắn theo ngày',
    `Sẽ xóa ${formatNumber(check.matchCount)} tin nhắn của bạn từ ${startDate} (00:00:00) đến ${endDate} (23:59:59) trong Room ${targetRoomId}.`,
    () => {
      void sendToBackground<CommandResponse>({
        type: 'START_DELETE_BY_DATE',
        roomId: targetRoomId,
        startDate,
        endDate,
      }).then((res) => {
        if (!res.ok && res.error) {
          errorAlert.textContent = res.error;
          errorAlert.classList.remove('hidden');
        }
      });
    },
  );
});

btnStop.addEventListener('click', () => {
  btnStop.disabled = true;
  void sendToBackground<CommandResponse>({ type: 'STOP_JOB' }).finally(() => {
    btnStop.disabled = false;
  });
});

btnConfirmCancel.addEventListener('click', () => {
  closeConfirmModal();
});

btnConfirmOk.addEventListener('click', () => {
  const action = pendingConfirmAction;
  closeConfirmModal();
  action?.();
});

confirmModal.addEventListener('click', (e) => {
  if (e.target === confirmModal) {
    closeConfirmModal();
  }
});

// Lắng nghe cập nhật real-time từ background.ts
chrome.runtime.onMessage.addListener((message: StateUpdatedBroadcast) => {
  if (message?.type === 'STATE_UPDATED' && message.snapshot) {
    applySnapshot(message.snapshot, false);
  }
});

// ============================================================
// Initialization
// ============================================================
async function initPopup(): Promise<void> {
  // Gán mặc định ngày hôm nay cho 2 ô date để người dùng thao tác nhanh
  const today = formatTodayYmd();
  startDateInput.value = today;
  endDateInput.value = today;

  // 1. Lấy trạng thái hiện tại từ background
  try {
    const snapshot = await sendToBackground<StateSnapshot>({
      type: 'GET_STATE',
    });
    if (snapshot?.state) {
      applySnapshot(snapshot, true);
    }
  } catch {
    renderState();
  }

  // 2. Kiểm tra tab Chatwork đang mở để tự điền URL & hiển thị trạng thái kết nối
  try {
    const tabRes = await sendToBackground<DetectTabResponse>({
      type: 'DETECT_CHATWORK_TAB',
    });

    if (tabRes?.found) {
      connectionBadge.className =
        'inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-200/80';
      connectionDot.className = 'h-1.5 w-1.5 rounded-full bg-emerald-500';
      connectionText.textContent = 'Đã kết nối';

      if (tabRes.tabUrl && tabRes.roomId) {
        detectedTabUrl = tabRes.tabUrl;
        if (!roomUrlInput.value.trim()) {
          roomUrlInput.value = tabRes.tabUrl;
        }
      }
    } else {
      connectionBadge.className =
        'inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-700 ring-1 ring-amber-200/80';
      connectionDot.className = 'h-1.5 w-1.5 rounded-full bg-amber-500';
      connectionText.textContent = 'Chưa mở CW';
    }
  } catch {
    connectionText.textContent = 'Ngoại tuyến';
  }

  renderState();
}

void initPopup();
