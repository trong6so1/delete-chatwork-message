import type { ChatworkMessage, ExtensionState } from '../types/messages';

/**
 * Regex chuẩn để validate URL Room Chatwork và trích xuất room_id.
 * Hỗ trợ:
 *  - https://www.chatwork.com/#!rid123456789
 *  - https://www.chatwork.com/#!rid123456789-9876543210123456789 (link tới tin nhắn cụ thể trong room)
 *  - https://chatwork.com/#!rid123456789
 */
export const CHATWORK_ROOM_URL_REGEX =
  /^https:\/\/(?:www\.)?chatwork\.com\/(?:[^#]*)?#!rid(\d+)(?:-\d+)?$/i;

export const DELETE_DELAY_MIN_MS = 800;
export const DELETE_DELAY_MAX_MS = 1500;
export const SCAN_PAGE_DELAY_MIN_MS = 250;
export const SCAN_PAGE_DELAY_MAX_MS = 450;

export interface RoomUrlValidationResult {
  valid: boolean;
  roomId: string | null;
  normalizedUrl: string;
  error?: string;
}

export interface DateRangeValidationResult {
  valid: boolean;
  startUnixSec: number;
  endUnixSec: number;
  error?: string;
}

/**
 * Validate định dạng URL Room Chatwork và trích xuất room_id bằng Regex.
 */
export function parseChatworkRoomUrl(rawUrl: string): RoomUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      valid: false,
      roomId: null,
      normalizedUrl: '',
      error: 'Vui lòng nhập URL Room Chatwork.',
    };
  }

  const match = CHATWORK_ROOM_URL_REGEX.exec(trimmed);
  if (!match || !match[1]) {
    return {
      valid: false,
      roomId: null,
      normalizedUrl: trimmed,
      error:
        'URL không hợp lệ. Ví dụ đúng: https://www.chatwork.com/#!rid123456789',
    };
  }

  const roomId = match[1];
  return {
    valid: true,
    roomId,
    normalizedUrl: `https://www.chatwork.com/#!rid${roomId}`,
  };
}

/**
 * Parse chuỗi YYYY-MM-DD thành Date theo giờ địa phương (tránh lệch múi giờ UTC).
 */
function parseLocalYmd(dateStr: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;

  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const testDate = new Date(y, m - 1, d);
  if (
    testDate.getFullYear() !== y ||
    testDate.getMonth() !== m - 1 ||
    testDate.getDate() !== d
  ) {
    return null;
  }

  return { y, m, d };
}

/**
 * Kiểm tra hợp lệ khoảng ngày (Start Date <= End Date) và quy đổi sang Unix timestamp (giây):
 * - Bắt đầu: 00:00:00 của ngày bắt đầu (local time)
 * - Kết thúc: 23:59:59 của ngày kết thúc (local time)
 */
export function validateDateRange(
  startDateStr: string,
  endDateStr: string,
): DateRangeValidationResult {
  if (!startDateStr.trim() || !endDateStr.trim()) {
    return {
      valid: false,
      startUnixSec: 0,
      endUnixSec: 0,
      error: 'Vui lòng chọn đầy đủ "Từ ngày" và "Đến ngày".',
    };
  }

  const startParts = parseLocalYmd(startDateStr);
  const endParts = parseLocalYmd(endDateStr);
  if (!startParts || !endParts) {
    return {
      valid: false,
      startUnixSec: 0,
      endUnixSec: 0,
      error: 'Định dạng ngày không hợp lệ.',
    };
  }

  const startDate = new Date(
    startParts.y,
    startParts.m - 1,
    startParts.d,
    0,
    0,
    0,
    0,
  );
  const endDate = new Date(
    endParts.y,
    endParts.m - 1,
    endParts.d,
    23,
    59,
    59,
    999,
  );

  if (startDate.getTime() > endDate.getTime()) {
    return {
      valid: false,
      startUnixSec: 0,
      endUnixSec: 0,
      error: '"Từ ngày" phải nhỏ hơn hoặc bằng "Đến ngày".',
    };
  }

  return {
    valid: true,
    startUnixSec: Math.floor(startDate.getTime() / 1000),
    endUnixSec: Math.floor(endDate.getTime() / 1000),
  };
}

export interface MessageStats {
  totalActive: number;
  myActive: number;
  myDeleted: number;
  otherDeleted: number;
  unknownDeleted: number;
}

/**
 * Thống kê đầy đủ tin nhắn trong room:
 * - totalActive: Tổng tin nhắn đang hiển thị (không tính [deleted] và tin hệ thống)
 * - myActive: Tin nhắn của tôi đang hiển thị (có thể xóa)
 * - myDeleted: Tin nhắn đã xóa thuộc về tôi (aid === myid)
 * - otherDeleted: Tin nhắn đã xóa của người khác (aid hợp lệ và aid !== myid)
 * - unknownDeleted: Tin nhắn đã xóa nhưng Chatwork không trả về aid
 */
export function computeMessageStats(
  messages: ChatworkMessage[],
  myid: string | null,
): MessageStats {
  const normalizedMyId = myid ? String(myid).trim() : '';
  let totalActive = 0;
  let myActive = 0;
  let myDeleted = 0;
  let otherDeleted = 0;
  let unknownDeleted = 0;

  for (const msg of messages) {
    const aid = String(msg.accountId ?? '').trim();
    const hasValidAid = aid.length > 0 && aid !== '0';
    const isMine = normalizedMyId.length > 0 && aid === normalizedMyId;

    if (msg.isDeleted) {
      if (isMine) {
        myDeleted += 1;
      } else if (hasValidAid) {
        otherDeleted += 1;
      } else {
        unknownDeleted += 1;
      }
      continue;
    }

    if (msg.isSystem) {
      continue;
    }

    totalActive += 1;
    if (isMine) {
      myActive += 1;
    }
  }

  return {
    totalActive,
    myActive,
    myDeleted,
    otherDeleted,
    unknownDeleted,
  };
}

/**
 * Lọc danh sách tin nhắn thuộc về tài khoản hiện tại, chưa bị xóa và không phải tin hệ thống.
 */
export function filterMyActiveMessages(
  messages: ChatworkMessage[],
  myid: string,
): ChatworkMessage[] {
  const normalizedMyId = String(myid).trim();
  return messages.filter(
    (msg) =>
      String(msg.accountId).trim() === normalizedMyId &&
      !msg.isDeleted &&
      !msg.isSystem,
  );
}

/**
 * Lọc tin nhắn có send_time (Unix timestamp giây) nằm trong khoảng [startUnixSec, endUnixSec].
 */
export function filterMessagesByDateRange<T extends { sendTime: number }>(
  messages: T[],
  startUnixSec: number,
  endUnixSec: number,
): T[] {
  return messages.filter(
    (msg) => msg.sendTime >= startUnixSec && msg.sendTime <= endUnixSec,
  );
}

/**
 * So sánh 2 ID tin nhắn dạng chuỗi số 64-bit an toàn bằng BigInt.
 */
export function compareMessageIdAsc(a: string, b: string): number {
  try {
    const bigA = BigInt(a);
    const bigB = BigInt(b);
    if (bigA < bigB) return -1;
    if (bigA > bigB) return 1;
    return 0;
  } catch {
    return a.localeCompare(b);
  }
}

/**
 * Tạo độ trễ ngẫu nhiên (ms) trong khoảng [min, max] để chống Rate-Limit.
 */
export function getRandomDelayMs(
  min: number = DELETE_DELAY_MIN_MS,
  max: number = DELETE_DELAY_MAX_MS,
): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Hàm sleep có hỗ trợ hủy tức thì qua AbortSignal (phục vụ nút Dừng khẩn cấp).
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Khởi tạo trạng thái mặc định cho Extension.
 */
export function createInitialState(): ExtensionState {
  return {
    phase: 'idle',
    roomUrl: '',
    roomId: null,
    myid: null,
    totalMessagesInRoom: 0,
    myMessagesCount: 0,
    myDeletedMessagesCount: 0,
    otherDeletedMessagesCount: 0,
    unknownDeletedMessagesCount: 0,
    scannedPages: 0,
    deleteMode: null,
    targetCount: 0,
    processedCount: 0,
    deletedCount: 0,
    failedCount: 0,
    statusMessage: 'Nhập URL Room Chatwork và nhấn "Quét tin nhắn" để bắt đầu.',
    errorMessage: null,
    updatedAt: Date.now(),
  };
}

/**
 * Định dạng số theo chuẩn vi-VN (ví dụ: 1.250).
 */
export function formatNumber(n: number): string {
  return new Intl.NumberFormat('vi-VN').format(n);
}

/**
 * Format ngày hiện tại ra chuỗi YYYY-MM-DD (local time) để gán mặc định cho input date.
 */
export function formatTodayYmd(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
